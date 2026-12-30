// 网关核心：候选模型解析、并发/限速控制、配额保护、上游调用与回退
import crypto from 'crypto';
import { CONFIG } from './config.mjs';
import { loadCatalog, listProvidersInternal, getRuntime, saveRuntime } from './runtime.mjs';
import { applyReasoning, reasoningFor } from './reasoning.mjs';
import { recentChatTimings, speedOrder } from './speed.mjs';
import { evaluateProvider, recordOutcome, isQuotaMessage, windowResetAt } from './routing.mjs';

// ---------------- 并发 / RPM 限速 ----------------
const slots = new Map(); // providerId -> { inflight, starts: number[] }
function slotOf(id) {
  if (!slots.has(id)) slots.set(id, { inflight: 0, starts: [] });
  return slots.get(id);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function acquireSlot(providerId, { maxConcurrent = 4, rpm = 600, waitMs = 5000 } = {}) {
  const s = slotOf(providerId);
  const t0 = Date.now();
  for (;;) {
    const now = Date.now();
    while (s.starts.length && now - s.starts[0] > 60000) s.starts.shift();
    if (s.inflight < maxConcurrent && s.starts.length < rpm) {
      s.inflight += 1;
      s.starts.push(now);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        s.inflight = Math.max(0, s.inflight - 1);
      };
    }
    if (Date.now() - t0 >= waitMs) return null;
    await sleep(200);
  }
}

// ---------------- 候选解析 ----------------
function modelListOf(provider) {
  return (provider.models || []).map((m) => ({ ...m, canonical: m.canonical || m.id }));
}

function candidateOf(provider, m, ev) {
  const slot = slotOf(provider.id);
  const rpm = ev.rpm || (provider.id === 'inferaft' ? 600 : 300);
  const maxConcurrent = ev.probe ? 1 : ev.maxConcurrent || (provider.id === 'inferaft' ? 8 : 4);
  const starts = slot.starts.filter((ts) => ts > Date.now() - 60000).length;
  const load = Math.max(slot.inflight / maxConcurrent, starts / rpm);
  return {
    providerId: provider.id,
    providerName: provider.name,
    modelId: m.id,
    canonical: m.canonical,
    model: m,
    free: m.free ?? !!provider.free,
    routing: { status: ev.status, probe: ev.probe, windows: ev.windows, usdPressure: ev.usdPressure, rpm, maxConcurrent, load },
  };
}

function candidatesForCanonical(canonical, providers, skipped, body) {
  const list = [];
  for (const p of providers) {
    if (!p.enabled || !p.apiKey) continue;
    const matched = modelListOf(p).find((m) => m.available !== false && m.canonical === canonical);
    if (!matched) continue;
    // 按免费规则评估：额度窗口是否用尽、是否处于熔断冷却
    const ev = evaluateProvider(p, Date.now(), matched);
    if (!ev.ok) {
      if (skipped) skipped.push({ providerId: p.id, providerName: p.name, status: ev.status, reasons: ev.reasons });
      continue;
    }
    list.push({ ...candidateOf(p, matched, ev), reasoning: reasoningFor(body, matched) });
  }
  return list;
}

export function resolveCandidates(requested, options = {}) {
  const body = options.body || {};
  const freeOnly = String(requested).trim() === 'free' || body._hub?.freeOnly === true;
  const result = resolveRoutes(requested, options);
  if (!freeOnly || result.error || result.notConnected) return result;
  result.freeOnly = true;
  result.candidates = result.candidates.filter((candidate) => candidate.model.free === true);
  if (!result.candidates.length) {
    result.error = '当前没有可用的免费模型，请检查免费额度、冷却时间和模型配置';
  }
  return result;
}

function resolveRoutes(requested, { stream = true, recheck = false, body = {} } = {}) {
  const rt = getRuntime();
  const providers = listProvidersInternal();
  const catalog = loadCatalog();
  let model = String(requested || '').trim();
  const skipped = [];

  const timing = rt.settings.providerStrategy === 'manual' ? null : recentChatTimings();
  const candidates = (canonical) => {
    const available = candidatesForCanonical(canonical, providers, skipped, body);
    return timing ? speedOrder(available, timing, { stream, recheck }) : available;
  };

  if (!model || model === 'auto' || model === 'free') {
    const chain = rt.settings?.autoChain?.length ? rt.settings.autoChain : [catalog.targetModel?.canonical || 'deepseek-v4.1-flash'];
    const all = [];
    for (const canonical of chain) all.push(...candidates(canonical));
    return { canonical: chain[0], candidates: all, skipped, auto: true };
  }

  // provider/model 形式：指定供应商
  const slash = model.indexOf('/');
  if (slash > 0) {
    const pid = model.slice(0, slash);
    const p = providers.find((x) => x.id === pid);
    if (p) {
      const mid = model.slice(slash + 1);
      const models = modelListOf(p);
      const m = models.find((x) => x.id === mid || x.aliases?.includes(mid))
        || models.find((x) => x.canonical === mid && x.available !== false);
      if (!m || m.available === false) return { canonical: mid, candidates: [], skipped, error: `供应商 ${p.name} 没有模型 ${mid}` };
      if (!p.enabled || !p.apiKey) return { canonical: m.canonical, candidates: [], skipped, notConnected: p.id };
      const ev = evaluateProvider(p, Date.now(), m);
      if (!ev.ok) {
        skipped.push({ providerId: p.id, providerName: p.name, status: ev.status, reasons: ev.reasons });
        return { canonical: m.canonical, auto: false, candidates: [], skipped };
      }
      return { canonical: m.canonical, auto: false, skipped, candidates: [{ ...candidateOf(p, m, ev), reasoning: reasoningFor(body, m) }] };
    }
  }

  // 统一模型名优先，避免同名的上游别名覆盖网关公开模型。
  if (providers.some((p) => modelListOf(p).some((m) => m.canonical === model))) {
    return { canonical: model, auto: false, skipped, candidates: candidates(model) };
  }

  // 直接写的是某个供应商的原始模型 id（如 deepseek/deepseek-v4.1-flash:free）
  for (const p of providers) {
    if (!p.enabled || !p.apiKey) continue;
    const m = modelListOf(p).find((x) => x.id === model || x.aliases?.includes(model));
    if (m && m.canonical !== model) {
      return { canonical: m.canonical, auto: false, skipped, candidates: candidates(m.canonical) };
    }
  }

  return { canonical: model, auto: false, skipped, candidates: candidates(model) };
}

// ---------------- 上游调用 ----------------
export class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error', code = null) {
    super(message);
    this.status = status;
    this.type = type;
    this.code = code;
  }
}

function upstreamUrl(provider, path) {
  return String(provider.baseUrl || '').replace(/\/+$/, '') + path;
}

function isRetryableStatus(status) {
  return status >= 500 || [401, 402, 403, 404, 408, 409, 413, 425, 429].includes(status);
}

async function openChatStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const collector = createSseCollector();
  const initialChunks = [];
  let buffered = 0;
  try {
    while (buffered < 65536) {
      const { value, done } = await reader.read();
      if (done) break;
      initialChunks.push(value);
      buffered += value.byteLength;
      collector.push(decoder.decode(value, { stream: true }));
      const state = collector.state;
      if (state.upstreamErrorBeforeOutput) break;
      if (state.hasOutput || state.finishReason === 'content_filter') return { reader, initialChunks };
      if (state.sawDone) break;
    }
    const { upstreamError, upstreamErrorBeforeOutput, hasOutput, finishReason } = collector.finish();
    if (!upstreamErrorBeforeOutput && (hasOutput || finishReason === 'content_filter')) return { reader, initialChunks };
    const error = upstreamError || { message: '上游流未返回有效内容', type: 'upstream_error', code: 'empty_upstream_stream' };
    reader.cancel().catch(() => {});
    return { error };
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
}

function streamedErrorStatus(error) {
  const code = error.code || error.type;
  if (['body_too_large', 'request_too_large', 'payload_too_large'].includes(code)) return 413;
  if (['invalid_api_key', 'authentication_error'].includes(code)) return 401;
  if (['model_not_found', 'model_access_denied'].includes(code)) return 404;
  if (['rate_limit_exceeded', 'rate_limit_error', 'free_daily_busy'].includes(code) ||
      isQuotaMessage(`${code} ${error.message || ''}`)) return 429;
  return 502;
}

function parseErrorBody(text) {
  try {
    const j = JSON.parse(text);
    const e = j.error || j;
    return {
      message: e.message || j.message || text.slice(0, 300) || 'upstream error',
      type: e.type || 'upstream_error',
      code: e.code || e.error_code || null,
    };
  } catch {
    return { message: (text || '').slice(0, 300) || 'upstream error', type: 'upstream_error', code: null };
  }
}

function captureRateLimit(providerId, headers) {
  try {
    const dailyLimit = headers.get('x-ratelimit-limit-user-daily-usd');
    const rpmLimit = headers.get('x-ratelimit-limit-user-rpm');
    if (dailyLimit == null && rpmLimit == null) return null;
    const snap = {
      dailyLimitUsd: dailyLimit != null ? Number(dailyLimit) : null,
      remainingUsd: headers.get('x-ratelimit-remaining-user-daily-usd') != null ? Number(headers.get('x-ratelimit-remaining-user-daily-usd')) : null,
      usedUsd: headers.get('x-ratelimit-used-user-daily-usd') != null ? Number(headers.get('x-ratelimit-used-user-daily-usd')) : null,
      resetAt: headers.get('x-ratelimit-reset-user-daily-usd') != null ? Number(headers.get('x-ratelimit-reset-user-daily-usd')) * 1000 : null,
      rpmLimit: rpmLimit != null ? Number(rpmLimit) : null,
      rpmRemaining: headers.get('x-ratelimit-remaining-user-rpm') != null ? Number(headers.get('x-ratelimit-remaining-user-rpm')) : null,
      updatedAt: new Date().toISOString(),
    };
    const rt = getRuntime();
    rt.quotaSnapshot ||= {};
    rt.quotaSnapshot[providerId] = snap;
    saveRuntime(rt);
    return snap;
  } catch { return null; }
}

export function markHealth(providerId, ok, latencyMs, message) {
  try {
    const rt = getRuntime();
    rt.health ||= {};
    rt.health[providerId] = { ok, latencyMs: Math.round(latencyMs), checkedAt: new Date().toISOString(), message };
    saveRuntime(rt);
  } catch {}
}

const outputTokenFields = ['max_tokens', 'max_completion_tokens'];

function buildUpstreamBody(body, { model, reasoning }, stream, provider) {
  const out = { ...body, model: model.id };
  if (Number.isSafeInteger(model.maxOutput) && model.maxOutput > 0) {
    for (const field of outputTokenFields) {
      if (Number.isSafeInteger(out[field]) && out[field] > model.maxOutput) out[field] = model.maxOutput;
    }
  }
  // 去掉本地专用字段
  delete out._hub;
  if (provider.id === 'kado') out.safety_identifier ||= 'freehub-local-user';
  applyReasoning(out, model, provider, reasoning);
  if (stream) {
    out.stream = true;
    out.stream_options = { ...(body.stream_options || {}), include_usage: true };
  } else {
    delete out.stream_options;
  }
  return out;
}

/**
 * 依次尝试候选供应商，返回最终结果。
 * 支持：多供应商回退；上游 429 free_daily_busy（免费通道繁忙）时同供应商退避重试。
 * @returns {Promise<object>} { ok, kind, ... }
 */
export async function executeChat({ body, stream = false, signal, exclude = [] }) {
  const reqId = 'req_' + crypto.randomBytes(6).toString('hex');
  const t0 = Date.now();
  const resolved = resolveCandidates(body.model, { stream, recheck: true, body });
  const attempts = [];
  const rt = getRuntime();
  const maxAttempts = Math.max(1, Number(rt.settings?.maxAttempts || 10));
  const maxCapRetries = Math.max(0, Math.min(4, Number(rt.settings?.capacityRetries ?? 2)));
  const backoff = [1500, 3500, 7000, 10000];
  const tried = new Set(exclude);

  if (resolved.freeOnly && resolved.error) {
    return { ok: false, status: 429, requestId: reqId, canonical: resolved.canonical, attempts,
      error: { message: resolved.error, type: 'rate_limit_error', code: 'free_providers_unavailable' } };
  }
  if (resolved.error) {
    return { ok: false, status: 400, requestId: reqId, canonical: resolved.canonical, attempts, error: { message: resolved.error, type: 'invalid_request_error', code: 'model_not_found' } };
  }
  if (!resolved.candidates.length) {
    const notConnected = resolved.notConnected;
    const skipped = resolved.skipped || [];
    if (skipped.length) {
      const detail = skipped.map((x) => `${x.providerName}：${(x.reasons || []).join('；')}`).join(' ｜ ');
      return {
        ok: false, status: 429, requestId: reqId, canonical: resolved.canonical, attempts, skipped,
        error: { message: `所有候选供应商暂不可用（额度用尽或熔断冷却中），请稍后自动恢复或前往「供应商」页补充新供应商。${detail}`, type: 'rate_limit_error', code: 'all_providers_unavailable' },
      };
    }
    const msg = notConnected
      ? `供应商 ${notConnected} 尚未接入（未填写 API Key 或已停用）`
      : `没有可用供应商提供模型「${body.model}」。可用模型见 /v1/models，或在「供应商」页为对应平台填写密钥。`;
    return { ok: false, status: notConnected ? 400 : 404, requestId: reqId, canonical: resolved.canonical, attempts, error: { message: msg, type: 'invalid_request_error', code: notConnected ? 'provider_not_connected' : 'model_not_found' } };
  }

  // 以实际发给各家的 JSON UTF-8 字节数为准，已知上限的供应商提前筛掉。
  const candidates = resolved.candidates.filter((cand) => {
    if (tried.has(cand.providerId)) return false;
    const provider = listProvidersInternal().find((p) => p.id === cand.providerId);
    const limit = provider?.rules?.maxRequestBytes;
    if (!Number.isSafeInteger(limit) || limit <= 0) return true;
    const bytes = Buffer.byteLength(JSON.stringify(buildUpstreamBody(body, cand, stream, provider)));
    if (bytes < limit) return true;
    attempts.push({
      provider: cand.providerId, providerName: cand.providerName, model: cand.modelId,
      status: 413, ms: 0, skipped: true, code: 'body_too_large', requestBytes: bytes, limitBytes: limit,
      error: `请求体 ${bytes} 字节，达到该供应商 ${limit} 字节上限，已跳过`,
    });
    return false;
  });

  let lastError = attempts.length
    ? { message: '请求体超过候选供应商的大小限制', type: 'request_too_large', code: 'body_too_large' }
    : null;
  let lastStatus = lastError ? 413 : 502;
  let attemptsCount = 0;

  const runOne = async (provider, cand, hasMore) => {
    const release = await acquireSlot(provider.id, {
      maxConcurrent: cand.routing.maxConcurrent,
      rpm: cand.routing.rpm,
      waitMs: hasMore && rt.settings.providerStrategy !== 'manual' ? 0 : 5000,
    });
    if (!release) {
      return { kind: 'retryable', attempt: { provider: provider.id, providerName: provider.name, model: cand.modelId, status: 429, ms: 0, code: 'hub_concurrency_limit', error: '本地并发/限速等待超时' }, err: { message: '当前并发已满，请稍后重试', type: 'rate_limit_error', code: 'hub_concurrency_limit' }, status: 429 };
    }
    if (!evaluateProvider(provider, Date.now(), cand.model).ok) {
      release();
      const err = { message: '等待期间线路已进入冷却或额度耗尽', type: 'rate_limit_error', code: 'provider_unavailable' };
      return { kind: 'retryable', status: 429, err, attempt: { provider: provider.id, model: cand.modelId, status: 429, ms: 0, skipped: true, error: err.message } };
    }
    const started = Date.now();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
    // 响应头超时：非流式 180s；流式 90s（等待排队+首包）
    const headerTimeoutMs = Number(provider.headerTimeoutMs || (stream ? 90000 : 180000));
    const headerTimer = setTimeout(() => controller.abort(new Error('upstream_timeout')), headerTimeoutMs);

    try {
      const upstreamBody = buildUpstreamBody(body, cand, stream, provider);
      const resp = await fetch(upstreamUrl(provider, '/chat/completions'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
          'User-Agent': 'FreeHub-Aggregator/1.0',
        },
        body: JSON.stringify(upstreamBody),
        signal: controller.signal,
      });
      const opened = stream && resp.ok ? await openChatStream(resp) : null;
      const data = !stream && resp.ok ? await resp.json().catch(() => null) : null;
      const errorText = resp.ok ? null : await resp.text();
      clearTimeout(headerTimer);
      const upstreamError = opened?.error || data?.error;
      const status = upstreamError ? streamedErrorStatus(upstreamError) : resp.status;
      const rateLimit = captureRateLimit(provider.id, resp.headers);

      if (!resp.ok || upstreamError) {
        const err = upstreamError
          ? parseErrorBody(JSON.stringify({ error: upstreamError }))
          : parseErrorBody(errorText);
        const ms = Date.now() - started;
        release(); cleanup();
        if (status === 429) markHealth(provider.id, false, ms, '上游限流');
        else if (status === 402) markHealth(provider.id, false, ms, `额度不足：${err.message.slice(0, 80)}`);
        else if ([401, 403].includes(status)) markHealth(provider.id, false, ms, `鉴权失败：${err.message.slice(0, 80)}`);
        else if (status === 408 || status >= 500) markHealth(provider.id, false, ms, `上游错误 ${status}`);
        const attempt = { provider: provider.id, providerName: provider.name, model: cand.modelId, status: status, ms, error: err.message.slice(0, 200), code: err.code };
        const retry = resp.headers.get('retry-after');
        const retryAfterMs = Number.isFinite(Number(retry))
          ? Math.max(0, Number(retry) * 1000)
          : Math.max(0, Date.parse(retry) - Date.now()) || 0;
        if (status === 413 || (status === 400 && ['body_too_large', 'request_too_large', 'payload_too_large'].includes(err.code))) {
          return {
            kind: 'retryable', attempt: { ...attempt, code: err.code || 'body_too_large' },
            err: { ...err, code: err.code || 'body_too_large', type: 'request_too_large' }, status: 413,
          };
        }
        if (status === 429 && (err.code === 'free_daily_busy' || /capacity/i.test(err.message || ''))) {
          return { kind: 'capacity', attempt, err, retryAfterMs };
        }
        const modelRejected = status === 400 && ['model_not_found', 'model_access_denied', 'unsupported_model', 'invalid_model'].includes(err.code);
        const limit = /(?:at most|maximum(?: is| of)?)\s+(\d+)/i.exec(err.message);
        const outputLimitRejected = status === 400 && err.code === 'invalid_max_tokens' && limit &&
          outputTokenFields.some((field) => Number.isSafeInteger(upstreamBody[field]) && upstreamBody[field] > Number(limit[1]));
        if (!isRetryableStatus(status) && !modelRejected && !outputLimitRejected) return { kind: 'fatal', attempt, err, status: status === 400 ? 400 : 502 };
        // 根据错误类型更新「熔断 / 额度耗尽」状态，供后续请求自动轮换
        const code = String(err.code || '');
        if (status === 401 || status === 403) {
          recordOutcome(provider.id, { type: 'auth', reason: err.message.slice(0, 80), code });
        } else if (status === 402) {
          // subscription_required 是模型级限制（如 Inferaft 非免费模型），不惩罚整个供应商
          // account_spend_limit_reached / payment_hold（Fortytwo）属于账户级余额问题：熔断到次日 00:00，等充值/额度重置后自动恢复
          if (code !== 'subscription_required') recordOutcome(provider.id, { type: 'quota', reason: err.message.slice(0, 80), resetAt: windowResetAt('daily'), code });
        } else if (status === 429) {
          // billing_limit_exceeded（Fortytwo 密钥消费上限）不计入配额耗尽，按限流短冷却处理
          if (provider.id === 'aethercompute' && code === 'insufficient_quota' && /not claimed yet/i.test(err.message)) {
            recordOutcome(provider.id, { type: 'rate_limit', reason: '今日免费额度待领取', retryAfterMs: 30000, code });
          } else if (isQuotaMessage(`${code} ${err.message}`) && code !== 'billing_limit_exceeded') recordOutcome(provider.id, { type: 'quota', reason: err.message.slice(0, 80), resetAt: windowResetAt('daily'), code });
          else recordOutcome(provider.id, { type: 'rate_limit', reason: err.message.slice(0, 80), retryAfterMs: retryAfterMs || 30000, code });
        } else if (status === 404) {
          recordOutcome(provider.id, { type: 'model_missing' });
        } else if (status >= 500) {
          recordOutcome(provider.id, { type: 'server', reason: `HTTP ${status}：${err.message.slice(0, 60)}`, code });
        } else if ([408, 409, 425].includes(status)) {
          recordOutcome(provider.id, { type: 'network', reason: `HTTP ${status}`, code });
        }
        return { kind: 'retryable', attempt, err, status: status === 429 ? 429 : status === 402 ? 402 : 502 };
      }

      if (stream) {
        const readNext = async () => {
          const timer = setTimeout(() => controller.abort(new Error('upstream_timeout')), headerTimeoutMs);
          try { return await opened.reader.read(); }
          finally { clearTimeout(timer); }
        };
        return { kind: 'ok', ...opened, readNext, release, cleanup, started, rateLimit };
      }

      const message = data?.choices?.[0]?.message;
      const validMessage = message && (message.content || message.reasoning_content || message.reasoning ||
        message.tool_calls?.length || message.function_call || message.refusal || message.audio);
      if (!validMessage && data?.choices?.[0]?.finish_reason !== 'content_filter') {
        markHealth(provider.id, false, Date.now() - started, '上游返回无效对话响应');
        recordOutcome(provider.id, { type: 'server', reason: '上游返回无效对话响应' });
        release(); cleanup();
        return { kind: 'retryable', attempt: { provider: provider.id, providerName: provider.name, model: cand.modelId, status: 502, ms: Date.now() - started, error: '上游返回了无法解析的响应' }, err: { message: '上游返回了无法解析的响应', type: 'upstream_error', code: 'bad_upstream_json' }, status: 502 };
      }
      markHealth(provider.id, true, Date.now() - started, '调用成功');
      recordOutcome(provider.id, { type: 'success' });
      release(); cleanup();
      return { kind: 'ok', data, started, rateLimit };
    } catch (e) {
      clearTimeout(headerTimer);
      release(); cleanup();
      const ms = Date.now() - started;
      const aborted = signal?.aborted;
      const isTimeout = controller.signal.reason?.message === 'upstream_timeout' || e?.name === 'TimeoutError' || /upstream_timeout/.test(String(e?.message || e?.cause?.message || ''));
      const cause = e?.cause?.code || e?.cause?.message || '';
      const msg = aborted ? '客户端已取消请求' : isTimeout ? '上游响应超时' : `网络错误：${e.message}${cause ? `（${cause}）` : ''}`;
      const attempt = { provider: provider.id, providerName: provider.name, model: cand.modelId, status: 0, ms, error: msg.slice(0, 200) };
      if (aborted) return { kind: 'aborted', attempt, err: { message: '客户端已取消请求', type: 'invalid_request_error', code: 'client_aborted' }, status: 499 };
      markHealth(provider.id, false, ms, msg.slice(0, 80));
      recordOutcome(provider.id, {
        type: 'network', reason: msg.slice(0, 80),
        retryAfterMs: cause === 'ERR_SSL_TLSV1_UNRECOGNIZED_NAME' ? 300000 : undefined,
      });
      return { kind: 'retryable', attempt, err: { message: msg, type: 'upstream_error', code: 'upstream_unreachable' }, status: 502 };
    }
  };

  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci];
    if (attemptsCount >= maxAttempts) break;
    if (tried.has(cand.providerId)) continue;
    const provider = listProvidersInternal().find((p) => p.id === cand.providerId);
    if (resolved.freeOnly && !provider?.models?.some(m => m.id === cand.modelId && m.free === true && m.available !== false)) continue;
    if (!provider?.enabled || !evaluateProvider(provider, Date.now(), cand.model).ok) continue;
    tried.add(cand.providerId);
    attemptsCount += 1;
    // 是否还有其它未尝试的候选供应商（用于决定「繁忙时立即切换」还是「原地退避重试」）
    const hasMore = attemptsCount < maxAttempts && candidates.slice(ci + 1).some((c) => !tried.has(c.providerId));

    let capTry = 0;
    for (;;) {
      const r = await runOne(provider, cand, hasMore);
      if (r.kind === 'ok') {
        if (stream) {
          return { ok: true, kind: 'stream', reader: r.reader, readNext: r.readNext, initialChunks: r.initialChunks, release: r.release, cleanup: r.cleanup, rateLimit: r.rateLimit || null, requestId: reqId, canonical: cand.canonical, candidate: cand, attempts, startedAt: t0, started: r.started };
        }
        return { ok: true, kind: 'json', data: r.data, rateLimit: r.rateLimit || null, requestId: reqId, canonical: cand.canonical, candidate: cand, attempts, startedAt: t0, started: r.started };
      }
      if (r.kind === 'fatal') {
        attempts.push(r.attempt);
        return { ok: false, status: r.status, requestId: reqId, canonical: cand.canonical, attempts, error: { message: r.err.message, type: r.err.type, code: r.err.code } };
      }
      if (r.kind === 'aborted') {
        attempts.push(r.attempt);
        return { ok: false, status: 499, requestId: reqId, canonical: cand.canonical, attempts, error: r.err };
      }
      if (r.kind === 'capacity') {
        if (hasMore && !signal?.aborted) {
          // 还有其它候选：立即熔断该供应商一小段时间并切换到下一家
          attempts.push({ ...r.attempt, error: `${r.attempt.error}（免费通道繁忙，切换下一家）` });
          recordOutcome(provider.id, { type: 'rate_limit', reason: '免费通道繁忙', retryAfterMs: r.retryAfterMs || 30000 });
          lastError = { message: `${provider.name} 免费通道繁忙，已切换到下一家候选`, type: 'rate_limit_error', code: 'free_daily_busy' };
          lastStatus = 429;
          break;
        }
        if (capTry < maxCapRetries && r.retryAfterMs <= 15000 && !signal?.aborted) {
          const wait = Math.max(r.retryAfterMs || 0, backoff[capTry] || 5000);
          await sleep(wait);
          if (signal?.aborted) {
            attempts.push({ ...r.attempt, error: `${r.attempt.error}（等待重试期间客户端取消）` });
            return { ok: false, status: 499, requestId: reqId, canonical: cand.canonical, attempts, error: { message: '客户端已取消请求', type: 'invalid_request_error', code: 'client_aborted' } };
          }
          attempts.push(r.attempt);
          capTry += 1;
          continue;
        }
        attempts.push({ ...r.attempt, error: `${r.attempt.error}（免费通道繁忙，已重试 ${capTry} 次）` });
        recordOutcome(provider.id, { type: 'rate_limit', reason: '免费通道繁忙', retryAfterMs: r.retryAfterMs || 30000 });
        lastError = { message: `${provider.name} 免费通道当前繁忙（free_daily_busy），已自动重试 ${capTry} 次仍未成功，请稍等几秒再试；订阅套餐可获得优先通道。`, type: 'rate_limit_error', code: 'free_daily_busy' };
        lastStatus = 429;
        break;
      }
      // retryable
      attempts.push(r.attempt);
      lastError = { message: `${provider.name}: ${r.err.message}`, type: r.err.type, code: r.err.code || `upstream_${r.attempt.status}` };
      lastStatus = r.status || 502;
      break;
    }
  }

  return {
    ok: false,
    status: lastStatus || 502,
    requestId: reqId,
    canonical: resolved.canonical,
    attempts,
    error: lastError || { message: '所有候选供应商均不可用', type: 'upstream_error', code: 'all_failed' },
  };
}

// ---------------- SSE 用量解析 ----------------
export function createSseCollector() {
  let buf = '';
  const state = {
    usage: null,
    model: null,
    id: null,
    contentChars: 0,
    reasoningChars: 0,
    finishReason: null,
    firstTokenAt: null,
    sawDone: false,
    hasOutput: false,
  };
  function handleLine(line) {
    const l = line.trim();
    if (!l.startsWith('data:')) return;
    const payload = l.slice(5).trim();
    if (!payload) return;
    if (payload === '[DONE]') { state.sawDone = true; return; }
    let j;
    try { j = JSON.parse(payload); } catch { return; }
    if (j.error) {
      state.upstreamError = j.error;
      state.upstreamErrorBeforeOutput ||= !state.hasOutput;
      return;
    }
    if (j.id) state.id = j.id;
    if (j.model) state.model = j.model;
    if (j.usage) state.usage = j.usage;
    const ch = j.choices?.[0];
    if (ch) {
      const d = ch.delta || {};
      const c = typeof d.content === 'string' ? d.content : '';
      const r = typeof d.reasoning_content === 'string' ? d.reasoning_content : typeof d.reasoning === 'string' ? d.reasoning : '';
      if (c || r || d.tool_calls?.length || d.function_call) {
        state.hasOutput = true;
        state.firstTokenAt ??= Date.now();
      }
      if (c || r) {
        state.contentChars += c.length;
        state.reasoningChars += r.length;
      }
      if (ch.finish_reason) state.finishReason = ch.finish_reason;
    }
  }
  return {
    push(text) {
      buf += text;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    },
    finish() {
      if (buf.trim()) handleLine(buf);
      buf = '';
      return state;
    },
    state,
  };
}

/** 估算 token 数（上游未返回 usage 时兜底） */
export function estimateTokens({ body, contentChars, reasoningChars }) {
  const text = JSON.stringify(body.messages || []);
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const prompt = Math.max(1, Math.round(cjk * 0.7 + (text.length - cjk) / 4));
  const completion = Math.max(1, Math.round(((contentChars || 0) + (reasoningChars || 0)) * 0.6));
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, estimated: true };
}
