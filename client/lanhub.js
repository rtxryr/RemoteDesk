'use strict';

/**
 * 局域网联机中枢（主进程，零外部依赖）
 * - TCP 服务：承载「局域网直连 · TCP」（JPEG 帧 + JSON 指令）与「局域网直连 · WebRTC」（本地信令）
 * - UDP 发现：应答广播探测，返回设备身份/端口，并用于测量局域网探测延迟
 * - 鉴权：握手必须携带双方已知的 pairId + longCode，由渲染层最终裁决是否接受
 *
 * 线上帧格式（握手换行 JSON 之后）：[1B type][4B LE length][payload]
 *   type 1 = JPEG 画面帧（仅主机 -> 主控）
 *   type 2 = JSON 文本帧（双向，承载输入指令、控制消息、WebRTC 信令）
 */

const net = require('net');
const dgram = require('dgram');
const os = require('os');

const DEFAULT_TCP_PORT = 45817;
const DEFAULT_UDP_PORT = 45818;
const PROTO_VIDEO = 1;
const PROTO_JSON = 2;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 8192;
const LINK_ID_RE = /^[A-Za-z0-9_-]{3,48}$/;
const LONG_CODE_RE = /^[a-f0-9]{64,256}$/i;

function encodeFrame(type, payload) {
  const buf = Buffer.allocUnsafe(5 + payload.length);
  buf[0] = type;
  buf.writeUInt32LE(payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function ipToInt(s) {
  const p = String(s || '').split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0);
}

function intToIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function parseTarget(str) {
  const s = String(str || '').trim();
  const i = s.lastIndexOf(':');
  if (i <= 0) return null;
  const host = s.slice(0, i);
  const port = Number(s.slice(i + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

function broadcastTargets(udpPort) {
  const out = new Set([`255.255.255.255:${udpPort}`]);
  try {
    const ifs = os.networkInterfaces();
    for (const list of Object.values(ifs)) {
      for (const ni of list || []) {
        if (ni.family !== 'IPv4' || ni.internal) continue;
        const ip = ipToInt(ni.address);
        const mask = ipToInt(ni.netmask);
        if (ip === null || mask === null) continue;
        const bcast = (ip | (~mask >>> 0)) >>> 0;
        out.add(`${intToIp(bcast)}:${udpPort}`);
      }
    }
  } catch (_) { /* ignore */ }
  return [...out];
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { server.removeListener('listening', onListening); reject(err); };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
}

class LanHub {
  constructor(opts = {}) {
    this.getIdentity = opts.getIdentity || (() => ({ deviceId: '', deviceName: 'RemoteDesk' }));
    this.getActive = opts.getActive || (() => false);
    this.onIncoming = opts.onIncoming || (async () => ({ accept: false, reason: 'rejected' }));
    this.onMessage = opts.onMessage || (() => {});
    this.onFrame = opts.onFrame || (() => {});
    this.onClosed = opts.onClosed || (() => {});
    this.links = new Map();
    this._server = null;
    this._udp = null;
    this._probes = new Map();
    this.tcpPort = 0;
    this.udpPort = 0;
    this._started = false;
  }

  async start(opts = {}) {
    if (this._started) return this.info();
    const tcpStart = Number(opts.tcpPort) || DEFAULT_TCP_PORT;
    const udpStart = Number(opts.udpPort) || DEFAULT_UDP_PORT;
    this._server = net.createServer((socket) => this._onServerConnection(socket));
    let port = tcpStart;
    for (let i = 0; i < 10; i++) {
      try {
        await listen(this._server, port);
        break;
      } catch (e) {
        if (e.code !== 'EADDRINUSE' || i === 9) {
          this._server = null;
          throw e;
        }
        port++;
      }
    }
    this.tcpPort = port;
    try {
      await this._startUdp(udpStart);
    } catch (e) {
      console.error('[lanhub] udp bind failed:', udpStart, e.code || e.message);
      this._udp = null;
      this.udpPort = udpStart;
    }
    this._started = true;
    return this.info();
  }

  stop() {
    this._started = false;
    for (const link of [...this.links.values()]) {
      link.closing = true;
      try { link.socket.destroy(); } catch (_) {}
    }
    this.links.clear();
    if (this._server) { try { this._server.close(); } catch (_) {} this._server = null; }
    if (this._udp) { try { this._udp.close(); } catch (_) {} this._udp = null; }
  }

  info() {
    const addrs = [];
    try {
      const ifs = os.networkInterfaces();
      for (const list of Object.values(ifs)) {
        for (const ni of list || []) {
          if (ni.family === 'IPv4' && !ni.internal) addrs.push(ni.address);
        }
      }
    } catch (_) { /* ignore */ }
    return { tcpPort: this.tcpPort, udpPort: this.udpPort, addresses: addrs };
  }

  /* ---------------- UDP 发现 ---------------- */

  _startUdp(port) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      const onErr = (e) => { try { sock.close(); } catch (_) {} reject(e); };
      sock.once('error', onErr);
      sock.bind(port, '0.0.0.0', () => {
        sock.removeListener('error', onErr);
        sock.on('error', (e) => console.error('[lanhub] udp error', e.message));
        try { sock.setBroadcast(true); } catch (_) {}
        sock.on('message', (buf, rinfo) => this._onUdpMessage(buf, rinfo));
        this._udp = sock;
        this.udpPort = sock.address().port;
        resolve(this.udpPort);
      });
    });
  }

  _onUdpMessage(buf, rinfo) {
    if (!buf || buf.length > 2048) return;
    let msg;
    try { msg = JSON.parse(buf.toString('utf8')); } catch (_) { return; }
    if (!msg || msg.v !== 1) return;
    if (msg.t === 'rd-discover') {
      const id = this.getIdentity();
      const reply = {
        t: 'rd-announce', v: 1,
        deviceId: id.deviceId, deviceName: id.deviceName,
        port: this.tcpPort,
        active: Boolean(this.getActive && this.getActive()),
        id: String(msg.id || '').slice(0, 64),
      };
      try { this._udp.send(Buffer.from(JSON.stringify(reply)), rinfo.port, rinfo.address); } catch (_) {}
    } else if (msg.t === 'rd-announce') {
      const probe = this._probes.get(String(msg.id || ''));
      if (!probe) return;
      const p = Number(msg.port) || 0;
      const key = `${rinfo.address}:${p}`;
      if (probe.results.has(key)) return;
      probe.results.set(key, {
        host: rinfo.address,
        port: p,
        deviceId: String(msg.deviceId || ''),
        deviceName: String(msg.deviceName || ''),
        active: Boolean(msg.active),
        rttMs: Math.max(1, Date.now() - probe.ts),
      });
    }
  }

  discover(opts = {}) {
    if (!this._udp) return Promise.resolve([]);
    const wait = Math.max(80, Math.min(Number(opts.timeoutMs) || 450, 3000));
    const id = 'p' + Math.random().toString(36).slice(2, 10);
    const ts = Date.now();
    const results = new Map();
    this._probes.set(id, { ts, results });
    const targets = Array.isArray(opts.targets) && opts.targets.length ? opts.targets : broadcastTargets(this.udpPort);
    const payload = Buffer.from(JSON.stringify({ t: 'rd-discover', v: 1, id, ts }));
    const seen = new Set();
    for (const t of targets) {
      if (seen.has(t)) continue;
      seen.add(t);
      const p = parseTarget(t);
      if (!p) continue;
      try { this._udp.send(payload, p.port, p.host); } catch (_) {}
    }
    return new Promise((resolve) => {
      setTimeout(() => {
        this._probes.delete(id);
        resolve([...results.values()]);
      }, wait);
    });
  }

  /* ---------------- TCP 服务端（被控端） ---------------- */

  _onServerConnection(socket) {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 5000);
    let raw = Buffer.alloc(0);
    let link = null;
    let handled = false;

    const reject = (reason) => {
      if (handled) return;
      handled = true;
      try { socket.write(JSON.stringify({ t: 'rd-welcome', v: 1, ok: false, error: reason }) + '\n'); } catch (_) {}
      try { socket.end(); } catch (_) {}
      setTimeout(() => { try { socket.destroy(); } catch (_) {} }, 400);
    };

    socket.on('error', () => {});
    socket.on('close', () => {
      if (link) this._onSocketClose(link);
    });

    const onHelloData = async (chunk) => {
      raw = raw.length ? Buffer.concat([raw, chunk]) : chunk;
      const nl = raw.indexOf(0x0a);
      if (nl < 0) {
        if (raw.length > MAX_LINE_BYTES) reject('bad-hello');
        return;
      }
      socket.removeListener('data', onHelloData);
      const line = raw.subarray(0, nl).toString('utf8');
      const rest = raw.subarray(nl + 1);
      raw = Buffer.alloc(0);
      let msg;
      try { msg = JSON.parse(line); } catch (_) { reject('bad-hello'); return; }
      if (!msg || msg.t !== 'rd-hello' || msg.v !== 1) { reject('bad-hello'); return; }
      const linkId = String(msg.linkId || '');
      const proto = msg.proto === 'webrtc' ? 'webrtc' : msg.proto === 'tcp' ? 'tcp' : '';
      const pairId = String(msg.pairId || '').slice(0, 128);
      const longCode = String(msg.longCode || '');
      const deviceId = String(msg.deviceId || '').slice(0, 128);
      const deviceName = String(msg.deviceName || '局域网设备').slice(0, 64);
      if (!LINK_ID_RE.test(linkId) || !proto || !pairId || !LONG_CODE_RE.test(longCode) || !deviceId) {
        reject('bad-hello');
        return;
      }
      if (this.links.has(linkId)) { reject('duplicate-link'); return; }

      socket.pause();
      let decision = null;
      try {
        decision = await this.onIncoming({
          linkId, proto, address: socket.remoteAddress || '',
          hello: { pairId, longCode, deviceId, deviceName },
        });
      } catch (_) {
        decision = { accept: false, reason: 'error' };
      }
      if (!decision || !decision.accept) { reject((decision && decision.reason) || 'rejected'); return; }
      if (this.links.has(linkId) || socket.destroyed) { reject('duplicate-link'); return; }

      handled = true;
      link = {
        linkId, proto, role: 'server', socket,
        peerDeviceId: deviceId, peerDeviceName: deviceName,
        accepted: true, closing: false, closed: false, closedReason: '', buf: Buffer.alloc(0),
      };
      this.links.set(linkId, link);
      const id = this.getIdentity();
      try {
        socket.write(JSON.stringify({
          t: 'rd-welcome', v: 1, ok: true, linkId, proto,
          deviceId: id.deviceId, deviceName: id.deviceName,
        }) + '\n');
      } catch (_) {}
      this._attachFrames(link, rest);
      socket.resume();
    };

    socket.on('data', onHelloData);
    setTimeout(() => { if (!handled && !link) reject('hello-timeout'); }, 5000);
  }

  /* ---------------- TCP 客户端（主控端） ---------------- */

  connect(opts = {}) {
    const linkId = String(opts.linkId || '');
    const proto = opts.proto === 'webrtc' ? 'webrtc' : 'tcp';
    const host = String(opts.host || '');
    const port = Number(opts.port) || 0;
    const timeoutMs = Math.max(500, Math.min(Number(opts.timeoutMs) || 4000, 15000));
    const hello = opts.hello || {};
    if (!LINK_ID_RE.test(linkId) || !host || !port) return Promise.resolve({ ok: false, error: '参数无效' });
    if (this.links.has(linkId)) return Promise.resolve({ ok: false, error: '链路已存在' });

    return new Promise((resolve) => {
      const started = Date.now();
      let done = false;
      let raw = Buffer.alloc(0);
      const socket = net.connect({ host, port });
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 5000);

      const fail = (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch (_) {}
        resolve({ ok: false, error });
      };
      const timer = setTimeout(() => fail('局域网连接超时'), timeoutMs);

      socket.on('error', (e) => {
        const code = e && e.code;
        if (code === 'ECONNREFUSED') fail('对方未开放局域网端口');
        else if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') fail('局域网内无法到达对方');
        else fail('局域网连接失败: ' + (code || (e && e.message) || 'error'));
      });
      socket.on('close', () => fail('连接被对方关闭'));
      socket.on('connect', () => {
        const payload = {
          t: 'rd-hello', v: 1, proto, linkId,
          pairId: String(hello.pairId || ''),
          longCode: String(hello.longCode || ''),
          deviceId: String(hello.deviceId || ''),
          deviceName: String(hello.deviceName || '').slice(0, 64),
        };
        try { socket.write(JSON.stringify(payload) + '\n'); } catch (_) { fail('发送握手失败'); }
      });

      const onData = (chunk) => {
        raw = raw.length ? Buffer.concat([raw, chunk]) : chunk;
        const nl = raw.indexOf(0x0a);
        if (nl < 0) {
          if (raw.length > MAX_LINE_BYTES) fail('握手响应异常');
          return;
        }
        socket.removeListener('data', onData);
        const line = raw.subarray(0, nl).toString('utf8');
        const rest = raw.subarray(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch (_) { fail('握手响应异常'); return; }
        if (!msg || msg.t !== 'rd-welcome' || msg.v !== 1 || !msg.ok) {
          fail((msg && msg.error) || '对方拒绝局域网连接');
          return;
        }
        if (done) return;
        done = true;
        clearTimeout(timer);
        const link = {
          linkId, proto, role: 'client', socket,
          peerDeviceId: String(msg.deviceId || ''), peerDeviceName: String(msg.deviceName || ''),
          accepted: true, closing: false, closed: false, closedReason: '', buf: Buffer.alloc(0),
        };
        this.links.set(linkId, link);
        socket.on('close', () => this._onSocketClose(link));
        this._attachFrames(link, rest);
        resolve({
          ok: true, linkId,
          peer: { deviceId: link.peerDeviceId, deviceName: link.peerDeviceName },
          connectMs: Date.now() - started,
        });
      };
      socket.on('data', onData);
    });
  }

  /* ---------------- 帧收发 ---------------- */

  _attachFrames(link, initial) {
    const handleChunk = (chunk) => {
      if (link.closed) return;
      let buf = link.buf.length ? Buffer.concat([link.buf, chunk]) : chunk;
      while (buf.length >= 5) {
        const type = buf[0];
        const len = buf.readUInt32LE(1);
        const max = type === PROTO_VIDEO ? MAX_FRAME_BYTES : (type === PROTO_JSON ? MAX_JSON_BYTES : -1);
        if (max < 0 || len <= 0 || len > max) {
          link.closedReason = 'bad-frame';
          try { link.socket.destroy(); } catch (_) {}
          return;
        }
        if (buf.length < 5 + len) break;
        const payload = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        if (type === PROTO_VIDEO) {
          if (link.role === 'client') {
            try { this.onFrame({ linkId: link.linkId, jpeg: Buffer.from(payload) }); } catch (_) {}
          }
        } else {
          let msg;
          try { msg = JSON.parse(payload.toString('utf8')); } catch (_) { continue; }
          if (msg && typeof msg === 'object') {
            try { this.onMessage({ linkId: link.linkId, msg }); } catch (_) {}
          }
        }
      }
      link.buf = buf;
      if (buf.length > MAX_FRAME_BYTES + 5) {
        link.closedReason = 'overflow';
        try { link.socket.destroy(); } catch (_) {}
      }
    };
    if (initial && initial.length) handleChunk(initial);
    link.socket.on('data', handleChunk);
  }

  send(linkId, obj) {
    const link = this.links.get(linkId);
    if (!link || !link.socket || link.socket.destroyed || !link.socket.writable) return false;
    let payload;
    try { payload = Buffer.from(JSON.stringify(obj), 'utf8'); } catch (_) { return false; }
    if (!payload.length || payload.length > MAX_JSON_BYTES) return false;
    if (link.socket.writableLength > 4 * 1024 * 1024) return false;
    try {
      link.socket.write(encodeFrame(PROTO_JSON, payload));
      return true;
    } catch (_) {
      return false;
    }
  }

  sendFrame(jpeg) {
    if (!jpeg || !jpeg.length || jpeg.length > MAX_FRAME_BYTES) return;
    let targets = null;
    for (const link of this.links.values()) {
      if (link.role === 'server' && link.proto === 'tcp' && !link.socket.destroyed) {
        if (!targets) targets = [];
        targets.push(link);
      }
    }
    if (!targets) return;
    const frame = encodeFrame(PROTO_VIDEO, jpeg);
    for (const link of targets) {
      // 实时画面允许丢帧：发送缓冲积压时跳过本帧，避免延迟越积越高
      if (link.socket.writableLength > 1536 * 1024) continue;
      try { link.socket.write(frame); } catch (_) {}
    }
  }

  closeLink(linkId, reason = 'closed') {
    const link = this.links.get(linkId);
    if (!link) return false;
    link.closing = true;
    link.closedReason = reason;
    this.links.delete(linkId);
    try { link.socket.end(); } catch (_) {}
    setTimeout(() => { try { link.socket.destroy(); } catch (_) {} }, 200);
    return true;
  }

  _onSocketClose(link) {
    if (link.closed) return;
    link.closed = true;
    if (this.links.get(link.linkId) === link) this.links.delete(link.linkId);
    if (!link.closing) {
      try { this.onClosed({ linkId: link.linkId, error: link.closedReason || 'closed' }); } catch (_) {}
    }
  }
}

module.exports = { LanHub, encodeFrame, DEFAULT_TCP_PORT, DEFAULT_UDP_PORT, PROTO_VIDEO, PROTO_JSON };
