// HTTP API：OpenAI 兼容网关 (/v1/*) + 管理接口 (/api/*)
import crypto from 'crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CONFIG } from './config.mjs';
import {
  getRuntime, saveRuntime, listProvidersInternal, getProviderInternal, publicProvider,
  canonicalModels, loadCatalog, maskKey, newGatewayKey,
} from './runtime.mjs';
import {
  executeChat, createSseCollector, estimateTokens, resolveCandidates,
} from './gateway.mjs';
import { normalizeReasoningOutput, requestedEffort } from './reasoning.mjs';
import { recentChatTimings } from './speed.mjs';
import { evaluateProvider, providerWindows, routingOverview, clearRoutingState, recordOutcome } from './routing.mjs';
import {
  recordRequest, getTodaySummary, getSeries, getRecentLogs, clearLogs, quotaUsedToday, costToday, dayKey, loadUsage,
} from './usage.mjs';

// ---------------- 基础工具 ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

export function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

export function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(text);
}

async function readBody(req, limit = 20 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error('payload_too_large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw new Error('invalid_json'); }
}

function isLocal(req) {
  const addr = req.socket.remoteAddress || '';
  const local = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  const host = String(req.headers.host || '');
  const hostOk = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host) || !host;
  return local && hostOk;
}

// ---------------- 网关鉴权 ----------------
function extractKey(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  if (req.headers['x-api-key']) return String(req.headers['x-api-key']).trim();
  return '';
}

function authGateway(req) {
  const key = extractKey(req);
  if (!key) return { ok: false };
  const rt = getRuntime();
  const found = (rt.gatewayKeys || []).find((k) => k.key === key);
  if (!found) return { ok: false };
  return { ok: true, keyObj: found };
}

function touchGatewayKey(keyId) {
  const rt = getRuntime();
  const k = (rt.gatewayKeys || []).find((x) => x.id === keyId);
  if (k) {
    k.requests = (k.requests || 0) + 1;
    k.lastUsedAt = new Date().toISOString();
    saveRuntime(rt);
  }
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key, anthropic-version, anthropic-beta',
  'Access-Control-Expose-Headers': 'X-Hub-Provider, X-Hub-Model, X-Hub-Attempts, X-Hub-Latency-Ms, X-Hub-Request-Id, X-Hub-Quota-Remaining, X-Hub-Reasoning-Requested, X-Hub-Reasoning-Applied',
};

// ---------------- 额度汇总（由各供应商 rules 窗口自动生成） ----------------
export function buildQuotas() {
  const rt = getRuntime();
  const out = [];
  for (const p of listProvidersInternal()) {
    if (!p.connected || !p.enabled) continue;
    const ev = evaluateProvider(p);
    const snap = rt.quotaSnapshot?.[p.id] || null;
    const base = { provider: p.id, name: p.name, free: p.free !== false, status: ev.status, ok: ev.ok };
    let hasNumeric = false;
    for (const w of ev.windows) {
      if (w.limit == null) continue; // 无固定数值的窗口（自适应模式）只参与熔断，不画进度条
      hasNumeric = true;
      const item = {
        ...base,
        kind: w.type, period: w.period, model: w.model || p.models?.[0]?.id || '',
        used: w.used, limit: w.limit, remaining: w.remaining, percent: w.percent, resetAt: w.resetAt,
        adaptive: false, note: w.note || '',
      };
      if (snap && p.id === 'amd-radeon') {
        item.upstreamRemainingUsd = snap.remainingUsd;
        item.rpmLimit = snap.rpmLimit;
        item.rpmRemaining = snap.rpmRemaining;
      } else if (p.rules?.rpm) item.rpmLimit = p.rules.rpm;
      out.push(item);
    }
    // 没有任何数值窗口但有自适应规则的供应商（或窗口 limit 为 null）：给出「自适应」条目
    if (!hasNumeric && (ev.windows.length || p.rules?.adaptive)) {
      const w = ev.windows[0] || null;
      out.push({
        ...base,
        kind: w?.type === 'usd' ? 'usd' : 'tokens', period: w?.period || 'daily', model: w?.model || (p.models?.[0]?.id || ''),
        used: w?.used || 0, limit: null, remaining: null, percent: null, resetAt: w?.resetAt || null, adaptive: true,
        note: w?.note || p.quota || '额度数值未公开：网关按上游 429/402 信号自动熔断并在重置后恢复。',
      });
    }
  }
  // 排序：有固定额度的免费额度在前，其次按供应商优先级；付费（无免费额度）的预付费池排在最后
  const prio = Object.fromEntries(listProvidersInternal().map((p) => [p.id, p.priority ?? 100]));
  out.sort((a, b) => Number(!a.free) - Number(!b.free) || Number(a.adaptive) - Number(b.adaptive) || (prio[a.provider] ?? 100) - (prio[b.provider] ?? 100));
  return out;
}

// ---------------- 对话处理（/v1/chat/completions 与 /api/chat 共用） ----------------
function reasoningHeaders(candidate) {
  const selection = candidate.reasoning;
  return selection ? {
    'X-Hub-Reasoning-Requested': selection.requested,
    'X-Hub-Reasoning-Applied': selection.applied,
  } : {};
}

function validateChatBody(body) {
  if (!body || typeof body !== 'object') return '请求体必须是 JSON 对象';
  if (body.reasoning_effort != null && !requestedEffort(body)) return 'reasoning_effort 必须为 auto、none、minimal、low、medium、high、xhigh 或 max';
  if (!Array.isArray(body.messages) || body.messages.length === 0) return 'messages 必须是非空数组';
  for (const m of body.messages) {
    if (!m || typeof m !== 'object' || typeof m.role !== 'string') return 'messages 中每一项都需要 role 字段';
    if (m.content == null && !m.tool_calls) return 'messages 中每一项都需要 content 字段';
  }
  return null;
}

async function handleChat(req, res, { body, keyName = '', keyId = null, extraHeaders = {} }) {
  const errMsg = validateChatBody(body);
  if (errMsg) {
    return sendJson(res, 400, { error: { message: errMsg, type: 'invalid_request_error', code: 'invalid_body' } }, extraHeaders);
  }
  const stream = !!body.stream;
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });

  const result = await executeChat({ body, stream, signal: ac.signal });

  if (!result.ok) {
    const lastProv = result.attempts?.[result.attempts.length - 1]?.provider || 'none';
    recordRequest({
      id: result.requestId, ts: Date.now(), model: body.model || 'auto', canonical: result.canonical,
      provider: lastProv, status: result.status, ok: false, stream, promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0,
      latencyMs: result.attempts?.reduce((a, b) => a + (b.ms || 0), 0) || 0, ttftMs: null, keyName,
      attempts: result.attempts, error: result.error?.message || 'failed',
    });
    return sendJson(res, result.status || 502, {
      error: { message: result.error?.message || '请求失败', type: result.error?.type || 'upstream_error', code: result.error?.code || null },
      request_id: result.requestId,
      attempts: result.attempts,
    }, { ...extraHeaders, 'X-Hub-Request-Id': result.requestId });
  }

  const cand = result.candidate;
  const baseHeaders = {
    ...extraHeaders,
    ...reasoningHeaders(cand),
    'X-Hub-Request-Id': result.requestId,
    'X-Hub-Provider': cand.providerId,
    'X-Hub-Model': cand.modelId,
    'X-Hub-Attempts': String(result.attempts.filter((attempt) => !attempt.skipped).length + 1),
    'X-Hub-Fallback': result.attempts.length > 0 ? '1' : '0',
  };

  if (result.kind === 'json') {
    const latencyMs = Date.now() - result.startedAt;
    const data = result.data || {};
    let usage = data.usage;
    let estimated = false;
    if (!usage || !usage.total_tokens) {
      const msg = data.choices?.[0]?.message || {};
      const contentChars = typeof msg.content === 'string' ? msg.content.length : 0;
      const reasoningChars = typeof msg.reasoning === 'string' ? msg.reasoning.length : typeof msg.reasoning_content === 'string' ? msg.reasoning_content.length : 0;
      usage = estimateTokens({ body, contentChars, reasoningChars });
      estimated = true;
    }
    const costUsd = Number(usage.cost || data.cost?.request_cost_usd || 0) || 0;
    recordRequest({
      id: result.requestId, ts: Date.now(), model: cand.modelId, canonical: result.canonical, provider: cand.providerId,
      status: 200, ok: true, stream: false, promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || 0, costUsd, latencyMs, ttftMs: null, upstreamMs: Date.now() - result.started, keyName, attempts: result.attempts, estimated,
    });
    if (keyId) touchGatewayKey(keyId);
    return sendJson(res, 200, normalizeReasoningOutput({ ...data, model: result.canonical }), {
      ...baseHeaders,
      'X-Hub-Latency-Ms': String(latencyMs),
    });
  }

  // ---- 流式 ----
  res.writeHead(200, {
    ...baseHeaders,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  const collector = createSseCollector();
  const decoder = new TextDecoder();
  const { reader, initialChunks } = result;
  let initialIndex = 0;
  let pending = '';
  const writeChunk = (text, flush = false) => {
    pending += text;
    const end = flush ? pending.length : pending.lastIndexOf('\n') + 1;
    if (!end) return;
    const complete = pending.slice(0, end);
    pending = pending.slice(end);
    res.write(complete.replace(/^data:([^\r\n]*)/gm, (line, payload) => {
      if (!payload.trimStart().startsWith('{')) return line;
      try {
        const chunk = JSON.parse(payload);
        if (typeof chunk.model !== 'string' && !chunk.choices) return line;
        if (typeof chunk.model === 'string') chunk.model = result.canonical;
        return `data: ${JSON.stringify(normalizeReasoningOutput(chunk))}`;
      } catch { return line; }
    }));
  };
  let firstChunkSent = false;
  let ttftMs = null;
  let streamErr = null;
  try {
    for (;;) {
      const { value, done } = initialIndex < initialChunks.length
        ? { value: initialChunks[initialIndex++] }
        : await reader.read();
      if (done) { writeChunk(decoder.decode(), true); break; }
      if (res.writableEnded) break;
      const text = decoder.decode(value, { stream: true });
      collector.push(text);
      if (!firstChunkSent && collector.state.firstTokenAt) {
        ttftMs = collector.state.firstTokenAt - result.startedAt;
        firstChunkSent = true;
      }
      writeChunk(text);
      if (collector.state.sawDone) break;
    }
  } catch (e) {
    streamErr = e.message || 'stream_error';
    if (!ac.signal.aborted) {
      try { res.write(`data: ${JSON.stringify({ error: { message: '上游流中断：' + streamErr, type: 'upstream_error', code: 'stream_interrupted' } })}\n\n`); } catch {}
    }
  } finally {
    const st = collector.finish();
    const latencyMs = Date.now() - result.startedAt;
    let usage = st.usage;
    let estimated = false;
    if (!usage || !usage.total_tokens) {
      usage = estimateTokens({ body, contentChars: st.contentChars, reasoningChars: st.reasoningChars });
      estimated = true;
    }
    const completed = st.sawDone || (ac.signal.aborted && st.finishReason);
    const cancelled = ac.signal.aborted && !completed && !st.upstreamError;
    if (st.upstreamError) streamErr = st.upstreamError.message || '上游返回流式错误';
    else if (completed) streamErr = null;
    else if (cancelled) streamErr = '客户端已取消请求';
    const error = streamErr;
    const ok = !cancelled && !error;
    const costUsd = Number(usage.cost || 0) || 0;
    recordRequest({
      id: result.requestId, ts: Date.now(), model: cand.modelId, canonical: result.canonical, provider: cand.providerId,
      status: ok ? 200 : cancelled ? 499 : 502, ok, stream: true, promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || 0, costUsd, latencyMs, ttftMs, upstreamMs: st.firstTokenAt == null ? null : st.firstTokenAt - result.started, keyName, attempts: result.attempts, error, estimated,
    });
    if (keyId) touchGatewayKey(keyId);
    result.cleanup?.();
    if (st.sawDone) reader.cancel().catch(() => {});
    result.release?.();
    if (!res.writableEnded) { try { res.end(); } catch {} }
  }
}

// ---------------- /v1/* 网关 ----------------
export async function handleGateway(req, res, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    return res.end();
  }
  const path = (url.pathname.replace(/^\/v1(?=\/|$)/, '').replace(/\/+$/, '') || '/');

  if (!isLocal(req) && !authGateway(req).ok) {
    return sendJson(res, 401, { error: { message: '缺少或无效的 API Key（Authorization: Bearer sk-hub-...）', type: 'authentication_error', code: 'invalid_api_key' } }, CORS_HEADERS);
  }
  const auth = authGateway(req);
  // 非本机访问必须携带有效网关密钥；本机访问也建议携带（方便直接测试客户端配置）
  const localNoKey = isLocal(req) && !extractKey(req);

  if (path === '/models' && req.method === 'GET') {
    if (!auth.ok && !localNoKey) return sendJson(res, 401, { error: { message: '无效的 API Key', type: 'authentication_error', code: 'invalid_api_key' } }, CORS_HEADERS);
    const models = canonicalModels();
    const catalog = loadCatalog();
    const data = [];
    const namedProviders = (entries) => [...new Set(entries.map((p) => p.providerId))].map((id) => ({ id }));
    const created = 1798000000;
    // auto 模型
    data.push({
      id: 'auto', object: 'model', created, owned_by: 'freehub', name: 'Auto（自动路由）',
      free: true, available: models.some((m) => m.available),
      description: '按配置的候选链自动选择有额度、健康的供应商，失败时自动回退到下一家',
      context_window: null, max_output_tokens: null,
      providers: namedProviders(models.filter((m) => m.available).flatMap((m) => m.providers.filter((p) => p.connected && p.available))),
    });
    for (const m of models) {
      data.push({
        id: m.canonical, object: 'model', created, owned_by: m.vendor || 'freehub', name: m.name,
        modality: m.modality, free: m.free, available: m.available,
        context_window: m.context, max_output_tokens: m.maxOutput,
        pricing_per_million_usd: m.pricing.input != null ? { input: m.pricing.input, output: m.pricing.output } : null,
        description: m.notes || '',
        providers: namedProviders(m.providers).map(({ id }) => ({ id, free: m.providers.some((p) => p.providerId === id && p.free), connected: m.providers.some((p) => p.providerId === id && p.connected) })),
      });
    }
    return sendJson(res, 200, { object: 'list', data, target_model: catalog.targetModel?.canonical || null }, CORS_HEADERS);
  }

  if (path === '/chat/completions' && req.method === 'POST') {
    if (!auth.ok && !localNoKey) {
      return sendJson(res, 401, { error: { message: '缺少或无效的 API Key。请在请求头携带 Authorization: Bearer <你的网关密钥>（在网站「接入文档」页可复制）。', type: 'authentication_error', code: 'invalid_api_key' } }, CORS_HEADERS);
    }
    let body;
    try { body = await readJsonBody(req); } catch (e) {
      return sendJson(res, e.message === 'payload_too_large' ? 413 : 400, { error: { message: e.message === 'payload_too_large' ? '请求体超过 20MB 限制' : '请求体不是合法 JSON', type: 'invalid_request_error', code: e.message } }, CORS_HEADERS);
    }
    return handleChat(req, res, { body, keyName: auth.ok ? auth.keyObj.name : '本机免密', keyId: auth.ok ? auth.keyObj.id : null, extraHeaders: CORS_HEADERS });
  }

  if (path === '/messages' && req.method === 'POST') {
    // 轻量 Anthropic Messages 兼容层：把 messages 转成 OpenAI 格式后复用同一路由
    if (!auth.ok && !localNoKey) return sendJson(res, 401, { error: { type: 'authentication_error', message: '无效的 API Key' } }, CORS_HEADERS);
    let body;
    try { body = await readJsonBody(req); } catch { return sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'invalid json' } }, CORS_HEADERS); }
    const sys = body.system ? [{ role: 'system', content: typeof body.system === 'string' ? body.system : JSON.stringify(body.system) }] : [];
    const msgs = [...sys, ...(body.messages || []).map((m) => ({ role: m.role, content: typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text || '').join('') }))];
    const oai = { model: body.model || 'auto', messages: msgs, max_tokens: body.max_tokens || 4096, temperature: body.temperature, stream: !!body.stream, reasoning_effort: body.reasoning_effort, thinking: body.thinking };
    if (body.stream) {
      // 直接透传 OpenAI SSE（Anthropic 客户端需自行适配）
      return handleChat(req, res, { body: oai, keyName: auth.ok ? auth.keyObj.name : '本机免密', keyId: auth.ok ? auth.keyObj.id : null, extraHeaders: CORS_HEADERS });
    }
    const badBody = validateChatBody(oai);
    if (badBody) return sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: badBody } }, CORS_HEADERS);
    const result = await executeChat({ body: oai, stream: false });
    if (!result.ok) return sendJson(res, result.status || 502, { type: 'error', error: { type: result.error?.type || 'api_error', message: result.error?.message || 'failed' } }, CORS_HEADERS);
    const data = result.data || {};
    const msg = data.choices?.[0]?.message || {};
    const usage = data.usage || {};
    const latencyMs = Date.now() - result.startedAt;
    recordRequest({
      id: result.requestId, ts: Date.now(), model: result.candidate.modelId, canonical: result.canonical, provider: result.candidate.providerId,
      status: 200, ok: true, stream: false, promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0,
      totalTokens: usage.total_tokens || 0, costUsd: Number(usage.cost || 0) || 0, latencyMs, ttftMs: null, upstreamMs: Date.now() - result.started, keyName: auth.ok ? auth.keyObj.name : '本机免密', attempts: result.attempts,
    });
    if (auth.ok) touchGatewayKey(auth.keyObj.id);
    return sendJson(res, 200, {
      id: data.id || result.requestId, type: 'message', role: 'assistant', model: result.canonical,
      content: [{ type: 'text', text: msg.content || '' }],
      stop_reason: data.choices?.[0]?.finish_reason === 'length' ? 'max_tokens' : 'end_turn',
      usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
      _hub: { provider: result.candidate.providerId, model: result.candidate.modelId, latency_ms: latencyMs },
    }, { ...CORS_HEADERS, ...reasoningHeaders(result.candidate) });
  }

  return sendJson(res, 404, { error: { message: `未知端点 ${req.method} ${url.pathname}。支持：GET /v1/models、POST /v1/chat/completions、POST /v1/messages`, type: 'invalid_request_error', code: 'not_found' } }, CORS_HEADERS);
}

// ---------------- 供应商连通性测试 ----------------
export async function testProvider(p) {
  const t0 = Date.now();
  const base = String(p.baseUrl || '').replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${p.apiKey}`, 'User-Agent': 'FreeHub/1.0', Accept: 'application/json' };
  const finish = (ok, ms, message, extra = {}) => {
    const rt = getRuntime();
    rt.health ||= {};
    rt.health[p.id] = { ok, latencyMs: Math.round(ms), checkedAt: new Date().toISOString(), message: message.slice(0, 120) };
    saveRuntime(rt);
    return { ok, latencyMs: Math.round(ms), message, ...extra };
  };
  try {
    const signal = AbortSignal.timeout(20000);
    const fetchModels = () => fetch(`${base}/models`, { headers, signal });
    const r = await fetchModels().catch(async (error) => {
      const code = error.cause?.code;
      if (!['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code) || signal.aborted) throw error;
      await delay(500, undefined, { signal });
      return fetchModels();
    });
    const ms = Date.now() - t0;
    const text = await r.text().catch(() => '');
    if (r.ok) {
      let ids = [];
      try {
        const j = JSON.parse(text);
        ids = (j.data || j.models || []).map((m) => m.id || m.name || m.model).filter(Boolean);
      } catch {
        return finish(false, ms, '接口返回的内容不是有效的 JSON 模型列表');
      }
      if (!ids.length) {
        return finish(true, ms, '连接正常（/models 未返回模型列表）', { models: [] });
      }
      const rt = getRuntime();
      if (rt.routing?.circuits?.[p.id]?.kind === 'network') {
        delete rt.routing.circuits[p.id];
        saveRuntime(rt);
      }
      return finish(true, ms, `连接正常 · ${ids.length} 个模型`, { models: ids.slice(0, 30) });
    }
    let msg = `HTTP ${r.status}`;
    try { const j = JSON.parse(text); msg = `HTTP ${r.status}：${j.error?.message || j.message || text.slice(0, 120)}`; } catch { if (text) msg = `HTTP ${r.status}：${text.slice(0, 120)}`; }
    return finish(false, ms, msg, { status: r.status });
  } catch (e) {
    const ms = Date.now() - t0;
    const cause = e.cause?.code || e.cause?.message || '';
    if (cause === 'ERR_SSL_TLSV1_UNRECOGNIZED_NAME') {
      const message = '上游 TLS 握手失败：服务器不识别 API 域名（SNI）';
      if (p.enabled) recordOutcome(p.id, { type: 'network', reason: message, retryAfterMs: 300000 });
      return finish(false, ms, message, { code: cause });
    }
    const m = e.name === 'TimeoutError' ? '连接超时（20s）' : `无法连接：${e.message}${cause ? `（${cause}）` : ''}`;
    return finish(false, ms, m);
  }
}

const providerFields = ['name', 'vendor', 'region', 'homepage', 'registerUrl', 'keyUrl', 'docsUrl', 'quotaShort', 'quota', 'notes'];
const providerLinks = new Set(['baseUrl', 'homepage', 'registerUrl', 'keyUrl', 'docsUrl']);

function validateProviderInput(body, current) {
  const fields = {};
  for (const name of [...providerFields, 'baseUrl']) {
    if (body[name] === undefined) continue;
    if (typeof body[name] !== 'string') throw new Error(`${name} 必须是文本`);
    const value = body[name].trim();
    if ((name === 'name' || name === 'baseUrl') && !value) throw new Error(`${name} 不能为空`);
    if (providerLinks.has(name) && value) {
      try {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
      } catch { throw new Error(`${name} 需为有效的 HTTP 或 HTTPS 地址`); }
    }
    fields[name] = name === 'baseUrl' ? value.replace(/\/+$/, '') : value;
  }
  if (typeof body.free === 'boolean') fields.free = body.free;
  if (body.models !== undefined) {
    const raw = Array.isArray(body.models) ? body.models : String(body.models).split(/[\n,，]/).filter((x) => x.trim());
    const ids = new Set();
    fields.models = raw.map((entry) => {
      const model = typeof entry === 'string' ? entry.split('=').map((x) => x.trim()) : [entry?.id, entry?.canonical, entry?.name];
      const id = String(model[0] || '').trim();
      const canonical = String(model[1] || id).trim();
      if (!id || /\s/.test(id) || !canonical || /\s/.test(canonical) || ['auto', 'free'].includes(canonical) || ids.has(id)) {
        throw new Error('模型 ID 和统一模型名必须有效，且同一供应商的原始 ID 不可重复');
      }
      ids.add(id);
      const saved = current?.models?.find((m) => m.id === id);
      return { free: fields.free ?? current?.free ?? false, available: true, ...saved, id, canonical, name: model[2] || saved?.name || id };
    });
  }
  return fields;
}

// ---------------- /api/* 管理接口 ----------------
export async function handleApi(req, res, url) {
  if (!isLocal(req)) {
    return sendJson(res, 403, { error: { message: '管理接口仅允许本机访问', type: 'forbidden' } });
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  const seg = path.split('/').filter(Boolean); // ['api', ...]
  const publicPort = Number(url.port || CONFIG.port);

  try {
    // ---- 概览 ----
    if (path === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, time: new Date().toISOString() });
    }

    if (path === '/api/overview' && method === 'GET') {
      const rt = getRuntime();
      const providers = listProvidersInternal();
      const models = canonicalModels();
      const today = getTodaySummary();
      const t = today.total;
      const quotas = buildQuotas();
      const statusCount = {};
      for (const p of providers) {
        const st = p.connected ? 'connected' : (p.registration?.status || 'manual');
        statusCount[st] = (statusCount[st] || 0) + 1;
      }
      return sendJson(res, 200, {
        app: {
          name: CONFIG.appName, version: CONFIG.version, uptimeSec: Math.round(process.uptime()),
          baseUrl: `http://${url.host}/v1`, host: url.hostname, port: publicPort,
          now: new Date().toISOString(), today: dayKey(),
        },
        today: {
          requests: t.requests, ok: t.ok, errors: t.errors, prompt: t.prompt, completion: t.completion, tokens: t.tokens,
          avgLatencyMs: t.requests ? Math.round(t.latencyMs / t.requests) : 0,
          avgTtftMs: t.ttftCount ? Math.round(t.ttftMs / t.ttftCount) : 0,
          successRate: t.requests ? Math.round((t.ok / t.requests) * 100) : 100,
        },
        series: getSeries(7),
        providers: { total: providers.length, connected: providers.filter((p) => p.connected).length, statusCount },
        models: { total: models.length, available: models.filter((m) => m.available).length },
        quotas,
        quota: quotas.find((q) => q.provider === 'inferaft') || null,
        todayCostUsd: t.costUsd || 0,
        routing: routingOverview(),
        health: providers.filter((p) => p.connected).map((p) => {
          const ev = evaluateProvider(p);
          return { id: p.id, name: p.name, ...(p.health || { ok: null, message: '尚未测试' }), routing: { status: ev.status, ok: ev.ok, reasons: ev.reasons, probe: ev.probe } };
        }),
        recentLogs: getRecentLogs(6),
      });
    }

    // ---- 供应商 ----
    if (path === '/api/providers' && method === 'GET') {
      const providers = listProvidersInternal();
      const rt = getRuntime();
      const today = getTodaySummary();
      const catalog = loadCatalog();
      const timing = recentChatTimings();
      return sendJson(res, 200, {
        targetModel: catalog.targetModel,
        providerStrategy: rt.settings.providerStrategy || 'speed',
        source: catalog.source,
        providers: providers.map((p) => {
          const pub = publicProvider(p);
          const model = p.models?.find((m) => m.available !== false && (m.canonical || m.id) === catalog.targetModel?.canonical);
          if (model) pub.chatTiming = { stream: timing(p.id, model.id, true), complete: timing(p.id, model.id, false) };
          pub.todayUsage = today.byProvider[p.id] || null;
          const ev = evaluateProvider(p);
          pub.routing = { status: ev.status, ok: ev.ok, probe: ev.probe, reasons: ev.reasons, windows: ev.windows, circuit: ev.circuit ? { state: ev.circuit.state, failures: ev.circuit.failures, until: ev.circuit.until, reason: ev.circuit.reason, kind: ev.circuit.kind } : null };
          return pub;
        }),
        gatewayKeyMasked: maskKey(rt.gatewayKeys[0]?.key || ''),
      });
    }

    if (path === '/api/providers' && method === 'POST') {
      // 添加自定义 OpenAI 兼容供应商
      const body = await readJsonBody(req);
      let fields;
      try { fields = validateProviderInput(body); }
      catch (error) { return sendJson(res, 400, { error: { message: error.message } }); }
      const { name, baseUrl } = fields;
      const apiKey = String(body.apiKey || '').trim();
      if (!name || !baseUrl || !apiKey) return sendJson(res, 400, { error: { message: '名称、接口地址和 API Key 均为必填' } });
      const id = 'custom-' + crypto.randomBytes(3).toString('hex');
      const rt = getRuntime();
      rt.customProviders.push({
        id, name, vendor: body.vendor || name, region: body.region || '自定义', homepage: baseUrl.replace(/\/v1$/, ''),
        registerUrl: '', keyUrl: '', docsUrl: body.docsUrl || '', baseUrl, protocol: 'openai', protocols: ['OpenAI'],
        requirements: ['自定义'], quotaShort: body.quotaShort || '自定义供应商', quota: body.quota || '自定义接入的 OpenAI 兼容供应商，额度以该平台为准。',
        notes: body.notes || '通过「添加自定义供应商」接入。', source: '用户自定义', builtin: false, custom: true, priority: 200, free: !!body.free,
        registration: { status: 'connected', label: '已接入', detail: '用户自定义接入', checkedAt: new Date().toISOString().slice(0, 10) },
        models: [], ...fields,
      });
      rt.keys[id] = apiKey;
      rt.enabled[id] = true;
      saveRuntime(rt);
      const created = getProviderInternal(id);
      const test = await testProvider(created);
      return sendJson(res, 200, { ok: true, provider: publicProvider(getProviderInternal(id)), test });
    }

    if (seg[1] === 'providers' && seg[2] === 'order' && method === 'PUT') {
      const { order: incoming } = await readJsonBody(req);
      if (!Array.isArray(incoming)) return sendJson(res, 400, { error: { message: '排序数据无效' } });
      const current = listProvidersInternal().map((provider) => provider.id);
      const known = new Set(current);
      const next = [];
      for (const value of incoming) {
        if (known.has(value) && !next.includes(value)) next.push(value);
      }
      for (const id2 of current) if (!next.includes(id2)) next.push(id2);
      const rt = getRuntime();
      rt.settings.providerOrder = next;
      saveRuntime(rt);
      return sendJson(res, 200, { ok: true, order: next });
    }

    if (seg[1] === 'providers' && seg[2]) {
      const id = decodeURIComponent(seg[2]);
      const p = getProviderInternal(id);
      if (!p) return sendJson(res, 404, { error: { message: `未找到供应商 ${id}` } });

      if (method === 'PUT' && seg.length === 3) {
        const body = await readJsonBody(req);
        let fields;
        try { fields = validateProviderInput(body, p); }
        catch (error) { return sendJson(res, 400, { error: { message: error.message } }); }
        const rt = getRuntime();
        if (body.clearKey) { delete rt.keys[id]; rt.enabled[id] = false; }
        if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
          rt.keys[id] = body.apiKey.trim();
          rt.enabled[id] = true;
        }
        if (typeof body.enabled === 'boolean') rt.enabled[id] = body.enabled && !!rt.keys[id];
        if (fields.baseUrl) {
          rt.baseUrlOverrides[id] = fields.baseUrl;
          delete fields.baseUrl;
        }
        if (Object.keys(fields).length) rt.providerOverrides[id] = { ...rt.providerOverrides[id], ...fields };
        if (body.quotaGuard === null) delete rt.quotaGuards[id];
        else if (body.quotaGuard && typeof body.quotaGuard === 'object') {
          const qg = {};
          if (body.quotaGuard.model) qg.model = String(body.quotaGuard.model);
          if (body.quotaGuard.dailyTokens != null) qg.dailyTokens = Number(body.quotaGuard.dailyTokens) || 0;
          if (body.quotaGuard.dailyUsd != null) qg.dailyUsd = Number(body.quotaGuard.dailyUsd) || 0;
          rt.quotaGuards[id] = qg;
        }
        saveRuntime(rt);
        if (body.apiKey || body.clearKey || body.enabled === true || (body.baseUrl && rt.baseUrlOverrides[id] !== p.baseUrl)) clearRoutingState(id);
        const updated = getProviderInternal(id);
        let test = null;
        if (body.test !== false && updated.apiKey) test = await testProvider(updated);
        return sendJson(res, 200, { ok: true, provider: publicProvider(getProviderInternal(id)), test });
      }

      if (method === 'DELETE' && seg.length === 3) {
        const rt = getRuntime();
        if (!p.custom) rt.deletedProviders.push(id);
        rt.customProviders = rt.customProviders.filter((x) => x.id !== id);
        for (const table of [rt.keys, rt.enabled, rt.health, rt.quotaGuards, rt.baseUrlOverrides, rt.providerOverrides, rt.quotaSnapshot, rt.routing?.circuits, rt.routing?.exhausted]) {
          if (table) delete table[id];
        }
        rt.settings.providerOrder = (rt.settings.providerOrder || []).filter((value) => value !== id);
        saveRuntime(rt);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && seg[3] === 'move') {
        const { targetId, before } = await readJsonBody(req);
        const order = listProvidersInternal().map((provider) => provider.id).filter((value) => value !== id);
        const target = order.indexOf(targetId);
        if (target < 0 || typeof before !== 'boolean') return sendJson(res, 400, { error: { message: '排序目标无效' } });
        order.splice(target + (before ? 0 : 1), 0, id);
        const rt = getRuntime();
        rt.settings.providerOrder = order;
        saveRuntime(rt);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && seg[3] === 'test') {
        if (!p.apiKey) return sendJson(res, 400, { error: { message: '尚未填写 API Key，无法测试' } });
        const test = await testProvider(p);
        return sendJson(res, 200, { ok: true, test, provider: publicProvider(getProviderInternal(id)) });
      }
    }

    // ---- 模型 ----
    if (path === '/api/models' && method === 'GET') {
      const catalog = loadCatalog();
      const providers = listProvidersInternal();
      return sendJson(res, 200, {
        targetModel: catalog.targetModel,
        models: canonicalModels(),
        providers: providers.map((p) => ({ id: p.id, name: p.name, connected: p.connected, enabled: p.enabled, priority: p.priority, free: p.free, region: p.region })),
      });
    }

    // ---- 用量 ----
    if (path === '/api/usage' && method === 'GET') {
      const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days') || 7)));
      const today = getTodaySummary();
      const quotas = buildQuotas();
      return sendJson(res, 200, {
        today,
        series: getSeries(days),
        quotas,
        quota: quotas.find((q) => q.provider === 'inferaft') || null,
        totals: (() => {
          const u = loadUsage();
          const keys = Object.keys(u.days).sort().slice(-days);
          const agg = { requests: 0, tokens: 0, prompt: 0, completion: 0, errors: 0 };
          for (const k of keys) { const t = u.days[k].total; agg.requests += t.requests; agg.tokens += t.tokens; agg.prompt += t.prompt; agg.completion += t.completion; agg.errors += t.errors; }
          return agg;
        })(),
      });
    }

    // ---- 日志 ----
    if (path === '/api/logs' && method === 'GET') {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 100)));
      return sendJson(res, 200, { logs: getRecentLogs(limit) });
    }
    if (path === '/api/logs/clear' && method === 'POST') {
      clearLogs();
      return sendJson(res, 200, { ok: true });
    }

    // ---- 网关密钥 ----
    if (path === '/api/keys' && method === 'GET') {
      const rt = getRuntime();
      return sendJson(res, 200, {
        keys: rt.gatewayKeys.map((k) => ({ id: k.id, name: k.name, masked: maskKey(k.key), createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, requests: k.requests || 0 })),
      });
    }
    if (path === '/api/keys' && method === 'POST') {
      const body = await readJsonBody(req);
      const rt = getRuntime();
      const k = { id: 'gk_' + crypto.randomBytes(4).toString('hex'), name: String(body.name || '新密钥').slice(0, 40), key: newGatewayKey(), createdAt: new Date().toISOString(), lastUsedAt: null, requests: 0 };
      rt.gatewayKeys.push(k);
      saveRuntime(rt);
      return sendJson(res, 200, { ok: true, key: k });
    }
    if (seg[1] === 'keys' && seg[2] && method === 'DELETE') {
      const rt = getRuntime();
      if (rt.gatewayKeys.length <= 1) return sendJson(res, 400, { error: { message: '至少保留一个网关密钥' } });
      rt.gatewayKeys = rt.gatewayKeys.filter((k) => k.id !== seg[2]);
      saveRuntime(rt);
      return sendJson(res, 200, { ok: true });
    }
    // 取回默认密钥明文（仅本机 UI 使用）
    if (path === '/api/keys/default' && method === 'GET') {
      const rt = getRuntime();
      return sendJson(res, 200, { key: rt.gatewayKeys[0]?.key || '', name: rt.gatewayKeys[0]?.name || '' });
    }

    // ---- 设置 ----
    if (path === '/api/settings' && method === 'GET') {
      const rt = getRuntime();
      const catalog = loadCatalog();
      return sendJson(res, 200, {
        settings: rt.settings,
        quotaGuards: rt.quotaGuards,
        autoChainOptions: canonicalModels().filter((m) => m.available || m.free).map((m) => ({ canonical: m.canonical, name: m.name, available: m.available })),
        targetModel: catalog.targetModel,
        env: { inferaftDailyFreeTokens: CONFIG.inferaftDailyFreeTokens, port: publicPort, host: url.hostname },
      });
    }
    if (path === '/api/settings' && method === 'PUT') {
      const body = await readJsonBody(req);
      const rt = getRuntime();
      if (Array.isArray(body.autoChain)) rt.settings.autoChain = body.autoChain.map(String).filter(Boolean).slice(0, 10);
      if (body.maxAttempts != null) rt.settings.maxAttempts = Math.min(10, Math.max(1, Number(body.maxAttempts) || 10));
      if (body.capacityRetries != null) rt.settings.capacityRetries = Math.min(4, Math.max(0, Number(body.capacityRetries) || 0));
      if (body.logRetention != null) rt.settings.logRetention = Math.min(2000, Math.max(50, Number(body.logRetention) || 500));
      if (['speed', 'manual'].includes(body.providerStrategy)) rt.settings.providerStrategy = body.providerStrategy;
      if (Array.isArray(body.providerOrder)) rt.settings.providerOrder = body.providerOrder.map(String);
      saveRuntime(rt);
      return sendJson(res, 200, { ok: true, settings: rt.settings });
    }

    // ---- 路由熔断状态：手动恢复 ----
    if (path === '/api/routing/clear' && method === 'POST') {
      const body = await readJsonBody(req);
      clearRoutingState(body.providerId || null);
      return sendJson(res, 200, { ok: true, routing: routingOverview() });
    }

    // ---- 网页对话（免网关密钥，仅本机同源） ----
    if (path === '/api/chat' && method === 'POST') {
      let body;
      try { body = await readJsonBody(req); } catch { return sendJson(res, 400, { error: { message: '请求体不是合法 JSON' } }); }
      // 提取网页专用字段：思考开关交给网关按供应商能力映射（chat_template_kwargs / reasoning_effort）
      if (typeof body.thinking === 'string') {
        body._thinking = body.thinking;
        delete body.thinking;
      }
      return handleChat(req, res, { body, keyName: '网页对话' });
    }

    // ---- 路由预览（调试用） ----
    if (path === '/api/route' && method === 'GET') {
      const model = url.searchParams.get('model') || 'auto';
      const r = resolveCandidates(model, { stream: url.searchParams.get('stream') !== 'false' });
      return sendJson(res, 200, {
        model, canonical: r.canonical, auto: !!r.auto,
        candidates: r.candidates.map((c) => ({ provider: c.providerId, providerName: c.providerName, model: c.modelId, timing: c.timing || null, probe: !!c.routing?.probe, windows: c.routing?.windows || [] })),
        skipped: r.skipped || [],
        error: r.error || null,
      });
    }

    return sendJson(res, 404, { error: { message: `未知接口 ${method} ${path}` } });
  } catch (e) {
    console.error('[api error]', e);
    return sendJson(res, 500, { error: { message: '服务内部错误：' + (e.message || 'unknown') } });
  }
}

export function serveStatic(req, res, url, publicDir) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(publicDir, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(publicDir)) return sendText(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // SPA 回退
      const idx = path.join(publicDir, 'index.html');
      return fs.readFile(idx, (e2, buf) => {
        if (e2) return sendText(res, 404, 'Not Found');
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
    }
    const ext = path.extname(file).toLowerCase();
    fs.readFile(file, (e2, buf) => {
      if (e2) return sendText(res, 500, 'Read Error');
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  });
}
