'use strict';

/**
 * RemoteDesk 云端匹配 / 信令服务
 * 纯 Node.js 实现，零外部依赖，可部署到 WorkBuddy 站点作为 HTTP 服务。
 *
 * 邀请码流程（与客户端约定）：
 *   1. 被控端 A 生成 128 位长码 longCode，POST /api/pair/create 发给云端
 *   2. 云端生成 4 位「数字+字母」短码返回给 A
 *   3. A 把短码告诉主控端 B；B 用 POST /api/pair/verify 校验短码
 *   4. 云端把 longCode 下发给 B 做校验；B 用 POST /api/pair/confirm 提交 longCode
 *   5. 云端核对 longCode 一致后建立配对，返回 pairId；A 通过 /api/pair/status 获知结果
 *   6. 永久配对保留记录，后续 POST /api/pair/quick 一键连接；临时配对断开即删除记录
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SOFTWARE_DIR = path.join(__dirname, 'software');
const SOFTWARE_MANIFEST = path.join(SOFTWARE_DIR, 'manifest.json');

// 4 位短码字母表：去除易混淆的 0/O/1/I/L
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 4;
const CODE_TTL_MS = 5 * 60 * 1000;          // 短码有效期 5 分钟
const TEMP_PAIR_TTL_MS = 12 * 60 * 60 * 1000; // 临时配对最长保留 12 小时
const SIGNAL_TTL_MS = 30 * 60 * 1000;       // 信令消息 30 分钟后清理
const MAX_BODY = 256 * 1024;
const MAX_SIGNALS_PER_BOX = 200;

let store = { pending: {}, pairs: {}, signals: {} };
let saveTimer = null;

try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(STORE_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    store = {
      pending: parsed.pending || {},
      pairs: parsed.pairs || {},
      signals: parsed.signals || {},
    };
  }
} catch (err) {
  console.error('[store] load failed:', err.message);
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = STORE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
      fs.renameSync(tmp, STORE_FILE);
    } catch (err) {
      console.error('[store] save failed:', err.message);
    }
  }, 150);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function randomCode() {
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return out;
}

function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(10).toString('hex');
}

function cleanId(v) {
  return typeof v === 'string' ? v.trim().slice(0, 128) : '';
}

function cleanName(v) {
  return typeof v === 'string' ? v.trim().slice(0, 64) : '未命名设备';
}

function cleanup() {
  const now = Date.now();
  let changed = false;
  for (const [code, p] of Object.entries(store.pending)) {
    if (now > p.expiresAt || (p.pairId && store.pairs[p.pairId] && store.pairs[p.pairId].status === 'active')) {
      delete store.pending[code];
      changed = true;
    }
  }
  for (const [pairId, pair] of Object.entries(store.pairs)) {
    if (pair.mode === 'temporary' && (pair.status === 'deleted' || now > pair.lastActive + TEMP_PAIR_TTL_MS)) {
      delete store.pairs[pairId];
      delete store.signals[pairId];
      changed = true;
    }
  }
  for (const [pairId, boxes] of Object.entries(store.signals)) {
    for (const [deviceId, list] of Object.entries(boxes)) {
      const kept = list.filter((m) => now - m.ts < SIGNAL_TTL_MS);
      if (kept.length !== list.length) {
        boxes[deviceId] = kept;
        changed = true;
      }
    }
    if (!Object.keys(boxes).length) {
      delete store.signals[pairId];
      changed = true;
    }
  }
  if (changed) scheduleSave();
}

setInterval(cleanup, 60 * 1000).unref();
cleanup();

// 简单限流：防止 4 位短码被暴力枚举
const rateBuckets = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  let b = rateBuckets.get(key);
  if (!b || now - b.start > windowMs) {
    b = { start: now, count: 0 };
    rateBuckets.set(key, b);
  }
  b.count++;
  return b.count > limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets) if (now - b.start > 10 * 60 * 1000) rateBuckets.delete(k);
}, 5 * 60 * 1000).unref();

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(new Error('JSON 格式错误'));
      }
    });
    req.on('error', reject);
  });
}

function getPairAuthorized(body, query) {
  const pairId = cleanId(body.pairId || query.pairId);
  const secret = cleanId(body.longCode || body.secret || query.longCode);
  const pair = store.pairs[pairId];
  if (!pair) return null;
  if (!safeEqual(pair.longCode, secret)) return null;
  return pair;
}

function pushSignal(pairId, toDevice, msg) {
  if (!store.signals[pairId]) store.signals[pairId] = {};
  if (!store.signals[pairId][toDevice]) store.signals[pairId][toDevice] = [];
  const box = store.signals[pairId][toDevice];
  box.push(msg);
  if (box.length > MAX_SIGNALS_PER_BOX) box.splice(0, box.length - MAX_SIGNALS_PER_BOX);
  scheduleSave();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, root, relPath, forcedEtag) {
  const safe = path.normalize(relPath).replace(/^([/\\]+)|(\.\.[/\\])+/g, '');
  const full = path.join(root, safe);
  if (!full.startsWith(root)) return send(res, 403, { ok: false, error: '禁止访问' });
  let file = full;
  try {
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { ok: false, error: '文件不存在' });
    const stat = fs.statSync(file);
    const etag = forcedEtag || `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'ETag': etag,
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
    const range = req.headers.range;
    if (range && /^bytes=(\d*)-(\d*)$/.test(range)) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      let start = m[1] ? Number(m[1]) : 0;
      let end = m[2] ? Number(m[2]) : stat.size - 1;
      if (!m[1] && m[2]) { start = Math.max(0, stat.size - Number(m[2])); end = stat.size - 1; }
      start = Math.max(0, Math.min(start, stat.size - 1));
      end = Math.min(end, stat.size - 1);
      if (end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}`, 'Access-Control-Allow-Origin': '*' });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file).pipe(res);
  } catch (err) {
    return send(res, 500, { ok: false, error: err.message });
  }
}

function readSoftwareManifest() {
  try {
    const m = JSON.parse(fs.readFileSync(SOFTWARE_MANIFEST, 'utf8'));
    const file = path.join(SOFTWARE_DIR, path.basename(m.fileName || 'RemoteDesk.zip'));
    if (!fs.existsSync(file)) return null;
    const stat = fs.statSync(file);
    return { ...m, fileName: path.basename(file), size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (_) {
    return null;
  }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const q = url.query || Object.fromEntries(url.searchParams);
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').toString().split(',')[0].trim();

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(html);
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return send(res, 200, {
      ok: true,
      service: 'RemoteDesk Match & Signal API',
      version: '1.0.0',
      time: Date.now(),
      pending: Object.keys(store.pending).length,
      pairs: Object.keys(store.pairs).length,
    });
  }

  // 手机端控制页（同源静态资源）
  if (req.method === 'GET' && (pathname === '/mobile' || pathname.startsWith('/mobile/'))) {
    const rel = pathname === '/mobile' ? 'mobile/index.html' : 'mobile/' + pathname.slice('/mobile/'.length);
    return serveStatic(req, res, PUBLIC_DIR, rel);
  }

  // 云端软件平台：独立接口，提供最新版清单与 Range 断点续传下载
  if (req.method === 'GET' && pathname === '/api/software/latest') {
    const m = readSoftwareManifest();
    if (!m) return send(res, 404, { ok: false, error: '暂无可下载的软件版本' });
    return send(res, 200, {
      ok: true,
      name: m.name || 'RemoteDesk',
      version: m.version || '1.0.0',
      fileName: m.fileName,
      size: m.size,
      sha256: m.sha256 || '',
      updatedAt: m.updatedAt || new Date(m.mtimeMs).toISOString(),
      downloadUrl: '/api/software/download',
      acceptRanges: true,
    });
  }

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/software/download') {
    const m = readSoftwareManifest();
    if (!m) return send(res, 404, { ok: false, error: '暂无可下载的软件版本' });
    const stat = fs.statSync(path.join(SOFTWARE_DIR, m.fileName));
    const etag = `"${m.version || '1.0.0'}-${m.fileName}-${stat.size}"`;
    return serveStatic(req, res, SOFTWARE_DIR, m.fileName, etag);
  }

  // 1) A 把长码发给云端，云端生成 4 位数字+字母短码
  if (req.method === 'POST' && pathname === '/api/pair/create') {
    if (rateLimit('create:' + ip, 60, 10 * 60 * 1000)) {
      return send(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });
    }
    const body = await readJson(req);
    const deviceId = cleanId(body.deviceId);
    const longCode = cleanId(body.longCode);
    const mode = body.mode === 'temporary' ? 'temporary' : 'permanent';
    if (!deviceId || longCode.length < 64 || longCode.length > 256) {
      return send(res, 400, { ok: false, error: '缺少有效的 deviceId 或 longCode' });
    }
    cleanup();
    let code = randomCode();
    for (let i = 0; i < 40 && store.pending[code]; i++) code = randomCode();
    const now = Date.now();
    store.pending[code] = {
      longCode,
      deviceId,
      deviceName: cleanName(body.deviceName),
      mode,
      createdAt: now,
      expiresAt: now + CODE_TTL_MS,
      verifiedBy: null,
      pairId: null,
    };
    scheduleSave();
    return send(res, 200, { ok: true, code, expiresAt: now + CODE_TTL_MS, mode });
  }

  // 2) B 提交 4 位短码校验，云端把长码发给 B
  if (req.method === 'POST' && pathname === '/api/pair/verify') {
    if (rateLimit('verify:' + ip, 40, 10 * 60 * 1000)) {
      return send(res, 429, { ok: false, error: '校验次数过多，请 10 分钟后再试' });
    }
    const body = await readJson(req);
    const code = String(body.code || '').trim().toUpperCase();
    const deviceId = cleanId(body.deviceId);
    if (!/^[A-Z0-9]{4}$/.test(code) || !deviceId) {
      return send(res, 400, { ok: false, error: '请输入 4 位字母数字邀请码' });
    }
    cleanup();
    const p = store.pending[code];
    if (!p) return send(res, 404, { ok: false, error: '邀请码无效或已过期' });
    if (p.deviceId === deviceId) {
      return send(res, 400, { ok: false, error: '不能用同一台设备匹配自己' });
    }
    if (p.pairId) return send(res, 409, { ok: false, error: '该邀请码已被使用' });
    p.verifiedBy = deviceId;
    scheduleSave();
    // 下发长码给 B 做本地/二次校验
    return send(res, 200, {
      ok: true,
      longCode: p.longCode,
      hostDeviceId: p.deviceId,
      hostDeviceName: p.deviceName,
      mode: p.mode,
      expiresAt: p.expiresAt,
    });
  }

  // 3) 双方用长码向云端确认，校验通过后建立配对
  if (req.method === 'POST' && pathname === '/api/pair/confirm') {
    const body = await readJson(req);
    const deviceId = cleanId(body.deviceId);
    const longCode = cleanId(body.longCode || body.token);
    const code = String(body.code || '').trim().toUpperCase();
    if (!deviceId || longCode.length < 64) {
      return send(res, 400, { ok: false, error: '缺少有效的设备标识或校验长码' });
    }
    cleanup();

    // 找到对应的短码记录（按 longCode 匹配，保持恒定时间比较）
    let entry = null;
    let matchedCode = null;
    for (const [c, p] of Object.entries(store.pending)) {
      if (safeEqual(p.longCode, longCode)) {
        entry = p;
        matchedCode = c;
        break;
      }
    }

    // 已建立的配对用长码续确认（例如被控端 A 轮询确认结果）
    if (!entry) {
      const existing = Object.values(store.pairs).find(
        (pair) => safeEqual(pair.longCode, longCode) && (pair.a === deviceId || pair.b === deviceId)
      );
      if (existing) {
        existing.lastActive = Date.now();
        scheduleSave();
        return send(res, 200, {
          ok: true,
          status: 'matched',
          pairId: existing.pairId,
          mode: existing.mode,
          peerDeviceId: existing.a === deviceId ? existing.b : existing.a,
        });
      }
      return send(res, 404, { ok: false, error: '校验长码不匹配或已过期' });
    }

    if (Date.now() > entry.expiresAt) {
      delete store.pending[matchedCode];
      scheduleSave();
      return send(res, 410, { ok: false, error: '邀请码已过期，请重新生成' });
    }
    if (deviceId !== entry.deviceId && deviceId !== entry.verifiedBy) {
      return send(res, 403, { ok: false, error: '该设备无权确认此配对' });
    }
    if (entry.deviceId === deviceId && !entry.verifiedBy && !code) {
      // A 提前查询，尚未完成校验
      return send(res, 202, { ok: true, status: 'waiting', message: '等待对方输入邀请码' });
    }
    if (entry.verifiedBy && entry.verifiedBy !== entry.deviceId && deviceId === entry.deviceId && !code) {
      // B 已校验短码，此时自动完成匹配
      entry.confirmedByHost = true;
    }
    if (code && !safeEqual(code, matchedCode)) {
      return send(res, 400, { ok: false, error: '邀请码与长码不一致' });
    }
    if (deviceId !== entry.deviceId && entry.verifiedBy !== deviceId) {
      return send(res, 403, { ok: false, error: '请先校验 4 位邀请码' });
    }

    const pairId = entry.pairId || newId('pair');
    const now = Date.now();
    const pair = {
      pairId,
      longCode,
      a: entry.deviceId,
      b: entry.verifiedBy || deviceId,
      aName: entry.deviceName,
      bName: cleanName(body.deviceName),
      mode: entry.mode,
      createdAt: now,
      lastActive: now,
      status: 'active',
    };
    if (pair.a === pair.b) return send(res, 400, { ok: false, error: '不能与自身配对' });
    store.pairs[pairId] = pair;
    delete store.pending[matchedCode];
    scheduleSave();
    return send(res, 200, {
      ok: true,
      status: 'matched',
      pairId,
      mode: pair.mode,
      peerDeviceId: pair.a === deviceId ? pair.b : pair.a,
      peerDeviceName: pair.a === deviceId ? pair.bName : pair.aName,
    });
  }

  // A 轮询配对状态
  if (req.method === 'GET' && pathname === '/api/pair/status') {
    const longCode = cleanId(q.longCode);
    const deviceId = cleanId(q.deviceId);
    const p = Object.values(store.pending).find((x) => safeEqual(x.longCode, longCode) && x.deviceId === deviceId);
    if (p) {
      return send(res, 200, { ok: true, status: p.verifiedBy && p.verifiedBy !== deviceId ? 'verifying' : 'waiting' });
    }
    const pair = Object.values(store.pairs).find(
      (x) => safeEqual(x.longCode, longCode) && (x.a === deviceId || x.b === deviceId)
    );
    if (pair) {
      return send(res, 200, {
        ok: true,
        status: 'matched',
        pairId: pair.pairId,
        mode: pair.mode,
        peerDeviceId: pair.a === deviceId ? pair.b : pair.a,
        peerDeviceName: pair.a === deviceId ? pair.bName : pair.aName,
      });
    }
    return send(res, 404, { ok: false, error: '配对请求不存在或已过期' });
  }

  // 永久配对一键连接
  if (req.method === 'POST' && pathname === '/api/pair/quick') {
    const body = await readJson(req);
    const deviceId = cleanId(body.deviceId);
    const peerDeviceId = cleanId(body.peerDeviceId);
    const longCode = cleanId(body.longCode);
    const pair = Object.values(store.pairs).find(
      (x) =>
        safeEqual(x.longCode, longCode) &&
        x.mode === 'permanent' &&
        ((x.a === deviceId && x.b === peerDeviceId) || (x.b === deviceId && x.a === peerDeviceId))
    );
    if (!pair) {
      return send(res, 404, { ok: false, error: '永久配对记录不存在，请重新匹配' });
    }
    pair.lastActive = Date.now();
    scheduleSave();
    return send(res, 200, {
      ok: true,
      pairId: pair.pairId,
      mode: pair.mode,
      peerDeviceId,
      peerDeviceName: pair.a === deviceId ? pair.bName : pair.aName,
      lastActive: pair.lastActive,
    });
  }

  // 列出设备的永久配对
  if (req.method === 'GET' && pathname === '/api/pair/list') {
    const deviceId = cleanId(q.deviceId);
    const items = Object.values(store.pairs)
      .filter((p) => p.mode === 'permanent' && p.status !== 'deleted' && (p.a === deviceId || p.b === deviceId))
      .map((p) => ({
        pairId: p.pairId,
        peerDeviceId: p.a === deviceId ? p.b : p.a,
        peerDeviceName: p.a === deviceId ? p.bName : p.aName,
        createdAt: p.createdAt,
        lastActive: p.lastActive,
      }));
    return send(res, 200, { ok: true, items });
  }

  // 释放配对：临时匹配删除所有设备记录，永久匹配只标记离线
  if (req.method === 'POST' && pathname === '/api/pair/release') {
    const body = await readJson(req);
    const pair = getPairAuthorized(body, {});
    if (!pair) return send(res, 404, { ok: false, error: '配对记录不存在或校验失败' });
    if (pair.mode === 'temporary') {
      delete store.pairs[pair.pairId];
      delete store.signals[pair.pairId];
      for (const [code, p] of Object.entries(store.pending)) {
        if (safeEqual(p.longCode, pair.longCode)) delete store.pending[code];
      }
    } else {
      pair.status = 'ended';
      pair.lastActive = Date.now();
    }
    scheduleSave();
    return send(res, 200, { ok: true, deleted: pair.mode === 'temporary', mode: pair.mode });
  }

  // WebRTC 信令投递
  if (req.method === 'POST' && pathname === '/api/signal') {
    const body = await readJson(req);
    const pair = getPairAuthorized(body, {});
    if (!pair) return send(res, 403, { ok: false, error: '配对校验失败' });
    const from = cleanId(body.from);
    if (from !== pair.a && from !== pair.b) return send(res, 403, { ok: false, error: '非配对设备' });
    const to = from === pair.a ? pair.b : pair.a;
    pair.lastActive = Date.now();
    pushSignal(pair.pairId, to, {
      from,
      type: String(body.type || '').slice(0, 32),
      data: body.data === undefined ? null : body.data,
      sid: String(body.sid || '').slice(0, 64),
      ts: Date.now(),
    });
    return send(res, 200, { ok: true, to });
  }

  // WebRTC 信令拉取（支持最多 20 秒长轮询）
  if (req.method === 'GET' && pathname === '/api/signal') {
    const pair = getPairAuthorized({}, q);
    if (!pair) return send(res, 403, { ok: false, error: '配对校验失败' });
    const deviceId = cleanId(q.deviceId);
    if (deviceId !== pair.a && deviceId !== pair.b) return send(res, 403, { ok: false, error: '非配对设备' });
    const wait = Math.min(Math.max(Number(q.wait) || 0, 0), 20);
    const take = () => {
      const box = store.signals[pair.pairId] && store.signals[pair.pairId][deviceId];
      return box && box.length ? box.splice(0, box.length) : null;
    };
    const deliver = (msgs) => {
      if (res.writableEnded) return;
      scheduleSave();
      send(res, 200, { ok: true, messages: msgs || [] });
    };
    const immediate = take();
    if (immediate) return deliver(immediate);
    if (!wait) return deliver([]);
    let watcher = null;
    const timer = setTimeout(() => {
      if (watcher) clearInterval(watcher);
      deliver(take());
    }, wait * 1000);
    watcher = setInterval(() => {
      const msgs = take();
      if (msgs) {
        clearTimeout(timer);
        clearInterval(watcher);
        deliver(msgs);
      }
    }, 250);
    req.on('close', () => {
      clearTimeout(timer);
      clearInterval(watcher);
    });
    return;
  }

  return send(res, 404, { ok: false, error: '接口不存在' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[api]', err.message);
    if (!res.headersSent) send(res, 400, { ok: false, error: err.message || '请求处理失败' });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`RemoteDesk cloud API listening on ${HOST}:${PORT}`);
});
