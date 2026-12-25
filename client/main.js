'use strict';

const { app, BrowserWindow, ipcMain, desktopCapturer, screen, session, Menu } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ResumableDownloader } = require('./downloader');
const { LanHub } = require('./lanhub');

const IS_SELFTEST = process.argv.includes('--selftest');
// 内置云端匹配服务：仅主进程持有，界面不可查看、不可修改
const CLOUD_BASE = Object.freeze({ value: 'https://softhub-rj.app.workbuddy.host' }).value;
const CLOUD_SHARECODE = Object.freeze({ value: 'EVBZ4EXBZK' }).value;
const CLOUD_ALLOWED_PATHS = /^\/api\/(health|pair\/(create|verify|confirm|status|quick|list|release)|signal)$/;
const CONFIG_ALLOWED_KEYS = new Set([
  'deviceName', 'permanentPairs', 'qualityMode', 'codec',
  'autoAcceptPermanent', 'autoReconnect', 'latencyThreshold', 'floatingIcon',
  'mode', 'smartRoute',
]);

const DEFAULT_CONFIG = {
  deviceId: 'dev_' + crypto.randomBytes(10).toString('hex'),
  deviceName: os.hostname() || 'Windows 设备',
  permanentPairs: [],
  qualityMode: 'auto',
  codec: 'auto',
  autoAcceptPermanent: true,
  autoReconnect: true,
  latencyThreshold: 600,
  floatingIcon: true,
  mode: 'permanent',
  smartRoute: true,
};

let config = { ...DEFAULT_CONFIG };
let win = null;
let agent = null;
let forceClose = false;
let selftestResultPath = null;
let frameBuf = Buffer.alloc(0);
let floatWin = null;
let floatNoticeTimer = null;
let floatState = { controlled: false, collapsed: false, showNotice: false };
let downloader = null;
let lanHub = null;
let lanHostActive = false;
const lanDecisions = new Map();

function physicalOf(d) {
  const sf = Number(d.scaleFactor) || 1;
  return {
    x: Math.round(d.bounds.x * sf),
    y: Math.round(d.bounds.y * sf),
    width: Math.round(d.size.width * sf),
    height: Math.round(d.size.height * sf),
    scaleFactor: sf,
  };
}

function finishLanDecision(linkId, decision) {
  const pending = lanDecisions.get(linkId);
  if (!pending) return false;
  clearTimeout(pending.timer);
  lanDecisions.delete(linkId);
  pending.resolve(decision && typeof decision === 'object' ? decision : { accept: false, reason: 'rejected' });
  return true;
}

function configFile() {
  return path.join(app.getPath('userData'), 'config.json');
}

function sanitizeConfig(c) {
  if (c.mode !== 'permanent' && c.mode !== 'temporary') c.mode = 'permanent';
  c.smartRoute = c.smartRoute !== false;
  c.autoReconnect = c.autoReconnect !== false;
  c.autoAcceptPermanent = c.autoAcceptPermanent !== false;
  c.floatingIcon = c.floatingIcon !== false;
  c.latencyThreshold = Math.min(8000, Math.max(60, Math.round(Number(c.latencyThreshold) || 600)));
  if (!Array.isArray(c.permanentPairs)) c.permanentPairs = [];
  return c;
}

function loadConfig() {
  try {
    const p = configFile();
    if (fs.existsSync(p)) {
      const saved = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
      const clean = { ...DEFAULT_CONFIG };
      for (const k of CONFIG_ALLOWED_KEYS) if (saved[k] !== undefined) clean[k] = saved[k];
      sanitizeConfig(clean);
      if (typeof saved.deviceId === 'string' && /^dev_[a-f0-9]{16,64}$/.test(saved.deviceId)) clean.deviceId = saved.deviceId;
      config = clean;
    } else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      saveConfig();
    }
  } catch (e) {
    console.error('[config] load failed', e.message);
    config = { ...DEFAULT_CONFIG };
  }
}

function publicConfig() {
  const out = {};
  for (const k of ['deviceId', ...CONFIG_ALLOWED_KEYS]) out[k] = config[k];
  return out;
}

function saveConfig() {
  try { fs.writeFileSync(configFile(), JSON.stringify(publicConfig(), null, 2), 'utf8'); }
  catch (e) { console.error('[config] save failed', e.message); }
}

// 主进程内置云端通道：渲染层只能传接口名与参数，拿不到服务地址与访问标识
const cloudReqControllers = new Map();
async function cloudCall({ method = 'GET', path = '', body, query, timeout = 30000, reqId = '' } = {}) {
  if (!CLOUD_ALLOWED_PATHS.test(path)) throw new Error('不允许的云端接口');
  const m = String(method).toUpperCase();
  if (m !== 'GET' && m !== 'POST') throw new Error('不允许的请求方式');
  const apiPath = path.startsWith('/api/rd/') ? path : path.replace(/^\/api\//, '/api/rd/');
  const u = new URL(CLOUD_BASE + apiPath);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && typeof v !== 'object') u.searchParams.set(k, String(v));
    }
  }
  // 访问标识最后写入，渲染层无法通过 query 覆盖
  u.searchParams.set('sharecode', CLOUD_SHARECODE);
  const ctl = new AbortController();
  const safeReqId = typeof reqId === 'string' ? reqId.slice(0, 64) : '';
  if (safeReqId) cloudReqControllers.set(safeReqId, ctl);
  const timer = setTimeout(() => ctl.abort(), Math.min(Math.max(Number(timeout) || 30000, 1000), 60000));
  try {
    const res = await fetch(u.toString(), {
      method: m,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
    });
    let json;
    try { json = await res.json(); } catch (_) {
      throw new Error(`云端返回异常 (HTTP ${res.status})`);
    }
    if (!res.ok || json.ok === false) throw new Error(json.error || `云端请求失败 (HTTP ${res.status})`);
    return json;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('云端连接超时，请检查网络');
    if (e instanceof TypeError) throw new Error('无法连接云端匹配服务，请检查网络');
    throw e;
  } finally {
    clearTimeout(timer);
    if (safeReqId) cloudReqControllers.delete(safeReqId);
  }
}

function emitLayout() {
  if (!win || win.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const bounds = win.getBounds();
  win.webContents.send('rd:layout', {
    winWidth: bounds.width,
    winHeight: bounds.height,
    screenWidth: wa.width,
    screenHeight: wa.height,
    maximized: win.isMaximized(),
    fullscreen: win.isFullScreen(),
  });
}

// 窗口几何跟随屏幕尺寸：按当前屏幕可用宽度按比例定位与收缩
function fitToScreen() {
  if (!win || win.isDestroyed() || win.isMaximized()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const b = win.getBounds();
  let w = Math.min(1300, Math.max(880, Math.round(wa.width * 0.78)));
  let h = Math.min(840, Math.max(600, Math.round(wa.height * 0.86)));
  w = Math.min(w, wa.width - 24);
  h = Math.min(h, wa.height - 24);
  const x = Math.max(wa.x + 8, Math.min(b.x, wa.x + wa.width - w - 8));
  const y = Math.max(wa.y + 8, Math.min(b.y, wa.y + wa.height - h - 8));
  win.setBounds({ x, y, width: w, height: h });
  emitLayout();
}

function startAgent() {
  if (agent && !agent.killed) {
    sendAgent({ type: 'ping' });
    return true;
  }
  const exePath = path.join(__dirname, 'rd_agent.exe');
  const script = path.join(__dirname, 'win32_agent.py');
  const py = process.env.PYTHON_PATH || 'python';
  const useNative = fs.existsSync(exePath);
  frameBuf = Buffer.alloc(0);
  try {
    // 优先使用内置原生代理 rd_agent.exe（零 Python / 零 Pillow / 零 VC++ 依赖）；
    // stdio[3] 专用于二进制 JPEG 帧传输，避免与 JSON 控制通道混流
    agent = useNative
      ? spawn(exePath, [], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true })
      : spawn(py, [script], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    console.error('[agent] spawn failed', e.message);
    if (win && !win.isDestroyed()) win.webContents.send('rd:agent:event', { type: 'error', message: 'agent: 启动捕获组件失败 ' + e.message });
    agent = null;
    return false;
  }
  const child = agent;
  child.on('error', (e) => {
    console.error('[agent] process error', e.message);
    if (agent === child) agent = null;
    if (win && !win.isDestroyed()) win.webContents.send('rd:agent:event', { type: 'error', message: 'agent: 捕获进程异常 ' + e.message });
  });
  child.stdout.setEncoding('utf8');
  let lineBuf = '';
  child.stdout.on('data', (chunk) => {
    lineBuf += chunk;
    const lines = lineBuf.split('\n');
    lineBuf = lines.pop() || ''; // 保留未收完整的半行，避免长 JSON（窗口列表）跨块截断
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type !== 'ack' && win && !win.isDestroyed()) win.webContents.send('rd:agent:event', msg);
      } catch (_) { /* ignore */ }
    }
  });
  agent.stderr.on('data', (d) => console.error('[agent stderr]', String(d).trim()));

  const fdpipe = agent.stdio[3];
  if (fdpipe) {
    fdpipe.on('data', (chunk) => {
      frameBuf = frameBuf.length ? Buffer.concat([frameBuf, chunk]) : chunk;
      // [uint32 LE length][JPEG bytes] 循环解包
      while (frameBuf.length >= 4) {
        const len = frameBuf.readUInt32LE(0);
        if (len <= 0 || len > 8 * 1024 * 1024) { frameBuf = Buffer.alloc(0); return; }
        if (frameBuf.length < 4 + len) break;
        const jpeg = frameBuf.subarray(4, 4 + len);
        if (win && !win.isDestroyed()) win.webContents.send('rd:frame', jpeg);
        if (lanHub) lanHub.sendFrame(jpeg);
        frameBuf = frameBuf.subarray(4 + len);
      }
    });
    fdpipe.on('error', () => {});
  }
  agent.on('exit', (code) => {
    const was = agent === child;
    if (was) { agent = null; frameBuf = Buffer.alloc(0); }
    if (was && win && !win.isDestroyed()) win.webContents.send('rd:agent:event', { type: 'agent_exit', code });
  });
  return true;
}

function sendAgent(cmd) {
  if (!agent || agent.killed || !agent.stdin.writable) return false;
  try { agent.stdin.write(JSON.stringify(cmd) + '\n'); return true; }
  catch (_) { return false; }
}

function stopAgent() {
  if (agent && !agent.killed) {
    try { sendAgent({ type: 'capture_stop' }); } catch (_) {}
    try { agent.stdin.end(); } catch (_) {}
    try { agent.kill(); } catch (_) {}
  }
  agent = null;
  frameBuf = Buffer.alloc(0);
}

function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const w = Math.min(1300, Math.max(880, Math.round(wa.width * 0.78)));
  const h = Math.min(840, Math.max(600, Math.round(wa.height * 0.86)));
  win = new BrowserWindow({
    width: w,
    height: h,
    x: wa.x + Math.round((wa.width - w) / 2),
    y: wa.y + Math.round((wa.height - h) / 2),
    minWidth: 760,
    minHeight: 520,
    frame: false,               // 完全自绘顶部栏，不使用系统标题栏
    titleBarStyle: 'hidden',
    backgroundColor: '#0e1320',
    icon: path.join(__dirname, 'icon.png'),
    show: false,
    resizable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.once('ready-to-show', () => { win.show(); emitLayout(); });
  // 兜底：若 ready-to-show 因异常未触发，4 秒后强制显示主窗口，避免进程在跑但无窗口
  setTimeout(() => {
    if (win && !win.isDestroyed() && !win.isVisible()) { win.show(); emitLayout(); }
  }, 4000);

  // 禁止渲染层打开外链或绕过内置云端通道
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
  if (!IS_SELFTEST) {
    win.webContents.on('devtools-opened', () => win.webContents.closeDevTools());
  }

  win.on('resize', emitLayout);
  win.on('maximize', emitLayout);
  win.on('unmaximize', emitLayout);
  win.on('move', emitLayout);

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), {
    query: IS_SELFTEST ? { selftest: '1' } : {},
  });

  win.on('close', (e) => {
    if (forceClose) return;
    e.preventDefault();
    if (win && !win.isDestroyed()) win.webContents.send('rd:closing');
    setTimeout(() => {
      forceClose = true;
      if (win && !win.isDestroyed()) win.close();
    }, 900);
  });
  win.on('closed', () => { win = null; });
}

function emitFloatState() {
  if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('rd:float:state', floatState);
}

function createFloatingWindow() {
  if (IS_SELFTEST) return;
  const wa = screen.getPrimaryDisplay().workArea;
  floatWin = new BrowserWindow({
    width: 68, height: 68,
    x: wa.x + wa.width - 80,
    y: wa.y + Math.round(wa.height * 0.34),
    minWidth: 12, minHeight: 12,
    frame: false, transparent: true, alwaysOnTop: true,
    skipTaskbar: true, resizable: false, movable: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  floatWin.setAlwaysOnTop(true, 'screen-saver');
  floatWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  floatWin.once('ready-to-show', () => {
    if (floatState.controlled && config.floatingIcon !== false) floatWin.showInactive();
    else floatWin.hide();
    emitFloatState();
  });
  floatWin.loadFile(path.join(__dirname, 'renderer', 'floating.html'));
  floatWin.on('closed', () => { floatWin = null; });
}

function floatSnapToEdge() {
  if (!floatWin || floatWin.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  const b = floatWin.getBounds();
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  const distLeft = cx - wa.x;
  const distRight = wa.x + wa.width - cx;
  const distTop = cy - wa.y;
  const distBottom = wa.y + wa.height - cy;
  const min = Math.min(distLeft, distRight, distTop, distBottom);
  if (min > 72) {
    floatState.collapsed = false;
    floatWin.setBounds({
      x: Math.max(wa.x + 4, Math.min(b.x, wa.x + wa.width - b.width - 4)),
      y: Math.max(wa.y + 4, Math.min(b.y, wa.y + wa.height - b.height - 4)),
      width: 68, height: 68,
    });
  } else {
    floatState.collapsed = true;
    const peek = 14;
    if (min === distLeft) floatWin.setBounds({ x: wa.x, y: b.y, width: peek, height: 68 });
    else if (min === distRight) floatWin.setBounds({ x: wa.x + wa.width - peek, y: b.y, width: peek, height: 68 });
    else if (min === distTop) floatWin.setBounds({ x: b.x, y: wa.y, width: 68, height: peek });
    else floatWin.setBounds({ x: b.x, y: wa.y + wa.height - peek, width: 68, height: peek });
  }
  emitFloatState();
}

// 单实例锁：重复双击只唤起已有主窗口，避免多开进程抢同一设备身份
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

// 允许 WebRTC 暴露局域网主机候选地址：同网段设备可直接 P2P 直连，不依赖公网 STUN/TURN 或 mDNS 解析
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else {
      createWindow();
    }
  });
  loadConfig();
  lanHub = new LanHub({
    getIdentity: () => ({ deviceId: config.deviceId, deviceName: config.deviceName }),
    getActive: () => lanHostActive,
    onIncoming: (info) => {
      if (!win || win.isDestroyed() || !win.webContents) return Promise.resolve({ accept: false, reason: 'busy' });
      return new Promise((resolve) => {
        const timer = setTimeout(() => { lanDecisions.delete(info.linkId); resolve({ accept: false, reason: 'timeout' }); }, 2500);
        lanDecisions.set(info.linkId, { resolve, timer });
        try {
          win.webContents.send('rd:lan:incoming', info);
        } catch (_) {
          clearTimeout(timer);
          lanDecisions.delete(info.linkId);
          resolve({ accept: false, reason: 'error' });
        }
      });
    },
    onMessage: (evt) => { if (win && !win.isDestroyed()) win.webContents.send('rd:lan:message', evt); },
    onFrame: (evt) => { if (win && !win.isDestroyed()) win.webContents.send('rd:lan:frame', evt); },
    onClosed: (evt) => { if (win && !win.isDestroyed()) win.webContents.send('rd:lan:closed', evt); },
  });
  lanHub.start().then((info) => {
    console.log('[lan] listening', JSON.stringify(info));
  }).catch((e) => console.error('[lan] start failed', e.code || e.message));
  downloader = new ResumableDownloader({
    cloudBase: CLOUD_BASE,
    shareCode: CLOUD_SHARECODE,
    userDataDir: app.getPath('userData'),
    onStatus: (status) => { if (win && !win.isDestroyed()) win.webContents.send('rd:download:status', status); },
  });
  const idx = process.argv.indexOf('--selftest-out');
  if (idx > -1 && process.argv[idx + 1]) selftestResultPath = process.argv[idx + 1];
  Menu.setApplicationMenu(null);

  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    if (permission === 'media' || permission === 'display-capture' || permission === 'desktop-capture') cb(true);
    else cb(false);
  });

  screen.on('display-metrics-changed', fitToScreen);
  screen.on('display-added', fitToScreen);
  screen.on('display-removed', fitToScreen);

  ipcMain.handle('rd:config:get', () => publicConfig());
  ipcMain.handle('rd:config:set', (_e, patch) => {
    const safe = {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (CONFIG_ALLOWED_KEYS.has(k)) safe[k] = v;
    }
    config = sanitizeConfig({ ...config, ...safe });
    saveConfig();
    return publicConfig();
  });
  ipcMain.handle('rd:cloud:call', (_e, req) => cloudCall(req));
  ipcMain.handle('rd:cloud:abort', (_e, reqId) => {
    const ctl = cloudReqControllers.get(String(reqId || ''));
    if (ctl) { try { ctl.abort(); } catch (_) {} cloudReqControllers.delete(String(reqId || '')); return true; }
    return false;
  });
  ipcMain.handle('rd:download:status', () => downloader?.status());
  ipcMain.handle('rd:download:start', () => downloader?.start());
  ipcMain.handle('rd:download:pause', () => downloader?.pause());
  ipcMain.handle('rd:download:resume', () => downloader?.resume());
  ipcMain.handle('rd:info', () => ({
    platform: process.platform,
    arch: process.arch,
    hostname: os.hostname(),
    version: app.getVersion(),
    userData: app.getPath('userData'),
    electron: process.versions.electron,
  }));
  ipcMain.handle('rd:display', () => {
    const d = screen.getPrimaryDisplay();
    return { width: d.size.width, height: d.size.height, scaleFactor: d.scaleFactor, workArea: d.workArea, physical: physicalOf(d), all: screen.getAllDisplays().map((x) => ({ id: x.id, size: x.size, bounds: x.bounds, scaleFactor: x.scaleFactor, physical: physicalOf(x) })) };
  });
  ipcMain.handle('rd:lan:discover', (_e, opts) => (lanHub ? lanHub.discover(opts || {}) : Promise.resolve([])));
  ipcMain.handle('rd:lan:connect', (_e, opts) => (lanHub ? lanHub.connect(opts || {}) : Promise.resolve({ ok: false, error: '局域网服务未启动' })));
  ipcMain.handle('rd:lan:send', (_e, linkId, obj) => (lanHub ? lanHub.send(String(linkId || ''), obj) : false));
  // 高频单向发送（鼠标移动等）走 send，避免每帧 invoke 往返
  ipcMain.on('rd:lan:post', (_e, linkId, obj) => { if (lanHub) lanHub.send(String(linkId || ''), obj); });
  ipcMain.handle('rd:lan:decide', (_e, linkId, decision) => finishLanDecision(String(linkId || ''), decision));
  ipcMain.handle('rd:lan:close', (_e, linkId) => {
    const id = String(linkId || '');
    finishLanDecision(id, { accept: false, reason: 'closed' });
    return lanHub ? lanHub.closeLink(id) : false;
  });
  ipcMain.handle('rd:lan:info', () => (lanHub ? lanHub.info() : null));
  ipcMain.handle('rd:lan:active', (_e, v) => { lanHostActive = Boolean(v); return true; });
  ipcMain.handle('rd:sources', async () => {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    return sources.map((s) => ({ id: s.id, name: s.name, display_id: s.display_id }));
  });
  ipcMain.handle('rd:agent:start', () => startAgent());
  ipcMain.handle('rd:agent:cmd', (_e, cmd) => {
    if (!startAgent()) return false;
    return sendAgent(cmd);
  });
  ipcMain.handle('rd:agent:stop', () => { stopAgent(); return true; });
  ipcMain.handle('rd:focus', () => { if (win) { win.show(); win.focus(); } });
  ipcMain.handle('rd:log', (_e, level, ...args) => {
    console[level === 'error' ? 'error' : 'log']('[renderer]', ...args);
  });

  // 自绘顶部栏窗口控制
  ipcMain.handle('rd:win:minimize', () => { win?.minimize(); return true; });
  ipcMain.handle('rd:win:toggleMaximize', () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize(); else win.maximize();
    return win.isMaximized();
  });
  ipcMain.handle('rd:win:close', () => { if (win && !win.isDestroyed()) win.close(); return true; });
  ipcMain.handle('rd:win:isMaximized', () => Boolean(win?.isMaximized()));
  ipcMain.handle('rd:win:fit', () => { fitToScreen(); return true; });
  ipcMain.handle('rd:displays', () => screen.getAllDisplays().map((d, i) => ({
    index: i,
    id: d.id,
    label: d.label || `显示器 ${i + 1}`,
    bounds: d.bounds,
    size: d.size,
    scaleFactor: d.scaleFactor,
    physical: physicalOf(d),
    primary: d.primary,
  })));
  ipcMain.handle('rd:floating:visible', (_e, v) => {
    config.floatingIcon = Boolean(v);
    if (v && floatState.controlled) {
      if (!floatWin || floatWin.isDestroyed()) createFloatingWindow();
      else if (!floatWin.isVisible()) floatWin.showInactive();
    } else if (floatWin && !floatWin.isDestroyed()) {
      floatWin.hide();
    }
    return true;
  });
  ipcMain.handle('rd:setControlled', (_e, v) => {
    floatState.controlled = Boolean(v);
    // 悬浮图标仅在「本机正在被远程控制」时显示，空闲/未远控一律隐藏
    if (floatState.controlled && config.floatingIcon !== false) {
      if (!floatWin || floatWin.isDestroyed()) createFloatingWindow();
      else if (!floatWin.isVisible()) floatWin.showInactive();
    } else if (floatWin && !floatWin.isDestroyed()) {
      floatWin.hide();
    }
    floatState.showNotice = false;
    clearTimeout(floatNoticeTimer);
    emitFloatState();
    return true;
  });

  ipcMain.handle('rd:float:dragStart', () => {
    floatState.showNotice = false;
    clearTimeout(floatNoticeTimer);
    emitFloatState();
    return true;
  });
  ipcMain.handle('rd:float:drag', (_e, dx, dy) => {
    if (!floatWin || floatWin.isDestroyed()) return false;
    const wa = screen.getPrimaryDisplay().workArea;
    const b = floatWin.getBounds();
    floatWin.setBounds({
      x: Math.max(wa.x, Math.min(b.x + Math.round(dx), wa.x + wa.width - b.width)),
      y: Math.max(wa.y, Math.min(b.y + Math.round(dy), wa.y + wa.height - b.height)),
      width: b.width, height: b.height,
    });
    return true;
  });
  ipcMain.handle('rd:float:dragEnd', () => { floatSnapToEdge(); return true; });
  ipcMain.handle('rd:float:expand', () => {
    if (!floatWin || floatWin.isDestroyed()) return false;
    const wa = screen.getPrimaryDisplay().workArea;
    const b = floatWin.getBounds();
    floatState.collapsed = false;
    floatWin.setBounds({
      x: Math.max(wa.x + 4, Math.min(b.x, wa.x + wa.width - 72)),
      y: Math.max(wa.y + 4, Math.min(b.y, wa.y + wa.height - 72)),
      width: 68, height: 68,
    });
    emitFloatState();
    return true;
  });
  ipcMain.handle('rd:float:click', () => {
    floatState.showNotice = false;
    clearTimeout(floatNoticeTimer);
    emitFloatState();
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    return true;
  });

  ipcMain.handle('rd:selftest:done', (_e, result) => {
    if (selftestResultPath) {
      try { fs.writeFileSync(selftestResultPath, JSON.stringify(result, null, 2), 'utf8'); } catch (_) {}
    }
    if (IS_SELFTEST) { forceClose = true; app.quit(); }
    return true;
  });
  ipcMain.on('rd:ready-to-close', () => { forceClose = true; app.quit(); });

  createWindow();
  // 不再在启动时创建桌面悬浮窗，避免桌面多出空闲图标或被裁断的提示气泡
  downloader?.resume();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', () => {
  stopAgent();
  for (const linkId of [...lanDecisions.keys()]) finishLanDecision(linkId, { accept: false, reason: 'closing' });
  if (lanHub) { try { lanHub.stop(); } catch (_) {} lanHub = null; }
});
