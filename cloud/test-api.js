'use strict';
// 云端配对协议端到端自测：node test-api.js [baseUrl]
const assert = require('assert');
const crypto = require('crypto');
const BASE = process.argv[2] || 'http://127.0.0.1:3199';
const SHARECODE = process.argv[3] || '';

function withShare(path) {
  if (!SHARECODE) return path;
  return path + (path.includes('?') ? '&' : '?') + 'sharecode=' + encodeURIComponent(SHARECODE);
}

async function api(method, path, body) {
  const res = await fetch(BASE + withShare(path), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

(async () => {
  const A = 'dev_A_' + crypto.randomBytes(4).toString('hex');
  const B = 'dev_B_' + crypto.randomBytes(4).toString('hex');
  const longCode = crypto.randomBytes(64).toString('hex');

  const health = await api('GET', '/api/health');
  assert.strictEqual(health.json.ok, true, 'health');

  // 永久配对流程
  const created = await api('POST', '/api/pair/create', { deviceId: A, deviceName: '主机A', longCode, mode: 'permanent' });
  assert.strictEqual(created.json.ok, true, 'create');
  assert.match(created.json.code, /^[2-9A-HJ-NP-Z]{4}$/, '4位数字+字母短码');
  const code = created.json.code;

  const bad = await api('POST', '/api/pair/verify', { code: 'ZZZZ', deviceId: B });
  assert.strictEqual(bad.json.ok, false, '错误短码应拒绝');

  const verified = await api('POST', '/api/pair/verify', { code, deviceId: B, deviceName: '主控B' });
  assert.strictEqual(verified.json.ok, true, 'verify');
  assert.strictEqual(verified.json.longCode, longCode, '云端下发长码给 B');

  const confirmB = await api('POST', '/api/pair/confirm', { deviceId: B, longCode, deviceName: '主控B' });
  assert.strictEqual(confirmB.json.ok, true, 'B 确认');
  const pairId = confirmB.json.pairId;
  assert.ok(pairId, 'pairId');

  const statusA = await api('GET', `/api/pair/status?longCode=${longCode}&deviceId=${encodeURIComponent(A)}`);
  assert.strictEqual(statusA.json.status, 'matched', 'A 查询到匹配成功');

  const confirmA = await api('POST', '/api/pair/confirm', { deviceId: A, longCode, deviceName: '主机A' });
  assert.strictEqual(confirmA.json.pairId, pairId, 'A 确认得到同一 pairId');

  // 信令 A -> B
  const sig = await api('POST', '/api/signal', { pairId, longCode, from: A, type: 'offer', data: { sdp: 'v=0...' } });
  assert.strictEqual(sig.json.ok, true, '投递信令');
  const pull = await api('GET', `/api/signal?pairId=${pairId}&longCode=${longCode}&deviceId=${encodeURIComponent(B)}`);
  assert.strictEqual(pull.json.messages.length, 1, 'B 拉取到信令');
  assert.strictEqual(pull.json.messages[0].type, 'offer');

  // 永久配对一键连接
  const quick = await api('POST', '/api/pair/quick', { deviceId: B, peerDeviceId: A, longCode });
  assert.strictEqual(quick.json.ok, true, '一键连接');
  assert.strictEqual(quick.json.pairId, pairId);
  const list = await api('GET', `/api/pair/list?deviceId=${encodeURIComponent(A)}`);
  assert.ok(list.json.items.some((i) => i.pairId === pairId), '永久配对记录保留');

  // 临时配对：断开后记录删除
  const longCode2 = crypto.randomBytes(64).toString('hex');
  const c2 = await api('POST', '/api/pair/create', { deviceId: A, longCode: longCode2, mode: 'temporary' });
  const v2 = await api('POST', '/api/pair/verify', { code: c2.json.code, deviceId: B });
  assert.strictEqual(v2.json.longCode, longCode2);
  const cf2 = await api('POST', '/api/pair/confirm', { deviceId: B, longCode: longCode2 });
  const pair2 = cf2.json.pairId;
  const rel = await api('POST', '/api/pair/release', { pairId: pair2, longCode: longCode2 });
  assert.strictEqual(rel.json.deleted, true, '临时配对应删除记录');
  const sig2 = await api('POST', '/api/signal', { pairId: pair2, longCode: longCode2, from: A, type: 'bye' });
  assert.strictEqual(sig2.json.ok, false, '删除后不能再用该配对');

  console.log('ALL CLOUD API TESTS PASSED');
  console.log({ code, pairId, tempPairDeleted: rel.json.deleted });
})().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
