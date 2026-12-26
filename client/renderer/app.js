'use strict';

const $ = (id) => document.getElementById(id);
const SELFTEST = new URLSearchParams(location.search).get('selftest') === '1';
const HIGH_MODES = ['hd', 'ultra', 'original'];
const LONG_CODE_RE = /^[a-f0-9]{64,256}$/i;

const S = {
  config: null,
  info: null,
  cloud: null,
  role: 'host',
  mode: 'permanent',
  pending: null,
  session: null,
  rtc: null,
  quality: null,
  localStream: null,
  ttlTimer: null,
  pollTimer: null,
  listenerTimer: null,
  lastMoveAt: 0,
  closing: false,
  displays: [],
  activeDisplay: null,
  transportInfo: null,
  transportConnected: false,
  hdCapable: null,       // null=未评估 / false=条件不足 / true=满足高清条件
  capState: null,
  capCount: 0,
  lastAgentRestartAt: 0,
  lanStarting: false,
  hostConfig: null,
};

function setStatus(text, cls = '') {
  $('statusText').textContent = text;
  $('statusPill').className = 'status-pill ' + cls;
}
function toast(msg, cls = '') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast ' + cls;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3600);
}
function setFlow(containerId, step, state = 'active') {
  const box = $(containerId);
  if (!box) return;
  const steps = [...box.querySelectorAll('.step')];
  steps.forEach((el, i) => {
    const n = i + 1;
    el.className = 'step' + (n < step ? ' done' : n === step ? ' ' + state : '');
  });
}
function updateMetrics(r) {
  $('mBitrate').textContent = r.bitrateKbps ? `码率 ${r.bitrateKbps >= 1000 ? (r.bitrateKbps / 1000).toFixed(1) + ' Mbps' : r.bitrateKbps + ' kbps'}` : '码率 --';
  $('mFps').textContent = r.fps ? `帧率 ${r.fps} fps` : '帧率 --';
  $('mRtt').textContent = r.rttMs ? `延迟 ${r.rttMs} ms` : '延迟 --';
  $('mLoss').textContent = r.lossPct !== undefined ? `丢包 ${r.lossPct}%` : '丢包 --';
  $('mRes').textContent = r.width ? `分辨率 ${r.width}×${r.height}` : '分辨率 --';
  $('mTier').textContent = r.tier && r.tier !== '--' ? `档位 ${r.tier}` : '档位 --';
  $('mRtt').className = 'metric' + (r.rttMs > 220 ? ' warn' : r.rttMs && r.rttMs < 100 ? ' good' : '');
  $('mLoss').className = 'metric' + (r.lossPct > 4 ? ' warn' : r.lossPct !== undefined && r.lossPct < 1 ? ' good' : '');
}
function resetMetrics() {
  ['mBitrate', 'mFps', 'mRtt', 'mLoss', 'mRes', 'mTier', 'mPath'].forEach((id) => {
    const el = $(id);
    const label = id === 'mTier' ? '档位' : id === 'mPath' ? '线路' : el.textContent.split(' ')[0];
    el.textContent = label + ' --';
    el.className = 'metric';
  });
}

// 原生采集/注入使用物理像素（Per-Monitor-v2），Electron 的 bounds/size 是 DIP，需按 scaleFactor 换算
function displayPhysical(d) {
  if (!d) return null;
  if (d.physical) return d.physical;
  const sf = Number(d.scaleFactor) || 1;
  const b = d.bounds || { x: 0, y: 0, width: d.size?.width || 0, height: d.size?.height || 0 };
  return {
    x: Math.round(b.x * sf),
    y: Math.round(b.y * sf),
    width: Math.round(b.width * sf),
    height: Math.round(b.height * sf),
    scaleFactor: sf,
  };
}

function sendHostConfig() {
  if (!S.session || S.session.role !== 'host' || !S.rtc) return;
  S.rtc.sendControl({
    type: 'hostConfig',
    autoReconnect: S.config.autoReconnect !== false,
    latencyThreshold: Number(S.config.latencyThreshold) || 600,
    smartRoute: S.config.smartRoute !== false,
    autoAcceptPermanent: S.config.autoAcceptPermanent !== false,
  });
}

function sendHostQualityState() {
  if (!S.session || S.session.role !== 'host' || !S.rtc) return;
  const notice = S.qualityNotice || '';
  S.qualityNotice = '';
  S.rtc.sendControl({
    type: 'qualityState',
    mode: S.quality?.mode || S.config.qualityMode || 'auto',
    effectiveMode: S.quality?.effectiveMode ? S.quality.effectiveMode() : 'smooth',
    tier: S.quality?.report?.tier || '--',
    hdCapable: S.hdCapable === true,
    fps: S.quality?.report?.fps || 0,
    rttMs: S.quality?.report?.rttMs || 0,
    lossPct: S.quality?.report?.lossPct || 0,
    kbps: S.quality?.report?.bitrateKbps || 0,
    notice,
  });
}

function updateQualityGateUi() {
  const sel = $('qualitySelect');
  if (!sel) return;
  const allowHigh = S.hdCapable === true;
  for (const opt of sel.options) {
    if (!HIGH_MODES.includes(opt.value)) continue;
    if (!opt.dataset.baseLabel) opt.dataset.baseLabel = opt.textContent.replace(/（条件不足）$/, '');
    opt.disabled = !allowHigh;
    opt.textContent = allowHigh ? opt.dataset.baseLabel : opt.dataset.baseLabel + '（条件不足）';
  }
  const hint = $('qualityGateHint');
  if (hint) {
    hint.textContent = allowHigh
      ? '当前网络与设备条件满足高清要求，可开启高清 / 超清 / 原画'
      : (S.session
        ? '当前条件不足（延迟、丢包或分辨率未达标），高清及以上档位不可开启，自动模式将使用流畅档'
        : '连接后将自动评估网络与设备条件，满足后才可开启高清及以上档位');
  }
  if (sel.value !== (S.config.qualityMode || 'auto') && !S.session) sel.value = S.config.qualityMode || 'auto';
}

// 被控端判定高清条件：源分辨率 ≥ 1280×720、线路已连接、链路 RTT ≤ 180ms、丢包 ≤ 4%
// 注：静态桌面编码器会跳帧，编码输出 fps 低不代表网络不满足高清条件
function evaluateHostCapability(r) {
  const ph = displayPhysical(S.activeDisplay || S.displays[0]);
  const srcOk = !ph || (ph.width >= 1280 && ph.height >= 720);
  const linkRtt = Number(S.rtc?.links?.get(S.rtc?.activeId)?.rttMs) || 0;
  const rtt = Number(r.rttMs) || Number(S.transportInfo?.rttMs) || linkRtt || 0;
  const loss = Number(r.lossPct) || 0;
  const ok = Boolean(srcOk && S.transportConnected && rtt > 0 && rtt <= 180 && loss <= 4);
  if (S.capState !== ok) { S.capState = ok; S.capCount = 1; } else { S.capCount++; }
  if (S.capCount >= 2 && S.hdCapable !== ok) applyHostCapability(ok);
}

function applyHostCapability(ok) {
  const prev = S.hdCapable;
  S.hdCapable = Boolean(ok);
  if (S.quality) S.quality.setCapability(S.hdCapable);
  if (!ok) {
    if (S.quality && HIGH_MODES.includes(S.quality.mode)) {
      S.quality.setMode('auto');
      S.config.qualityMode = 'auto';
      rd.configSet({ qualityMode: 'auto' }).catch(() => {});
      S.qualityNotice = '当前网络或设备条件不足，已回退到自动（流畅）模式';
      toast(S.qualityNotice, 'error');
    } else if (prev === true) {
      S.qualityNotice = '当前条件不足，已自动降至流畅模式';
      toast(S.qualityNotice);
    }
  } else if (prev === false) {
    toast('当前条件满足高清要求，已解锁高清及以上档位', 'ok');
  }
  if ($('qualitySelect')) $('qualitySelect').value = S.quality?.mode || S.config.qualityMode || 'auto';
  updateQualityGateUi();
  sendHostQualityState();
}

function applyHostQualityState(st) {
  if (!st || S.session?.role !== 'controller') return;
  const prev = S.hdCapable;
  S.hdCapable = st.hdCapable === true;
  if (S.quality) {
    S.quality.setCapability(S.hdCapable);
    if (st.mode && QUALITY_PRESETS[st.mode] && S.quality.mode !== st.mode) {
      if (!HIGH_MODES.includes(st.mode) || S.hdCapable) {
        S.quality.mode = st.mode;
        S.quality._resetToPreset?.();
      }
    }
  }
  if (st.mode && QUALITY_PRESETS[st.mode]) S.config.qualityMode = st.mode;
  if ($('qualitySelect')) $('qualitySelect').value = S.config.qualityMode || 'auto';
  if (st.tier && st.tier !== '--') $('mTier').textContent = `档位 ${st.tier}`;
  updateQualityGateUi();
  if (st.notice) toast(st.notice, 'error');
  else if (!prev && S.hdCapable) toast('当前条件满足高清要求，已解锁高清及以上档位', 'ok');
}

function renderTransport(info) {
  S.transportInfo = info || null;
  const label = info && info.label && info.label !== '--' ? info.label : '';
  const rtt = info && info.rttMs ? info.rttMs : 0;
  $('mPath').textContent = label ? `线路 ${label}${rtt ? ' · ' + rtt + ' ms' : ''}` : '线路 --';
  $('mPath').className = 'metric' + (label ? ' good' : '');
  if (rtt > 0 && S.session) {
    $('mRtt').textContent = `延迟 ${rtt} ms`;
    $('mRtt').className = 'metric' + (rtt > 220 ? ' warn' : rtt < 100 ? ' good' : '');
  }
  renderLinkList(info);
  if (S.session && S.transportConnected && label) setStatus(`已连接 · ${label}`, 'connected');
}

function renderLinkList(info) {
  const box = $('linkList');
  if (!box) return;
  const links = info && Array.isArray(info.links) ? info.links : [];
  box.innerHTML = '';
  if (!links.length) {
    const d = document.createElement('div');
    d.className = 'hint';
    d.textContent = '会话建立后显示各线路实时延迟';
    box.appendChild(d);
    return;
  }
  const sorted = links.slice().sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const ra = a.rttMs > 0 ? a.rttMs : 1e9;
    const rb = b.rttMs > 0 ? b.rttMs : 1e9;
    return ra - rb;
  });
  for (const l of sorted) {
    const ready = l.state === 'ready' && (l.mediaReady || l.kind === 'lan-tcp' || S.session?.role === 'host');
    const row = document.createElement('div');
    row.className = 'link-item' + (l.active ? ' active' : '') + (ready ? ' ready' : '');
    const name = document.createElement('div');
    name.className = 'link-name';
    const dot = document.createElement('span');
    dot.className = 'link-dot';
    const txt = document.createElement('span');
    txt.textContent = (l.active ? '当前 · ' : '') + (l.label || l.kind);
    name.append(dot, txt);
    const rtt = document.createElement('span');
    rtt.className = 'link-rtt';
    rtt.textContent = l.rttMs > 0 ? `${l.rttMs} ms`
      : ready ? '测速中…'
      : l.state === 'connecting' ? '连接中…'
      : l.state === 'failed' ? '失败' : '不可用';
    row.append(name, rtt);
    box.appendChild(row);
  }
}

function randomLongCode() {
  const bytes = new Uint8Array(64);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fmtTime(ts) {
  if (!ts) return '最近';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderPairs() {
  for (const role of ['host', 'controller']) {
    const list = $(role === 'host' ? 'hostPairs' : 'ctrlPairs');
    const count = $(role === 'host' ? 'hostPairCount' : 'ctrlPairCount');
    const items = (S.config.permanentPairs || []).filter((p) => p.role === role);
    count.textContent = items.length;
    list.innerHTML = '';
    if (!items.length) {
      const div = document.createElement('div');
      div.className = 'empty-tip';
      div.textContent = '暂无永久配对，生成或输入邀请码后可选择永久匹配';
      list.appendChild(div);
      continue;
    }
    for (const p of items) {
      const row = document.createElement('div');
      row.className = 'pair-item';
      const meta = document.createElement('div');
      meta.className = 'pair-meta';
      const name = document.createElement('div');
      name.className = 'pair-name';
      name.textContent = p.peerDeviceName || '远程设备';
      const sub = document.createElement('div');
      sub.className = 'pair-sub';
      sub.textContent = (role === 'host' ? '主控端' : '被控端') + ' · ' + fmtTime(p.createdAt);
      meta.append(name, sub);
      const btns = document.createElement('div');
      btns.className = 'pair-btns';
      const go = document.createElement('button');
      go.className = 'mini-btn';
      go.textContent = '一键连接';
      go.onclick = () => quickConnect(p);
      const del = document.createElement('button');
      del.className = 'mini-btn del';
      del.textContent = '移除';
      del.onclick = () => removePair(p);
      btns.append(go, del);
      row.append(meta, btns);
      list.appendChild(row);
    }
  }
}

async function removePair(p) {
  S.config.permanentPairs = (S.config.permanentPairs || []).filter((x) => x.pairId !== p.pairId);
  await rd.configSet({ permanentPairs: S.config.permanentPairs });
  renderPairs();
  toast('已移除本机永久配对记录');
}

function savePermanentPair(session) {
  const list = S.config.permanentPairs || [];
  const exists = list.find((x) => x.pairId === session.pairId && x.role === session.role);
  if (!exists) {
    list.push({
      pairId: session.pairId,
      peerDeviceId: session.peerDeviceId,
      peerDeviceName: session.peerDeviceName || '远程设备',
      longCode: session.longCode,
      role: session.role,
      mode: 'permanent',
      createdAt: Date.now(),
    });
    S.config.permanentPairs = list;
    rd.configSet({ permanentPairs: list }).then(() => renderPairs());
  } else {
    exists.peerDeviceName = session.peerDeviceName || exists.peerDeviceName;
    rd.configSet({ permanentPairs: list }).then(() => renderPairs());
  }
}

function stopPending() {
  if (S.pending) {
    clearInterval(S.ttlTimer);
    clearInterval(S.pollTimer);
    S.pending = null;
  }
  $('codeCard').hidden = true;
}

async function generateCode() {
  if (S.session) { toast('请先断开当前会话', 'error'); return; }
  stopPending();
  const btn = $('btnCreateCode');
  btn.disabled = true;
  try {
    const longCode = randomLongCode();
    const res = await S.cloud.createPair({
      deviceId: S.config.deviceId,
      deviceName: S.config.deviceName,
      longCode,
      mode: S.mode,
    });
    S.pending = {
      longCode,
      code: res.code,
      expiresAt: res.expiresAt,
      mode: S.mode,
      step2Seen: false,
    };
    $('codeDisplay').textContent = res.code;
    $('codeCard').hidden = false;
    setStatus('等待对方校验邀请码', 'busy');
    setFlow('flowStepsHost', 2, 'active');
    setFlow('flowStepsHost', 1, 'done');
    updateTtl();
    S.ttlTimer = setInterval(updateTtl, 1000);
    S.pollTimer = setInterval(pollPendingStatus, 1800);
    toast('邀请码已生成，发给对方输入即可');
  } catch (e) {
    toast(e.message, 'error');
    setStatus('生成邀请码失败', 'error');
  } finally {
    btn.disabled = false;
  }
}

function updateTtl() {
  if (!S.pending) return;
  const left = Math.max(0, Math.ceil((S.pending.expiresAt - Date.now()) / 1000));
  $('codeTtl').textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  if (left <= 0) {
    stopPending();
    setStatus('邀请码已过期');
    setFlow('flowStepsHost', 4, 'fail');
    toast('邀请码已过期，请重新生成', 'error');
  }
}

async function pollPendingStatus() {
  if (!S.pending || S.session || S.closing) return;
  try {
    const res = await S.cloud.status({ longCode: S.pending.longCode, deviceId: S.config.deviceId });
    if (!S.pending || S.session) return;
    if (res.status === 'verifying' && !S.pending.step2Seen) {
      S.pending.step2Seen = true;
      setFlow('flowStepsHost', 3, 'active');
      setStatus('对方已校验，云端核对长码中', 'busy');
    } else if (res.status === 'matched') {
      const conf = await S.cloud.confirm({
        deviceId: S.config.deviceId,
        longCode: S.pending.longCode,
        deviceName: S.config.deviceName,
      });
      const mode = S.pending.mode;
      const longCode = S.pending.longCode;
      stopPending();
      setFlow('flowStepsHost', 4, 'done');
      await beginSession({
        pairId: conf.pairId,
        longCode,
        peerDeviceId: conf.peerDeviceId,
        peerDeviceName: conf.peerDeviceName,
        mode,
        role: 'host',
      });
    }
  } catch (e) {
    if (/不存在|过期/.test(e.message)) {
      stopPending();
      setStatus('邀请码已失效', 'error');
      toast(e.message, 'error');
    }
  }
}

async function verifyAndConnect() {
  if (S.session) { toast('请先断开当前会话', 'error'); return; }
  const code = $('codeInput').value.trim().toUpperCase();
  if (!/^[2-9A-HJ-NP-Z0-9]{4}$/.test(code)) {
    toast('请输入 4 位数字+字母邀请码', 'error');
    return;
  }
  const btn = $('btnVerifyCode');
  btn.disabled = true;
  try {
    setFlow('flowStepsCtrl', 1, 'active');
    setStatus('向云端校验短码', 'busy');
    const v = await S.cloud.verifyCode({ code, deviceId: S.config.deviceId, deviceName: S.config.deviceName });
    setFlow('flowStepsCtrl', 1, 'done');
    setFlow('flowStepsCtrl', 2, 'active');
    setStatus('正在核对云端下发长码', 'busy');
    if (!/^[a-f0-9]{64,256}$/i.test(v.longCode || '')) {
      throw new Error('云端下发的长码格式不正确');
    }
    toast('短码校验通过，已收到云端长码，正在完成配对');
    const conf = await S.cloud.confirm({
      deviceId: S.config.deviceId,
      longCode: v.longCode,
      deviceName: S.config.deviceName,
    });
    setFlow('flowStepsCtrl', 2, 'done');
    setFlow('flowStepsCtrl', 3, 'done');
    setFlow('flowStepsCtrl', 4, 'active');
    $('codeInput').value = '';
    await beginSession({
      pairId: conf.pairId,
      longCode: v.longCode,
      peerDeviceId: conf.peerDeviceId || v.hostDeviceId,
      peerDeviceName: conf.peerDeviceName || v.hostDeviceName,
      mode: conf.mode || v.mode,
      role: 'controller',
    });
  } catch (e) {
    setFlow('flowStepsCtrl', 1, 'fail');
    setStatus(e.message, 'error');
    toast(e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

async function findLanHostForPair(pair) {
  try {
    const hosts = await rd.lanDiscover({ timeoutMs: 700 });
    const mine = (hosts || [])
      .filter((h) => h && h.deviceId === pair.peerDeviceId && Number(h.port) > 0 && h.host)
      .sort((a, b) => (a.rttMs || 9999) - (b.rttMs || 9999));
    return mine[0] || null;
  } catch (_) { return null; }
}

async function quickConnect(pair) {
  if (S.session) { toast('请先断开当前会话', 'error'); return; }
  try {
    setStatus('校验永久配对中', 'busy');
    let res = null;
    try {
      res = await S.cloud.quick({
        deviceId: S.config.deviceId,
        peerDeviceId: pair.peerDeviceId,
        longCode: pair.longCode,
      });
    } catch (cloudErr) {
      // 云端不可用/校验失败时，主控端尝试同一局域网内直连（双方都保存了永久配对）
      if (pair.role !== 'controller') throw cloudErr;
      const lan = await findLanHostForPair(pair);
      if (!lan) throw cloudErr;
      toast('云端暂不可用，正在尝试局域网直连');
      await beginSession({
        pairId: pair.pairId,
        longCode: pair.longCode,
        peerDeviceId: pair.peerDeviceId,
        peerDeviceName: lan.deviceName || pair.peerDeviceName,
        mode: 'permanent',
        role: pair.role,
      }, { bootstrap: { lanTarget: { host: lan.host, port: lan.port, rttMs: lan.rttMs } } });
      return;
    }
    await beginSession({
      pairId: res.pairId,
      longCode: pair.longCode,
      peerDeviceId: res.peerDeviceId || pair.peerDeviceId,
      peerDeviceName: res.peerDeviceName || pair.peerDeviceName,
      mode: 'permanent',
      role: pair.role,
    });
  } catch (e) {
    setStatus('一键连接失败', 'error');
    toast(e.message, 'error');
  }
}

// 采集主路：Windows Graphics Capture（getDisplayMedia）原生流直送 WebRTC；
// 回退路：GDI 代理 JPEG 帧 → Canvas → MediaStream。被控期间主窗口与悬浮球已设置内容保护不参与采集。
const CAP = { canvas: null, ctx: null, stream: null, pending: null, decoding: false, frames: 0, lastAt: 0, wgcStream: null, wgcVideo: null, lanTapTimer: null, lanCanvas: null, lanCtx: null, jpegBusy: false, restarting: false };
let CAP_STREAM_FPS = 30;

function stopLanTap() {
  if (CAP.lanTapTimer) { clearInterval(CAP.lanTapTimer); CAP.lanTapTimer = null; }
  CAP.jpegBusy = false;
}

function resetCaptureCanvas() {
  stopLanTap();
  if (CAP.stream) CAP.stream.getTracks().forEach((t) => t.stop());
  CAP.canvas = null;
  CAP.ctx = null;
  CAP.stream = null;
  CAP.wgcStream = null;
  CAP.wgcVideo = null;
  CAP.pending = null;
  CAP.frames = 0;
}

// WGC 模式下若局域网 lan-tcp 线路已就绪，按需抽帧编码 JPEG 供该线路发送，保证多线路切换可用
function startLanTap() {
  stopLanTap();
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d', { alpha: false });
  CAP.lanCanvas = c;
  CAP.lanCtx = ctx;
  CAP.lanTapTimer = setInterval(async () => {
    if (!CAP.wgcStream || !CAP.wgcVideo || CAP.jpegBusy) return;
    const v = CAP.wgcVideo;
    const links = S.rtc?.links;
    if (!links || typeof links.values !== 'function') return;
    let hasTcp = false;
    for (const l of links.values()) {
      if (l.kind === 'lan-tcp' && l.state === 'ready') { hasTcp = true; break; }
    }
    if (!hasTcp) return;
    const vw = v.videoWidth || 0;
    const vh = v.videoHeight || 0;
    if (!vw || !vh) return;
    const eff = S.quality ? S.quality.effectiveMode() : 'smooth';
    const preset = QUALITY_PRESETS[eff] || QUALITY_PRESETS.smooth;
    const maxW = preset.maxWidth > 0 ? preset.maxWidth : vw;
    const outW = Math.min(vw, maxW);
    const outH = Math.max(1, Math.round(vh * outW / vw));
    CAP.jpegBusy = true;
    try {
      if (c.width !== outW || c.height !== outH) { c.width = outW; c.height = outH; }
      ctx.drawImage(v, 0, 0, outW, outH);
      const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', (preset.quality || 85) / 100));
      if (blob) rd.lanSendFrame(new Uint8Array(await blob.arrayBuffer()));
    } catch (_) {} finally { CAP.jpegBusy = false; }
  }, 100);
}

async function pumpFrames() {
  if (CAP.decoding || !CAP.pending || !CAP.ctx) return;
  CAP.decoding = true;
  try {
    const bytes = CAP.pending;
    CAP.pending = null;
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    if (CAP.canvas.width !== bmp.width || CAP.canvas.height !== bmp.height) {
      CAP.canvas.width = bmp.width;
      CAP.canvas.height = bmp.height;
    }
    CAP.ctx.drawImage(bmp, 0, 0);
    S.lastFrameWidth = bmp.width;
    S.lastFrameHeight = bmp.height;
    bmp.close();
    CAP.frames++;
    CAP.lastAt = Date.now();
  } catch (e) { console.warn('[capture] frame decode failed', e.message); }
  finally {
    CAP.decoding = false;
    if (CAP.pending) pumpFrames();
  }
}

async function startCapture(display) {
  resetCaptureCanvas();
  // 输入注入代理始终常驻；WGC 模式下不调用 capture_start 以免 GDI 抢占采集
  await rd.agentStart();
  const d = display || S.activeDisplay;
  S.activeDisplay = d || null;
  const effMode = S.quality ? S.quality.effectiveMode() : 'smooth';
  const preset = QUALITY_PRESETS[effMode] || QUALITY_PRESETS.smooth;

  try {
    if (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function') {
      if (d && d.id !== undefined && rd.preferCaptureDisplay) await rd.preferCaptureDisplay(String(d.id)).catch(() => {});
      const wgc = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: preset.fps || 30, max: 30 }, cursor: 'always' },
        audio: false,
      });
      const track = wgc.getVideoTracks()[0];
      if (!track) throw new Error('WGC 未返回视频轨');
      try { track.contentHint = 'detail'; } catch (_) {}
      const settings = track.getSettings ? track.getSettings() : {};
      if (settings.width && settings.height) { S.lastFrameWidth = settings.width; S.lastFrameHeight = settings.height; }
      const v = document.createElement('video');
      v.muted = true;
      v.autoplay = true;
      v.playsInline = true;
      v.srcObject = wgc;
      await v.play().catch(() => {});
      CAP.wgcStream = wgc;
      CAP.wgcVideo = v;
      CAP.stream = wgc;
      track.addEventListener('ended', () => {
        if (CAP.wgcStream === wgc && S.session?.role === 'host') restartCaptureSource('wgc-ended').catch(() => {});
      });
      startLanTap();
      CAP.frames = 0;
      CAP.lastAt = Date.now();
      $('localPip').hidden = true;
      return {
        stream: wgc,
        kind: 'wgc',
        stop: async () => {
          if (CAP.wgcStream === wgc) {
            stopLanTap();
            CAP.wgcStream = null;
            CAP.wgcVideo = null;
          }
          try { wgc.getTracks().forEach((t) => t.stop()); } catch (_) {}
        },
      };
    }
  } catch (e) {
    console.warn('[capture] WGC 不可用，回退 GDI 采集:', e && e.message);
  }

  CAP.wgcStream = null;
  CAP.wgcVideo = null;
  const phys = displayPhysical(d);
  const bbox = phys ? [phys.x, phys.y, phys.width, phys.height] : undefined;
  const started = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsub(); reject(new Error('屏幕捕获启动超时')); }, 6000);
    const unsub = rd.onAgentEvent((m) => {
      if (m.type === 'capture_started') { clearTimeout(timer); unsub(); resolve(m); }
      else if (m.type === 'error' && /capture|agent|pillow|捕获|屏幕/i.test(m.message || '')) { clearTimeout(timer); unsub(); reject(new Error(m.message)); }
    });
  });
  const maxW = preset.maxWidth > 0 ? Math.min(preset.maxWidth, phys ? phys.width : preset.maxWidth) : 0;
  const ok = await rd.agentCmd({
    type: 'capture_start', fps: preset.fps || 24, quality: preset.quality || 85,
    maxWidth: maxW,
    ...(bbox ? { bbox } : {}),
  });
  if (!ok) throw new Error('无法启动 Win32 捕获代理');
  await started;

  CAP_STREAM_FPS = preset.fps || 24;
  CAP.canvas = document.createElement('canvas');
  CAP.canvas.width = maxW || 1920;
  CAP.canvas.height = Math.round(CAP.canvas.width * 9 / 16);
  CAP.ctx = CAP.canvas.getContext('2d');
  CAP.stream = CAP.canvas.captureStream(CAP_STREAM_FPS);
  $('localPip').hidden = true;
  return {
    stream: CAP.stream,
    kind: 'gdi',
    stop: async () => {
      await rd.agentCmd({ type: 'capture_stop' }).catch(() => {});
      resetCaptureCanvas();
      $('localVideo').srcObject = null;
    },
  };
}

async function restartCaptureSource(reason) {
  if (CAP.restarting || !S.session || S.session.role !== 'host') return;
  CAP.restarting = true;
  try {
    const d = S.activeDisplay || S.displays[0];
    const next = await startCapture(d);
    if (!S.session || S.session.role !== 'host') { await next.stop().catch(() => {}); return; }
    const old = S.localStream;
    S.localStream = next;
    if (old && old.stop) await old.stop().catch(() => {});
    const track = next.stream.getVideoTracks()[0];
    if (track) await S.rtc?.replaceLocalTrack(track);
  } catch (e) {
    console.warn('[capture] 重启采集失败 (' + reason + '):', e.message || e);
  } finally {
    CAP.restarting = false;
  }
}

// 控制指令分发：被控端执行控制请求；主控端接收被控端下发的画质/配置状态
async function handleHostControl(ctrl) {
  if (!ctrl || !ctrl.type || !S.session) return;
  if (S.session.role === 'controller') {
    if (ctrl.type === 'hostConfig') {
      S.hostConfig = {
        autoReconnect: ctrl.autoReconnect !== false,
        latencyThreshold: Number(ctrl.latencyThreshold) || 600,
        smartRoute: ctrl.smartRoute !== false,
        autoAcceptPermanent: ctrl.autoAcceptPermanent !== false,
      };
    } else if (ctrl.type === 'qualityState') {
      applyHostQualityState(ctrl);
    } else if (ctrl.type === 'qualityAck') {
      if (ctrl.rejected) {
        toast(ctrl.reason ? `无法切换画质：${ctrl.reason}` : '当前条件不足，无法切换画质', 'error');
        if ($('qualitySelect')) $('qualitySelect').value = S.quality?.mode || S.config.qualityMode || 'auto';
        return;
      }
      applyHostQualityState({ mode: ctrl.mode, effectiveMode: ctrl.effectiveMode, tier: ctrl.tier, hdCapable: ctrl.hdCapable });
    }
    return;
  }
  if (ctrl.type === 'ping') {
    S.rtc?.sendControl({ type: 'pong', id: ctrl.id, clientTime: ctrl.clientTime, hostTime: Date.now() });
  } else if (ctrl.type === 'quality') {
    const mode = String(ctrl.mode || 'auto');
    if (!QUALITY_PRESETS[mode]) return;
    if (HIGH_MODES.includes(mode) && S.quality?.hdCapable !== true) {
      S.rtc?.sendControl({
        type: 'qualityAck', mode: S.quality?.mode || 'auto', rejected: true, reason: '当前网络或设备条件不足',
        tier: S.quality?.report?.tier || '--', hdCapable: false, effectiveMode: S.quality?.effectiveMode?.() || 'smooth',
      });
      return;
    }
    S.config.qualityMode = mode;
    await rd.configSet({ qualityMode: mode });
    const ok = S.quality ? S.quality.setMode(mode) : true;
    if (S.quality && !ok) {
      S.rtc?.sendControl({
        type: 'qualityAck', mode: S.quality.mode, rejected: true, reason: '当前网络或设备条件不足',
        tier: S.quality.report?.tier || '--', hdCapable: S.quality.hdCapable === true, effectiveMode: S.quality.effectiveMode(),
      });
      return;
    }
    if ($('qualitySelect')) $('qualitySelect').value = mode;
    sendHostQualityState();
    S.rtc?.sendControl({ type: 'qualityAck', mode, tier: S.quality?.report?.tier || mode, effectiveMode: S.quality?.effectiveMode?.() || mode, hdCapable: S.hdCapable === true });
  } else if (ctrl.type === 'getDisplays') {
    S.displays = await rd.displays();
    S.rtc?.sendControl({ type: 'displays', data: S.displays, active: S.activeDisplay?.index ?? 0 });
  } else if (ctrl.type === 'setDisplay') {
    const idx = Number(ctrl.index);
    const d = S.displays.find((x) => x.index === idx);
    if (d) {
      S.activeDisplay = d;
      if (CAP.wgcStream) {
        await restartCaptureSource('setDisplay');
      } else {
        const ph = displayPhysical(d);
        await rd.agentCmd({ type: 'capture_config', bbox: [ph.x, ph.y, ph.width, ph.height] });
      }
      S.rtc?.sendControl({ type: 'displayAck', index: idx });
    }
  } else if (ctrl.type === 'getWindows') {
    await rd.agentStart();
    rd.agentCmd({ type: 'window_list' });
  } else if (ctrl.type === 'activateWindow') {
    rd.agentCmd({ type: 'window_activate', hwnd: ctrl.hwnd });
  } else if (ctrl.type === 'showDesktop') {
    rd.agentCmd({ type: 'show_desktop' });
  } else if (ctrl.type === 'privacy') {
    rd.agentCmd({ type: ctrl.on ? 'privacy_on' : 'privacy_off' });
    S.rtc?.sendControl({ type: 'privacyState', on: Boolean(ctrl.on) });
  } else if (ctrl.type === 'reconnect') {
    S.rtc?.reconnect(true).catch(() => {});
  }
}

async function beginSession(session, opts = {}) {
  if (S.session) await endSession(false);
  stopPermanentListener();
  stopPending();
  const bootstrap = opts.bootstrap || null;
  // 旧版本可能保存了高清档偏好：新规则下未验证条件前统一回到自动（流畅）模式
  if (HIGH_MODES.includes(S.config.qualityMode)) {
    S.config.qualityMode = 'auto';
    rd.configSet({ qualityMode: 'auto' }).catch(() => {});
  }
  S.session = session;
  S.transportInfo = null;
  S.transportConnected = false;
  S.hdCapable = null;
  S.capState = null;
  S.capCount = 0;
  S.hostConfig = null;
  S.qualityNotice = '';

  S.quality = new AdaptiveQuality({
    mode: S.config.qualityMode || 'auto',
    codec: S.config.codec || 'auto',
    role: session.role,
    onReport: (r) => {
      if (S.session !== session) return;
      updateMetrics(r);
      if (session.role === 'host') {
        if (r.width && r.height) { S.lastFrameWidth = r.width; S.lastFrameHeight = r.height; }
        evaluateHostCapability(r);
        sendHostQualityState();
      } else if (S.rtc) {
        S.rtc.sendFeedback(r);
      }
    },
    onApply: (info) => {
      if (S.session !== session || session.role !== 'host') return;
      // WGC 由编码器编码参数直接控制；GDI 回退路同步调整 JPEG 采集参数
      if (!CAP.wgcStream) {
        const ph = displayPhysical(S.activeDisplay || S.displays[0]);
        const maxWidth = info.maxWidth > 0 ? Math.min(info.maxWidth, ph ? ph.width : info.maxWidth) : (info.maxWidth === 0 ? 0 : undefined);
        rd.agentCmd({ type: 'capture_config', fps: info.fps, quality: info.quality || 90, ...(maxWidth !== undefined ? { maxWidth } : {}) }).catch(() => {});
      }
      // 预热备用 WebRTC 链路同步编码参数，确保无感切换瞬间分辨率与清晰度不回退
      if (S.rtc && S.rtc.links) {
        let srcW = 0;
        try { srcW = S.localStream?.stream?.getVideoTracks?.()[0]?.getSettings?.().width || 0; } catch (_) {}
        const targetW = info.maxWidth > 0 ? info.maxWidth : 0;
        const effScale = Number(Math.max(info.scale || 1, (targetW > 0 && srcW > targetW) ? srcW / targetW : 1).toFixed(3));
        for (const l of S.rtc.links.values()) {
          if (!l.pc || l.pc === S.quality.pc) continue;
          const sender = l.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
          if (!sender) continue;
          try {
            const p = sender.getParameters();
            p.degradationPreference = 'maintain-resolution';
            if (p.encodings && p.encodings.length) {
              p.encodings[0].maxBitrate = Math.round(info.maxBitrate);
              p.encodings[0].maxFramerate = info.fps;
              p.encodings[0].scaleResolutionDownBy = effScale;
            }
            sender.setParameters(p).catch(() => {});
          } catch (_) {}
        }
      }
      if (S.rtc) {
        S.rtc.post('quality', {
          ...info,
          tier: S.quality?.report?.tier || '--',
          mode: S.quality?.mode || 'auto',
          effectiveMode: eff,
          hdCapable: S.hdCapable === true,
        }).catch(() => {});
      }
    },
  });

  $('placeholderTitle').textContent = session.role === 'host' ? '正在共享本机桌面' : '正在建立最优直连';
  $('placeholderDesc').textContent = session.role === 'host'
    ? '已匹配成功，等待主控端接入；本机鼠标键盘将受对方控制'
    : '正在并行建立云端与局域网线路，自动选择最低延迟线路并预热画面';
  $('btnDisconnect').hidden = false;
  $('btnFullscreen').hidden = session.role !== 'controller';
  $('stageTitle').textContent = `${session.peerDeviceName || '远程设备'} · ${session.role === 'host' ? '共享中' : '远程控制'}`;
  setStatus('建立最优直连中', 'busy');
  resetMetrics();
  updateQualityGateUi();
  if ($('qualitySelect')) $('qualitySelect').value = S.config.qualityMode || 'auto';

  try {
    if (session.role === 'host') {
      S.displays = await rd.displays().catch(() => []);
      S.localStream = await startCapture(S.activeDisplay || S.displays[0]);
      await rd.agentStart();
      await rd.setControlled(true, {
        deviceName: session.peerDeviceName || '',
        peerDeviceId: session.peerDeviceId || '',
      });
      await rd.lanActive(true).catch(() => {});
    } else {
      $('localPip').hidden = true;
    }
    $('localPip').hidden = true;
    const mgr = new TransportManager({
      role: session.role,
      session,
      config: S.config,
      cloud: S.cloud,
      quality: S.quality,
      getLocalStream: () => S.localStream?.stream || null,
      onState: (st, extra) => {
        if (S.session !== session) return;
        if (st === 'connected') {
          clearTimeout(S.connectTimer); S.connectTimer = null;
          S.transportConnected = true;
          const label = S.transportInfo?.label || '--';
          setStatus(label !== '--' ? `已连接 · ${label}` : '已连接', 'connected');
          if (session.role === 'host') {
            $('placeholder').hidden = false;
            $('placeholderTitle').textContent = `正在向「${session.peerDeviceName || '对方'}」共享本机桌面`;
            $('placeholderDesc').textContent = '本软件窗口与悬浮图标不会出现在对方画面中。可正常操作电脑或最小化本窗口，点右上角“断开”结束共享。';
            sendHostConfig();
            sendHostQualityState();
          } else {
            $('placeholder').hidden = true;
          }
        } else if (st === 'switched') {
          S.transportConnected = true;
          const label = (extra && extra.label) || S.transportInfo?.label || '备用线路';
          if (extra && extra.reason === 'failover') {
            toast(`当前线路中断，已自动切换到备用线路：${label}`, 'ok');
          } else {
            toast(`已自动切换到更低延迟线路：${label}${extra && extra.rttMs ? ' · ' + extra.rttMs + ' ms' : ''}`, 'ok');
          }
          setStatus(`已连接 · ${label}`, 'connected');
          if (session.role !== 'host') $('placeholder').hidden = true;
        } else if (st === 'recovering') {
          S.transportConnected = false;
          setStatus('线路中断，正在自动重连', 'busy');
          toast('线路中断，正在自动重连…', 'error');
        } else if (st === 'failed') {
          S.transportConnected = false;
          setStatus('连接失败（可能受对称型 NAT 限制）', 'error');
          toast('直连失败：双方网络可能为对称型 NAT 或防火墙拦截，请切换网络后重试', 'error');
        } else if (st === 'remote-bye') {
          toast('对方已断开连接');
          endSession(false);
        }
      },
      onTrack: (stream) => {
        if (S.session !== session || !stream) return;
        const rv = $('remoteVideo');
        if (rv.srcObject !== stream) rv.srcObject = stream;
        try { rv.play().catch(() => {}); } catch (_) {}
        if (session.role !== 'host') $('placeholder').hidden = true;
      },
      onData: (cmd, linkId) => {
        if (S.session !== session || session.role !== 'host' || !cmd || !cmd.type) return;
        if (cmd.type === 'mouse_move') {
          const ph = displayPhysical(S.activeDisplay || S.displays[0]);
          if (!ph) return;
          const fx = Math.max(0, Math.min(1, (Number(cmd.x) || 0) / Math.max(S.lastFrameWidth || ph.width, 1)));
          const fy = Math.max(0, Math.min(1, (Number(cmd.y) || 0) / Math.max(S.lastFrameHeight || ph.height, 1)));
          rd.agentCmd({
            type: 'mouse_move_screen',
            x: Math.round(ph.x + fx * ph.width),
            y: Math.round(ph.y + fy * ph.height),
          });
        } else {
          rd.agentCmd(cmd);
        }
      },
      onControl: (ctrl) => {
        if (S.session === session) handleHostControl(ctrl);
      },
      onFeedback: (fb) => {
        if (S.session === session) S.quality?.setPeerFeedback(fb);
      },
      onDirective: (d) => {
        if (S.session !== session || !d) return;
        if (session.role === 'controller' && (d.mode || d.effectiveMode || d.hdCapable !== undefined)) {
          applyHostQualityState(d);
        } else if (d.tier) {
          $('mTier').textContent = `档位 ${d.tier}`;
        }
      },
      onTransport: (info) => {
        if (S.session === session) renderTransport(info);
      },
      onMetrics: (r) => {
        if (S.session === session) updateMetrics(r);
      },
    });
    S.rtc = mgr;
    await mgr.start(bootstrap);
    if (S.session !== session) return;
    if (session.mode === 'permanent') savePermanentPair(session);
    setFlow('flowStepsHost', 4, 'done');
    setFlow('flowStepsCtrl', 4, 'done');
    // 25 秒握手看门狗：超时未建立可用线路则释放会话并重启常驻监听，避免卡死拒绝后续请求
    clearTimeout(S.connectTimer);
    S.connectTimer = setTimeout(() => {
      if (S.session === session && !S.transportConnected) {
        toast('连接超时未建立可用线路，已自动释放会话，可重新点击', 'error');
        endSession(false);
      }
    }, 25000);
    if (S.transportConnected) { clearTimeout(S.connectTimer); S.connectTimer = null; }
  } catch (e) {
    console.error('[beginSession]', e);
    if (S.session === session) {
      setStatus('会话启动失败', 'error');
      toast('会话启动失败：' + e.message, 'error');
      await endSession(false).catch(() => {});
      if (bootstrap?.lanIncoming?.linkId) rd.lanClose(bootstrap.lanIncoming.linkId).catch(() => {});
    }
  }
}

async function endSession(release = true) {
  const session = S.session;
  clearTimeout(S.connectTimer); S.connectTimer = null;
  if (!session) { startPermanentListener(); return; }
  S.session = null;
  S.transportInfo = null;
  S.transportConnected = false;
  S.hostConfig = null;
  S.hdCapable = null;
  S.capState = null;
  S.capCount = 0;
  S.qualityNotice = '';
  S.lanStarting = false;
  if (session.role === 'host') {
    try { rd.agentCmd({ type: 'privacy_off' }); } catch (_) {}
    try { rd.setControlled(false); } catch (_) {}
    try { rd.lanActive(false); } catch (_) {}
  }
  S.activeDisplay = null;
  const rtc = S.rtc; S.rtc = null;
  if (rtc) { try { await rtc.stop(); } catch (_) {} }
  const q = S.quality; S.quality = null;
  if (q) { try { q.detach(); } catch (_) {} }
  const ls = S.localStream; S.localStream = null;
  if (ls) { try { await ls.stop(); } catch (_) {} }
  $('remoteVideo').srcObject = null;
  $('localVideo').srcObject = null;
  $('localPip').hidden = true;
  $('placeholder').hidden = false;
  $('btnDisconnect').hidden = true;
  $('btnFullscreen').hidden = true;
  $('placeholderTitle').textContent = '等待建立远程会话';
  $('placeholderDesc').textContent = '被控端生成邀请码，主控端输入后即可直连并操作 Windows 桌面';
  $('stageTitle').textContent = '远程桌面';
  setStatus('就绪');
  resetMetrics();
  renderLinkList(null);
  if ($('qualitySelect')) $('qualitySelect').value = S.config.qualityMode || 'auto';
  updateQualityGateUi();
  setFlow('flowStepsHost', 1);
  setFlow('flowStepsCtrl', 1);

  if (release && session.pairId && session.longCode) {
    try {
      const r = await S.cloud.release({ pairId: session.pairId, longCode: session.longCode });
      toast(r.deleted ? '已断开，临时配对设备记录已从云端删除' : '已断开，永久配对已保留，可随时一键连接', 'ok');
    } catch (e) {
      toast('已断开（云端记录清理失败：' + e.message + '）');
    }
  }
  renderPairs();
  startPermanentListener();
}

function setupInputForwarding() {
  const vp = $('viewport');
  const video = $('remoteVideo');
  const send = (cmd, unreliable = false) => {
    if (S.session?.role === 'controller' && S.rtc) S.rtc.sendInput(cmd, unreliable);
  };
  // 画面按 contain 比例缩放并居中，鼠标坐标必须先映射到视频内容区域，黑边区域不发送事件
  const contentRect = () => {
    const rect = video.getBoundingClientRect();
    const vw = video.videoWidth || 0;
    const vh = video.videoHeight || 0;
    if (!vw || !vh || !rect.width || !rect.height) return null;
    const scale = Math.min(rect.width / vw, rect.height / vh);
    const w = vw * scale;
    const h = vh * scale;
    return { left: rect.left + (rect.width - w) / 2, top: rect.top + (rect.height - h) / 2, width: w, height: h, vw, vh };
  };
  const pointOf = (e) => {
    const c = contentRect();
    if (!c) return null;
    const dx = e.clientX - c.left;
    const dy = e.clientY - c.top;
    if (dx < -1 || dy < -1 || dx > c.width + 1 || dy > c.height + 1) return null;
    const rx = Math.max(0, Math.min(1, dx / c.width));
    const ry = Math.max(0, Math.min(1, dy / c.height));
    return { x: Math.round(rx * c.vw), y: Math.round(ry * c.vh) };
  };
  const sendMove = (e) => {
    if (S.session?.role !== 'controller') return;
    const now = performance.now();
    if (now - S.lastMoveAt < 18) return;
    const p = pointOf(e);
    if (!p) return;
    S.lastMoveAt = now;
    send({ type: 'mouse_move', ...p }, true);
  };
  const mouseBtn = (b) => ['left', 'middle', 'right'][b] || 'left';
  let downSent = false;
  vp.addEventListener('mousemove', sendMove);
  vp.addEventListener('mousedown', (e) => {
    if (S.session?.role !== 'controller') return;
    e.preventDefault();
    const p = pointOf(e);
    if (!p) return;
    downSent = true;
    send({ type: 'mouse_move', ...p });
    send({ type: 'mouse_down', button: mouseBtn(e.button) });
  });
  window.addEventListener('mouseup', (e) => {
    if (S.session?.role !== 'controller') return;
    if (!downSent) return;
    downSent = false;
    send({ type: 'mouse_up', button: mouseBtn(e.button) });
  });
  vp.addEventListener('wheel', (e) => {
    if (S.session?.role !== 'controller') return;
    e.preventDefault();
    if (!pointOf(e)) return;
    send({ type: 'wheel', delta: e.deltaY });
  }, { passive: false });
  vp.addEventListener('contextmenu', (e) => e.preventDefault());

  const blocked = new Set(['Tab', ' ', 'Space', 'Backspace', 'Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'PageUp', 'PageDown', 'Home', 'End', 'Delete', 'Insert']);
  const keyName = (e) => {
    const k = e.key;
    if (k === ' ') return 'Space';
    if (k === 'Control') return 'Control';
    if (k === 'Meta') return 'Meta';
    return k;
  };
  const heldKeys = new Set();
  window.addEventListener('keydown', (e) => {
    if (S.session?.role !== 'controller') return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
    if (blocked.has(e.key) || e.ctrlKey || e.altKey || e.metaKey) e.preventDefault();
    const k = keyName(e);
    heldKeys.add(k);
    send({ type: 'key_down', key: k });
  });
  window.addEventListener('keyup', (e) => {
    if (S.session?.role !== 'controller') return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
    const k = keyName(e);
    heldKeys.delete(k);
    send({ type: 'key_up', key: k });
  });
  // 窗口失焦时释放仍按下的按键与鼠标，避免远端出现“粘键/一直拖拽”
  window.addEventListener('blur', () => {
    if (S.session?.role !== 'controller') { heldKeys.clear(); downSent = false; return; }
    if (downSent) { downSent = false; send({ type: 'mouse_up', button: 'left' }); }
    for (const k of heldKeys) send({ type: 'key_up', key: k });
    heldKeys.clear();
  });
}

function stopPermanentListener() {
  S.listenerGen = (S.listenerGen || 0) + 1;
  if (S.listenerAbort) { try { S.listenerAbort.abort(); } catch (_) {} S.listenerAbort = null; }
}

function startPermanentListener() {
  stopPermanentListener();
  const myGen = S.listenerGen;
  const abort = new AbortController();
  S.listenerAbort = abort;
  (async () => {
    while (myGen === S.listenerGen && !abort.signal.aborted && !S.session && !S.closing) {
      const pairs = (S.config.permanentPairs || []).filter((p) => p && p.role === 'host' && p.pairId && p.longCode);
      if (!pairs.length) { await new Promise((r) => setTimeout(r, 4000)); continue; }
      // 并行监听全部永久配对邮箱（最长 8 秒返回）；仅在真正命中请求时才中止其余长轮询
      const roundAbort = new AbortController();
      const onMainAbort = () => roundAbort.abort();
      abort.signal.addEventListener('abort', onMainAbort, { once: true });
      let hit = null;
      await Promise.all(pairs.map(async (p) => {
        try {
          const res = await S.cloud.getSignal({ pairId: p.pairId, longCode: p.longCode, deviceId: S.config.deviceId, wait: 8 }, roundAbort.signal);
          if (hit || roundAbort.signal.aborted || myGen !== S.listenerGen || S.session) return;
          const reqMsg = (res.messages || []).find((m) => (m.type === 'hello' || m.type === 'offer' || m.type === 'c2:hello' || m.type === 'c2:offer') && m.from && m.from !== S.config.deviceId);
          if (reqMsg) hit = p;
        } catch (_) { /* 被取消或网络抖动，下一轮继续 */ }
      }));
      abort.signal.removeEventListener('abort', onMainAbort);
      if (hit && myGen === S.listenerGen && !S.session && !S.closing) {
        try { roundAbort.abort(); } catch (_) {}
        if (S.config.autoAcceptPermanent === false) {
          // 已关闭自动接受：不打断监听逻辑，只做节流提示
          if (Date.now() - (S._lastPermanentNoticeAt || 0) > 20000) {
            S._lastPermanentNoticeAt = Date.now();
            toast(`永久配对设备「${hit.peerDeviceName || '设备'}」正在请求连接，但已关闭自动接受`, 'ok');
          }
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        try { await rd.focus(); } catch (_) {}
        toast(`永久配对设备「${hit.peerDeviceName || '设备'}」请求一键连接`, 'ok');
        await quickConnect(hit);
        if (myGen !== S.listenerGen || S.session) break;
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      if (!abort.signal.aborted && myGen === S.listenerGen) await new Promise((r) => setTimeout(r, 400));
    }
  })().catch(() => {});
}

function rejectLan(info, reason) {
  try { if (info && info.linkId) rd.lanClose(info.linkId); } catch (_) {}
}

// 局域网直连握手：主控端发起 TCP/WebRTC 局域网线路时，被控端校验身份后自动接受
async function handleLanIncoming(info) {
  if (!info || !info.linkId) return;
  const h = info.hello || {};
  if (S.closing || S.session?.role === 'controller') { rejectLan(info, 'busy'); return; }
  if (!h.pairId || !h.deviceId || !h.longCode || !LONG_CODE_RE.test(String(h.longCode))) { rejectLan(info, 'forbidden'); return; }
  if (S.lanStarting) {
    // 正在启动被控会话：等待其完成后再处理后续线路请求
    const t0 = Date.now();
    while (S.lanStarting && Date.now() - t0 < 2500 && !S.closing) await new Promise((r) => setTimeout(r, 100));
  }
  if (S.session && S.session.role === 'host') {
    const sess = S.session;
    const matchSession = h.pairId === sess.pairId && h.longCode === sess.longCode && h.deviceId === sess.peerDeviceId;
    if (!matchSession) { rejectLan(info, 'forbidden'); return; }
    // TransportManager 尚未创建（被控端正在启动采集）：提前接受握手，等管理器就绪后再挂接线路
    if (!S.rtc) {
      try { await rd.lanDecide(info.linkId, { accept: true }); } catch (_) {}
    }
    const t0 = Date.now();
    while (!S.rtc && S.session === sess && Date.now() - t0 < 4000 && !S.closing) await new Promise((r) => setTimeout(r, 80));
    if (S.rtc && S.session === sess && S.rtc.matchIncoming(info)) {
      await S.rtc.adoptIncomingLan(info);
    } else {
      rejectLan(info, 'forbidden');
    }
    return;
  }
  if (S.session) { rejectLan(info, 'busy'); return; }
  if (S.config.autoAcceptPermanent === false) { rejectLan(info, 'disabled'); return; }
  const pair = (S.config.permanentPairs || []).find((p) => p && p.role === 'host' && p.pairId === h.pairId && p.longCode === h.longCode && p.peerDeviceId === h.deviceId);
  if (!pair) { rejectLan(info, 'forbidden'); return; }
  S.lanStarting = true;
  try {
    const dec = await rd.lanDecide(info.linkId, { accept: true }).catch(() => false);
    if (dec === false) { S.lanStarting = false; return; }
    if (S.session || S.closing) { S.lanStarting = false; rejectLan(info, 'busy'); return; }
    try { await rd.focus(); } catch (_) {}
    toast(`永久配对设备「${h.deviceName || pair.peerDeviceName || '设备'}」正在通过局域网直连本机`, 'ok');
    const p = beginSession({
      pairId: pair.pairId,
      longCode: pair.longCode,
      peerDeviceId: h.deviceId,
      peerDeviceName: h.deviceName || pair.peerDeviceName || '远程设备',
      mode: pair.mode || 'permanent',
      role: 'host',
    }, { bootstrap: { lanIncoming: info } });
    S.lanStarting = false;
    await p;
  } catch (e) {
    S.lanStarting = false;
    rejectLan(info, 'error');
    throw e;
  }
}

// 采集代理异常退出：自动重启采集并替换各线路上的视频轨，避免远端画面永久卡死
async function onAgentExit(code) {
  if (!S.session || S.session.role !== 'host' || S.closing) return;
  const now = Date.now();
  if (now - (S.lastAgentRestartAt || 0) < 10000) return;
  S.lastAgentRestartAt = now;
  console.warn('[agent] exited', code, 'restarting agent');
  if (CAP.wgcStream) {
    try {
      await rd.agentStart();
      await rd.setControlled(true, { deviceName: S.session.peerDeviceName || '', peerDeviceId: S.session.peerDeviceId || '' });
    } catch (e) { toast('控制代理恢复失败：' + (e.message || e), 'error'); }
    return;
  }
  toast('屏幕采集组件异常退出，正在恢复画面…', 'error');
  try {
    const d = S.activeDisplay || S.displays[0];
    S.localStream = await startCapture(d);
    if (!S.session || S.session.role !== 'host') return;
    const track = S.localStream.stream.getVideoTracks()[0];
    if (track) S.rtc?.replaceLocalTrack(track);
    await rd.agentStart();
    await rd.setControlled(true, {
      deviceName: S.session.peerDeviceName || '',
      peerDeviceId: S.session.peerDeviceId || '',
    });
  } catch (e) {
    toast('画面恢复失败：' + (e.message || e), 'error');
  }
}

const ICON_MAX = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="5" width="14" height="14" rx="2"></rect></svg>';
const ICON_RESTORE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="3" width="12" height="12" rx="2"></rect><path d="M16 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3"></path></svg>';

// 自绘顶栏跟随屏幕 / 窗口宽度调整布局密度与控件位置
function applyLayout(l) {
  const w = l.winWidth || window.innerWidth;
  const sw = l.screenWidth || window.screen.width;
  const density = w >= 1180 && sw >= 1400 ? 'wide' : w >= 940 ? 'normal' : w >= 820 ? 'compact' : 'tiny';
  document.documentElement.dataset.density = density;
  $('winMax').innerHTML = l.maximized ? ICON_RESTORE : ICON_MAX;
  $('winMax').title = l.maximized ? '还原' : '最大化';
}

function setSwitch(id, on) {
  const el = $(id);
  el.classList.toggle('on', Boolean(on));
  el.setAttribute('aria-checked', String(Boolean(on)));
}

function syncModeSegment(mode, persist = false) {
  const m = mode === 'temporary' ? 'temporary' : 'permanent';
  S.mode = m;
  document.querySelectorAll('#modeSegment .seg-btn, #modeSegmentSetting .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  if ($('modeHint')) {
    $('modeHint').textContent = m === 'permanent'
      ? '永久匹配：一次配对后保存在本机，后续一键直连'
      : '临时匹配：断开后云端与本机都会删除该设备记录';
  }
  if (persist) {
    S.config.mode = m;
    rd.configSet({ mode: m }).catch(() => {});
  }
}

function renderPcDisplays(list) {
  const box = $('pcDisplayList');
  box.innerHTML = '';
  if (!list || list.length <= 1) {
    const d = document.createElement('div');
    d.className = 'hint';
    d.textContent = '暂无可切换的显示屏';
    box.appendChild(d);
    return;
  }
  list.forEach((d, i) => {
    const el = document.createElement('div');
    const ph = displayPhysical(d);
    el.className = 'display-item' + (d.primary ? ' active' : '');
    el.textContent = `${d.label || '显示器 ' + (i + 1)} · ${ph ? `${ph.width}×${ph.height}` : `${d.size.width}×${d.size.height}`}${d.primary ? '（主屏）' : ''}`;
    box.appendChild(el);
  });
}

function applyDownloadStatus(st) {
  if (!st) return;
  const pct = Math.max(0, Math.min(100, Number(st.percent || 0)));
  $('dlFill').style.width = pct + '%';
  $('dlPercent').textContent = st.error
    ? `${pct}% · ${st.error} · 自动续传中`
    : st.completed ? '100% · 下载完成' : st.active ? `${pct}%` : `${pct}% · 已保存进度`;
  $('dlFileName').textContent = st.fileName ? `最新版本 ${st.version || ''} · ${st.fileName}` : '检查云端最新版';
  const mb = (n) => (Number(n || 0) / 1048576).toFixed(1);
  $('dlDetail').textContent = st.fileName
    ? `${mb(st.downloaded)} / ${mb(st.size)} MB${st.speed ? ' · ' + (st.speed / 1024).toFixed(0) + ' KB/s' : ''}，中断自动续传、重启恢复进度`
    : '支持网络中断自动续传，退出重进恢复下载进度';
  $('btnDlStart').hidden = st.active || Boolean(st.completed) || st.downloaded > 0 && st.size > st.downloaded;
  $('btnDlPause').hidden = !st.active;
}

function bindSettings() {
  const modal = $('settingsModal');
  const gear = $('btnSettingsGear');
  const open = (sect = 'general') => {
    modal.hidden = false;
    gear.classList.add('active');
    selectSettingsSection(sect);
    if ($('deviceNameSettingInput')) $('deviceNameSettingInput').value = S.config.deviceName || '';
    syncModeSegment(S.config.mode || S.mode);
    renderLinkList(S.transportInfo);
    updateQualityGateUi();
    rd.displays().then(renderPcDisplays).catch(() => {});
    rd.downloadStatus().then(applyDownloadStatus).catch(() => {});
  };
  const close = () => { modal.hidden = true; gear.classList.remove('active'); };
  gear.onclick = () => { if (modal.hidden) open(); else close(); };
  $('btnSettingsClose').onclick = close;
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) close(); });

  function selectSettingsSection(sect) {
    document.querySelectorAll('.settings-nav-item').forEach((b) => b.classList.toggle('active', b.dataset.sect === sect));
    document.querySelectorAll('.settings-sect').forEach((s) => { s.hidden = s.dataset.sect !== sect; });
    const title = { general: '常规', connection: '连接设置', quality: '画质与编码', display: '显示与隐私', update: '软件更新', about: '关于' }[sect] || '设置';
    $('settingsTitle').textContent = title;
  }
  document.querySelectorAll('.settings-nav-item').forEach((b) => {
    b.onclick = () => selectSettingsSection(b.dataset.sect);
  });

  // 常规
  setSwitch('floatingIconSwitch', S.config.floatingIcon !== false);
  $('floatingIconSwitch').onclick = async () => {
    const on = !$('floatingIconSwitch').classList.contains('on');
    setSwitch('floatingIconSwitch', on);
    S.config.floatingIcon = on;
    await rd.configSet({ floatingIcon: on });
    await rd.floatingVisible(on);
    toast('悬浮图标已' + (on ? '开启' : '关闭'));
  };

  // 连接设置
  if ($('deviceNameSettingInput')) {
    $('deviceNameSettingInput').value = S.config.deviceName || '';
    $('deviceNameSettingInput').onchange = async () => {
      const name = $('deviceNameSettingInput').value.trim() || S.info.hostname || 'Windows 设备';
      S.config.deviceName = name;
      $('deviceNameSettingInput').value = name;
      if ($('deviceNameInput')) $('deviceNameInput').value = name;
      $('deviceNameTop').textContent = name;
      await rd.configSet({ deviceName: name });
      toast('设备名称已更新');
    };
  }
  syncModeSegment(S.config.mode || 'permanent');
  document.querySelectorAll('#modeSegment .seg-btn, #modeSegmentSetting .seg-btn').forEach((btn) => {
    btn.onclick = () => syncModeSegment(btn.dataset.mode, true);
  });
  setSwitch('autoAcceptSwitch', S.config.autoAcceptPermanent !== false);
  $('autoAcceptSwitch').onclick = async () => {
    const on = !$('autoAcceptSwitch').classList.contains('on');
    setSwitch('autoAcceptSwitch', on);
    S.config.autoAcceptPermanent = on;
    await rd.configSet({ autoAcceptPermanent: on });
    sendHostConfig();
  };
  setSwitch('autoReconnectSwitch', S.config.autoReconnect !== false);
  $('autoReconnectSwitch').onclick = async () => {
    const on = !$('autoReconnectSwitch').classList.contains('on');
    setSwitch('autoReconnectSwitch', on);
    S.config.autoReconnect = on;
    await rd.configSet({ autoReconnect: on });
    sendHostConfig();
  };
  $('latencyThresholdSelect').value = String(S.config.latencyThreshold || 600);
  $('latencyThresholdSelect').onchange = async () => {
    S.config.latencyThreshold = Number($('latencyThresholdSelect').value);
    await rd.configSet({ latencyThreshold: S.config.latencyThreshold });
    sendHostConfig();
  };
  setSwitch('smartRouteSwitch', S.config.smartRoute !== false);
  $('smartRouteSwitch').onclick = async () => {
    const on = !$('smartRouteSwitch').classList.contains('on');
    setSwitch('smartRouteSwitch', on);
    S.config.smartRoute = on;
    await rd.configSet({ smartRoute: on });
    S.rtc?.setSmartRoute(on);
    sendHostConfig();
    toast(on ? '已开启多线路智能选路' : '已关闭多线路智能选路（仅保留云端线路）');
  };

  // 显示与隐私
  $('btnShowDesktopPc').onclick = () => rd.agentCmd({ type: 'show_desktop' });
  $('pcPrivacySwitch').onclick = () => {
    const on = !$('pcPrivacySwitch').classList.contains('on');
    setSwitch('pcPrivacySwitch', on);
    rd.agentCmd({ type: on ? 'privacy_on' : 'privacy_off' });
    S.rtc?.sendControl({ type: 'privacyState', on });
  };

  // 软件更新（断点续传）
  $('btnDlStart').onclick = () => rd.downloadStart().then(applyDownloadStatus);
  $('btnDlPause').onclick = () => rd.downloadPause().then(applyDownloadStatus);
  rd.onDownloadStatus(applyDownloadStatus);

  if (S.info?.version) $('aboutVersion').textContent = `版本 ${S.info.version} · ${S.info.platform || 'win32'}`;
}

function bindUI() {
  bindSettings();
  // 自绘顶部栏窗口按钮
  $('winMin').onclick = () => rd.winMinimize();
  $('winMax').onclick = async () => { await rd.winToggleMaximize(); };
  $('winClose').onclick = () => rd.winClose();
  $('topbar').addEventListener('dblclick', (e) => {
    if (e.target.closest('button')) return;
    rd.winToggleMaximize();
  });
  rd.onLayout(applyLayout);
  window.addEventListener('resize', () => applyLayout({ winWidth: window.innerWidth, screenWidth: window.screen.width }));
  rd.winIsMaximized().then((max) => applyLayout({ winWidth: window.innerWidth, screenWidth: window.screen.width, maximized: max }));
  applyLayout({ winWidth: window.innerWidth, screenWidth: window.screen.width });
  document.querySelectorAll('.role-tab').forEach((btn) => {
    btn.onclick = () => {
      S.role = btn.dataset.role;
      document.querySelectorAll('.role-tab').forEach((b) => b.classList.toggle('active', b === btn));
      $('hostPanel').hidden = S.role !== 'host';
      $('controllerPanel').hidden = S.role !== 'controller';
      renderPairs();
    };
  });
  document.querySelectorAll('#hostPanel .seg-btn').forEach((btn) => {
    btn.onclick = () => syncModeSegment(btn.dataset.mode, true);
  });
  $('deviceNameInput').value = S.config.deviceName || '';
  $('deviceNameInput').onchange = async () => {
    const name = $('deviceNameInput').value.trim() || S.info.hostname || 'Windows 设备';
    S.config.deviceName = name;
    $('deviceNameInput').value = name;
    if ($('deviceNameSettingInput')) $('deviceNameSettingInput').value = name;
    $('deviceNameTop').textContent = name;
    await rd.configSet({ deviceName: name });
  };
  $('btnCreateCode').onclick = generateCode;
  $('btnVerifyCode').onclick = verifyAndConnect;
  $('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') verifyAndConnect(); });
  $('codeInput').addEventListener('input', () => { $('codeInput').value = $('codeInput').value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  $('btnCopyCode').onclick = async () => {
    if (!S.pending) return;
    try { await navigator.clipboard.writeText(S.pending.code); toast('邀请码已复制', 'ok'); }
    catch (_) { toast('请手动复制：' + S.pending.code); }
  };
  $('btnCancelCode').onclick = () => { stopPending(); setStatus('就绪'); };
  $('btnDisconnect').onclick = () => endSession(true);
  $('btnFullscreen').onclick = () => {
    const vp = $('viewport');
    if (document.fullscreenElement) document.exitFullscreen();
    else vp.requestFullscreen?.();
  };

  if (HIGH_MODES.includes(S.config.qualityMode)) S.config.qualityMode = 'auto';
  $('qualitySelect').value = S.config.qualityMode || 'auto';
  updateQualityGateUi();
  $('codecSelect').value = S.config.codec || 'auto';
  $('qualitySelect').onchange = async () => {
    const sel = $('qualitySelect');
    const mode = sel.value;
    const revert = () => { sel.value = S.quality?.mode || S.config.qualityMode || 'auto'; updateQualityGateUi(); };
    if (!QUALITY_PRESETS[mode]) { revert(); return; }
    // 高清及以上档位：实测条件未达标时禁止开启
    if (HIGH_MODES.includes(mode) && S.hdCapable !== true) {
      revert();
      toast(S.session
        ? '当前网络或设备条件不足，无法开启高清及以上档位'
        : '高清及以上档位需在连接后经实测条件评估达标才可开启', 'error');
      return;
    }
    const isHost = S.session?.role === 'host';
    const isController = S.session?.role === 'controller';
    if (isController) {
      if (S.quality) {
        const ok = S.quality.setMode(mode);
        if (!ok) { revert(); toast('当前网络或设备条件不足，无法切换', 'error'); return; }
      }
      S.config.qualityMode = mode;
      await rd.configSet({ qualityMode: mode });
      S.rtc?.sendControl({ type: 'quality', mode });
      toast('已请求被控端切换画质');
      updateQualityGateUi();
      return;
    }
    if (isHost && S.quality) {
      const ok = S.quality.setMode(mode);
      if (!ok) { revert(); toast('当前网络或设备条件不足，无法开启高清及以上档位', 'error'); return; }
    }
    S.config.qualityMode = mode;
    await rd.configSet({ qualityMode: mode });
    if (isHost) {
      sendHostQualityState();
      S.rtc?.post('quality', {
        mode,
        effectiveMode: S.quality?.effectiveMode?.() || mode,
        tier: S.quality?.report?.tier || '--',
        hdCapable: S.hdCapable === true,
      }).catch(() => {});
    }
    updateQualityGateUi();
    toast('画质策略已更新');
  };
  $('codecSelect').onchange = async () => {
    S.config.codec = $('codecSelect').value;
    await rd.configSet({ codec: S.config.codec });
    toast('编码偏好已保存，下次连接生效');
  };

  rd.onClosing(async () => {
    S.closing = true;
    stopPending();
    await endSession(true);
    rd.readyToClose();
  });
}

async function init() {
  S.config = await rd.configGet();
  S.info = await rd.info();
  S.cloud = new CloudClient();
  $('deviceNameTop').textContent = S.config.deviceName || S.info.hostname;
  rd.onFrame((bytes) => { CAP.pending = bytes; pumpFrames(); });
  rd.onAgentEvent((m) => {
    if (m.type === 'window_list' && S.rtc) {
      S.rtc.sendControl({ type: 'windows', data: m.windows || [] });
    } else if (m.type === 'agent_exit') {
      onAgentExit(m.code).catch(() => {});
    }
  });
  rd.onLanIncoming((info) => { handleLanIncoming(info).catch(() => rejectLan(info, 'error')); });
  rd.onLanMessage((evt) => { S.rtc?.onLanMessage(evt); });
  rd.onLanFrame((evt) => { S.rtc?.onLanFrame(evt); });
  rd.onLanClosed((evt) => { S.rtc?.onLanClosed(evt); });
  // 悬浮图标面板中点击「断开连接」：与主界面断开按钮一致，结束当前会话
  rd.onFloatDisconnect(() => {
    if (S.session) endSession(true);
  });
  bindUI();
  setupInputForwarding();
  renderPairs();
  startPermanentListener();
  setStatus('就绪');
  if (SELFTEST) runSelftest();
}

// 端到端自检：桌面捕获 → WebRTC 回环 → 自适应参数 → Win32 代理 → 云端
async function runSelftest() {
  const result = { ok: false, checks: {}, errors: [] };
  const check = async (name, fn) => {
    try { result.checks[name] = await fn(); }
    catch (e) { result.checks[name] = { ok: false, error: e.message }; result.errors.push(name + ': ' + e.message); }
  };
  await check('env', async () => ({ ok: true, ...S.info }));
  await check('cloud', async () => ({ ok: true, ...(await S.cloud.health()) }));
  await check('cloudEmbedded', async () => {
    const cfg = await rd.configSet({ cloudBase: 'https://example.invalid', shareCode: 'BAD0', turnUrl: 'turn:example.invalid' });
    const leaked = ['cloudBase', 'shareCode', 'turnUrl'].filter((k) => k in cfg || k in S.config);
    const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '';
    let pathBlocked = false;
    try { await rd.cloudCall({ method: 'GET', path: '/api/health?sharecode=BAD0' }); } catch (_) { pathBlocked = true; }
    const ok = leaked.length === 0 && !/https?:/.test(csp) && pathBlocked
      && Boolean(await rd.cloudCall({ method: 'GET', path: '/api/health', query: { sharecode: 'BAD0' } }));
    if (!ok) throw new Error('云端内置约束未生效');
    return { ok, leaked, pathBlocked, cspConnectSelf: /connect-src 'self'/.test(csp) };
  });
  await check('settings', async () => {
    const gear = Boolean($('btnSettingsGear'));
    $('btnSettingsGear').click();
    const opened = !$('settingsModal').hidden;
    const sections = [...document.querySelectorAll('.settings-nav-item')].map((b) => b.dataset.sect);
    $('btnSettingsClose').click();
    const closed = $('settingsModal').hidden;
    const dl = await rd.downloadStatus();
    if (!gear || !opened || !closed || !sections.includes('connection') || !dl) throw new Error('设置中心不可用');
    return { ok: true, sections, downloadStatus: dl.status };
  });
  await check('agent', async () => {
    const started = await rd.agentStart();
    const pong = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 2500);
      rd.onAgentEvent((m) => { if (m.type === 'pong') { clearTimeout(t); resolve(true); } });
      rd.agentCmd({ type: 'ping' });
    });
    return { ok: started && pong };
  });
  await check('lanhub', async () => {
    const info = await rd.lanInfo();
    if (!info || !info.tcpPort || !info.udpPort) throw new Error('局域网直连服务未启动');
    const found = await rd.lanDiscover({ timeoutMs: 900, targets: [`127.0.0.1:${info.udpPort}`] });
    const hit = (found || []).find((h) => h && h.deviceId === S.config.deviceId && Number(h.port) === info.tcpPort);
    if (!hit) throw new Error('局域网发现未返回本机广播');
    return { ok: true, tcpPort: info.tcpPort, udpPort: info.udpPort, discoveredPort: hit.port, rttMs: hit.rttMs };
  });
  let captureHandle = null;
  await check('capture', async () => {
    captureHandle = await startCapture();
    const t = captureHandle.stream.getVideoTracks()[0];
    await new Promise((r) => setTimeout(r, 1500));
    const w = captureHandle.kind === 'wgc' ? (CAP.wgcVideo && CAP.wgcVideo.videoWidth) : (CAP.canvas && CAP.canvas.width);
    const h = captureHandle.kind === 'wgc' ? (CAP.wgcVideo && CAP.wgcVideo.videoHeight) : (CAP.canvas && CAP.canvas.height);
    return { ok: Boolean(w && h && t.readyState === 'live'), kind: captureHandle.kind, frames: CAP.frames, canvas: [w || 0, h || 0], settings: t.getSettings(), readyState: t.readyState };
  });
  await check('webrtc', async () => {
    if (!captureHandle) throw new Error('无捕获轨道');
    const a = new RTCPeerConnection({ iceServers: [] });
    const b = new RTCPeerConnection({ iceServers: [] });
    const sender = a.addTrack(captureHandle.stream.getVideoTracks()[0], captureHandle.stream);
    let received = 0;
    const v = document.createElement('video');
    v.muted = true; v.autoplay = true; v.playsInline = true;
    b.ontrack = (ev) => { v.srcObject = ev.streams[0]; v.play().catch(() => {}); };
    a.onicecandidate = ({ candidate }) => candidate && b.addIceCandidate(candidate);
    b.onicecandidate = ({ candidate }) => candidate && a.addIceCandidate(candidate);
    const offer = await a.createOffer();
    await a.setLocalDescription(offer);
    await b.setRemoteDescription(offer);
    const answer = await b.createAnswer();
    await b.setLocalDescription(answer);
    await a.setRemoteDescription(answer);
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = 8_000_000;
    params.encodings[0].maxFramerate = 30;
    params.encodings[0].scaleResolutionDownBy = 1;
    params.degradationPreference = 'maintain-resolution';
    await sender.setParameters(params);
    await new Promise((r) => setTimeout(r, 2000));
    received = v.videoWidth || 0;
    const codecs = (RTCRtpSender.getCapabilities('video')?.codecs || []).map((c) => c.mimeType);
    const stats = [];
    (await b.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') stats.push({ frames: s.framesDecoded, w: s.frameWidth, h: s.frameHeight }); });
    const decoded = (stats[0] && stats[0].frames) || 0;
    v.remove();
    a.close(); b.close();
    return { ok: a.connectionState !== 'failed' && decoded > 0 && received > 0, stateA: a.connectionState, stateB: b.connectionState, received, setParameters: true, stats, codecs: codecs.slice(0, 8) };
  });
  if (captureHandle) await captureHandle.stop();
  result.ok = result.errors.length === 0;
  await rd.selftestDone(result);
}

init().catch((e) => { console.error('[init]', e); toast('初始化失败：' + e.message, 'error'); });
