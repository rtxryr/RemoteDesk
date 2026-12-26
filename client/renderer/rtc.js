'use strict';

const DEFAULT_STUN = [
  'stun:stun.miwifi.com:3478',
  'stun:stun.qq.com:3478',
  'stun:stun.cloudflare.com:3478',
];
// 公共 TURN 仅作 NAT 打洞失败时的中继兜底（ICE 自动优先直连，直连通就不会走中继）
const DEFAULT_TURN = [
  { urls: ['turn:openrelay.metered.ca:80', 'turn:openrelay.metered.ca:443', 'turns:openrelay.metered.ca:443'], username: 'openrelayproject', credential: 'openrelayproject' },
];

class RemoteSession {
  constructor(opts) {
    this.cloud = opts.cloud;
    this.config = opts.config;
    this.role = opts.role;            // 'host' | 'controller'
    this.localStream = opts.localStream || null;
    this.onState = opts.onState || (() => {});
    this.onTrack = opts.onTrack || (() => {});
    this.onData = opts.onData || (() => {});
    this.onFeedback = opts.onFeedback || (() => {});
    this.onDirective = opts.onDirective || (() => {});
    this.onControl = opts.onControl || (() => {});
    this.onPcChange = opts.onPcChange || null;
    this.quality = opts.quality || null;
    this.iceServersOverride = Array.isArray(opts.iceServers) ? opts.iceServers : null;

    this.pc = null;
    this.active = false;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;
    this.reliable = null;
    this.unreliable = null;
    this.signalAbort = null;
    this.session = null;
    this.statsPoll = null;
    this.lastFeedbackSent = 0;
    this.sid = '';
    this.peerSid = '';
    this.pendingIce = [];
    this.lastOfferSentAt = 0;
    this.lastHelloBeatAt = 0;
    this.lastHelloOfferAt = 0;
    this.negTimer = null;
    this.discTimer = null;
    this.reconnecting = false;
  }

  buildIceServers() {
    const list = DEFAULT_STUN.map((urls) => ({ urls }));
    for (const t of DEFAULT_TURN) list.push({ urls: t.urls.slice(), username: t.username, credential: t.credential });
    const c = this.config || {};
    if (c.turnUrl) {
      list.push({ urls: c.turnUrl, username: c.turnUser || '', credential: c.turnPass || '' });
    }
    return list;
  }

  async start(session) {
    this.session = { ...session, deviceId: session.deviceId || this.config?.deviceId || '' };
    const deviceId = this.session.deviceId;
    const peerDeviceId = this.session.peerDeviceId || '';
    this.polite = (this.role === 'controller'); // host 主动发 offer（impolite），controller 为 polite（标准完美协商）
    this.sid = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    this.peerSid = '';
    this.pendingIce = [];
    this.lastOfferSentAt = 0;
    this.lastHelloBeatAt = 0;
    this.lastHelloOfferAt = 0;
    this.active = true;
    this.startedAt = Date.now();

    this.setupPc();

    this.signalAbort = new AbortController();
    this.signalLoop();
    clearInterval(this.negTimer);
    this.negTimer = setInterval(() => { this.negotiationTick().catch(() => {}); }, 1500);
    if (this.quality) {
      const sender = this.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      this.quality.attach(this.pc, sender || null, sender?.track || null);
    }
    // 通知对端已上线，可立即开始协商
    await this.post('hello', { role: this.role, deviceName: this.config?.deviceName });
    return this;
  }

  setupPc() {
    const pc = new RTCPeerConnection({
      iceServers: this.iceServersOverride !== null ? this.iceServersOverride : this.buildIceServers(),
      iceCandidatePoolSize: this.iceServersOverride !== null ? 0 : 8,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.pc = pc;
    this.onState('connecting');

    pc.onicecandidate = ({ candidate }) => {
      if (candidate && this.active && this.pc === pc) {
        this.post('ice', candidate.toJSON()).catch(() => {});
      }
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const s = pc.connectionState;
      if (this.discTimer) { clearTimeout(this.discTimer); this.discTimer = null; }
      if (s === 'connected') {
        this.onState('connected');
      } else if (s === 'failed' || s === 'closed') {
        if (this.active) this.onState('failed', s);
      } else if (s === 'disconnected') {
        // 网络抖动常会短暂 disconnected 后自愈：给 3 秒观察窗口，避免误判为断线
        this.discTimer = setTimeout(() => {
          if (this.pc === pc && this.active && pc.connectionState !== 'connected') this.onState('failed', 'disconnected');
        }, 3000);
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.iceConnectionState === 'failed' && this.active) {
        try { pc.restartIce(); } catch (_) {}
        this.lastOfferSentAt = 0; // 允许下一次 tick 立即补发新 offer 重新收集候选
      }
    };
    pc.ontrack = (ev) => {
      if (this.pc !== pc) return;
      this.applyCodecPreference();
      if (ev.streams && ev.streams[0]) this.onTrack(ev.streams[0]);
    };
    pc.ondatachannel = (ev) => { if (this.pc === pc) this.bindChannel(ev.channel); };
    pc.onnegotiationneeded = async () => {
      if (!this.active || this.pc !== pc) return;
      try {
        this.makingOffer = true;
        this.lastOfferSentAt = Date.now();
        await pc.setLocalDescription();
        if (this.active && this.pc === pc && pc.localDescription) await this.post('offer', pc.localDescription);
      } catch (e) {
        console.warn('[rtc] negotiation failed', e.message);
      } finally {
        this.makingOffer = false;
      }
    };

    if (this.role === 'host') {
      // 被控端创建数据通道与视频轨道，主动发起 Offer
      this.bindChannel(pc.createDataChannel('input', { ordered: true }));
      this.bindChannel(pc.createDataChannel('move', { ordered: false, maxRetransmits: 0 }));
      if (this.localStream) {
        for (const track of this.localStream.getVideoTracks()) {
          track.contentHint = 'detail'; // 优化屏幕文字锐度
          pc.addTrack(track, this.localStream);
          this.applyCodecPreference();
        }
      }
    }
    if (this.onPcChange) {
      try { this.onPcChange(pc); } catch (_) {}
    }
    return pc;
  }

  // 延迟极高或 ICE 失败时重建连接
  async reconnect(notifyPeer = true) {
    if (!this.session || !this.active || this.reconnecting) return;
    this.reconnecting = true;
    try {
      if (notifyPeer) {
        try { await this.post('reconnect', { reason: 'high-latency' }); } catch (_) {}
      }
      this.sid = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      this.peerSid = '';
      this.pendingIce = [];
      this.lastOfferSentAt = 0;
      this.lastHelloBeatAt = 0;
      this.lastHelloOfferAt = 0;
      if (this.discTimer) { clearTimeout(this.discTimer); this.discTimer = null; }
      const old = this.pc;
      this.pc = null;
      this.reliable = null;
      this.unreliable = null;
      this.makingOffer = false;
      this.ignoreOffer = false;
      this.isSettingRemoteAnswerPending = false;
      if (old) { try { old.close(); } catch (_) {} }
      await new Promise((r) => setTimeout(r, 250));
      if (!this.active) return;
      this.setupPc();
      if (this.quality) {
        const sender = this.pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        this.quality.attach(this.pc, sender || null, sender?.track || null);
      }
      await this.post('hello', { role: this.role, deviceName: this.config?.deviceName });
    } finally {
      this.reconnecting = false;
    }
  }

  applyCodecPreference() {
    try {
      const transceivers = this.pc.getTransceivers().filter(t => !t.stopped);
      if (!transceivers.length || typeof transceivers[0].setCodecPreferences !== 'function') return;
      const codecs = RTCRtpSender.getCapabilities('video')?.codecs || [];
      const pref = (this.config?.codec || 'auto').toUpperCase();
      // 本机及多数桌面端 H264 仅有 level 3.1 软编码，2K 分辨率帧率与清晰度远逊于 VP8
      const order = pref === 'auto' ? ['VP8', 'VP9', 'H264'] : [pref, 'VP8', 'VP9', 'H264'];
      const isHighH264 = (c) => {
        if (!c.mimeType.toUpperCase().endsWith('/H264')) return false;
        const m = (c.sdpFmtpLine || '').match(/profile-level-id=([0-9a-fA-F]{6})/);
        if (!m) return true;
        const p = parseInt(m[1].slice(0, 2), 16);
        const lv = parseInt(m[1].slice(4, 6), 16);
        return p !== 0x42 && lv >= 0x28;
      };
      const sorted = [];
      for (const name of order) {
        const group = codecs.filter(c => c.mimeType.toUpperCase().endsWith('/' + name));
        // 同编码下 High/Main profile 排最前，其余保持原顺序
        group.sort((a, b) => Number(isHighH264(b)) - Number(isHighH264(a)));
        for (const c of group) if (!sorted.includes(c)) sorted.push(c);
      }
      for (const c of codecs) if (!sorted.includes(c)) sorted.push(c);
      for (const t of transceivers) t.setCodecPreferences(sorted);
    } catch (e) {
      console.warn('[rtc] codec preference skipped:', e.message);
    }
  }

  bindChannel(ch) {
    if (ch.label === 'move') this.unreliable = ch;
    else this.reliable = ch;
    ch.onmessage = (ev) => {
      if (ch !== this.reliable && ch !== this.unreliable) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.kind === 'feedback') this.onFeedback(msg.data);
      else if (msg.kind === 'directive') this.onDirective(msg.data);
      else if (msg.kind === 'control') this.onControl(msg.data);
      else this.onData(msg);
    };
    ch.onopen = () => {
      if (ch !== this.reliable && ch !== this.unreliable) return;
      this.onState(this.pc?.connectionState === 'connected' ? 'connected' : 'channel-open');
    };
  }

  async post(type, data) {
    if (!this.active || !this.session) return;
    const { pairId, longCode, deviceId } = this.session;
    // RTCSessionDescription / RTCIceCandidate 是 WebRTC 平台对象，直接跨 Electron IPC 克隆会变成空对象（SDP 丢失），
    // 导致对端收到 data:{} 无法 setRemoteDescription；发信号前统一转成纯对象。
    let plain = data;
    if ((type === 'offer' || type === 'answer') && data && typeof data === 'object') {
      plain = { type: String(data.type || type), sdp: String(data.sdp || '') };
    } else if (data && typeof data === 'object' && typeof data.toJSON === 'function') {
      try { plain = data.toJSON(); } catch (_) { plain = data; }
    }
    return this.cloud.postSignal({ pairId, longCode, from: deviceId, type, data: plain, sid: this.sid });
  }

  // 未连通期间定期心跳与补发 offer：防止首次 offer/answer 丢失导致永久卡死
  async negotiationTick() {
    if (!this.active || !this.pc || !this.session) return;
    const pc = this.pc;
    if (pc.connectionState === 'connected' || pc.connectionState === 'closed') return;
    const now = Date.now();
    if (now - this.lastHelloBeatAt > 4000) {
      this.lastHelloBeatAt = now;
      await this.post('hello', { role: this.role, deviceName: this.config?.deviceName }).catch(() => {});
    }
    if (this.role === 'host' && !this.makingOffer && (pc.signalingState === 'stable' || pc.signalingState === 'have-local-offer')) {
      if (now - this.lastOfferSentAt > 3500 && now - this.startedAt > 1500) {
        await this.sendOfferNow(pc.signalingState === 'stable');
      }
    }
  }

  async sendOfferNow(createNew) {
    if (!this.pc || !this.active || this.makingOffer) return;
    const pc = this.pc;
    try {
      this.makingOffer = true;
      this.lastOfferSentAt = Date.now();
      if (createNew || !pc.localDescription) {
        if (pc.signalingState === 'have-local-offer' && !createNew) {
          // already have pending local offer, just re-post below
        } else {
          await pc.setLocalDescription();
        }
      }
      if (this.active && pc.localDescription) await this.post('offer', pc.localDescription);
    } catch (e) {
      // non-fatal, next tick retries
    } finally {
      this.makingOffer = false;
    }
  }

  async flushIce() {
    if (!this.pc || !this.pc.remoteDescription || !this.pc.remoteDescription.type) return;
    const list = this.pendingIce.splice(0);
    for (const c of list) {
      try { await this.pc.addIceCandidate(c); } catch (_) {}
    }
  }

  async signalLoop() {
    const abort = this.signalAbort;
    const { pairId, longCode, deviceId } = this.session;
    while (this.active && !abort.signal.aborted) {
      try {
        const res = await this.cloud.getSignal({ pairId, longCode, deviceId, wait: 20 }, abort.signal);
        if (!this.active) break;
        for (const m of res.messages || []) {
          if (m.from && m.from === deviceId) continue;
          if (!m.sid && m.ts && this.startedAt && Number(m.ts) < this.startedAt - 8000) continue;
          await this.handleSignal(m);
        }
      } catch (e) {
        if (!this.active || abort.signal.aborted) break;
        console.warn('[rtc] signal poll error:', e.message);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }

  async handleSignal(m) {
    if (!this.pc || !this.active) return;
    const pc = this.pc;
    if (!m || !m.type) return;
    if (m.from && m.from === this.session.deviceId) return;

    // 会话编号隔离：丢弃上一轮连接残留的 answer/ice；对端重启连接时（新 hello/offer）跟随新会话
    const msgSid = typeof m.sid === 'string' ? m.sid : '';
    if (msgSid) {
      if (!this.peerSid) this.peerSid = msgSid;
      else if (msgSid !== this.peerSid) {
        if ((m.type === 'hello' || m.type === 'offer') && pc.connectionState !== 'connected') {
          this.peerSid = msgSid;
          this.pendingIce = [];
        } else {
          return;
        }
      }
    }

    try {
      if (m.type === 'hello') {
        if (this.role === 'host' && !this.makingOffer && pc.connectionState !== 'connected' &&
            (pc.signalingState === 'stable' || pc.signalingState === 'have-local-offer')) {
          const now = Date.now();
          if (!this.lastHelloOfferAt || now - this.lastHelloOfferAt > 3000) {
            this.lastHelloOfferAt = now;
            await this.sendOfferNow(pc.signalingState === 'stable');
          }
        }
      } else if (m.type === 'offer' || m.type === 'answer') {
        const desc = m.data;
        if (!desc || !desc.type) return;
        if (desc.type === 'answer' && pc.signalingState !== 'have-local-offer') return; // 忽略迟到/重复 answer
        const readyForOffer = !this.makingOffer && (pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
        const offerCollision = desc.type === 'offer' && !readyForOffer;
        this.ignoreOffer = !this.polite && offerCollision;
        if (this.ignoreOffer) return;
        this.isSettingRemoteAnswerPending = desc.type === 'answer';
        try {
          await pc.setRemoteDescription(desc);
        } finally {
          this.isSettingRemoteAnswerPending = false;
        }
        this.applyCodecPreference();
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          if (this.active && pc.localDescription) await this.post('answer', pc.localDescription);
        }
        await this.flushIce();
      } else if (m.type === 'ice') {
        if (!m.data || !m.data.candidate) return;
        if (!pc.remoteDescription || !pc.remoteDescription.type) {
          this.pendingIce.push(m.data);
          if (this.pendingIce.length > 256) this.pendingIce.shift();
        } else {
          try { await pc.addIceCandidate(m.data); } catch (_) { /* 忽略已失效的旧候选 */ }
        }
      } else if (m.type === 'bye') {
        this.onState('remote-bye', (m.data && typeof m.data === 'object') ? m.data : {});
      } else if (m.type === 'quality') {
        this.onDirective(m.data);
      } else if (m.type === 'reconnect') {
        this.reconnect(false).catch(() => {});
      }
    } catch (e) {
      console.warn('[rtc] handle signal', m.type, e.message);
    }
  }

  sendInput(cmd, unreliable = false) {
    const ch = unreliable ? this.unreliable : this.reliable;
    if (ch && ch.readyState === 'open') {
      try { ch.send(JSON.stringify(cmd)); } catch (_) {}
    }
  }

  sendControl(data) {
    const ch = this.reliable;
    if (ch && ch.readyState === 'open') {
      try { ch.send(JSON.stringify({ kind: 'control', data })); return true; } catch (_) {}
    }
    return false;
  }

  sendFeedback(data) {
    const now = Date.now();
    if (now - this.lastFeedbackSent < 1200) return;
    this.lastFeedbackSent = now;
    const ch = this.reliable;
    if (ch && ch.readyState === 'open') {
      try { ch.send(JSON.stringify({ kind: 'feedback', data })); } catch (_) {}
    }
  }

  async stop() {
    if (!this.active) return;
    // 先发 bye（限 1.5 秒，不阻塞本地关闭），再释放本地资源
    const byePromise = this.post('bye', {}).catch(() => {});
    await Promise.race([byePromise, new Promise((r) => setTimeout(r, 1500))]);
    this.dispose();
  }

  // 本地立即释放（不通知对端），用于多线路切换与会话收尾
  dispose() {
    this.active = false;
    if (this.negTimer) { clearInterval(this.negTimer); this.negTimer = null; }
    if (this.discTimer) { clearTimeout(this.discTimer); this.discTimer = null; }
    this.pendingIce = [];
    if (this.signalAbort) {
      try { this.signalAbort.abort(); } catch (_) {}
      this.signalAbort = null;
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      pc.onicecandidate = null;
      pc.onconnectionstatechange = null;
      pc.oniceconnectionstatechange = null;
      pc.ontrack = null;
      pc.ondatachannel = null;
      pc.onnegotiationneeded = null;
      try { pc.close(); } catch (_) {}
    }
    this.reliable = null;
    this.unreliable = null;
    this.makingOffer = false;
    this.reconnecting = false;
  }
}

window.RemoteSession = RemoteSession;
