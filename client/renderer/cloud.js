'use strict';
// 云端配对与信令客户端（薄代理）
// 服务地址与访问标识内置于主进程，渲染层不可见、不可修改；
// 本文件只提交接口名与业务参数，由主进程完成鉴权并转发。
class CloudClient {
  call(method, path, { body, query, signal, timeout = 30000 } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('请求已取消'));
    // 渲染层→主进程走 Electron 结构化克隆，WebRTC 平台对象（RTCSessionDescription 等）克隆后会变成空对象；
    // 统一按 JSON 语义转成纯数据，确保 SDP / ICE 等字段完整送达主进程。
    if (body && typeof body === 'object') {
      try { body = JSON.parse(JSON.stringify(body)); } catch (_) {}
    }
    const reqId = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'q' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
    let onAbort = null;
    if (signal) {
      onAbort = () => { try { if (window.rd && rd.cloudAbort) rd.cloudAbort(reqId); } catch (_) {} };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    return rd.cloudCall({ method, path, body, query, timeout, reqId }).catch((e) => {
      if (signal?.aborted) throw new Error('请求已取消');
      throw e;
    }).finally(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    });
  }
  health() { return this.call('GET', '/api/health'); }
  createPair(body) { return this.call('POST', '/api/pair/create', { body }); }
  verifyCode(body) { return this.call('POST', '/api/pair/verify', { body }); }
  confirm(body) { return this.call('POST', '/api/pair/confirm', { body }); }
  status(query) { return this.call('GET', '/api/pair/status', { query }); }
  quick(body) { return this.call('POST', '/api/pair/quick', { body }); }
  list(deviceId) { return this.call('GET', '/api/pair/list', { query: { deviceId } }); }
  release(body) { return this.call('POST', '/api/pair/release', { body, timeout: 8000 }); }
  postSignal(body) { return this.call('POST', '/api/signal', { body, timeout: 15000 }); }
  getSignal(query, signal) { return this.call('GET', '/api/signal', { query, signal, timeout: 28000 }); }
}
window.CloudClient = CloudClient;
