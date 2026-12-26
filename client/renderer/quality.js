'use strict';

// 码率 / 清晰度实时自适应控制器（与手机端画质档位一致）
const QUALITY_PRESETS = {
  auto:     { min: 2_500_000, max: 20_000_000, start: 10_000_000, fps: 30, scale: 1, quality: 90, maxWidth: 2560 },
  smooth:   { min: 1_200_000, max: 8_000_000,  start: 5_000_000,  fps: 24, scale: 1, quality: 85, maxWidth: 1920 },
  hd:       { min: 4_000_000, max: 18_000_000, start: 12_000_000, fps: 30, scale: 1, quality: 92, maxWidth: 2560 },
  ultra:    { min: 8_000_000, max: 28_000_000, start: 18_000_000, fps: 30, scale: 1, quality: 95, maxWidth: 3200 },
  original: { min: 12_000_000, max: 45_000_000, start: 28_000_000, fps: 30, scale: 1, quality: 97, maxWidth: 0 },
  // 兼容旧值
  sharp:    { min: 4_000_000, max: 18_000_000, start: 12_000_000, fps: 30, scale: 1, quality: 92, maxWidth: 3200 },
  balanced: { min: 2_500_000, max: 16_000_000, start: 10_000_000, fps: 30, scale: 1, quality: 90, maxWidth: 2560 },
};

const QUALITY_TIER_NAME = {
  auto: '自动', smooth: '流畅', hd: '高清', ultra: '超清', original: '原画',
};
// 高清及以上档位：只有实测条件达标（分辨率/帧率/延迟/丢包）才允许开启
const HIGH_QUALITY_MODES = ['hd', 'ultra', 'original'];

function tierOf(bitrate, scale, fps) {
  if (bitrate >= 7_000_000 && scale <= 1.02 && fps >= 28) return '原画';
  if (bitrate >= 4_000_000 && scale <= 1.05 && fps >= 28) return '超清';
  if (bitrate >= 1_800_000 && scale <= 1.25) return '高清';
  if (bitrate >= 600_000) return '标准';
  return '流畅';
}

class AdaptiveQuality {
  constructor({ mode = 'auto', codec = 'auto', role = 'host', onApply, onReport } = {}) {
    this.mode = mode;
    this.codec = codec;
    this.role = role;         // 'host' 是唯一的码率决策者（拥有发送端）
    this.onApply = onApply || (() => {});
    this.onReport = onReport || (() => {});
    this.pc = null;
    this.sender = null;
    this.track = null;
    this.timer = null;
    this.prev = null;
    this.peerFeedback = null;
    this.lastAdjust = 0;
    this.hdCapable = null; // null=未评估 / false=条件不足 / true=满足高清条件
    // 初始参数按“实际生效档位”取值：未验证高清条件前自动/高清档统一使用流畅预设
    const initPreset = QUALITY_PRESETS[this.effectiveMode()] || QUALITY_PRESETS.auto;
    this.bitrate = initPreset.start;
    this.fps = initPreset.fps;
    this.scale = initPreset.scale;
    this.maxWidth = initPreset.maxWidth;
    this.report = { bitrateKbps: 0, fps: 0, rttMs: 0, lossPct: 0, width: 0, height: 0, tier: '--', codec: '--' };
  }

  // 实际生效的档位：条件不足或尚未验证时，自动模式与高清档位统一回落到流畅
  effectiveMode() {
    const high = HIGH_QUALITY_MODES.includes(this.mode);
    if (this.mode === 'auto' || high) {
      if (this.hdCapable === true) return high ? this.mode : 'auto';
      return 'smooth';
    }
    return this.mode;
  }

  presetForMode() {
    return QUALITY_PRESETS[this.effectiveMode()] || QUALITY_PRESETS.auto;
  }

  _resetToPreset() {
    const p = this.presetForMode();
    this.bitrate = p.start;
    this.fps = p.fps;
    this.scale = p.scale;
    this.maxWidth = p.maxWidth;
    this.lastAdjust = 0;
  }

  attach(pc, sender, track) {
    // 多线路/重连会反复 attach：必须先清掉旧定时器，避免多个轮询叠加
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.pc = pc;
    this.sender = sender || null;
    this.track = track || null;
    if (this.track) { try { this.track.contentHint = 'detail'; } catch (_) {} }
    this.prev = null;
    this._resetToPreset();
    this.apply(true, 'attach');
    this.timer = setInterval(() => this.tick(), 1500);
  }

  detach() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.pc = null;
    this.sender = null;
    this.track = null;
    this.prev = null;
    this.peerFeedback = null;
  }

  setMode(mode) {
    if (!QUALITY_PRESETS[mode]) return false;
    if (HIGH_QUALITY_MODES.includes(mode) && this.hdCapable !== true) return false;
    if (this.mode === mode) return true;
    this.mode = mode;
    this._resetToPreset();
    this.apply(true, 'mode');
    return true;
  }

  setCapability(ok) {
    const v = ok === null || ok === undefined ? null : Boolean(ok);
    if (this.hdCapable === v) return;
    this.hdCapable = v;
    this._resetToPreset();
    this.apply(true, 'capability');
  }

  setPeerFeedback(fb) {
    this.peerFeedback = fb;
  }

  _applyPayload(reason) {
    const preset = this.presetForMode();
    return {
      maxBitrate: this.bitrate, fps: this.fps, scale: this.scale,
      maxWidth: this.maxWidth, quality: preset.quality || 90,
      reason: reason || 'apply', mode: this.mode, effectiveMode: this.effectiveMode(),
    };
  }

  async apply(force = false, reason = 'apply') {
    if (!this.sender || !this.pc) return;
    try {
      const params = this.sender.getParameters();
      // 远程桌面优先保住文字分辨率，拥塞时先降帧率与码率而不是把画面缩小
      params.degradationPreference = 'maintain-resolution';
      let srcW = 0;
      try { srcW = this.track?.getSettings?.().width || 0; } catch (_) {}
      const targetW = this.maxWidth > 0 ? this.maxWidth : 0;
      const effScale = Math.max(this.scale || 1, (targetW > 0 && srcW > targetW) ? srcW / targetW : 1);
      if (params.encodings && params.encodings.length) {
        const enc = params.encodings[0];
        enc.maxBitrate = Math.round(this.bitrate);
        enc.maxFramerate = this.fps;
        enc.scaleResolutionDownBy = Number(effScale.toFixed(3));
        await this.sender.setParameters(params);
      }
      if (this.track) {
        try { this.track.contentHint = 'detail'; } catch (_) {}
        if (typeof this.track.applyConstraints === 'function') {
          try { await this.track.applyConstraints({ frameRate: { ideal: this.fps } }); } catch (_) {}
        }
      }
      this.onApply(this._applyPayload(reason));
    } catch (e) {
      console.warn('[quality] setParameters failed:', e.message);
      this.onApply(this._applyPayload(reason));
    }
  }

  async tick() {
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      const samples = this.parse(stats);
      const eff = this.effectiveMode();
      this.report = {
        ...this.report,
        ...samples,
        tier: eff === 'auto' ? tierOf(this.bitrate, this.scale, this.fps) :
          (QUALITY_TIER_NAME[eff] || '自动'),
        mode: this.mode,
        effectiveMode: eff,
        hdCapable: this.hdCapable === true,
      };
      this.onReport(this.report);
      if (this.role === 'host' && this.mode === 'auto' && this.hdCapable === true) this.adjust(samples);
    } catch (e) {
      console.warn('[quality] tick failed:', e.message);
    }
  }

  parse(stats) {
    let rtt = 0, availOut = 0, availIn = 0, bytes = 0, frames = 0, lost = 0, total = 0, w = 0, h = 0, codec = '--';
    const now = performance.now();
    const dt = this.prev ? Math.max((now - this.prev.t) / 1000, 0.1) : 1.5;

    stats.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || !rtt)) {
        if (typeof s.currentRoundTripTime === 'number') rtt = s.currentRoundTripTime * 1000;
        if (typeof s.availableOutgoingBitrate === 'number') availOut = s.availableOutgoingBitrate;
        if (typeof s.availableIncomingBitrate === 'number') availIn = s.availableIncomingBitrate;
      }
      if (s.type === 'transport' && !rtt && typeof s.roundTripTime === 'number') rtt = s.roundTripTime * 1000;
      if (this.role === 'host' && s.type === 'outbound-rtp' && s.kind === 'video' && !s.isRemote) {
        bytes = s.bytesSent || 0;
        frames = s.framesEncoded || s.framesSent || 0;
        if (s.frameWidth) w = s.frameWidth;
        if (s.frameHeight) h = s.frameHeight;
        if (s.codecId) {
          const c = stats.get(s.codecId);
          if (c && c.mimeType) codec = c.mimeType.replace(/^video\//, '').toUpperCase();
        }
      }
      if (this.role === 'controller' && s.type === 'inbound-rtp' && s.kind === 'video' && !s.isRemote) {
        bytes = s.bytesReceived || 0;
        frames = s.framesDecoded || s.framesReceived || 0;
        lost = s.packetsLost || 0;
        total = (s.packetsReceived || 0) + lost;
        if (s.frameWidth) w = s.frameWidth;
        if (s.frameHeight) h = s.frameHeight;
        if (s.codecId) {
          const c = stats.get(s.codecId);
          if (c && c.mimeType) codec = c.mimeType.replace(/^video\//, '').toUpperCase();
        }
      }
      if (this.role === 'host' && s.type === 'remote-inbound-rtp' && s.kind === 'video') {
        if (typeof s.roundTripTime === 'number') rtt = s.roundTripTime * 1000;
        if (typeof s.fractionLost === 'number') lost = s.fractionLost;
        if (typeof s.packetsLost === 'number' && !total) {
          lost = s.packetsLost;
          total = Math.max(s.packetsReceived || 1, 1);
        }
      }
    });

    const actualBitrate = this.prev ? Math.max(0, (bytes - this.prev.bytes) * 8 / dt) : 0;
    let lossPct = 0;
    if (total > 0 && lost > 1) lossPct = Math.min(100, (lost / total) * 100);
    else if (lost > 0 && lost <= 1) lossPct = lost * 100;

    // 结合对端回传的接收质量
    if (this.peerFeedback) {
      if (!rtt && this.peerFeedback.rttMs) rtt = this.peerFeedback.rttMs;
      lossPct = Math.max(lossPct, this.peerFeedback.lossPct || 0);
    }

    const fps = this.prev && frames >= this.prev.frames
      ? Math.min(120, (frames - this.prev.frames) / dt)
      : (samplesFallbackFps(stats, this.role));
    if (dt > 0.8 && bytes > 0) this.prev = { t: now, bytes, frames };

    return {
      bitrateKbps: Math.round(actualBitrate / 1000),
      fps: Math.round(fps),
      rttMs: Math.round(rtt),
      lossPct: Number(lossPct.toFixed(1)),
      width: w,
      height: h,
      codec,
      availOut,
      availIn,
    };
  }

  adjust(s) {
    const now = Date.now();
    if (now - this.lastAdjust < 2500) return;
    const p = QUALITY_PRESETS.auto;
    const bw = Math.min(
      s.availOut || p.max,
      this.peerFeedback?.availIn || p.max,
      p.max
    );
    let next = this.bitrate;
    let nextMaxW = this.maxWidth || p.maxWidth;
    let nextFps = this.fps;

    const bad = s.lossPct > 4 || s.rttMs > 200 || (s.bitrateKbps > 0 && bw < s.bitrateKbps * 1.05 && bw > 0);
    const good = s.lossPct < 1.5 && s.rttMs < 110 && (!s.availOut || bw > Math.max(this.bitrate * 1.4, 3_000_000));

    if (bad) {
      next = Math.max(p.min, Math.min(this.bitrate * 0.8, bw * 0.8 || this.bitrate * 0.8));
      nextMaxW = (s.lossPct > 8 || s.rttMs > 300 || bw < 3_000_000) ? 1600 : 1920;
      nextFps = s.rttMs > 280 ? 20 : 24;
    } else if (good) {
      next = Math.min(p.max, Math.max(this.bitrate * 1.25, Math.min(bw * 0.8, p.max)));
      nextMaxW = p.maxWidth;
      nextFps = 30;
    } else {
      if (bw > 0) next = Math.max(p.min, Math.min(p.max, bw * 0.78));
      if (nextMaxW > 1920 && bw < 5_000_000) nextMaxW = 1920;
    }
    next = Math.max(p.min, Math.min(p.max, Math.round(next / 50_000) * 50_000));
    if (Math.abs(next - this.bitrate) < 60_000 && nextMaxW === this.maxWidth && nextFps === this.fps) return;

    this.bitrate = next;
    this.maxWidth = nextMaxW;
    this.fps = nextFps;
    this.lastAdjust = now;
    this.apply(false, bad ? 'down' : (good ? 'up' : 'steady'));
  }
}

function samplesFallbackFps(stats, role) {
  let fps = 0;
  stats.forEach((s) => {
    if (s.type === (role === 'host' ? 'outbound-rtp' : 'inbound-rtp') && s.kind === 'video' && s.framesPerSecond) {
      fps = Math.max(fps, s.framesPerSecond);
    }
  });
  return fps || 0;
}

window.AdaptiveQuality = AdaptiveQuality;
