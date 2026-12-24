// 用量账本：按天聚合 + 最近请求日志（不保存对话内容）
import { PATHS } from './config.mjs';
import { readJson, writeJson } from './store.mjs';

function emptyBucket() {
  return { requests: 0, ok: 0, errors: 0, prompt: 0, completion: 0, tokens: 0, costUsd: 0, latencyMs: 0, ttftMs: 0, ttftCount: 0 };
}

function emptyDay() {
  return { total: emptyBucket(), byProvider: {}, byModel: {}, byProviderModel: {}, byKey: {} };
}

function addTo(bucket, patch) {
  bucket.requests += 1;
  if (patch.ok) bucket.ok += 1; else bucket.errors += 1;
  bucket.prompt += patch.prompt || 0;
  bucket.completion += patch.completion || 0;
  bucket.tokens += patch.total || 0;
  bucket.costUsd = Math.round(((bucket.costUsd || 0) + (patch.costUsd || 0)) * 1e10) / 1e10;
  bucket.latencyMs += patch.latencyMs || 0;
  if (patch.ttftMs != null) { bucket.ttftMs += patch.ttftMs; bucket.ttftCount += 1; }
}

export function dayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function loadUsage() {
  const u = readJson(PATHS.usage, null);
  if (!u) return { days: {}, logs: [] };
  u.days ||= {};
  u.logs ||= [];
  return u;
}

export function saveUsage(u) {
  // 只保留最近 60 天
  const keys = Object.keys(u.days).sort();
  while (keys.length > 60) delete u.days[keys.shift()];
  writeJson(PATHS.usage, u, 0o600);
}

export function recordRequest(entry, retention = 500) {
  const u = loadUsage();
  const dk = dayKey(new Date(entry.ts || Date.now()));
  const day = (u.days[dk] ||= emptyDay());
  const patch = {
    ok: !!entry.ok,
    prompt: entry.promptTokens || 0,
    completion: entry.completionTokens || 0,
    total: entry.totalTokens || 0,
    costUsd: Number(entry.costUsd || 0),
    latencyMs: entry.latencyMs || 0,
    ttftMs: entry.ttftMs ?? null,
  };
  addTo(day.total, patch);
  const pKey = entry.provider || 'none';
  addTo((day.byProvider[pKey] ||= emptyBucket()), patch);
  const mKey = entry.canonical || entry.model || 'unknown';
  addTo((day.byModel[mKey] ||= emptyBucket()), patch);
  const kKey = entry.keyName || '未知';
  addTo((day.byKey[kKey] ||= emptyBucket()), patch);
  day.byProviderModel ||= {};
  const pm = (day.byProviderModel[pKey] ||= {});
  addTo((pm[mKey] ||= emptyBucket()), patch);

  u.logs.unshift({
    id: entry.id,
    ts: entry.ts,
    model: entry.model,
    canonical: entry.canonical,
    provider: entry.provider,
    status: entry.status,
    ok: !!entry.ok,
    stream: !!entry.stream,
    prompt: entry.promptTokens || 0,
    completion: entry.completionTokens || 0,
    total: entry.totalTokens || 0,
    costUsd: Number(entry.costUsd || 0),
    latencyMs: entry.latencyMs || 0,
    ttftMs: entry.ttftMs ?? null,
    upstreamMs: entry.upstreamMs ?? null,
    keyName: entry.keyName || '',
    attempts: entry.attempts || [],
    error: entry.error || null,
    estimated: !!entry.estimated,
  });
  if (u.logs.length > retention) u.logs.length = retention;
  saveUsage(u);
  return u;
}

export function quotaUsedToday(providerId, modelId) {
  const u = loadUsage();
  const day = u.days[dayKey()];
  if (!day) return 0;
  let sum = 0;
  for (const log of u.logs) {
    if (dayKey(new Date(log.ts)) !== dayKey()) break; // logs 倒序，超出今天即可停止
    if (log.ok && log.provider === providerId && (log.model === modelId || log.canonical === modelId)) sum += log.total || 0;
  }
  // 如果日志被裁剪过，退回到 byProvider 的粗粒度统计
  const p = day.byProvider[providerId];
  if (p && p.tokens > sum && u.logs.length >= 450) return p.tokens;
  return sum;
}

export function costToday(providerId) {
  const u = loadUsage();
  const day = u.days[dayKey()];
  if (!day) return 0;
  let sum = 0;
  for (const log of u.logs) {
    if (dayKey(new Date(log.ts)) !== dayKey()) break;
    if (log.ok && log.provider === providerId) sum += log.costUsd || 0;
  }
  if (sum === 0 && day.byProvider[providerId]?.costUsd) return day.byProvider[providerId].costUsd;
  return sum;
}

/** 周期窗口对应的日期键（daily=今天；weekly=近 7 天滚动；monthly=近 30 天滚动；one_time=账本内全部） */
export function windowDayKeys(period, now = new Date()) {
  if (period === 'daily') return [dayKey(now)];
  const n = period === 'weekly' ? 7 : period === 'monthly' ? 30 : 60;
  const out = [];
  for (let i = 0; i < n; i++) out.push(dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
  return out;
}

/** 按额度窗口统计已用量：type = tokens | usd | requests；model 为空表示供应商账号级汇总 */
export function usageInWindow(providerId, w) {
  const u = loadUsage();
  const keys = w.period === 'one_time' ? Object.keys(u.days) : windowDayKeys(w.period);
  let sum = 0;
  for (const k of keys) {
    const day = u.days[k];
    if (!day) continue;
    let b = null;
    if (w.model) b = day.byProviderModel?.[providerId]?.[w.model] || null;
    else b = day.byProvider?.[providerId] || null;
    if (!b) continue;
    if (w.type === 'tokens') sum += b.tokens || 0;
    else if (w.type === 'usd') sum += b.costUsd || 0;
    else if (w.type === 'requests') sum += b.requests || 0;
  }
  return Math.round(sum * 1e10) / 1e10;
}

export function getTodaySummary() {
  const u = loadUsage();
  return u.days[dayKey()] || emptyDay();
}

export function getSeries(days = 7) {
  const u = loadUsage();
  const out = [];
  const now = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const k = dayKey(d);
    const day = u.days[k];
    out.push({
      date: k,
      requests: day?.total.requests || 0,
      ok: day?.total.ok || 0,
      errors: day?.total.errors || 0,
      prompt: day?.total.prompt || 0,
      completion: day?.total.completion || 0,
      tokens: day?.total.tokens || 0,
      costUsd: day?.total.costUsd || 0,
      latencyMs: day?.total.requests ? Math.round(day.total.latencyMs / day.total.requests) : 0,
    });
  }
  return out;
}

export function getRecentLogs(limit = 50) {
  const u = loadUsage();
  return u.logs.slice(0, limit);
}

export function clearLogs() {
  const u = loadUsage();
  u.logs = [];
  saveUsage(u);
}
