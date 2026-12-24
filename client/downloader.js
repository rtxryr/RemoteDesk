'use strict';

/**
 * 云端软件平台断点续传下载器（主进程）
 * - 只从内置云端软件平台 API 拉取最新版完整文件
 * - 下载进度持久化到 userData，网络中断自动续传，软件重启后自动恢复
 * - 渲染层只接收进度状态，拿不到云端地址
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const RETRY_DELAYS = [1200, 2400, 4800, 9000, 15000];

class ResumableDownloader {
  constructor({ cloudBase, shareCode, userDataDir, onStatus }) {
    this.base = cloudBase;
    this.shareCode = shareCode;
    this.dir = path.join(userDataDir, 'updates');
    this.stateFile = path.join(this.dir, 'download-state.json');
    this.onStatus = onStatus || (() => {});
    this.state = null;
    this.meta = null;
    this.active = false;
    this.paused = false;
    this.abort = null;
    this.timer = null;
    this.retryIdx = 0;
    this.lastEmit = 0;
    this.speed = 0;
    this.lastBytes = 0;
    this.lastSample = Date.now();
    fs.mkdirSync(this.dir, { recursive: true });
    this.loadState();
  }

  loadState() {
    try {
      if (fs.existsSync(this.stateFile)) {
        this.state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      }
    } catch (_) { this.state = null; }
  }

  saveState() {
    try {
      const tmp = this.stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.state || {}), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch (_) {}
  }

  partPath(fileName) {
    return path.join(this.dir, String(fileName || '').replace(/[^a-zA-Z0-9._-]/g, '_') + '.part');
  }

  targetPath(fileName) {
    return path.join(this.dir, String(fileName || '').replace(/[^a-zA-Z0-9._-]/g, '_'));
  }

  snapshot(extra = {}) {
    const s = this.state || {};
    const size = Number(s.size || 0);
    const downloaded = Number(s.downloaded || 0);
    return {
      active: this.active,
      paused: this.paused,
      status: this.active ? 'downloading' : (extra.status || (downloaded > 0 && downloaded < size ? 'paused' : 'idle')),
      fileName: s.fileName || '',
      version: s.version || '',
      size,
      downloaded,
      percent: size > 0 ? Math.min(100, Math.round((downloaded / size) * 1000) / 10) : 0,
      speed: this.speed,
      completed: Boolean(extra.completed),
      filePath: extra.filePath || (this.state?.completed ? this.targetPath(s.fileName) : ''),
      error: extra.error || '',
    };
  }

  emit(extra) {
    const now = Date.now();
    // 限频：避免每秒几十次重绘造成闪烁
    if (!extra?.force && now - this.lastEmit < 220) return;
    this.lastEmit = now;
    this.onStatus(this.snapshot(extra));
  }

  url(apiPath, query = {}) {
    let p = String(apiPath || '');
    if (p.startsWith('/api/') && !p.startsWith('/api/rd/')) p = '/api/rd' + p.slice(4);
    const u = new URL(this.base + p);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    u.searchParams.set('sharecode', this.shareCode);
    return u.toString();
  }

  async fetchLatest() {
    const res = await fetch(this.url('/api/software/latest'), { signal: this.abort?.signal });
    let json;
    try { json = await res.json(); } catch (_) { throw new Error('软件平台返回异常'); }
    if (!res.ok || json.ok === false) throw new Error(json.error || '获取最新版本信息失败');
    if (!json.fileName || !Number(json.size)) throw new Error('软件平台版本信息不完整');
    return json;
  }

  async start({ auto = false } = {}) {
    if (this.active) return this.snapshot();
    this.paused = false;
    this.active = true;
    this.retryIdx = 0;
    this.emit({ force: true });
    this.pump(auto).catch((e) => this.fail(e.message, auto));
    return this.snapshot();
  }

  pause() {
    this.paused = true;
    this.active = false;
    clearTimeout(this.timer);
    try { this.abort?.abort(); } catch (_) {}
    this.saveState();
    this.emit({ force: true, status: 'paused' });
    return this.snapshot({ status: 'paused' });
  }

  fail(message, auto = false) {
    this.active = false;
    this.speed = 0;
    this.emit({ force: true, error: message });
    if (this.paused) return;
    // 网络中断自动续传（重启后亦由 resume() 触发）
    const delay = RETRY_DELAYS[Math.min(this.retryIdx++, RETRY_DELAYS.length - 1)];
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (!this.paused) this.start({ auto: true });
    }, delay);
    this.timer.unref?.();
  }

  async pump(auto) {
    while (this.active && !this.paused) {
      this.abort = new AbortController();
      try {
        const meta = await this.fetchLatest();
        this.meta = meta;
        const fileName = path.basename(meta.fileName);
        const part = this.partPath(fileName);
        const target = this.targetPath(fileName);

        // 目标已完整存在则无需重复下载
        if (fs.existsSync(target)) {
          const doneSize = fs.statSync(target).size;
          if (doneSize === Number(meta.size)) {
            this.state = {
              fileName, version: meta.version, size: Number(meta.size),
              downloaded: doneSize, sha256: meta.sha256 || '', completed: true,
              updatedAt: Date.now(),
            };
            this.saveState();
            this.active = false;
            this.emit({ force: true, completed: true, filePath: target });
            return this.snapshot({ completed: true, filePath: target });
          }
          try { fs.unlinkSync(target); } catch (_) {}
        }

        const sameVersion = this.state && this.state.fileName === fileName &&
          Number(this.state.size) === Number(meta.size) &&
          (this.state.sha256 || '') === (meta.sha256 || '');
        if (!sameVersion) {
          this.state = {
            fileName, version: meta.version, size: Number(meta.size),
            downloaded: 0, sha256: meta.sha256 || '', completed: false,
            updatedAt: Date.now(),
          };
          try { fs.unlinkSync(part); } catch (_) {}
          this.saveState();
        }
        // 以磁盘实际 .part 大小为准，防止异常退出时状态文件滞后
        const diskSize = fs.existsSync(part) ? fs.statSync(part).size : 0;
        const offset = Math.min(Number(this.state.downloaded || 0), diskSize, Number(meta.size));
        this.state.downloaded = offset;
        this.active = true;

        const res = await fetch(this.url(meta.downloadUrl || '/api/software/download'), {
          headers: offset > 0 ? { Range: `bytes=${offset}-` } : {},
          signal: this.abort.signal,
        });
        if (res.status === 416) {
          // 服务端文件缩短或本地进度超前，重置后重来
          try { fs.unlinkSync(part); } catch (_) {}
          this.state.downloaded = 0;
          this.saveState();
          continue;
        }
        if (!res.ok && res.status !== 206) throw new Error(`下载失败 (HTTP ${res.status})`);
        const append = res.status === 206 && offset > 0;
        const fd = fs.openSync(part, append ? 'a' : 'w');
        let written = offset;
        this.lastBytes = offset;
        this.lastSample = Date.now();
        this.speed = 0;

        try {
          if (res.body && res.body.getReader) {
            const reader = res.body.getReader();
            let lastFlush = Date.now();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!this.active || this.paused) throw new Error('paused');
              fs.writeSync(fd, value);
              written += value.byteLength;
              const now = Date.now();
              if (now - this.lastSample >= 800) {
                this.speed = Math.max(0, Math.round(((written - this.lastBytes) * 1000) / (now - this.lastSample)));
                this.lastBytes = written;
                this.lastSample = now;
              }
              this.state.downloaded = written;
              if (now - lastFlush > 600) { this.saveState(); lastFlush = now; }
              this.emit();
            }
          } else {
            const buf = Buffer.from(await res.arrayBuffer());
            fs.writeSync(fd, buf);
            written += buf.length;
            this.state.downloaded = written;
          }
        } finally {
          try { fs.closeSync(fd); } catch (_) {}
        }

        this.saveState();
        if (written < Number(meta.size)) {
          throw new Error('连接中断，等待自动续传');
        }

        // 完整性校验
        if (meta.sha256 && /^[a-f0-9]{64}$/i.test(meta.sha256)) {
          const hash = crypto.createHash('sha256');
          hash.update(fs.readFileSync(part));
          if (hash.digest('hex').toLowerCase() !== meta.sha256.toLowerCase()) {
            try { fs.unlinkSync(part); } catch (_) {}
            this.state.downloaded = 0;
            this.saveState();
            throw new Error('文件校验不通过，正在重新下载');
          }
        }
        fs.renameSync(part, target);
        this.state.completed = true;
        this.state.downloaded = written;
        this.saveState();
        this.active = false;
        this.retryIdx = 0;
        this.emit({ force: true, completed: true, filePath: target });
        return this.snapshot({ completed: true, filePath: target });
      } catch (e) {
        try { this.abort?.abort(); } catch (_) {}
        if (this.paused || e.message === 'paused') {
          this.active = false;
          this.saveState();
          this.emit({ force: true, status: 'paused' });
          return this.snapshot({ status: 'paused' });
        }
        this.saveState();
        // 自动重试并在下一轮按 .part 实际大小继续
        const delay = RETRY_DELAYS[Math.min(this.retryIdx++, RETRY_DELAYS.length - 1)];
        this.emit({ force: true, error: e.message });
        await new Promise((r) => { this.timer = setTimeout(r, delay); });
      }
    }
    return this.snapshot();
  }

  resume() {
    this.loadState();
    const s = this.state;
    if (!s || !s.fileName || s.completed) return this.snapshot();
    const part = this.partPath(s.fileName);
    if (!fs.existsSync(part) || fs.statSync(part).size <= 0) return this.snapshot();
    // 上次退出时有未完成下载，自动恢复进度
    return this.start({ auto: true });
  }

  status() {
    this.loadState();
    return this.snapshot();
  }
}

module.exports = { ResumableDownloader };
