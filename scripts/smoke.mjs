// 冒烟测试：node scripts/smoke.mjs [baseUrl]
// 需要服务已启动（默认 http://127.0.0.1:8790）
import fs from 'fs';
import http from 'node:http';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = (process.argv[2] || process.env.SMOKE_BASE || 'http://127.0.0.1:8790').replace(/\/$/, '');
const runtime = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/runtime.json'), 'utf8'));
const GK = runtime.gatewayKeys[0].key;
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`); } else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); } };

async function j(method, p, body, headers = {}) {
  const r = await fetch(BASE + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}

console.log(`\nFreeHub 冒烟测试 → ${BASE}\n`);
console.log('基础接口');
{
  const h = await j('GET', '/api/health'); ok('GET /api/health', h.status === 200 && h.data.ok === true);
  const o = await j('GET', '/api/overview'); ok('GET /api/overview', o.status === 200 && Number.isInteger(o.data.providers?.total), `${o.data.providers?.total} 家供应商，${o.data.providers?.connected} 家已接入`);
  const p = await j('GET', '/api/providers'); ok('GET /api/providers', p.status === 200 && Array.isArray(p.data.providers));
  const m = await j('GET', '/api/models'); ok('GET /api/models', m.status === 200 && m.data.models.length >= 1);
  const s = await j('GET', '/api/settings'); ok('GET /api/settings', s.status === 200 && !!s.data.settings);
}
console.log('网关鉴权与模型');
{
  // fetch 无法伪造 Host 头，这里用 http.request 模拟非本机来源（防 DNS rebinding）
  const fakeHostStatus = await new Promise((resolve) => {
    const u = new URL(BASE);
    const req = http.request({ host: u.hostname, port: u.port, path: '/v1/models', method: 'GET', headers: { Host: 'evil.example.com' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve(0)); req.end();
  });
  ok('伪造 Host 且无密钥 → 401', fakeHostStatus === 401, `HTTP ${fakeHostStatus}`);
  const bad = await j('POST', '/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: 'Bearer sk-wrong' });
  ok('错误网关密钥 → 401', bad.status === 401);
  const list = await j('GET', '/v1/models', null, { Authorization: `Bearer ${GK}` });
  const ids = (list.data.data || []).map((x) => x.id);
  ok('GET /v1/models 只列出一次统一模型 ID', list.status === 200 && ids.includes('auto') && ids.includes('deepseek-v4.1-flash') && ids.length === new Set(ids).size && !ids.includes('inferaft/deepseek-v4.1-flash'), `${ids.length} 个模型 id`);
  const unk = await j('POST', '/v1/chat/completions', { model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: `Bearer ${GK}` });
  ok('未知模型 → 404 model_not_found', unk.status === 404 && unk.data.error?.code === 'model_not_found');
  const badBody = await j('POST', '/v1/chat/completions', { model: 'auto', messages: [] }, { Authorization: `Bearer ${GK}` });
  ok('空 messages → 400 invalid_body', badBody.status === 400 && badBody.data.error?.code === 'invalid_body');
}
console.log('对话（真实调用上游，免费通道可能需要排队 1–60 秒）');
{
  const t0 = Date.now();
  const r = await j('POST', '/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: '只回复两个字：通过' }], max_tokens: 64 }, { Authorization: `Bearer ${GK}` });
  const txt = r.data?.choices?.[0]?.message?.content || '';
  ok('POST /v1/chat/completions（非流式）', r.status === 200 && !!txt && r.data?.model === 'deepseek-v4.1-flash', `HTTP ${r.status} · ${Date.now() - t0}ms · provider=${r.headers.get('x-hub-provider')} · 用量 ${JSON.stringify(r.data?.usage?.total_tokens ?? '—')} tokens`);
  if (r.status === 429) console.log('    （免费通道繁忙，网关已自动重试仍失败，可稍后重跑）');
}
{
  const r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GK}` }, body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: '数到三' }], max_tokens: 128, stream: true }) });
  const text = await r.text();
  const chunks = text.split('\n').filter((line) => line.startsWith('data:') && !line.includes('[DONE]')).map((line) => JSON.parse(line.slice(5)));
  ok('POST /v1/chat/completions（流式 SSE）', r.status === 200 && text.includes('[DONE]') && chunks.length >= 2 && chunks.every((chunk) => !chunk.model || chunk.model === 'deepseek-v4.1-flash'), `HTTP ${r.status} · ${chunks.length} 个 data 事件`);
}
{
  const r = await j('POST', '/v1/messages', { model: 'auto', max_tokens: 64, messages: [{ role: 'user', content: '只回复：通过' }] }, { 'x-api-key': GK });
  ok('POST /v1/messages（Anthropic 兼容）', r.status === 200 && r.data.type === 'message' && Array.isArray(r.data.content), `HTTP ${r.status} · ${JSON.stringify(r.data?.usage || {})}`);
}
console.log('用量与日志');
{
  const u = await j('GET', '/api/usage?days=7');
  ok('GET /api/usage', u.status === 200 && u.data.series?.length === 7 && typeof u.data.quota?.used === 'number', `今日 ${u.data.today?.total?.requests} 次请求 / ${u.data.today?.total?.tokens} tokens`);
  const l = await j('GET', '/api/logs?limit=5');
  ok('GET /api/logs', l.status === 200 && Array.isArray(l.data.logs), `${l.data.logs?.length} 条`);
}
console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
process.exit(fail ? 1 : 0);
