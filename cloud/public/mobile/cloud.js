'use strict';
// 内置云端通道：同源请求，访问标识预埋且界面不可见、不可改
class CloudClient {
  constructor() {
    this.base = location.origin;
    this.shareCode = 'NMTEIO2FWJ';
  }
  url(path, query = {}) {
    const u = new URL(this.base + path);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    }
    u.searchParams.set('sharecode', this.shareCode);
    return u.toString();
  }
  async call(method, path, { body, query, signal, timeout = 30000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const res = await fetch(this.url(path, query), {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      let json;
      try { json = await res.json(); } catch (_) { throw new Error(`云端返回异常 (${res.status})`); }
      if (!res.ok || json.ok === false) throw new Error(json.error || `云端请求失败 (${res.status})`);
      return json;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('云端连接超时，请检查网络');
      if (e instanceof TypeError) throw new Error('无法连接云端匹配服务，请检查网络');
      throw e;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }
  health() { return this.call('GET', '/api/health'); }
  verifyCode(body) { return this.call('POST', '/api/pair/verify', { body }); }
  confirm(body) { return this.call('POST', '/api/pair/confirm', { body }); }
  quick(body) { return this.call('POST', '/api/pair/quick', { body }); }
  release(body) { return this.call('POST', '/api/pair/release', { body, timeout: 8000 }); }
  postSignal(body) { return this.call('POST', '/api/signal', { body, timeout: 15000 }); }
  getSignal(query, signal) { return this.call('GET', '/api/signal', { query, signal, timeout: 28000 }); }
}
window.CloudClient = CloudClient;
