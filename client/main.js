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
const CLOUD_BASE = Object.freeze({ value: process.env.RD_CLOUD_BASE || 'https://softhub-rj.app.workbuddy.host' }).value;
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
// 顶层圆形悬浮图标 + 连接设备面板尺寸（DIP）
const FLOAT_ICON_SIZE = 68;
const FLOAT_PANEL_W = 304;
const FLOAT_PANEL_H = 160;
const FLOAT_GAP = 12;
const FLOAT_MARGIN = 10;
const FLOAT_DOCK_VISIBLE = Math.round(FLOAT_ICON_SIZE / 3); // 贴边时只露出图标 1/3 宽度
let floatState = {
  controlled: false,
  panelOpen: false,
  docked: '',
  side: 'left',
  devices: [],
  iconX: 0,
  iconY: 0,
  x: null,
  y: null,
};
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

function floatWorkArea(x, y) {
  const px = Number.isFinite(x) ? x : (Number.isFinite(floatState.x) ? floatState.x : 0);
  const py = Number.isFinite(y) ? y : (Number.isFinite(floatState.y) ? floatState.y : 0);
  const d = screen.getDisplayNearestPoint({ x: Math.round(px + FLOAT_ICON_SIZE / 2), y: Math.round(py + FLOAT_ICON_SIZE / 2) });
  return (d && d.workArea) || screen.getPrimaryDisplay().workArea;
}

function clampFloatPos(x, y, margin = FLOAT_MARGIN) {
  const wa = floatWorkArea(x, y);
  const m = Math.max(0, Math.min(margin, Math.floor((Math.min(wa.width, wa.height) - FLOAT_ICON_SIZE) / 2)));
  return {
    x: Math.round(Math.max(wa.x + m, Math.min(wa.x + wa.width - FLOAT_ICON_SIZE - m, x))),
    y: Math.round(Math.max(wa.y + m, Math.min(wa.y + wa.height - FLOAT_ICON_SIZE - m, y))),
  };
}

// 计算悬浮窗矩形：展开面板时保持圆形图标的屏幕位置不变，面板出现在空间较大的一侧
function floatLayout() {
  const ICON = FLOAT_ICON_SIZE;
  const x = Number.isFinite(floatState.x) ? floatState.x : 0;
  const y = Number.isFinite(floatState.y) ? floatState.y : 0;
  const wa = floatWorkArea(x, y);
  if (!floatState.panelOpen) {
    if (floatState.docked === 'right') {
      // 右侧贴边：窗口右移出屏幕，只露出窗口最左边 1/3 宽度
      return { x: wa.x + wa.width - FLOAT_DOCK_VISIBLE, y, width: ICON, height: ICON, iconX: 0, iconY: 0, side: 'left' };
    }
    if (floatState.docked === 'left') {
      // 左侧贴边：窗口左移出屏幕，只露出靠近屏幕内侧的 1/3 宽度
      return { x: wa.x - (ICON - FLOAT_DOCK_VISIBLE), y, width: ICON, height: ICON, iconX: 0, iconY: 0, side: 'left' };
    }
    return { x, y, width: ICON, height: ICON, iconX: 0, iconY: 0, side: 'left' };
  }
  const W = FLOAT_PANEL_W + FLOAT_GAP + ICON;
  const H = FLOAT_PANEL_H;
  const side = (x + ICON / 2) > (wa.x + wa.width / 2) ? 'left' : 'right';
  let winX = side === 'left' ? x + ICON - W : x;
  let winY = Math.round(y + ICON / 2 - H / 2);
  winX = Math.max(wa.x + FLOAT_MARGIN, Math.min(wa.x + wa.width - W - FLOAT_MARGIN, winX));
  winY = Math.max(wa.y + FLOAT_MARGIN, Math.min(wa.y + wa.height - H - FLOAT_MARGIN, winY));
  const iconX = Math.max(0, Math.min(W - ICON, x - winX));
  const iconY = Math.max(0, Math.min(H - ICON, y - winY));
  return { x: Math.round(winX), y: Math.round(winY), width: W, height: H, iconX: Math.round(iconX), iconY: Math.round(iconY), side };
}

function applyFloatBounds() {
  if (!floatWin || floatWin.isDestroyed()) return;
  if (!floatState.panelOpen && !floatState.docked) {
    const p = clampFloatPos(Number.isFinite(floatState.x) ? floatState.x : 0, Number.isFinite(floatState.y) ? floatState.y : 0);
    floatState.x = p.x;
    floatState.y = p.y;
  }
  const l = floatLayout();
  floatState.side = l.side;
  floatState.iconX = l.iconX;
  floatState.iconY = l.iconY;
  floatWin.setBounds({ x: l.x, y: l.y, width: l.width, height: l.height });
  emitFloatState();
}

function undockFloat() {
  if (!floatState.docked) return false;
  const wa = floatWorkArea();
  if (floatState.docked === 'right') floatState.x = wa.x + wa.width - FLOAT_ICON_SIZE - FLOAT_MARGIN;
  else if (floatState.docked === 'left') floatState.x = wa.x + FLOAT_MARGIN;
  floatState.docked = '';
  applyFloatBounds();
  return true;
}

function setFloatPanel(open) {
  if (!floatState.controlled || !floatWin || floatWin.isDestroyed()) return false;
  const next = Boolean(open);
  if (next && floatState.docked) floatState.docked = '';
  if (floatState.panelOpen === next) return true;
  floatState.panelOpen = next;
  applyFloatBounds();
  if (next) {
    // 展开后取得焦点，点击其他窗口（blur）时自动收起面板
    try { floatWin.show(); floatWin.focus(); } catch (_) {}
  }
  return true;
}

function createFloatingWindow() {
  if (IS_SELFTEST) return;
  if (!Number.isFinite(floatState.x) || !Number.isFinite(floatState.y)) {
    const wa = screen.getPrimaryDisplay().workArea;
    floatState.x = wa.x + wa.width - FLOAT_ICON_SIZE - 18;
    floatState.y = wa.y + Math.round((wa.height - FLOAT_ICON_SIZE) * 0.38);
  }
  const p = clampFloatPos(floatState.x, floatState.y);
  floatState.x = p.x;
  floatState.y = p.y;
  floatWin = new BrowserWindow({
    width: FLOAT_ICON_SIZE, height: FLOAT_ICON_SIZE,
    x: p.x, y: p.y,
    frame: false, transparent: true, alwaysOnTop: true,
    skipTaskbar: true, resizable: false, movable: false,
    hasShadow: false, show: false,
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
    try { floatWin.setContentProtection(Boolean(floatState.controlled)); } catch (_) {}
    applyFloatBounds();
    if (floatState.controlled && config.floatingIcon !== false) floatWin.showInactive();
    else floatWin.hide();
  });
  floatWin.on('blur', () => { if (floatState.panelOpen) setFloatPanel(false); });
  floatWin.on('closed', () => { floatWin = null; });
  floatWin.loadFile(path.join(__dirname, 'renderer', 'floating.html'));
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

  let preferredCaptureDisplayId = '';
  ipcMain.handle('rd:capture:preferDisplay', (_e, displayId) => {
    preferredCaptureDisplayId = String(displayId || '');
    return true;
  });
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const chosen = sources.find((s) => preferredCaptureDisplayId && String(s.display_id) === preferredCaptureDisplayId)
        || sources.find((s) => String(s.display_id) === String(screen.getPrimaryDisplay().id))
        || sources[0];
      callback(chosen ? { video: chosen, audio: false } : null);
    } catch (_) { callback(null); }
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
  ipcMain.handle('rd:capture:protect', (_e, on) => {
    const v = Boolean(on);
    try { if (win && !win.isDestroyed()) win.setContentProtection(v); } catch (_) {}
    try { if (floatWin && !floatWin.isDestroyed()) floatWin.setContentProtection(v); } catch (_) {}
    return true;
  });
  ipcMain.on('rd:lan:sendFrame', (_e, bytes) => {
    if (!lanHub || !bytes) return;
    try {
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength);
      lanHub.sendFrame(buf);
    } catch (_) {}
  });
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
    if (floatState.controlled && config.floatingIcon) {
      if (!floatWin || floatWin.isDestroyed()) createFloatingWindow();
      else {
        if (!floatWin.isVisible()) floatWin.showInactive();
        applyFloatBounds();
      }
    } else if (floatWin && !floatWin.isDestroyed()) {
      floatState.panelOpen = false;
      floatState.docked = '';
      floatWin.hide();
      applyFloatBounds();
    }
    return true;
  });
  ipcMain.handle('rd:setControlled', (_e, v, info) => {
    const controlled = Boolean(v);
    floatState.controlled = controlled;
    if (controlled) {
      const name = info && typeof info.deviceName === 'string' ? info.deviceName.trim().slice(0, 64) : '';
      const peerId = info && typeof info.peerDeviceId === 'string' ? info.peerDeviceId.slice(0, 80) : '';
      if (name || peerId) floatState.devices = [{ name: name || '未知设备', peerDeviceId: peerId }];
      else if (!floatState.devices.length) floatState.devices = [{ name: '未知设备', peerDeviceId: '' }];
    } else {
      floatState.devices = [];
      floatState.panelOpen = false;
      floatState.docked = '';
    }
    // 悬浮图标仅在「本机正在被远程控制」时显示，空闲/未远控一律隐藏
    if (controlled && config.floatingIcon !== false) {
      if (!floatWin || floatWin.isDestroyed()) createFloatingWindow();
      else {
        if (!floatWin.isVisible()) floatWin.showInactive();
        applyFloatBounds();
      }
    } else if (floatWin && !floatWin.isDestroyed()) {
      floatWin.hide();
      applyFloatBounds();
    }
    try { if (win && !win.isDestroyed()) win.setContentProtection(controlled); } catch (_) {}
    try { if (floatWin && !floatWin.isDestroyed()) floatWin.setContentProtection(controlled); } catch (_) {}
    return true;
  });

  ipcMain.handle('rd:float:dragStart', () => {
    if (floatState.panelOpen) setFloatPanel(false);
    if (floatState.docked && floatWin && !floatWin.isDestroyed()) {
      // 从贴边隐藏状态开始拖动：先恢复完整图标并贴齐屏幕边缘，避免窗口跳离鼠标捕获范围
      const wa = floatWorkArea();
      const side = floatState.docked;
      floatState.docked = '';
      floatState.x = side === 'right' ? wa.x + wa.width - FLOAT_ICON_SIZE : wa.x;
      floatState.y = Math.max(wa.y, Math.min(wa.y + wa.height - FLOAT_ICON_SIZE, Number(floatState.y) || wa.y));
      floatState.iconX = 0;
      floatState.iconY = 0;
      floatWin.setBounds({ x: floatState.x, y: floatState.y, width: FLOAT_ICON_SIZE, height: FLOAT_ICON_SIZE });
      emitFloatState();
    }
    return true;
  });
  ipcMain.handle('rd:float:drag', (_e, dx, dy) => {
    if (!floatWin || floatWin.isDestroyed() || floatState.panelOpen) return false;
    const p = clampFloatPos((Number(floatState.x) || 0) + Number(dx || 0), (Number(floatState.y) || 0) + Number(dy || 0), 0);
    floatState.x = p.x;
    floatState.y = p.y;
    floatWin.setBounds({ x: p.x, y: p.y, width: FLOAT_ICON_SIZE, height: FLOAT_ICON_SIZE });
    return true;
  });
  ipcMain.handle('rd:float:dragEnd', () => {
    if (!floatWin || floatWin.isDestroyed() || floatState.panelOpen) return true;
    const wa = floatWorkArea();
    const ICON = FLOAT_ICON_SIZE;
    const SNAP = Math.round(ICON * 0.55);
    const x = Number(floatState.x) || 0;
    if (x <= wa.x + SNAP) {
      floatState.docked = 'left';
      floatState.x = wa.x + FLOAT_MARGIN;
    } else if (x + ICON >= wa.x + wa.width - SNAP) {
      floatState.docked = 'right';
      floatState.x = wa.x + wa.width - ICON - FLOAT_MARGIN;
    } else {
      floatState.docked = '';
      const p = clampFloatPos(x, Number(floatState.y) || 0, FLOAT_MARGIN);
      floatState.x = p.x;
      floatState.y = p.y;
    }
    applyFloatBounds();
    return true;
  });
  ipcMain.handle('rd:float:click', () => {
    if (!floatState.controlled) return false;
    // 贴边隐藏时点击：取消贴边隐藏并恢复完整圆形图标
    if (floatState.docked) return undockFloat() || true;
    return setFloatPanel(!floatState.panelOpen);
  });
  ipcMain.handle('rd:float:panel', (_e, open) => setFloatPanel(Boolean(open)));
  ipcMain.handle('rd:float:disconnect', () => {
    if (!floatState.controlled) return false;
    if (win && !win.isDestroyed()) win.webContents.send('rd:float:disconnect', { devices: floatState.devices });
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
  if (floatWin && !floatWin.isDestroyed()) { try { floatWin.destroy(); } catch (_) {} }
  floatWin = null;
});
