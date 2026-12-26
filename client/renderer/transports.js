'use strict';

/* 多线路智能选路（渲染进程）
 * 线路：
 *   cloud      —— 云端信令 WebRTC（公网 P2P / 局域网 P2P / TURN 中继）
 *   lan-tcp    —— 局域网直连 · TCP（JPEG 画面帧 + JSON 指令，零编解码延迟最低）
 *   lan-webrtc —— 局域网直连 · WebRTC（本地 TCP 信令 + 同局域网 ICE 主机候选）
 * 所有线路并行保持在线，每 2 秒 ping/pong 测延迟；主控端先在隐藏 video 中把候选线路画面解码出来，
 * 确认出帧后再通过 #prewarmVideo 淡入并切换主画面，实现「后台先连好画面，再无缝切换」。
 */

const LINK_LABELS = {
  cloud: '云端信令',
  'lan-tcp': '局域网直连 · TCP',
  'lan-webrtc': '局域网直连 · WebRTC',
};
const PATH_LABELS = {
  host: '局域网直连 · WebRTC',
  srflx: '公网直连 · P2P',
  prflx: '公网直连 · P2P',
  relay: '云端中继',
  unknown: '公网直连 · P2P',
};
const KIND_PRIORITY = { 'lan-tcp': 0, 'lan-webrtc': 1, cloud: 2 };
const PING_INTERVAL = 2000;
const HEALTH_INTERVAL = 1000;
const DISCOVER_INTERVAL = 8000;
const SWITCH_COOLDOWN = 8000;
const PONG_TIMEOUT = 8000;
const RECONNECT_MIN_INTERVAL = 15000;
const SECONDARY_TAG = 'c2';
const CLOUD_TAG_RE = /^[a-z0-9]{1,6}$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();

function median(list) {
  const a = list.slice().sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)] || 0;
}

function newLinkId(prefix) {
  return prefix + '-' + nowMs().toString(36) + Math.random().toString(36).slice(2, 7);
}

function waitVideoFrames(video, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(to);
      video.removeEventListener('loadeddata', check);
      video.removeEventListener('playing', check);
      resolve(ok);
    };
    const check = () => { if (video.videoWidth > 0 && video.readyState >= 2) finish(true); };
    video.addEventListener('loadeddata', check);
    video.addEventListener('playing', check);
    if (typeof video.requestVideoFrameCallback === 'function') {
      try { video.requestVideoFrameCallback(() => finish(true)); } catch (_) {}
    }
    const poll = setInterval(check, 50);
    const to = setTimeout(() => finish(video.videoWidth > 0), timeoutMs);
  });
}

function lanPost(linkId, obj) {
  try { rd.lanPost(linkId, obj); return true; } catch (_) { return false; }
}

/* 局域网 WebRTC 线路的本地信令适配器：实现与 CloudClient 相同的 postSignal / getSignal 接口 */
class LanSignalAdapter {
  constructor(linkId, peerDeviceId) {
    this.linkId = linkId;
    this.peerDeviceId = peerDeviceId || '';
    this.queue = [];
    this.waiter = null;
    this.closed = false;
  }
  push(msg) {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve({ messages: [msg] });
    } else {
      this.queue.push(msg);
      if (this.queue.length > 200) this.queue.shift();
    }
  }
  close() {
    this.closed = true;
    this.queue = [];
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve({ messages: [] });
    }
  }
  async postSignal(payload) {
    if (this.closed) return;
    lanPost(this.linkId, { kind: 'signal', signal: payload });
  }
  getSignal(opts = {}, signal) {
    if (this.closed) return Promise.resolve({ messages: [] });
    if (this.queue.length) return Promise.resolve({ messages: [this.queue.shift()] });
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      this.waiter = waiter;
      const waitSec = Math.max(0.2, Math.min(Number(opts.wait) || 20, 25));
      waiter.timer = setTimeout(() => {
        if (this.waiter === waiter) this.waiter = null;
        resolve({ messages: [] });
      }, waitSec * 1000);
      if (signal) {
        signal.addEventListener('abort', () => {
          if (this.waiter === waiter) {
            this.waiter = null;
            clearTimeout(waiter.timer);
            resolve({ messages: [] });
          }
        }, { once: true });
      }
    });
  }
}

/* 云端信令复用适配器：给每条独立线路的 type 加前缀（如 c2:offer），兼容服务端不保留 sid 的旧版本 */
class CloudMuxAdapter {
  constructor(mux, tag) {
    this.mux = mux;
    this.tag = tag || '';
    this.closed = false;
  }
  postSignal(payload) {
    if (this.closed || !payload) return Promise.resolve();
    const out = { ...payload };
    if (this.tag) out.type = this.tag + ':' + payload.type;
    return this.mux.cloud.postSignal(out);
  }
  getSignal(opts = {}, signal) {
    if (this.closed) return Promise.resolve({ messages: [] });
    return this.mux.take(this.tag, opts, signal);
  }
  close() { this.closed = true; }
}

/* 云端信令复用器：同一 pair 只保留一条长轮询，按 type 前缀分发给多条独立线路的 RemoteSession */
class CloudMux {
  constructor(cloud, session) {
    this.cloud = cloud;
    this.session = session || {};
    this.deviceId = this.session.deviceId || '';
    this.queues = new Map();
    this.active = true;
    this.abort = new AbortController();
    this.onTagActivity = null;
    this._loop();
  }
  adapter(tag) { return new CloudMuxAdapter(this, tag); }
  _queue(tag) {
    let q = this.queues.get(tag);
    if (!q) { q = { list: [], waiter: null }; this.queues.set(tag, q); }
    return q;
  }
  _push(tag, msg) {
    const q = this._queue(tag);
    if (q.waiter) {
      const w = q.waiter;
      q.waiter = null;
      clearTimeout(w.timer);
      if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
      w.resolve({ messages: [msg] });
    } else {
      q.list.push(msg);
      if (q.list.length > 200) q.list.shift();
    }
    if (tag && typeof this.onTagActivity === 'function') {
      try { this.onTagActivity(tag); } catch (_) {}
    }
  }
  take(tag, opts = {}, signal) {
    if (!this.active || (signal && signal.aborted)) return Promise.resolve({ messages: [] });
    const q = this._queue(tag);
    if (q.list.length) return Promise.resolve({ messages: [q.list.shift()] });
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null, signal: signal || null, onAbort: null };
      q.waiter = waiter;
      const waitSec = Math.max(0.2, Math.min(Number(opts.wait) || 20, 25));
      waiter.timer = setTimeout(() => {
        if (q.waiter === waiter) q.waiter = null;
        resolve({ messages: [] });
      }, waitSec * 1000);
      if (signal) {
        waiter.onAbort = () => {
          if (q.waiter === waiter) {
            q.waiter = null;
            clearTimeout(waiter.timer);
            resolve({ messages: [] });
          }
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
    });
  }
  async _loop() {
    const { pairId, longCode } = this.session;
    while (this.active && !this.abort.signal.aborted) {
      try {
        const res = await this.cloud.getSignal({ pairId, longCode, deviceId: this.deviceId, wait: 20 }, this.abort.signal);
        if (!this.active) break;
        for (const raw of (res && res.messages) || []) {
          if (!raw || !raw.type) continue;
          if (raw.from && raw.from === this.deviceId) continue;
          let type = String(raw.type);
          let tag = '';
          const i = type.indexOf(':');
          if (i > 0 && i <= 6 && CLOUD_TAG_RE.test(type.slice(0, i))) {
            tag = type.slice(0, i);
            type = type.slice(i + 1);
          }
          this._push(tag, { ...raw, type });
        }
      } catch (_) {
        if (!this.active || this.abort.signal.aborted) break;
        await sleep(1500);
      }
    }
  }
  close() {
    this.active = false;
    try { this.abort.abort(); } catch (_) {}
    for (const q of this.queues.values()) {
      if (q.waiter) {
        const w = q.waiter;
        q.waiter = null;
        clearTimeout(w.timer);
        if (w.signal && w.onAbort) w.signal.removeEventListener('abort', w.onAbort);
        w.resolve({ messages: [] });
      }
    }
    this.queues.clear();
  }
}

/* WebRTC 线路（云端 / 局域网本地信令），底层复用 RemoteSession */
class WebRtcLink {
  constructor(mgr, opts = {}) {
    this.mgr = mgr;
    this.kind = opts.kind;
    this.id = opts.id;
    this.label = opts.label || LINK_LABELS[opts.kind] || opts.kind;
    this.pathLabel = '';
    this.state = 'connecting'; // connecting | ready | failed | closed
    this.mediaReady = mgr.role === 'host';
    this.stream = null;
    this.pc = null;
    this.peer = null;
    this.peerDeviceId = opts.peerDeviceId || (mgr.session && mgr.session.peerDeviceId) || '';
    this.adapter = opts.signalAdapter || null;
    this.rttSamples = [];
    this.rttMs = 0;
    this.lastPongAt = 0;
    this.lastSeenAt = 0; // 最近一次收到对端任意控制/数据消息的时间（兼容不回 pong 的旧版手机端）
    this.readyAt = 0;
    this.pingSent = new Map();
    this._probeVideo = null;
    this._vf = 0;
    this._frameAt = 0;
    this.closedByUs = false;
    this.rs = new RemoteSession({
      cloud: opts.signalAdapter || opts.cloud,
      config: mgr.config,
      role: mgr.role,
      localStream: mgr.role === 'host' ? (opts.localStream || null) : null,
      iceServers: opts.iceServers,
      quality: null,
      onPcChange: (pc) => { this.pc = pc; mgr._onLinkPcChange(this); },
      onState: (st, extra) => this._onState(st, extra),
      onTrack: (stream) => { this.stream = stream; mgr._onLinkStream(this, stream); },
      onData: (cmd) => mgr._onLinkData(this, cmd),
      onControl: (ctrl) => mgr._onLinkControl(this, ctrl),
      onFeedback: (fb) => mgr._onLinkFeedback(this, fb),
      onDirective: (d) => mgr._onLinkDirective(this, d),
    });
  }
  async start(session) { await this.rs.start(session); }
  _onState(st, extra) {
    if (this.closedByUs) return;
    if (st === 'connected' || st === 'channel-open') {
      this.mgr._markReady(this);
    } else if (st === 'failed') {
      this.mgr._markFailed(this, st);
    } else if (st === 'remote-bye') {
      const data = (extra && typeof extra === 'object') ? extra : {};
      if (data.linkOnly) this.mgr._removeLink(this, 'linkbye');
      else this.mgr._onRemoteSessionBye(this);
    }
  }
  sendInput(cmd, unreliable) { this.rs.sendInput(cmd, unreliable); }
  sendControl(data) { return this.rs.sendControl(data); }
  sendFeedback(data) { this.rs.sendFeedback(data); }
  post(type, data) { return this.rs.post(type, data); }
  async release() {
    if (this.closedByUs) return;
    this.closedByUs = true;
    try {
      if (this.rs.reliable && this.rs.reliable.readyState === 'open') {
        this.rs.reliable.send(JSON.stringify({ kind: 'linkbye' }));
      }
    } catch (_) {}
    try { await Promise.race([this.rs.post('bye', { linkOnly: true }), sleep(700)]); } catch (_) {}
    this.dispose();
  }
  dispose() {
    if (this.closedByUs && this.state === 'closed') return;
    this.closedByUs = true;
    this.state = 'closed';
    this.mediaReady = false;
    try { this.rs.dispose(); } catch (_) {}
    if (this.adapter) this.adapter.close();
    this.mgr._releaseProbe(this);
    this.pingSent.clear();
  }
}

/* 局域网直连 · TCP 线路：主控端把 JPEG 帧解码到 canvas.captureStream，主机端只收发指令 */
class LanTcpLink {
  constructor(mgr, opts = {}) {
    this.mgr = mgr;
    this.kind = 'lan-tcp';
    this.id = opts.id;
    this.label = LINK_LABELS['lan-tcp'];
    this.role = opts.role;
    this.host = opts.host || '';
    this.port = opts.port || 0;
    this.hello = opts.hello || null;
    this.peer = null;
    this.peerDeviceId = opts.peerDeviceId || (opts.hello && opts.hello.deviceId) || (mgr.session && mgr.session.peerDeviceId) || '';
    this.state = 'connecting';
    this.mediaReady = false;
    this.stream = null;
    this.rttSamples = [];
    this.rttMs = 0;
    this.lastPongAt = 0;
    this.readyAt = 0;
    this.pingSent = new Map();
    this.closed = false;
    this.closedByUs = false;
    this.decoding = false;
    this.pending = null;
    this.frames = 0;
    this.lastW = 0;
    this.lastH = 0;
    this._stat = { t: performance.now(), frames: 0, bytes: 0, kbps: 0, fps: 0 };
    this._probeVideo = null;
    this._vf = 0;
    this._frameAt = 0;
    this.canvas = null;
    this.ctx = null;
    if (this.role === 'controller') this._initDecoder();
  }
  _initDecoder() {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    try { this.stream = canvas.captureStream(30); } catch (_) { this.stream = null; }
  }
  pushFrame(jpeg) {
    if (this.closed || this.role !== 'controller' || !jpeg) return;
    this.pending = jpeg;
    if (!this.decoding) this._decodeLoop();
  }
  async _decodeLoop() {
    this.decoding = true;
    try {
      while (this.pending && !this.closed) {
        const bytes = this.pending;
        this.pending = null;
        let bmp;
        try {
          bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        } catch (_) {
          continue;
        }
        if (this.closed) { try { bmp.close(); } catch (_) {} break; }
        if (this.canvas.width !== bmp.width || this.canvas.height !== bmp.height) {
          this.canvas.width = bmp.width;
          this.canvas.height = bmp.height;
        }
        this.ctx.drawImage(bmp, 0, 0);
        this.lastW = bmp.width;
        this.lastH = bmp.height;
        try { bmp.close(); } catch (_) {}
        this.frames++;
        this._stat.frames++;
        this._stat.bytes += bytes.byteLength || bytes.length || 0;
      }
    } finally {
      this.decoding = false;
      if (this.pending && !this.closed) this._decodeLoop();
    }
  }
  sampleMetrics() {
    const t = performance.now();
    const dt = Math.max((t - this._stat.t) / 1000, 0.2);
    const fps = Math.round((this._stat.frames / dt) * 10) / 10;
    const kbps = Math.round((this._stat.bytes * 8) / dt / 1000);
    this._stat = { t, frames: 0, bytes: 0, kbps, fps };
    return { fps, kbps, width: this.lastW, height: this.lastH };
  }
  sendInput(cmd) { if (!this.closed) lanPost(this.id, cmd); }
  sendRaw(obj) { if (!this.closed) lanPost(this.id, obj); }
  sendControl(data) {
    if (this.closed) return false;
    return lanPost(this.id, { kind: 'control', data });
  }
  sendFeedback(data) { if (!this.closed) lanPost(this.id, { kind: 'feedback', data }); }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.closedByUs = true;
    this.state = 'closed';
    this.mediaReady = false;
    this.pending = null;
    this.mgr._releaseProbe(this);
    if (this.canvas) {
      if (this.stream) { try { for (const t of this.stream.getTracks()) t.stop(); } catch (_) {} }
      this.canvas.width = 1;
      this.canvas.height = 1;
      this.canvas = null;
      this.ctx = null;
      this.stream = null;
    }
    try { rd.lanClose(this.id); } catch (_) {}
  }
}

class TransportManager {
  constructor(opts = {}) {
    this.role = opts.role; // 'host' | 'controller'
    this.session = opts.session;
    this.config = opts.config || {};
    this.cloud = opts.cloud || null;
    this.quality = opts.quality || null;
    this.getLocalStream = opts.getLocalStream || (() => null);
    this.onState = opts.onState || (() => {});
    this.onTrack = opts.onTrack || (() => {});
    this.onData = opts.onData || (() => {});
    this.onControl = opts.onControl || (() => {});
    this.onFeedback = opts.onFeedback || (() => {});
    this.onDirective = opts.onDirective || (() => {});
    this.onTransport = opts.onTransport || (() => {});
    this.onMetrics = opts.onMetrics || (() => {});

    this.links = new Map();
    this.activeId = null;
    this.stopped = false;
    this.sessionConnected = false;
    this.lanOnly = false;
    this.lanTarget = null;
    this._timers = [];
    this._lastSwitchAt = 0;
    this._better = { id: '', n: 0 };
    this._highLatency = 0;
    this._lastReconnectAt = 0;
    this._lastFeedbackAt = 0;
    this._recoverTimer = null;
    this._recoverCount = 0;
    this._discovering = false;
    this._probeSeq = 0;
    this._lanRotate = 0;
    this._pathTick = 0;
    this._remoteEnded = false;
    this.mux = null;
    this._openingCloud2 = false;
    this._recovering = false;
  }

  _smart() { return this.config.smartRoute !== false; }
  _autoReconnect() { return this.config.autoReconnect !== false; }
  _threshold() {
    const n = Number(this.config.latencyThreshold);
    return Number.isFinite(n) && n > 0 ? n : 600;
  }
  _hello() {
    return {
      pairId: this.session.pairId,
      longCode: this.session.longCode,
      deviceId: this.config.deviceId || this.session.deviceId,
      deviceName: this.config.deviceName || '',
    };
  }

  /* ---------------- 生命周期 ---------------- */

  async start(bootstrap) {
    this.session = { ...this.session, deviceId: this.config.deviceId || this.session.deviceId };
    if (bootstrap && bootstrap.lanIncoming) {
      this.lanOnly = true;
      const res = await this.adoptIncomingLan(bootstrap.lanIncoming);
      if (!res.accept) throw new Error('局域网直连握手失败');
      if (this.stopped) return;
      this._startLoops();
      return;
    }
    if (bootstrap && bootstrap.lanTarget) {
      this.lanOnly = true;
      this.lanTarget = bootstrap.lanTarget;
      this._startLoops();
      const target = bootstrap.lanTarget;
      await Promise.all([
        this._openLanLink('lan-tcp', target, newLinkId('ltcp')).catch(() => {}),
        this._openLanLink('lan-webrtc', target, newLinkId('lrtc')).catch(() => {}),
      ]);
      if (this.stopped) return;
      const anyAlive = [...this.links.values()].some((l) => l.state === 'ready' || l.state === 'connecting');
      if (!anyAlive) throw new Error('局域网直连失败（对方未开启局域网直连或不在同一网络）');
      return;
    }
    // 云端主线路 + 云端备用线路：任何时刻都至少保持 2 条画面/控制通道同时在线
    await this._openCloudLink('cloud');
    if (this.stopped) return;
    if (this.role === 'controller') this._openSecondaryCloudLink().catch(() => {});
    this._startLoops();
    if (this.role === 'controller' && this._smart()) this._discoverLan().catch(() => {});
    this._refreshActiveUi();
  }

  _startLoops() {
    if (this.stopped || this._timers.length) return;
    this._timers.push(setInterval(() => this._tickPing(), PING_INTERVAL));
    this._timers.push(setInterval(() => this._tickHealth(), HEALTH_INTERVAL));
    this._timers.push(setInterval(() => {
      if (this.stopped) return;
      if (this.role === 'controller' && this._smart()) this._discoverLan().catch(() => {});
    }, DISCOVER_INTERVAL));
    setTimeout(() => { if (!this.stopped) this._tickPing(); }, 350);
  }

  /* ---------------- 建链 ---------------- */

  _ensureMux() {
    if (this.mux || !this.cloud) return this.mux;
    const mux = new CloudMux(this.cloud, this.session);
    mux.onTagActivity = (tag) => {
      if (tag === SECONDARY_TAG && this.role === 'host') this._openSecondaryCloudLink().catch(() => {});
    };
    this.mux = mux;
    return mux;
  }

  async _openCloudLink(id = 'cloud', tag = '') {
    if (this.links.has(id) || !this.cloud) return;
    const mux = this._ensureMux();
    if (!mux) return;
    const adapter = mux.adapter(tag);
    const link = new WebRtcLink(this, {
      kind: 'cloud',
      id,
      label: tag ? '云端信令 · 备用' : LINK_LABELS.cloud,
      signalAdapter: adapter,
      localStream: this.role === 'host' ? this.getLocalStream() : null,
      iceServers: null,
    });
    this.links.set(id, link);
    this._refreshActiveUi();
    try {
      await link.start(this.session);
    } catch (e) {
      if (this.links.get(id) === link) this.links.delete(id);
      link.dispose();
      this._refreshActiveUi();
      throw e;
    }
  }

  async _openSecondaryCloudLink() {
    if (this.stopped || this.lanOnly || !this.cloud || this.links.has('cloud2') || this._openingCloud2) return;
    this._openingCloud2 = true;
    try {
      await this._openCloudLink('cloud2', SECONDARY_TAG);
    } catch (_) {
      /* 备用线路失败不影响主线路 */
    } finally {
      this._openingCloud2 = false;
    }
  }

  async _openLanLink(kind, target, id) {
    if (this.stopped || this.links.has(id)) return;
    const hello = this._hello();
    if (kind === 'lan-tcp') {
      const link = new LanTcpLink(this, { id, role: 'controller', host: target.host, port: target.port, hello, peerDeviceId: this.session.peerDeviceId });
      this.links.set(id, link);
      this._refreshActiveUi();
      let res = null;
      try {
        res = await rd.lanConnect({ linkId: id, proto: 'tcp', host: target.host, port: target.port, hello, timeoutMs: 3500 });
      } catch (_) { res = { ok: false, error: '局域网连接失败' }; }
      if (this.stopped || this.links.get(id) !== link) { try { rd.lanClose(id); } catch (_) {} return; }
      if (!res || !res.ok) { this._dropLink(link, (res && res.error) || 'connect-failed'); return; }
      link.peer = res.peer || null;
      link.state = 'ready';
      link.readyAt = nowMs();
      this._markReady(link);
      return;
    }
    // lan-webrtc：先握手建立本地 TCP 信令通道，再让 RemoteSession 走同一套 SDP/ICE 协商
    const adapter = new LanSignalAdapter(id, this.session.peerDeviceId);
    const link = new WebRtcLink(this, {
      kind: 'lan-webrtc', id, signalAdapter: adapter, iceServers: [], peerDeviceId: this.session.peerDeviceId,
      localStream: this.role === 'host' ? this.getLocalStream() : null,
    });
    this.links.set(id, link);
    this._refreshActiveUi();
    let res = null;
    try {
      res = await rd.lanConnect({ linkId: id, proto: 'webrtc', host: target.host, port: target.port, hello, timeoutMs: 3500 });
    } catch (_) { res = { ok: false, error: '局域网连接失败' }; }
    if (this.stopped || this.links.get(id) !== link) { try { rd.lanClose(id); } catch (_) {} return; }
    if (!res || !res.ok) { this._dropLink(link, (res && res.error) || 'connect-failed'); return; }
    link.peer = res.peer || null;
    try {
      await link.start(this.session);
    } catch (e) {
      if (!this.stopped) this._dropLink(link, (e && e.message) || 'start-failed');
    }
  }

  /* 被控端：接受主控端发起的局域网线路（校验配对身份一致） */
  matchIncoming(info) {
    const h = info && info.hello;
    if (!h || !this.session) return false;
    return h.pairId === this.session.pairId && h.longCode === this.session.longCode && h.deviceId === this.session.peerDeviceId;
  }

  async adoptIncomingLan(info) {
    if (this.stopped || !info) return { accept: false, reason: 'stopped' };
    const linkId = String(info.linkId || '');
    const h = info.hello || {};
    if (!this.matchIncoming(info)) {
      try { rd.lanDecide(linkId, { accept: false, reason: 'forbidden' }); } catch (_) {}
      return { accept: false, reason: 'forbidden' };
    }
    if (this.links.has(linkId)) {
      try { rd.lanDecide(linkId, { accept: false, reason: 'duplicate' }); } catch (_) {}
      return { accept: false, reason: 'duplicate' };
    }
    if (info.proto === 'tcp') {
      const link = new LanTcpLink(this, { id: linkId, role: 'host', hello: h, peerDeviceId: h.deviceId });
      this.links.set(linkId, link);
      try { await rd.lanDecide(linkId, { accept: true }); } catch (_) {}
      link.state = 'ready';
      link.readyAt = nowMs();
      this._markReady(link);
    } else if (info.proto === 'webrtc') {
      const adapter = new LanSignalAdapter(linkId, h.deviceId);
      const link = new WebRtcLink(this, {
        kind: 'lan-webrtc', id: linkId, signalAdapter: adapter, iceServers: [], peerDeviceId: h.deviceId,
        localStream: this.getLocalStream(),
      });
      this.links.set(linkId, link);
      try { await rd.lanDecide(linkId, { accept: true }); } catch (_) {}
      link.start(this.session).catch((e) => this._dropLink(link, (e && e.message) || 'start-failed'));
    } else {
      try { rd.lanDecide(linkId, { accept: false, reason: 'proto' }); } catch (_) {}
      return { accept: false, reason: 'proto' };
    }
    this._refreshActiveUi();
    return { accept: true };
  }

  /* ---------------- 来自主进程的局域网事件 ---------------- */

  onLanMessage(evt) {
    if (this.stopped || !evt) return;
    const link = this.links.get(evt.linkId);
    if (!link) return;
    const msg = evt.msg || {};
    if (link.adapter && msg.kind === 'signal') {
      const s = msg.signal || {};
      link.adapter.push({ from: link.peerDeviceId, type: s.type, data: s.data, sid: s.sid, ts: nowMs() });
      return;
    }
    if (msg.kind === 'linkbye') { this._removeLink(link, 'linkbye'); return; }
    if (msg.kind === 'sessionbye') { this._onRemoteSessionBye(link); return; }
    if (msg.kind === 'control') { this._onLinkControl(link, msg.data); return; }
    if (msg.kind === 'feedback') { this._onLinkFeedback(link, msg.data); return; }
    if (msg.kind === 'directive') { this._onLinkDirective(link, msg.data); return; }
    this._onLinkData(link, msg);
  }

  onLanFrame(evt) {
    if (this.stopped || !evt) return;
    const link = this.links.get(evt.linkId);
    if (link && typeof link.pushFrame === 'function') link.pushFrame(evt.jpeg);
  }

  onLanClosed(evt) {
    if (this.stopped || !evt) return;
    const link = this.links.get(evt.linkId);
    if (!link) return;
    this._handleLinkLoss(link, evt.error || 'closed');
  }

  /* ---------------- 回调分发 ---------------- */

  _onLinkPcChange(link) {
    if (this.stopped) return;
    const active = this.links.get(this.activeId) || null;
    if (this.role === 'controller') {
      if (link && link.id === this.activeId) this._attachQuality(link);
    } else {
      this._attachQuality(active || link);
    }
  }

  _onLinkStream(link, stream) {
    if (this.stopped || !link) return;
    link.stream = stream;
    link.mediaReady = false;
    if (this.role === 'controller') {
      this._watchLinkMedia(link);
      if (link.id === this.activeId) this.onTrack(stream);
    }
  }

  _onLinkData(link, cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    if (link) link.lastSeenAt = nowMs();
    if (cmd.kind === 'linkbye') { this._removeLink(link, 'linkbye'); return; }
    if (cmd.kind === 'sessionbye') { this._onRemoteSessionBye(link); return; }
    this.onData(cmd, link.id);
  }

  _onLinkControl(link, ctrl) {
    if (!ctrl || !ctrl.type) return;
    if (link) link.lastSeenAt = nowMs();
    if (ctrl.type === 'ping') {
      if (link && typeof link.sendControl === 'function') {
        link.sendControl({ type: 'pong', id: ctrl.id, clientTime: ctrl.clientTime, hostTime: nowMs() });
      }
      return;
    }
    if (ctrl.type === 'pong') {
      if (!link) return;
      const sent = link.pingSent.get(ctrl.id);
      if (sent) {
        link.pingSent.delete(ctrl.id);
        const rtt = Math.max(1, nowMs() - sent.ts);
        link.rttSamples.push(rtt);
        if (link.rttSamples.length > 5) link.rttSamples.shift();
        link.rttMs = median(link.rttSamples);
        link.lastPongAt = nowMs();
        if (link.id === this.activeId) this._refreshActiveUi();
        this._evaluate('pong');
      }
      return;
    }
    if (ctrl.type === 'setActiveTransport') {
      if (this.role === 'host') {
        const l = this.links.get(String(ctrl.linkId || ''));
        if (l && l.id !== this.activeId) {
          this.activeId = l.id;
          this._attachQuality(l);
          this._refreshActiveUi();
        }
      }
      return;
    }
    this.onControl(ctrl, link && link.id);
  }

  _onLinkFeedback(link, fb) {
    if (this.role === 'host') this.onFeedback(fb);
  }

  _onLinkDirective(link, d) {
    this.onDirective(d);
  }

  _onRemoteSessionBye(link) {
    if (this.stopped || this._remoteEnded) return;
    this._remoteEnded = true;
    this.onState('remote-bye');
  }

  /* ---------------- 画面预热与切换 ---------------- */

  _releaseProbe(link) {
    const v = link && link._probeVideo;
    if (!v) return;
    link._probeVideo = null;
    try { v.pause(); } catch (_) {}
    try { v.srcObject = null; } catch (_) {}
  }

  _watchLinkMedia(link) {
    if (this.role !== 'controller' || !link.stream) return;
    this._releaseProbe(link);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.autoplay = true;
    try { v.srcObject = link.stream; } catch (_) {}
    link._probeVideo = v;
    link._vf = 0;
    link._frameAt = 0;
    const stream = link.stream;
    try { v.play().catch(() => {}); } catch (_) {}
    waitVideoFrames(v, 4000).then((ok) => {
      if (this.stopped || link._probeVideo !== v || link.stream !== stream) return;
      if (!ok) return;
      link.mediaReady = true;
      try {
        const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
        link._vf = q ? q.totalVideoFrames : (v.webkitDecodedFrameCount || 0);
      } catch (_) {}
      link._frameAt = nowMs();
      this._evaluate('media');
    });
  }

  // 候选线路画面已在后台解码就绪：先在 #prewarmVideo 中播放并淡入盖住旧画面，再切主 video、淡出遮罩
  async _seamlessSwitch(link) {
    const pre = document.getElementById('prewarmVideo');
    const main = document.getElementById('remoteVideo');
    if (!pre || !main) { this.onTrack(link.stream); return; }
    try { pre.srcObject = link.stream; } catch (_) {}
    try { await pre.play(); } catch (_) {}
    const ok = await waitVideoFrames(pre, 900);
    if (this.stopped || this.activeId !== link.id) {
      try { pre.srcObject = null; } catch (_) {}
      return;
    }
    if (!ok) { this.onTrack(link.stream); return; }
    pre.classList.add('show');
    await sleep(200);
    if (this.stopped || this.activeId !== link.id) {
      pre.classList.remove('show');
      try { pre.srcObject = null; } catch (_) {}
      return;
    }
    this.onTrack(link.stream);
    try { await main.play(); } catch (_) {}
    await waitVideoFrames(main, 800);
    pre.classList.remove('show');
    setTimeout(() => {
      if (pre.srcObject === link.stream) { try { pre.srcObject = null; } catch (_) {} }
    }, 280);
  }

  _isUsable(l) {
    if (!l || l.state !== 'ready') return false;
    const now = nowMs();
    // 旧版安卓/网页端只发 ping、不回 pong：把收到的对端 ping/输入等任意消息也视为存活信号
    const aliveAt = Math.max(l.lastPongAt || 0, l.lastSeenAt || 0);
    if (!aliveAt && l.readyAt && now - l.readyAt > PONG_TIMEOUT) return false;
    if (aliveAt && now - aliveAt > PONG_TIMEOUT * 2) return false;
    if (this.role === 'controller' && !l.mediaReady) return false;
    return true;
  }

  _pickBest(list) {
    if (!list || !list.length) return null;
    return list.slice().sort((a, b) => {
      const ra = a.rttMs > 0 ? a.rttMs : 1e9;
      const rb = b.rttMs > 0 ? b.rttMs : 1e9;
      if (Math.abs(ra - rb) > 1.5) return ra - rb;
      const ka = KIND_PRIORITY[a.kind] ?? 3;
      const kb = KIND_PRIORITY[b.kind] ?? 3;
      if (ka !== kb) return ka - kb;
      return ra - rb;
    })[0];
  }

  _labelFor(link) {
    if (!link) return '--';
    if (link.kind === 'cloud' && link.pathLabel) return link.pathLabel;
    return link.label;
  }

  _refreshActiveUi() {
    const active = this.links.get(this.activeId) || null;
    const links = [...this.links.values()].map((l) => ({
      id: l.id,
      kind: l.kind,
      label: this._labelFor(l),
      state: l.state,
      mediaReady: Boolean(l.mediaReady),
      rttMs: Math.round(l.rttMs || 0),
      active: l.id === this.activeId,
    }));
    try {
      this.onTransport({
        activeId: this.activeId || '',
        kind: active ? active.kind : '',
        label: active ? this._labelFor(active) : '--',
        rttMs: active ? Math.round(active.rttMs || 0) : 0,
        links,
      });
    } catch (_) {}
  }

  _markReady(link) {
    if (this.stopped || !link || this.links.get(link.id) !== link) return;
    if (link.state !== 'ready') {
      link.state = 'ready';
      link.readyAt = link.readyAt || nowMs();
      if (this.role === 'controller' && link.stream && !link.mediaReady && !link._probeVideo) this._watchLinkMedia(link);
      this._refreshActiveUi();
    }
    this._evaluate('ready');
  }

  _activate(link, reason) {
    if (this.stopped || !link) return;
    const prev = this.activeId ? this.links.get(this.activeId) : null;
    if (prev && prev.id === link.id) {
      if (this.role === 'controller' && prev.stream) {
        prev._applied = true;
        this.onTrack(prev.stream);
      }
      this._refreshActiveUi();
      return;
    }
    this.activeId = link.id;
    this._lastSwitchAt = nowMs();
    this._highLatency = 0;
    this._attachQuality(link);
    const notify = () => {
      if (this.stopped || this.activeId !== link.id) return;
      const first = !this.sessionConnected;
      this.sessionConnected = true;
      if (first) this.onState('connected');
      this._refreshActiveUi();
      if (reason === 'better' || reason === 'failover') {
        if (typeof link.sendControl === 'function') link.sendControl({ type: 'setActiveTransport', linkId: link.id });
        this.onState('switched', { reason, kind: link.kind, label: this._labelFor(link), rttMs: Math.round(link.rttMs || 0) });
      }
    };
    const applyAndNotify = () => {
      if (this.stopped || this.activeId !== link.id) return;
      if (this.role === 'controller' && link.stream) this.onTrack(link.stream);
      notify();
    };
    if (this.role === 'controller' && reason === 'better' && prev && prev.stream && link.stream) {
      this._seamlessSwitch(link).then(notify).catch(() => applyAndNotify());
    } else {
      applyAndNotify();
    }
  }

  _evaluate(reason) {
    if (this.stopped) return;
    const usable = [...this.links.values()].filter((l) => this._isUsable(l));
    const cur = this.activeId ? this.links.get(this.activeId) : null;
    const curOk = cur && this._isUsable(cur);
    if (!curOk) {
      const best = this._pickBest(usable);
      if (best) {
        this._activate(best, cur ? 'failover' : 'initial');
        return;
      }
      if (cur && this.sessionConnected && this._autoReconnect()) this._scheduleRecover();
      return;
    }
    if (this.role !== 'controller') return;
    const candidate = this._pickBest(usable.filter((l) => l.id !== cur.id && l.rttMs > 0));
    if (!candidate || !(cur.rttMs > 0)) { this._better = { id: '', n: 0 }; return; }
    if (nowMs() - this._lastSwitchAt < SWITCH_COOLDOWN) return;
    const improve = candidate.rttMs < cur.rttMs * 0.72 - 1.5;
    const urgent = cur.rttMs > Math.max(100, this._threshold() * 0.4) && candidate.rttMs < cur.rttMs * 0.8;
    if (improve || urgent) {
      if (this._better.id === candidate.id) this._better.n++;
      else this._better = { id: candidate.id, n: 1 };
      if (this._better.n >= 2) {
        this._better = { id: '', n: 0 };
        this._activate(candidate, 'better');
      }
    } else {
      this._better = { id: '', n: 0 };
    }
  }

  /* ---------------- 故障与恢复 ---------------- */

  _handleLinkLoss(link, reason) {
    if (!link) return;
    const wasActive = link.id === this.activeId;
    if (this.links.get(link.id) === link) this.links.delete(link.id);
    try { link.dispose(); } catch (_) {}
    if (wasActive) this.activeId = null;
    this._refreshActiveUi();
    const usable = [...this.links.values()].filter((l) => this._isUsable(l));
    const best = this._pickBest(usable);
    if (best) {
      this._activate(best, wasActive ? 'failover' : 'initial');
      return;
    }
    const cur = this.activeId ? this.links.get(this.activeId) : null;
    if (cur && this._isUsable(cur)) return; // 主线路仍可用
    if (this.sessionConnected) {
      if (this._autoReconnect()) this._scheduleRecover();
      else this.onState('failed');
    } else if (this._autoReconnect()) {
      this._scheduleRecover();
    } else {
      this.onState('failed');
    }
  }

  _dropLink(link, reason) {
    if (!link) return;
    if (this.links.get(link.id) === link) this.links.delete(link.id);
    try { link.dispose(); } catch (_) {}
    this._refreshActiveUi();
  }

  _markFailed(link, reason) {
    if (!link || this.links.get(link.id) !== link) return;
    if (this.activeId === link.id) {
      this._handleLinkLoss(link, reason);
      return;
    }
    this._dropLink(link, reason);
  }

  _removeLink(link, reason) {
    if (!link || this.links.get(link.id) !== link) return;
    const wasActive = link.id === this.activeId;
    this.links.delete(link.id);
    try { link.dispose(); } catch (_) {}
    if (wasActive) {
      this.activeId = null;
      const usable = [...this.links.values()].filter((l) => this._isUsable(l));
      const best = this._pickBest(usable);
      if (best) this._activate(best, 'failover');
      else if (this.sessionConnected) {
        if (this._autoReconnect()) this._scheduleRecover();
        else this.onState('failed');
      }
    }
    this._refreshActiveUi();
  }

  _scheduleRecover() {
    if (this._recoverTimer || this._recovering || this.stopped) return;
    this._recoverCount = 0;
    const attempt = async () => {
      this._recoverTimer = null;
      if (this.stopped) return;
      if ([...this.links.values()].some((l) => this._isUsable(l))) { this._evaluate('recover'); return; }
      this._recovering = true;
      try {
        this._recoverCount++;
        this.onState('recovering');
        if (!this.lanOnly && this.cloud) {
          if (!this.links.has('cloud')) this._openCloudLink('cloud').catch(() => {});
          if (this.role === 'controller' && !this.links.has('cloud2')) this._openSecondaryCloudLink().catch(() => {});
        }
        if (this.role === 'controller' && this._smart()) this._discoverLan().catch(() => {});
        await sleep(2200);
        if (this.stopped) return;
        if ([...this.links.values()].some((l) => this._isUsable(l))) { this._recovering = false; this._evaluate('recover'); return; }
        if (this._recoverCount >= 3) { this._recovering = false; this.onState('failed'); return; }
        this._recoverTimer = setTimeout(attempt, 300);
      } finally {
        this._recovering = false;
      }
    };
    this._recoverTimer = setTimeout(attempt, 800);
  }

  /* ---------------- 周期探测 ---------------- */

  _tickPing() {
    if (this.stopped) return;
    for (const link of this.links.values()) {
      if (link.state !== 'ready' || typeof link.sendControl !== 'function') continue;
      if (link.pingSent.size > 10) link.pingSent.clear();
      const id = `${link.id}#${++this._probeSeq}`;
      const ts = nowMs();
      link.pingSent.set(id, { ts });
      let sent = false;
      try { sent = link.sendControl({ type: 'ping', id, clientTime: ts }); } catch (_) { sent = false; }
      if (sent === false) link.pingSent.delete(id);
    }
    this._refreshActiveUi();
  }

  _tickHealth() {
    if (this.stopped) return;
    const t = nowMs();
    for (const link of this.links.values()) {
      if (link.state !== 'ready') continue;
      if (this.role === 'controller' && link._probeVideo) {
        const v = link._probeVideo;
        let n = 0;
        try {
          const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : null;
          n = q ? q.totalVideoFrames : (v.webkitDecodedFrameCount || 0);
        } catch (_) {}
        if (n > (link._vf || 0)) {
          link._vf = n;
          link._frameAt = t;
          if (!link.mediaReady) link.mediaReady = true;
        } else if (link.mediaReady && t - (link._frameAt || link.readyAt || t) > 5000) {
          // 画面 5 秒没有新帧：判定该线路卡死，触发故障切换
          link.mediaReady = false;
        }
      }
    }
    if (this.role === 'controller') {
      const active = this.links.get(this.activeId);
      if (active && active.kind === 'lan-tcp' && active.state === 'ready' && this.sessionConnected) {
        const m = active.sampleMetrics();
        const report = {
          bitrateKbps: m.kbps,
          fps: m.fps,
          rttMs: Math.round(active.rttMs || 0),
          lossPct: 0,
          width: m.width,
          height: m.height,
          tier: (typeof tierOf === 'function') ? tierOf(m.kbps * 1000, 1, m.fps) : '--',
          codec: 'JPEG',
        };
        this.onMetrics(report);
        if (t - this._lastFeedbackAt > 1500) {
          this._lastFeedbackAt = t;
          active.sendFeedback({ rttMs: report.rttMs, lossPct: 0, availIn: Math.max(m.kbps * 1000 * 1.4, 1000000), fps: m.fps });
        }
      }
      if (active && active.state === 'ready' && active.rttMs > 0 && active.rttMs > this._threshold()) {
        this._highLatency++;
        if (this._highLatency >= 3) {
          this._highLatency = 0;
          const alt = [...this.links.values()].some((l) => l.id !== active.id && this._isUsable(l) && l.rttMs > 0 && l.rttMs < active.rttMs * 0.8);
          if (!alt && this._autoReconnect() && t - this._lastReconnectAt > RECONNECT_MIN_INTERVAL) {
            this._lastReconnectAt = t;
            this.reconnect(true).catch(() => {});
          }
        }
      } else {
        this._highLatency = 0;
      }
    }
    this._pathTick++;
    if (this.role === 'controller' && this._pathTick % 3 === 0) this._probeCloudPath().catch(() => {});
    this._evaluate('health');
  }

  async _probeCloudPath() {
    const active = this.links.get(this.activeId);
    const link = (active && active.kind === 'cloud' && active.pc) ? active : (this.links.get('cloud') || this.links.get('cloud2'));
    if (!link || !link.pc) return;
    const pc = link.pc;
    let stats;
    try { stats = await pc.getStats(); } catch (_) { return; }
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated) pair = s;
    });
    if (!pair) return;
    let localCand = null;
    let remoteCand = null;
    stats.forEach((s) => {
      if (s.type === 'local-candidate' && s.id === pair.localCandidateId) localCand = s;
      if (s.type === 'remote-candidate' && s.id === pair.remoteCandidateId) remoteCand = s;
    });
    const types = [remoteCand && remoteCand.candidateType, localCand && localCand.candidateType].filter(Boolean);
    let type = 'unknown';
    if (types.includes('relay')) type = 'relay';
    else if (types.includes('host')) type = 'host';
    else if (types.length) type = 'srflx';
    const label = PATH_LABELS[type] || PATH_LABELS.unknown;
    if (link.pathLabel !== label) {
      link.pathLabel = label;
      this._refreshActiveUi();
    }
  }

  async _discoverLan() {
    if (this.role !== 'controller' || !this._smart() || this._discovering || this.stopped) return;
    if (typeof rd.lanDiscover !== 'function') return;
    if (this.lanOnly && this.lanTarget) {
      for (const kind of ['lan-tcp', 'lan-webrtc']) {
        const has = [...this.links.values()].some((l) => l.kind === kind && (l.state === 'ready' || l.state === 'connecting'));
        if (!has) this._openLanLink(kind, this.lanTarget, newLinkId(kind === 'lan-tcp' ? 'ltcp' : 'lrtc')).catch(() => {});
      }
      return;
    }
    this._discovering = true;
    try {
      const hosts = await rd.lanDiscover({ timeoutMs: 500 });
      if (this.stopped || !Array.isArray(hosts)) return;
      const mine = hosts
        .filter((h) => h && h.deviceId === this.session.peerDeviceId && Number(h.port) > 0 && h.host)
        .sort((a, b) => (a.rttMs || 9999) - (b.rttMs || 9999));
      if (!mine.length) return;
      const hasTcp = [...this.links.values()].some((l) => l.kind === 'lan-tcp' && (l.state === 'ready' || l.state === 'connecting'));
      const hasRtc = [...this.links.values()].some((l) => l.kind === 'lan-webrtc' && (l.state === 'ready' || l.state === 'connecting'));
      if (hasTcp && hasRtc) return;
      const target = mine[(this._lanRotate++) % mine.length];
      if (!hasTcp) this._openLanLink('lan-tcp', target, newLinkId('ltcp')).catch(() => {});
      if (!hasRtc) this._openLanLink('lan-webrtc', target, newLinkId('lrtc')).catch(() => {});
    } catch (_) {
      /* ignore */
    } finally {
      this._discovering = false;
    }
  }

  /* ---------------- 自适应画质挂载 ---------------- */

  _attachQuality(link) {
    if (!this.quality) return;
    if (this.role === 'controller') {
      if (link && link.pc) {
        if (this.quality.pc !== link.pc) this.quality.attach(link.pc, null, null);
      } else {
        this.quality.detach();
      }
      return;
    }
    let target = (link && link.pc) ? link : null;
    if (!target) {
      for (const l of this.links.values()) {
        if (l.kind === 'cloud' && l.pc) { target = l; break; }
      }
    }
    if (!target) {
      for (const l of this.links.values()) {
        if (l.pc) { target = l; break; }
      }
    }
    if (target && target.pc) {
      const pc = target.pc;
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video') || null;
      if (this.quality.pc !== pc || this.quality.sender !== sender || !this.quality.timer) {
        this.quality.attach(pc, sender, sender ? sender.track : null);
      }
    } else {
      this.quality.detach();
    }
  }

  /* ---------------- 对外接口（与 RemoteSession 对齐，供 app.js 调用） ---------------- */

  async reconnect(notifyPeer = true) {
    const clouds = [...this.links.values()].filter((l) => l.kind === 'cloud' && l.rs);
    if (clouds.length) {
      await Promise.all(clouds.map((l) => l.rs.reconnect(this.role === 'controller' ? notifyPeer : false).catch(() => {})));
      return;
    }
    if (this.role === 'controller') {
      this._discoverLan().catch(() => {});
      this._scheduleRecover();
    }
  }

  sendInput(cmd, unreliable = false) {
    const active = this.links.get(this.activeId);
    const link = (active && active.state === 'ready') ? active : [...this.links.values()].find((l) => l.state === 'ready');
    if (link) link.sendInput(cmd, unreliable);
  }

  sendControl(data) {
    let any = false;
    for (const l of this.links.values()) {
      if (l.state !== 'ready') continue;
      try { if (l.sendControl(data) !== false) any = true; } catch (_) {}
    }
    return any;
  }

  sendFeedback(data) {
    const active = this.links.get(this.activeId);
    if (active && active.state === 'ready') active.sendFeedback(data);
  }

  post(type, data) {
    const cloud = this.links.get('cloud');
    if (cloud && cloud.state === 'ready' && cloud.rs) return cloud.post(type, data);
    const wr = [...this.links.values()].find((l) => l.rs && l.state === 'ready');
    if (wr) return wr.post(type, data);
    if (type === 'quality') {
      const active = this.links.get(this.activeId);
      if (active && typeof active.sendRaw === 'function') {
        active.sendRaw({ kind: 'directive', data });
        return Promise.resolve();
      }
    }
    return Promise.resolve();
  }

  replaceLocalTrack(track) {
    for (const l of this.links.values()) {
      if (!l.pc) continue;
      try {
        for (const sender of l.pc.getSenders()) {
          if (sender.track && sender.track.kind === 'video') sender.replaceTrack(track).catch(() => {});
        }
      } catch (_) {}
    }
    if (this.role === 'host' && this.quality) {
      this.quality.pc = null;
      this._attachQuality(this.links.get(this.activeId));
    }
  }

  setSmartRoute(on) {
    this.config.smartRoute = on !== false;
    if (!this._smart()) {
      for (const l of [...this.links.values()]) {
        if (l.kind !== 'cloud') this._removeLink(l, 'smart-off');
      }
    } else if (this.role === 'controller' && !this.stopped) {
      this._discoverLan().catch(() => {});
    }
    this._refreshActiveUi();
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this._timers) { clearInterval(t); clearTimeout(t); }
    this._timers = [];
    if (this._recoverTimer) { clearTimeout(this._recoverTimer); this._recoverTimer = null; }
    const links = [...this.links.values()];
    if (!this._remoteEnded) {
      const jobs = [];
      for (const l of links) {
        if (l.rs && l.state === 'ready') {
          jobs.push(Promise.race([l.rs.post('bye', {}).catch(() => {}), sleep(900)]));
        } else if (l.kind === 'lan-tcp') {
          try { l.sendRaw({ kind: 'sessionbye' }); } catch (_) {}
        }
      }
      if (jobs.length) await Promise.race([Promise.all(jobs), sleep(1100)]);
      if (links.some((l) => l.kind === 'lan-tcp')) await sleep(60);
    }
    for (const l of links) { try { l.dispose(); } catch (_) {} }
    this.links.clear();
    this.activeId = null;
    if (this.mux) { try { this.mux.close(); } catch (_) {} this.mux = null; }
    if (this.quality) this.quality.detach();
    const pre = document.getElementById('prewarmVideo');
    if (pre) {
      pre.classList.remove('show');
      try { pre.srcObject = null; } catch (_) {}
    }
  }
}

window.TransportManager = TransportManager;
window.LINK_LABELS = LINK_LABELS;
