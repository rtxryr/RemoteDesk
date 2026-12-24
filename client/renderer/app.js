'use strict';

const $ = (id) => document.getElementById(id);
const SELFTEST = new URLSearchParams(location.search).get('selftest') === '1';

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
  ['mBitrate', 'mFps', 'mRtt', 'mLoss', 'mRes', 'mTier'].forEach((id) => { $(id).textContent = id === 'mTier' ? '档位 --' : $(id).textContent.split(' ')[0] + ' --'; });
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
  const pairs = (S.config.permanentPairs || []).filter((p) => p.role === S.role);
  for (const role of ['host', 'controller']) {
    const list = $(role === 'host' ? 'hostPairs' : 'ctrlPairs');
    const count = $(role === 'host' ? 'hostPairCount' : 'ctrlPairCount');
    const items = pairs.filter((p) => (role === 'host' ? p.role === 'host' : p.role === 'controller'));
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
      sub.textContent = (S.role === 'host' ? '主控端' : '被控端') + ' · ' + fmtTime(p.createdAt);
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

async function quickConnect(pair) {
  if (S.session) { toast('请先断开当前会话', 'error'); return; }
  try {
    setStatus('校验永久配对中', 'busy');
    const res = await S.cloud.quick({
      deviceId: S.config.deviceId,
      peerDeviceId: pair.peerDeviceId,
      longCode: pair.longCode,
    });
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

// GDI 屏幕捕获：Win32 代理经 fd3 推送 JPEG 帧 → Canvas → MediaStream → WebRTC
// 不依赖 Windows Graphics Capture，兼容受限会话
const CAP = { canvas: null, ctx: null, stream: null, pending: null, decoding: false, frames: 0, lastAt: 0 };
let CAP_STREAM_FPS = 30;

function resetCaptureCanvas() {
  if (CAP.stream) CAP.stream.getTracks().forEach((t) => t.stop());
  CAP.canvas = null;
  CAP.ctx = null;
  CAP.stream = null;
  CAP.pending = null;
  CAP.frames = 0;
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
  await rd.agentStart();
  const d = display || S.activeDisplay;
  S.activeDisplay = d;
  const bbox = d ? [d.bounds.x, d.bounds.y, d.bounds.width, d.bounds.height] : undefined;
  const started = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsub(); reject(new Error('屏幕捕获启动超时')); }, 6000);
    const unsub = rd.onAgentEvent((m) => {
      if (m.type === 'capture_started') { clearTimeout(timer); unsub(); resolve(m); }
      else if (m.type === 'error' && /capture|agent|pillow|捕获|屏幕/i.test(m.message || '')) { clearTimeout(timer); unsub(); reject(new Error(m.message)); }
    });
  });
  const preset = QUALITY_PRESETS[S.config.qualityMode || 'auto'] || QUALITY_PRESETS.auto;
  const ok = await rd.agentCmd({
    type: 'capture_start', fps: preset.fps, quality: preset.quality,
    maxWidth: preset.maxWidth > 0 ? Math.min(preset.maxWidth, d ? d.bounds.width : preset.maxWidth) : 0,
    ...(bbox ? { bbox } : {}),
  });
  if (!ok) throw new Error('无法启动 Win32 捕获代理');
  await started;

  CAP_STREAM_FPS = preset.fps || 30;
  CAP.canvas = document.createElement('canvas');
  CAP.canvas.width = 1280;
  CAP.canvas.height = 720;
  CAP.ctx = CAP.canvas.getContext('2d');
  CAP.stream = CAP.canvas.captureStream(CAP_STREAM_FPS);
  $('localVideo').srcObject = CAP.stream;
  $('localPip').hidden = false;
  return {
    stream: CAP.stream,
    stop: async () => {
      await rd.agentCmd({ type: 'capture_stop' });
      resetCaptureCanvas();
      $('localVideo').srcObject = null;
    },
  };
}

// 手机端控制指令：画质、显示屏、隐私屏保、窗口、延迟探测与重连
async function handleHostControl(ctrl) {
  if (!ctrl || !ctrl.type || S.session?.role !== 'host') return;
  if (ctrl.type === 'ping') {
    S.rtc?.sendControl({ type: 'pong', id: ctrl.id, hostTime: Date.now() });
  } else if (ctrl.type === 'quality') {
    const mode = String(ctrl.mode || 'auto');
    if (QUALITY_PRESETS[mode]) {
      S.config.qualityMode = mode;
      await rd.configSet({ qualityMode: mode });
      S.quality?.setMode(mode);
      S.rtc?.sendControl({ type: 'qualityAck', mode, tier: S.quality?.report?.tier || mode });
    }
  } else if (ctrl.type === 'getDisplays') {
    S.displays = await rd.displays();
    S.rtc?.sendControl({ type: 'displays', data: S.displays, active: S.activeDisplay?.index ?? 0 });
  } else if (ctrl.type === 'setDisplay') {
    const idx = Number(ctrl.index);
    const d = S.displays.find((x) => x.index === idx);
    if (d) {
      S.activeDisplay = d;
      await rd.agentCmd({ type: 'capture_config', bbox: [d.bounds.x, d.bounds.y, d.bounds.width, d.bounds.height] });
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

async function beginSession(session) {
  stopPermanentListener();
  if (S.session) await endSession(false);
  stopPending();
  S.session = session;
  S.quality = new AdaptiveQuality({
    mode: S.config.qualityMode || 'auto',
    codec: S.config.codec || 'auto',
    role: session.role,
    onReport: (r) => {
      updateMetrics(r);
      if (session.role === 'controller' && S.rtc) S.rtc.sendFeedback(r);
    },
    onApply: (info) => {
      if (session.role === 'host') {
        // 同步调整源端采集质量：网络差时降低采集分辨率/帧率，减轻编码与带宽压力
        const preset = QUALITY_PRESETS[S.quality?.mode || S.config.qualityMode || 'auto'] || QUALITY_PRESETS.auto;
        const quality = S.quality?.mode === 'auto'
          ? (info.maxBitrate >= 9_000_000 ? 92 : info.maxBitrate >= 4_000_000 ? 88 : 70)
          : preset.quality;
        const maxWidth = S.quality?.mode === 'auto'
          ? (info.scale >= 1.4 ? 1920 : info.scale >= 1.12 ? 2560 : 3200)
          : preset.maxWidth;
        rd.agentCmd({ type: 'capture_config', fps: info.fps, quality, maxWidth });
        if (S.rtc) S.rtc.post('quality', { ...info, tier: S.quality.report.tier, mode: S.quality.mode }).catch(() => {});
      }
    },
  });

  $('placeholderTitle').textContent = session.role === 'host' ? '正在共享本机桌面' : '正在建立 P2P 直连';
  $('placeholderDesc').textContent = session.role === 'host'
    ? '已匹配成功，等待主控端接入；本机鼠标键盘将受对方控制'
    : '正在穿透 NAT 建立设备间直连，随后即可操作远程 Windows 桌面';
  $('btnDisconnect').hidden = false;
  $('btnFullscreen').hidden = session.role !== 'controller';
  $('stageTitle').textContent = `${session.peerDeviceName || '远程设备'} · ${session.role === 'host' ? '共享中' : '远程控制'}`;
  setStatus('建立 P2P 直连中', 'busy');
  resetMetrics();

  try {
    if (session.role === 'host') {
      S.displays = await rd.displays();
      S.localStream = await startCapture(S.activeDisplay || S.displays[0]);
      await rd.agentStart();
      await rd.setControlled(true);
    } else {
      $('localPip').hidden = true;
    }
    S.rtc = new RemoteSession({
      cloud: S.cloud,
      config: S.config,
      role: session.role,
      localStream: S.localStream?.stream || null,
      quality: S.quality,
      onState: (st) => {
        if (st === 'connected' || st === 'channel-open') {
          clearTimeout(S.connectTimer); S.connectTimer = null;
          setStatus('已直连 · P2P', 'connected');
          $('placeholder').hidden = true;
        } else if (st === 'failed') {
          setStatus('直连失败（可能受对称型 NAT 限制）', 'error');
          toast('P2P 直连失败：双方网络可能为对称型 NAT，请切换网络后重试', 'error');
        } else if (st === 'remote-bye') {
          toast('对方已断开连接');
          endSession(false);
        }
      },
      onTrack: (stream) => {
        $('remoteVideo').srcObject = stream;
        $('placeholder').hidden = true;
      },
      onData: (cmd) => {
        if (session.role === 'host' && cmd && cmd.type) {
          if (cmd.type === 'mouse_move' && S.activeDisplay) {
            const d = S.activeDisplay.bounds;
            rd.agentCmd({
              type: 'mouse_move_screen',
              x: d.x + Math.max(0, Math.min(1, Number(cmd.x) / Math.max(S.lastFrameWidth || d.width, 1))) * d.width,
              y: d.y + Math.max(0, Math.min(1, Number(cmd.y) / Math.max(S.lastFrameHeight || d.height, 1))) * d.height,
            });
          } else {
            rd.agentCmd(cmd);
          }
        }
      },
      onControl: (ctrl) => handleHostControl(ctrl),
      onFeedback: (fb) => S.quality.setPeerFeedback(fb),
      onDirective: (d) => {
        if (d && d.tier) $('mTier').textContent = `档位 ${d.tier}`;
      },
    });
    await S.rtc.start(session);
    if (session.mode === 'permanent') savePermanentPair(session);
    setFlow('flowStepsHost', 4, 'done');
    setFlow('flowStepsCtrl', 4, 'done');
    // 25 秒握手看门狗：超时未建立直连则释放 S.session 并重启常驻监听，避免卡死拒绝后续手机请求
    clearTimeout(S.connectTimer);
    S.connectTimer = setTimeout(() => {
      if (S.session === session) {
        toast('连接超时未建立 P2P 直连，已自动释放会话，可重新点击', 'error');
        endSession(false).finally(() => startPermanentListener());
      }
    }, 25000);
  } catch (e) {
    console.error('[beginSession]', e);
    setStatus('会话启动失败', 'error');
    toast('会话启动失败：' + e.message, 'error');
    await endSession(false).catch(() => {});
    startPermanentListener();
  }
}

async function endSession(release = true) {
  const session = S.session;
  clearTimeout(S.connectTimer); S.connectTimer = null;
  if (!session) { startPermanentListener(); return; }
  S.session = null;
  if (session.role === 'host') {
    rd.agentCmd({ type: 'privacy_off' });
    rd.setControlled(false);
  }
  S.activeDisplay = null;
  if (S.rtc) { await S.rtc.stop(); S.rtc = null; }
  if (S.quality) { S.quality.detach(); S.quality = null; }
  if (S.localStream) {
    await S.localStream.stop();
    S.localStream = null;
  }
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
  const pointOf = (e) => {
    const rect = video.getBoundingClientRect();
    const vw = video.videoWidth || rect.width;
    const vh = video.videoHeight || rect.height;
    const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(rect.width, 1)));
    const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(rect.height, 1)));
    return { x: Math.round(rx * vw), y: Math.round(ry * vh) };
  };
  const sendMove = (e) => {
    const now = performance.now();
    if (now - S.lastMoveAt < 18) return;
    S.lastMoveAt = now;
    send({ type: 'mouse_move', ...pointOf(e) }, true);
  };
  vp.addEventListener('mousemove', sendMove);
  vp.addEventListener('mousedown', (e) => {
    if (S.session?.role !== 'controller') return;
    e.preventDefault();
    send({ type: 'mouse_move', ...pointOf(e) });
    send({ type: 'mouse_down', button: ['left', 'middle', 'right'][e.button] || 'left' });
  });
  window.addEventListener('mouseup', (e) => {
    if (S.session?.role !== 'controller') return;
    send({ type: 'mouse_up', button: ['left', 'middle', 'right'][e.button] || 'left' });
  });
  vp.addEventListener('wheel', (e) => {
    if (S.session?.role !== 'controller') return;
    e.preventDefault();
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
  window.addEventListener('keydown', (e) => {
    if (S.session?.role !== 'controller') return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
    if (blocked.has(e.key) || e.ctrlKey || e.altKey || e.metaKey) e.preventDefault();
    send({ type: 'key_down', key: keyName(e) });
  });
  window.addEventListener('keyup', (e) => {
    if (S.session?.role !== 'controller') return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
    send({ type: 'key_up', key: keyName(e) });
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
      // 并行监听全部永久配对邮箱（最长 8 秒返回），命中任意一个立即中止其余轮询，绝不残留孤儿长轮询
      let hit = null;
      await Promise.all(pairs.map(async (p) => {
        try {
          const res = await S.cloud.getSignal({ pairId: p.pairId, longCode: p.longCode, deviceId: S.config.deviceId, wait: 8 }, abort.signal);
          if (hit || abort.signal.aborted || myGen !== S.listenerGen || S.session) return;
          const reqMsg = (res.messages || []).find((m) => (m.type === 'hello' || m.type === 'offer') && m.from && m.from !== S.config.deviceId);
          if (reqMsg) hit = p;
        } catch (_) { /* 被取消或网络抖动，下一轮继续 */ }
      }));
      if (hit && myGen === S.listenerGen && !S.session && !S.closing) {
        if (S.listenerAbort) { try { S.listenerAbort.abort(); } catch (_) {} }
        try { await rd.focus(); } catch (_) {}
        toast(`永久配对设备「${hit.peerDeviceName || '设备'}」请求一键连接`, 'ok');
        await quickConnect(hit);
        break;
      }
      if (!abort.signal.aborted && myGen === S.listenerGen) await new Promise((r) => setTimeout(r, 400));
    }
  })().catch(() => {});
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

function syncModeSegment(mode) {
  S.mode = mode;
  document.querySelectorAll('#modeSegment .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  if ($('modeHint')) {
    $('modeHint').textContent = mode === 'permanent'
      ? '永久匹配：一次配对后保存在本机，后续一键直连'
      : '临时匹配：断开后云端与本机都会删除该设备记录';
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
    el.className = 'display-item' + (d.primary ? ' active' : '');
    el.textContent = `${d.label || '显示器 ' + (i + 1)} · ${d.size.width}×${d.size.height}${d.primary ? '（主屏）' : ''}`;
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
  syncModeSegment(S.config.mode || 'permanent');
  document.querySelectorAll('#modeSegment .seg-btn').forEach((btn) => {
    btn.onclick = () => syncModeSegment(btn.dataset.mode);
  });
  setSwitch('autoAcceptSwitch', S.config.autoAcceptPermanent !== false);
  $('autoAcceptSwitch').onclick = async () => {
    const on = !$('autoAcceptSwitch').classList.contains('on');
    setSwitch('autoAcceptSwitch', on);
    S.config.autoAcceptPermanent = on;
    await rd.configSet({ autoAcceptPermanent: on });
  };
  setSwitch('autoReconnectSwitch', S.config.autoReconnect !== false);
  $('autoReconnectSwitch').onclick = async () => {
    const on = !$('autoReconnectSwitch').classList.contains('on');
    setSwitch('autoReconnectSwitch', on);
    S.config.autoReconnect = on;
    await rd.configSet({ autoReconnect: on });
  };
  $('latencyThresholdSelect').value = String(S.config.latencyThreshold || 600);
  $('latencyThresholdSelect').onchange = async () => {
    S.config.latencyThreshold = Number($('latencyThresholdSelect').value);
    await rd.configSet({ latencyThreshold: S.config.latencyThreshold });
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
    btn.onclick = () => syncModeSegment(btn.dataset.mode);
  });
  $('deviceNameInput').value = S.config.deviceName || '';
  $('deviceNameInput').onchange = async () => {
    const name = $('deviceNameInput').value.trim() || S.info.hostname || 'Windows 设备';
    S.config.deviceName = name;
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

  $('qualitySelect').value = S.config.qualityMode || 'auto';
  $('codecSelect').value = S.config.codec || 'auto';
  $('qualitySelect').onchange = async () => {
    S.config.qualityMode = $('qualitySelect').value;
    await rd.configSet({ qualityMode: S.config.qualityMode });
    S.quality?.setMode(S.config.qualityMode);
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
    }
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
  let captureHandle = null;
  await check('capture', async () => {
    captureHandle = await startCapture();
    const t = captureHandle.stream.getVideoTracks()[0];
    await new Promise((r) => setTimeout(r, 1200));
    return { ok: CAP.frames > 0 && t.readyState === 'live', frames: CAP.frames, canvas: [CAP.canvas.width, CAP.canvas.height], settings: t.getSettings(), readyState: t.readyState };
  });
  await check('webrtc', async () => {
    if (!captureHandle) throw new Error('无捕获轨道');
    const a = new RTCPeerConnection({ iceServers: [] });
    const b = new RTCPeerConnection({ iceServers: [] });
    const sender = a.addTrack(captureHandle.stream.getVideoTracks()[0], captureHandle.stream);
    let received = 0;
    b.ontrack = (ev) => { ev.streams[0].onloadedmetadata = () => { received = ev.streams[0].getVideoTracks()[0].getSettings().width || 1; }; };
    a.onicecandidate = ({ candidate }) => candidate && b.addIceCandidate(candidate);
    b.onicecandidate = ({ candidate }) => candidate && a.addIceCandidate(candidate);
    const offer = await a.createOffer();
    await a.setLocalDescription(offer);
    await b.setRemoteDescription(offer);
    const answer = await b.createAnswer();
    await b.setLocalDescription(answer);
    await a.setRemoteDescription(answer);
    await new Promise((r) => setTimeout(r, 1200));
    const params = sender.getParameters();
    params.encodings[0].maxBitrate = 2_500_000;
    params.encodings[0].maxFramerate = 30;
    params.encodings[0].scaleResolutionDownBy = 1.2;
    await sender.setParameters(params);
    const codecs = (RTCRtpSender.getCapabilities('video')?.codecs || []).map((c) => c.mimeType);
    const stats = [];
    (await b.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') stats.push({ frames: s.framesDecoded, w: s.frameWidth, h: s.frameHeight }); });
    a.close(); b.close();
    return { ok: a.connectionState !== 'failed', stateA: a.connectionState, stateB: b.connectionState, received, setParameters: true, stats, codecs: codecs.slice(0, 8) };
  });
  if (captureHandle) await captureHandle.stop();
  result.ok = result.errors.length === 0;
  await rd.selftestDone(result);
}

init().catch((e) => { console.error('[init]', e); toast('初始化失败：' + e.message, 'error'); });
