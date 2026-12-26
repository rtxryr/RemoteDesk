'use strict';

const $ = (id) => document.getElementById(id);
const STORE_KEY = 'remotedesk.mobile.v1';
let saved = {};
try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch (_) { saved = {}; }
if (!saved.deviceId) {
  saved.deviceId = 'mob_' + [...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, '0')).join('');
  localStorage.setItem(STORE_KEY, JSON.stringify(saved));
}

const HIGH_MODES = ['hd', 'ultra', 'original'];
const S = {
  cloud: new CloudClient(),
  deviceId: saved.deviceId,
  session: null,
  rtc: null,
  connected: false,
  quality: HIGH_MODES.includes(saved.quality) ? 'auto' : (saved.quality || 'auto'),
  hdCapable: null,
  hostConfig: null,
  lastReconnectAt: 0,
  privacy: false,
  displays: [],
  activeDisplay: 0,
  latency: 0,
  badCount: 0,
  pingSeq: 0,
  pingTimer: null,
  panel: null,
  combo: false,
  latched: new Set(),
  kbTab: 'pc',
  tutorialTab: 'touch',
  tutorialPage: 0,
};

function toast(msg, error = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (error ? ' error' : '');
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3200);
}

function canAutoReconnect() {
  return !S.hostConfig || S.hostConfig.autoReconnect !== false;
}

function attemptReconnect(reason) {
  if (!S.rtc || !S.rtc.active) return;
  if (!canAutoReconnect()) return;
  const now = Date.now();
  if (now - S.lastReconnectAt < 12000) return;
  S.lastReconnectAt = now;
  S.rtc.reconnect(true).catch(() => {});
}

function setLatency(ms) {
  S.latency = ms;
  $('latencyMs').textContent = String(Math.round(ms));
  const bars = $('signalBars');
  const threshold = (S.hostConfig && Number(S.hostConfig.latencyThreshold)) || 600;
  // 3格绿：低延迟；2格黄：中等；1格红：较高；超过电脑端设定阈值时触发重连
  let level = 3;
  if (ms > threshold) level = 0;
  else if (ms > threshold * 0.5) level = 1;
  else if (ms > threshold * 0.2) level = 2;
  bars.dataset.level = String(level);
  if (ms > threshold) {
    S.badCount++;
    if (S.badCount >= 3) {
      S.badCount = 0;
      if (canAutoReconnect()) {
        toast('网络延迟极高，正在中断重连', true);
        S.rtc?.sendControl({ type: 'reconnect', reason: 'high-latency' });
        attemptReconnect('high-latency');
      }
    }
  } else {
    S.badCount = 0;
  }
}

function startPingLoop() {
  clearInterval(S.pingTimer);
  const ping = () => {
    if (!S.connected || !S.rtc) return;
    const id = ++S.pingSeq;
    const sent = S.rtc.sendControl({ type: 'ping', id, clientTime: Date.now() });
    if (!sent && S.rtc.pc) {
      S.rtc.pc.getStats().then((stats) => {
        let rtt = 0;
        stats.forEach((s) => {
          if (s.type === 'candidate-pair' && s.state === 'succeeded' && typeof s.currentRoundTripTime === 'number') {
            rtt = s.currentRoundTripTime * 1000;
          }
        });
        if (rtt > 0) setLatency(rtt);
      }).catch(() => {});
    }
  };
  ping();
  S.pingTimer = setInterval(ping, 1500);
}

function panelVisible() {
  return ['action', 'quality', 'settings', 'windows'].includes(S.panel);
}

function openPanel(name) {
  S.panel = name;
  for (const key of ['action', 'quality', 'settings', 'windows']) {
    $('actionSheet').hidden = key !== name;
    $(key + 'Sheet').hidden = key !== name;
  }
  $('railBack').hidden = !panelVisible();
  $('railAction').classList.toggle('active', name === 'action');
  $('railKeyboard').classList.toggle('active', name === 'keyboard');
  $('railMouse').classList.toggle('active', name === 'mouse');
  $('keyboardPanel').hidden = name !== 'keyboard';
  $('mouseWidget').hidden = name !== 'mouse';
  if (name !== 'keyboard') $('osInput').blur();
  if (name === 'windows') S.rtc?.sendControl({ type: 'getWindows' });
  if (name === 'settings') S.rtc?.sendControl({ type: 'getDisplays' });
}

function renderQuality() {
  const allowHigh = S.hdCapable === true;
  document.querySelectorAll('.quality-item').forEach((el) => {
    const high = HIGH_MODES.includes(el.dataset.mode);
    el.classList.toggle('selected', el.dataset.mode === S.quality);
    el.disabled = high && !allowHigh;
    el.style.opacity = high && !allowHigh ? '0.42' : '';
  });
}

function renderDisplays() {
  const box = $('displayList');
  box.innerHTML = '';
  if (!S.displays || S.displays.length <= 1) {
    const div = document.createElement('div');
    div.className = 'setting-empty';
    div.textContent = '暂无可切换的显示屏';
    box.appendChild(div);
    return;
  }
  S.displays.forEach((d) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'display-item' + (d.index === S.activeDisplay ? ' active' : '');
    const ph = d.physical || (d.bounds ? {
      width: Math.round(d.bounds.width * (Number(d.scaleFactor) || 1)),
      height: Math.round(d.bounds.height * (Number(d.scaleFactor) || 1)),
    } : null);
    const size = ph ? `${ph.width}×${ph.height}` : `${d.size?.width || '?'}×${d.size?.height || '?'}`;
    btn.textContent = `${d.label || '显示器 ' + (d.index + 1)} · ${size}`;
    btn.onclick = () => {
      S.activeDisplay = d.index;
      S.rtc?.sendControl({ type: 'setDisplay', index: d.index });
      renderDisplays();
      toast('已切换显示屏');
    };
    box.appendChild(btn);
  });
}

function renderWindows(list) {
  const box = $('windowList');
  box.innerHTML = '';
  if (!list || !list.length) {
    const div = document.createElement('div');
    div.className = 'setting-empty';
    div.textContent = '暂无可切换的窗口';
    box.appendChild(div);
    return;
  }
  list.forEach((w) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'window-item';
    btn.textContent = w.title;
    btn.onclick = () => {
      S.rtc?.sendControl({ type: 'activateWindow', hwnd: w.hwnd });
      toast('已切换到：' + w.title);
      openPanel(null);
    };
    box.appendChild(btn);
  });
}

function applyHostQualityState(st) {
  if (!st) return;
  const prev = S.hdCapable;
  S.hdCapable = st.hdCapable === true;
  if (st.mode && ['auto', 'smooth', 'hd', 'ultra', 'original'].includes(st.mode)) {
    if (!HIGH_MODES.includes(st.mode) || S.hdCapable) {
      S.quality = st.mode;
      saved.quality = S.quality;
      localStorage.setItem(STORE_KEY, JSON.stringify(saved));
    }
  }
  renderQuality();
  if (st.notice) toast(st.notice, true);
  else if (!prev && S.hdCapable) toast('当前条件满足高清要求，已解锁高清及以上档位');
}

function handleControl(msg) {
  if (!msg || !msg.type) return;
  if (msg.type === 'pong') {
    // 使用发送时的时间戳计算 RTT；不再出现 1ms 假延迟
    const rtt = Date.now() - Number(msg.clientTime || Date.now());
    setLatency(Math.max(1, rtt));
  } else if (msg.type === 'displays') {
    S.displays = msg.data || [];
    S.activeDisplay = msg.active || 0;
    renderDisplays();
  } else if (msg.type === 'windows') {
    renderWindows(msg.data || []);
  } else if (msg.type === 'hostConfig') {
    S.hostConfig = {
      autoReconnect: msg.autoReconnect !== false,
      latencyThreshold: Number(msg.latencyThreshold) || 600,
      smartRoute: msg.smartRoute !== false,
    };
  } else if (msg.type === 'qualityState') {
    applyHostQualityState(msg);
  } else if (msg.type === 'qualityAck') {
    if (msg.rejected) {
      toast(msg.reason ? ('无法切换画质：' + msg.reason) : '当前条件不足，无法切换画质', true);
      if (msg.mode) S.quality = msg.mode;
      renderQuality();
      return;
    }
    S.quality = msg.mode || S.quality;
    saved.quality = S.quality;
    localStorage.setItem(STORE_KEY, JSON.stringify(saved));
    renderQuality();
  } else if (msg.type === 'privacyState') {
    S.privacy = Boolean(msg.on);
    $('privacySwitch').classList.toggle('on', S.privacy);
    $('privacySwitch').setAttribute('aria-checked', String(S.privacy));
  } else if (msg.type === 'reconnecting') {
    toast('网络延迟过高，正在中断重连', true);
    setLatency(0);
  }
}

function onRtcState(st) {
  if (st === 'connected' || st === 'channel-open') {
    clearTimeout(connectWatchdog); connectWatchdog = null;
    S.connectingPairId = null;
    setConnectBanner('');
    S.connected = true;
    S.lastReconnectAt = 0;
    $('pairScreen').hidden = true;
    $('rail').hidden = false;
    $('onlineDot').style.background = 'var(--green)';
    $('remoteVideo').play().catch(() => {});
    openPanel(null);
    startPingLoop();
    S.rtc?.sendControl({ type: 'getDisplays' });
  } else if (st === 'failed') {
    const was = S.connected;
    S.connected = false;
    $('signalBars').dataset.level = '0';
    if (canAutoReconnect()) {
      if (was) toast('P2P 直连中断，正在重连', true);
      attemptReconnect('failed');
    } else if (was) {
      toast('连接已中断（电脑端已关闭自动重连）', true);
    }
  } else if (st === 'remote-bye') {
    toast('电脑端已结束远程控制');
    endSession(false);
  }
}

let connectWatchdog = null;
let connectBannerEl = null;
function setConnectBanner(text, isError = false) {
  const ps = $('pairScreen');
  if (!ps) return;
  if (!connectBannerEl || !connectBannerEl.parentNode) {
    connectBannerEl = document.createElement('div');
    connectBannerEl.id = 'mConnectBanner';
    ps.insertBefore(connectBannerEl, ps.firstChild);
  }
  connectBannerEl.style.cssText = 'margin:0 0 14px;padding:12px 14px;border-radius:14px;font-size:13px;line-height:1.5;text-align:left;'
    + (text ? '' : 'display:none;')
    + (isError
      ? 'background:rgba(210,55,55,.2);color:#ff9c9c;border:1px solid rgba(255,110,110,.4);'
      : 'background:rgba(48,118,255,.2);color:#9cc6ff;border:1px solid rgba(96,158,255,.4);');
  connectBannerEl.textContent = text || '';
}

function resetConnectUi(msg = '', isError = false) {
  clearTimeout(connectWatchdog); connectWatchdog = null;
  S.connectingPairId = null;
  setConnectBanner(msg, isError);
  document.querySelectorAll('.recent-item').forEach((b) => { b.disabled = false; });
  document.querySelectorAll('.m-dev-sub').forEach((s) => { s.textContent = '永久配对 · 点击一键直连'; });
}

async function beginSession(conf) {
  stopSession();
  S.session = { ...conf, deviceId: S.deviceId };
  S.connectingPairId = conf.pairId || 'connecting';
  setConnectBanner('正在连接「' + (conf.peerDeviceName || '远程电脑') + '」… 请保持电脑端 RemoteDesk 处于打开状态');
  $('deviceName').textContent = conf.peerDeviceName || '远程电脑';
  $('onlineDot').style.background = 'var(--yellow)';
  $('latencyMs').textContent = '--';
  $('signalBars').dataset.level = '0';
  S.rtc = new RemoteSession({
    cloud: S.cloud,
    config: { deviceId: S.deviceId, deviceName: '手机' },
    role: 'controller',
    localStream: null,
    onState: onRtcState,
    onTrack: (stream) => {
      const rv = $('remoteVideo');
      rv.srcObject = stream;
      rv.play().catch(() => {});
    },
    onControl: handleControl,
  });
  try {
    await S.rtc.start(S.session);
  } catch (e) {
    stopSession();
    resetConnectUi('启动连接失败：' + e.message, true);
    throw e;
  }
  // 20 秒连接看门狗：超时自动释放本地会话并给出明确原因，绝不无限干等
  clearTimeout(connectWatchdog);
  connectWatchdog = setTimeout(async () => {
    if (!S.connected && S.connectingPairId) {
      const old = S.session;
      stopSession();
      S.session = null;
      resetConnectUi('连接超时：电脑未响应或未建立直连。请确认电脑端 RemoteDesk 已打开并登录同一网络后重试。', true);
      toast('连接超时，未进入远程画面', true);
      renderRecent();
      if (old?.pairId) {
        try { await S.cloud.release({ pairId: old.pairId, longCode: old.longCode, deviceId: S.deviceId }); } catch (_) {}
      }
    }
  }, 20000);
  if (conf.mode === 'permanent') {
    saved.recent = [{
      pairId: conf.pairId, peerDeviceId: conf.peerDeviceId,
      peerDeviceName: conf.peerDeviceName, longCode: conf.longCode,
      role: 'controller',
    }, ...(saved.recent || []).filter((x) => x.pairId !== conf.pairId)].slice(0, 5);
    localStorage.setItem(STORE_KEY, JSON.stringify(saved));
  }
  renderRecent();
}

function stopSession() {
  clearTimeout(connectWatchdog); connectWatchdog = null;
  clearInterval(S.pingTimer);
  S.connected = false;
  if (S.rtc) { S.rtc.stop(); S.rtc = null; }
  S.privacy = false;
  S.displays = [];
  S.badCount = 0;
  S.hdCapable = null;
  S.hostConfig = null;
  S.lastReconnectAt = 0;
  renderQuality();
}

async function endSession(release = true) {
  const session = S.session;
  stopSession();
  S.session = null;
  $('remoteVideo').srcObject = null;
  $('pairScreen').hidden = false;
  $('rail').hidden = true;
  closePanels();
  $('tutorialOverlay').hidden = true;
  S.connectingPairId = null;
  setConnectBanner('');
  renderRecent();
  if (release && session?.pairId) {
    try { await S.cloud.release({ pairId: session.pairId, longCode: session.longCode, deviceId: S.deviceId }); } catch (_) {}
  }
  toast('已结束远程控制');
}

async function verifyAndConnect() {
  const code = $('codeInput').value.trim().toUpperCase();
  if (!/^[2-9A-HJ-NP-Z0-9]{4}$/.test(code)) { toast('请输入 4 位数字+字母邀请码', true); return; }
  const btn = $('btnConnect');
  btn.disabled = true;
  btn.textContent = '连接中…';
  try {
    const v = await S.cloud.verifyCode({ code, deviceId: S.deviceId, deviceName: '手机' });
    if (!/^[a-f0-9]{64,256}$/i.test(v.longCode || '')) throw new Error('云端下发的长码格式不正确');
    const conf = await S.cloud.confirm({
      deviceId: S.deviceId,
      longCode: v.longCode,
      deviceName: '手机',
    });
    $('codeInput').value = '';
    await beginSession({
      pairId: conf.pairId,
      longCode: v.longCode,
      peerDeviceId: conf.peerDeviceId || v.hostDeviceId,
      peerDeviceName: conf.peerDeviceName || v.hostDeviceName || '远程电脑',
      mode: conf.mode || v.mode,
    });
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '连接电脑';
  }
}

function renderRecent() {
  const list = saved.recent || [];
  $('recentBlock').hidden = !list.length;
  if ($('mDevCount')) $('mDevCount').textContent = String(list.length);
  if ($('mDevEmpty')) $('mDevEmpty').style.display = list.length ? 'none' : '';
  const box = $('recentList');
  box.innerHTML = '';
  list.forEach((p) => {
    const wrap = document.createElement('div');
    wrap.className = 'm-dev-item';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-item';
    const name = document.createElement('span');
    name.className = 'm-dev-name';
    name.textContent = p.peerDeviceName || '已配对电脑';
    const sub = document.createElement('span');
    sub.className = 'm-dev-sub';
    sub.textContent = '永久配对 · 点击一键直连';
    btn.appendChild(name);
    btn.appendChild(sub);
    btn.onclick = async () => {
      // 防连击：正在连接时绝不反复 stopSession 重建 WebRTC（反复重连正是之前点几十下进不去的原因之一）
      if (S.connectingPairId) { toast('正在连接电脑，请稍候…'); return; }
      if (S.connected) { toast('已在远程控制中'); return; }
      btn.disabled = true;
      sub.textContent = '正在连接…';
      toast('正在请求电脑连接…');
      try {
        const conf = await S.cloud.quick({
          pairId: p.pairId, longCode: p.longCode, peerDeviceId: p.peerDeviceId || '',
          deviceId: S.deviceId, deviceName: '手机',
        });
        await beginSession({
          ...conf, pairId: p.pairId, longCode: p.longCode,
          peerDeviceId: conf.peerDeviceId || p.peerDeviceId, peerDeviceName: conf.peerDeviceName || p.peerDeviceName,
          mode: 'permanent',
        });
        if (S.connectingPairId) sub.textContent = '连接握手中…';
      } catch (e) {
        resetConnectUi('连接失败：' + e.message, true);
        toast(e.message, true);
      } finally { btn.disabled = false; }
    };
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'm-dev-del';
    del.setAttribute('aria-label', '移除记录');
    del.textContent = '×';
    del.onclick = (ev) => {
      ev.stopPropagation();
      saved.recent = (saved.recent || []).filter((x) => x.pairId !== p.pairId);
      localStorage.setItem(STORE_KEY, JSON.stringify(saved));
      renderRecent();
      toast('已移除本机配对记录（不影响对方电脑上的记录）');
    };
    wrap.appendChild(btn);
    wrap.appendChild(del);
    box.appendChild(wrap);
  });
}

/* ---------- 手势与输入 ---------- */
function sendInput(cmd, unreliable = false) {
  if (S.connected && S.rtc) S.rtc.sendInput(cmd, unreliable);
}

function videoPoint(clientX, clientY) {
  const video = $('remoteVideo');
  const rect = video.getBoundingClientRect();
  const vw = video.videoWidth || 0;
  const vh = video.videoHeight || 0;
  if (!vw || !vh || !rect.width || !rect.height) return null;
  // 画面按 contain 比例缩放居中，先映射到视频内容区域；黑边区域返回 null 不发送事件
  const scale = Math.min(rect.width / vw, rect.height / vh);
  const w = vw * scale;
  const h = vh * scale;
  const left = rect.left + (rect.width - w) / 2;
  const top = rect.top + (rect.height - h) / 2;
  const dx = clientX - left;
  const dy = clientY - top;
  if (dx < -2 || dy < -2 || dx > w + 2 || dy > h + 2) return null;
  const rx = Math.max(0, Math.min(1, dx / w));
  const ry = Math.max(0, Math.min(1, dy / h));
  return { x: Math.round(rx * vw), y: Math.round(ry * vh) };
}

function setupGestures() {
  const layer = $('touchLayer');
  const touches = new Map();
  let startAt = 0;
  let startCenter = null;
  let startDist = 0;
  let mode = null; // 'tap' | 'drag' | 'twoFinger' | 'pinch'
  let lastCenter = null;
  let lastDist = 0;
  let longPressTimer = null;
  let ignoreUntil = 0;
  let pinchAcc = 0;
  let wheelAcc = 0;

  const centerOf = () => {
    const arr = [...touches.values()];
    return { x: arr.reduce((s, p) => s + p.x, 0) / arr.length, y: arr.reduce((s, p) => s + p.y, 0) / arr.length };
  };
  const distOf = () => {
    const [a, b] = [...touches.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  const clearLong = () => { clearTimeout(longPressTimer); longPressTimer = null; };

  layer.addEventListener('touchstart', (e) => {
    if (!S.connected) return;
    e.preventDefault();
    for (const t of e.changedTouches) touches.set(t.identifier, { x: t.clientX, y: t.clientY });
    const n = touches.size;
    const now = performance.now();
    startAt = now;
    startCenter = centerOf();
    lastCenter = startCenter;

    if (n === 1) {
      mode = 'tap';
      clearLong();
      longPressTimer = setTimeout(() => {
        if (mode === 'tap' && touches.size === 1) {
          const p = videoPoint(startCenter.x, startCenter.y);
          if (!p) return;
          mode = 'drag';
          sendInput({ type: 'mouse_move', ...p });
          sendInput({ type: 'mouse_down', button: 'left' });
          toast('拖拽中');
        }
      }, 380);
    } else if (n === 2) {
      clearLong();
      mode = 'twoFinger';
      startDist = distOf();
      lastDist = startDist;
      pinchAcc = 0;
      wheelAcc = 0;
    }
  }, { passive: false });

  layer.addEventListener('touchmove', (e) => {
    if (!S.connected) return;
    e.preventDefault();
    for (const t of e.changedTouches) {
      if (touches.has(t.identifier)) touches.set(t.identifier, { x: t.clientX, y: t.clientY });
    }
    const c = centerOf();
    const dt = performance.now() - startAt;

    if (mode === 'drag' && touches.size === 1) {
      const p = videoPoint(c.x, c.y);
      if (p) sendInput({ type: 'mouse_move', ...p }, true);
    } else if (touches.size === 2) {
      const d = distOf();
      if (mode !== 'pinch' && Math.abs(d - startDist) > 28) {
        mode = 'pinch';
        pinchAcc = 0;
      }
      if (mode === 'pinch') {
        // 电脑端 zoom 指令按 delta 换算为 Ctrl+滚轮刻度，这里累积位移达到阈值再下发
        pinchAcc += (d - lastDist) * 1.5;
        if (Math.abs(pinchAcc) >= 60) {
          const delta = Math.round(pinchAcc);
          pinchAcc = 0;
          sendInput({ type: 'zoom', delta });
        }
      } else if (mode === 'twoFinger' && dt > 120 && lastCenter) {
        const dy = lastCenter.y - c.y;
        const dx = lastCenter.x - c.x;
        if (Math.abs(dy) > 2 || Math.abs(dx) > 2) {
          wheelAcc += dy * 2.4;
          if (Math.abs(wheelAcc) >= 50) {
            const delta = Math.round(wheelAcc);
            wheelAcc = 0;
            sendInput({ type: 'wheel', delta });
          }
        }
      }
      lastDist = d;
      lastCenter = c;
    }
  }, { passive: false });

  const finish = (e) => {
    if (!S.connected) { touches.clear(); clearLong(); return; }
    e.preventDefault();
    const dt = performance.now() - startAt;
    const c = centerOf();
    const nBefore = touches.size;
    for (const t of e.changedTouches) touches.delete(t.identifier);

    if (mode === 'drag') {
      sendInput({ type: 'mouse_up', button: 'left' });
    } else if (mode === 'twoFinger' && nBefore === 2 && dt < 260 && Math.hypot(c.x - startCenter.x, c.y - startCenter.y) < 18) {
      // 双指轻点 = 右键单击
      const p = videoPoint(c.x, c.y);
      if (p) {
        sendInput({ type: 'mouse_move', ...p });
        sendInput({ type: 'mouse_down', button: 'right' });
        sendInput({ type: 'mouse_up', button: 'right' });
      }
    } else if (mode === 'tap' && touches.size === 0 && dt < 300 && Math.hypot(c.x - startCenter.x, c.y - startCenter.y) < 16) {
      // 单指轻点 = 左键单击
      const p = videoPoint(startCenter.x, startCenter.y);
      if (p) {
        sendInput({ type: 'mouse_move', ...p });
        sendInput({ type: 'mouse_down', button: 'left' });
        sendInput({ type: 'mouse_up', button: 'left' });
      }
    }
    clearLong();
    if (touches.size === 0) mode = null;
    ignoreUntil = performance.now() + 120;
  };
  layer.addEventListener('touchend', finish, { passive: false });
  layer.addEventListener('touchcancel', finish, { passive: false });
  layer.addEventListener('contextmenu', (e) => e.preventDefault());
}

/* ---------- 键盘 ---------- */
const PC_ROWS = [
  ['Esc', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'],
  ['`', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '=', 'Backspace'],
  ['Tab', 'Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P', '[', ']', '\\'],
  ['CapsLock', 'A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L', ';', "'", 'Enter'],
  ['Shift', 'Z', 'X', 'C', 'V', 'B', 'N', 'M', ',', '.', '/', 'Shift'],
  ['Ctrl', 'Win', 'Alt', 'Space', 'Alt', 'Win', 'Menu', 'Ctrl'],
  ['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'Home', 'End', 'Delete', 'Insert'],
];

const SHORTCUTS = [
  ['Ctrl + C', '复制'], ['Ctrl + V', '粘贴'], ['Ctrl + X', '剪切'], ['Ctrl + A', '全选'],
  ['Ctrl + S', '保存'], ['Ctrl + Z', '撤销'], ['Ctrl + Y', '重做'], ['Ctrl + F', '查找'],
  ['Alt + Tab', '切换窗口'], ['Win + D', '显示桌面'], ['Win + E', '打开文件资源管理器'],
  ['Win + R', '运行'], ['Win + L', '锁定电脑'], ['Ctrl + Alt + Delete', '安全选项'],
  ['Alt + F4', '关闭窗口'], ['F11', '全屏'], ['Ctrl + Shift + Esc', '任务管理器'],
];

function renderKeyboard() {
  const box = $('kbBody');
  box.innerHTML = '';
  document.querySelectorAll('.kb-tab').forEach((b) => b.classList.toggle('active', b.dataset.ktab === S.kbTab));
  if (S.kbTab === 'shortcut') {
    SHORTCUTS.forEach(([keys, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'shortcut-item';
      const k = document.createElement('b'); k.textContent = keys;
      const t = document.createElement('span'); t.textContent = label;
      btn.append(k, t);
      btn.onclick = () => {
        const parts = keys.split(' + ');
        sendInput({ type: 'key_combo', keys: parts.map(mapKey) });
        toast('已发送：' + keys);
      };
      box.appendChild(btn);
    });
    return;
  }
  PC_ROWS.forEach((row) => {
    const r = document.createElement('div');
    r.className = 'kb-row';
    row.forEach((key) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kb-key' + (key.length > 2 ? ' wide' : '');
      btn.textContent = KEY_LABELS[key] || key;
      btn.onclick = () => pressKey(key);
      r.appendChild(btn);
    });
    box.appendChild(r);
  });
}

const KEY_LABELS = {
  Esc: 'Esc', Backspace: '⌫', CapsLock: 'Caps', Enter: 'Enter', Shift: 'Shift',
  Ctrl: 'Ctrl', Win: 'Win', Alt: 'Alt', Space: '空格', Menu: '菜单',
  ArrowLeft: '←', ArrowUp: '↑', ArrowDown: '↓', ArrowRight: '→',
  Home: 'Home', End: 'End', Delete: 'Del', Insert: 'Ins',
};

function mapKey(k) {
  const m = { Ctrl: 'Control', Win: 'Meta', Space: 'Space', Esc: 'Escape' };
  return m[k] || k;
}

function pressKey(key) {
  if (S.combo && S.latched.size) {
    const keys = [...S.latched].concat([mapKey(key)]);
    sendInput({ type: 'key_combo', keys });
    toast('组合键：' + keys.join(' + '));
    S.latched.clear();
    document.querySelectorAll('.mod-key').forEach((b) => b.classList.remove('on'));
    return;
  }
  sendInput({ type: 'key_combo', keys: [mapKey(key)] });
}

function setupKeyboard() {
  $('comboMode').onclick = () => {
    S.combo = !S.combo;
    $('comboMode').classList.toggle('on', S.combo);
    if (!S.combo) {
      S.latched.clear();
      document.querySelectorAll('.mod-key').forEach((b) => b.classList.remove('on'));
    }
  };
  document.querySelectorAll('.mod-key').forEach((btn) => {
    btn.onclick = () => {
      const k = mapKey(btn.dataset.mod);
      if (S.latched.has(k)) S.latched.delete(k);
      else S.latched.add(k);
      btn.classList.toggle('on', S.latched.has(k));
    };
  });
  document.querySelectorAll('.kb-tab').forEach((btn) => {
    btn.onclick = () => {
      S.kbTab = btn.dataset.ktab;
      renderKeyboard();
      if (S.kbTab === 'phone') $('osInput').focus();
    };
  });
  $('btnKbClose').onclick = () => openPanel('action');
  $('btnOsKeyboard').onclick = () => {
    $('osInput').focus();
    $('osInput').click();
    toast('已唤起手机键盘，输入内容将同步到电脑');
  };
  $('osInput').addEventListener('input', (e) => {
    const val = e.target.value;
    if (val) {
      const text = val.slice(-80);
      sendInput({ type: 'type_text', text });
      e.target.value = '';
    }
  });
  renderKeyboard();
}

function setupMouseWidget() {
  const body = $('mouseBody');
  body.addEventListener('pointerdown', (e) => {
    if (!S.connected) return;
    if (e.target.closest('.wheel-up') || e.target.closest('.wheel-down')) return;
    e.preventDefault();
    const rect = body.getBoundingClientRect();
    const right = e.clientX > rect.left + rect.width * 0.62;
    const button = right ? 'right' : 'left';
    sendInput({ type: 'mouse_down', button });
    setTimeout(() => sendInput({ type: 'mouse_up', button }), 60);
  });
  $('wheelUp').onclick = () => sendInput({ type: 'wheel', delta: -120 });
  $('wheelDown').onclick = () => sendInput({ type: 'wheel', delta: 120 });
}

/* ---------- 手势教程 ---------- */
const TUTORIAL = {
  touch: [
    ['单指轻点', '相当于鼠标左键单击，用于点击按钮、选中文字或打开菜单。'],
    ['双指轻点', '相当于鼠标右键单击，用于呼出右键菜单。'],
    ['长按并拖动', '按住屏幕约 0.4 秒后拖动，可移动窗口位置或框选内容。'],
    ['双指上下滑动', '对应笔记本触摸板滚动，页面或列表会随手指方向上下滚动。'],
    ['双指捏合 / 分开', '捏合缩小、分开放大，对当前窗口进行缩放操作。'],
  ],
  mouse: [
    ['虚拟鼠标左键', '点击虚拟鼠标左侧区域，等价于鼠标左键单击。'],
    ['虚拟鼠标右键', '点击虚拟鼠标右侧区域，等价于鼠标右键单击。'],
    ['滚轮上下', '点击上方三角向上滚动，点击下方三角向下滚动。'],
    ['键盘输入', '切换「键盘」即可使用电脑键盘、快捷键、组合键或唤起手机键盘。'],
  ],
};

function renderTutorial() {
  document.querySelectorAll('.t-tab').forEach((b) => b.classList.toggle('active', b.dataset.ttab === S.tutorialTab));
  const pages = TUTORIAL[S.tutorialTab];
  if (S.tutorialPage >= pages.length) S.tutorialPage = 0;
  const [title, desc] = pages[S.tutorialPage];
  $('tutorialBody').innerHTML = `<div class="t-illustration" data-icon="${S.tutorialTab}-${S.tutorialPage}"></div><h3>${title}</h3><p>${desc}</p>`;
  $('tutorialNav').innerHTML = '';
  const prev = document.createElement('button');
  prev.type = 'button'; prev.className = 't-nav-btn'; prev.textContent = '上一页';
  prev.onclick = () => { S.tutorialPage = (S.tutorialPage - 1 + pages.length) % pages.length; renderTutorial(); };
  const dots = document.createElement('span');
  dots.className = 't-dots';
  pages.forEach((_, i) => {
    const d = document.createElement('i');
    d.className = i === S.tutorialPage ? 'on' : '';
    dots.appendChild(d);
  });
  const next = document.createElement('button');
  next.type = 'button'; next.className = 't-nav-btn'; next.textContent = '下一页';
  next.onclick = () => { S.tutorialPage = (S.tutorialPage + 1) % pages.length; renderTutorial(); };
  $('tutorialNav').append(prev, dots, next);
}

function bindUI() {
  $('btnConnect').onclick = verifyAndConnect;
  $('codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') verifyAndConnect(); });
  $('railAction').onclick = () => openPanel(S.panel === 'action' ? null : 'action');
  $('railBack').onclick = () => openPanel('action');
  $('railKeyboard').onclick = () => openPanel(S.panel === 'keyboard' ? 'action' : 'keyboard');
  $('railMouse').onclick = () => openPanel(S.panel === 'mouse' ? 'action' : 'mouse');

  $('btnWindows').onclick = () => openPanel('windows');
  $('btnQuality').onclick = () => openPanel('quality');
  $('btnSettings').onclick = () => openPanel('settings');
  $('btnShowDesktop').onclick = () => { S.rtc?.sendControl({ type: 'showDesktop' }); toast('已显示电脑桌面'); };
  $('btnWindowsDesktop').onclick = () => { S.rtc?.sendControl({ type: 'showDesktop' }); toast('已显示电脑桌面'); };
  $('btnEnd').onclick = () => endSession(true);
  document.querySelectorAll('.back-inline').forEach((b) => { b.onclick = () => openPanel(b.dataset.back || 'action'); });

  document.querySelectorAll('.quality-item').forEach((btn) => {
    btn.onclick = () => {
      const mode = btn.dataset.mode;
      if (HIGH_MODES.includes(mode) && S.hdCapable !== true) {
        toast('当前网络或设备条件不足，无法开启高清及以上档位', true);
        return;
      }
      S.quality = mode;
      saved.quality = mode;
      localStorage.setItem(STORE_KEY, JSON.stringify(saved));
      renderQuality();
      S.rtc?.sendControl({ type: 'quality', mode });
      toast('已请求切换画质');
    };
  });

  $('privacySwitch').onclick = () => {
    S.privacy = !S.privacy;
    $('privacySwitch').classList.toggle('on', S.privacy);
    $('privacySwitch').setAttribute('aria-checked', String(S.privacy));
    S.rtc?.sendControl({ type: 'privacy', on: S.privacy });
    toast(S.privacy ? '电脑端隐私屏保已开启' : '电脑端隐私屏保已关闭');
  };

  $('btnTutorial').onclick = () => { S.tutorialTab = 'touch'; S.tutorialPage = 0; renderTutorial(); $('tutorialOverlay').hidden = false; };
  $('btnTutorialClose').onclick = () => { $('tutorialOverlay').hidden = true; };
  document.querySelectorAll('.t-tab').forEach((b) => {
    b.onclick = () => { S.tutorialTab = b.dataset.ttab; S.tutorialPage = 0; renderTutorial(); };
  });

  setupKeyboard();
  setupMouseWidget();
  setupGestures();
  renderQuality();
  renderDisplays();
  renderRecent();
}

bindUI();
