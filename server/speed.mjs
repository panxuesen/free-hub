// 从成功对话估计每个上游模型的耗时。普通与流式调用分别统计。
import { loadUsage } from './usage.mjs';

const SAMPLE_AGE_MS = 6 * 60 * 60 * 1000;
const SAMPLE_LIMIT = 7;
const RECHECK_EVERY = 10;
const dispatches = new Map();
const timingKey = (provider, model, stream) => JSON.stringify([provider, model, stream]);

export function recentChatTimings(now = Date.now()) {
  const groups = new Map();
  const outcomes = new Map();
  const addOutcome = (provider, ok, limited, ts) => {
    if (!provider || provider === "none") return;
    const samples = outcomes.get(provider) || [];
    if (samples.length < 30) samples.push({ ok, limited, ts });
    outcomes.set(provider, samples);
  };
  for (const log of loadUsage().logs) {
    if (log.ts < now - SAMPLE_AGE_MS || log.ts > now) continue;
    if (log.ok) addOutcome(log.provider, true, false, log.ts);
    else if (log.status >= 500 && (!log.attempts?.length || (log.stream && log.ttftMs != null))) addOutcome(log.provider, false, false, log.ts);
    for (const attempt of log.attempts || []) {
      if (attempt.skipped || attempt.code === 'hub_concurrency_limit' || attempt.code === 'subscription_required') continue;
      if (attempt.status === 429 || attempt.status === 402 || attempt.status >= 500 ||
          [0, 401, 403, 408].includes(attempt.status)) {
        if (log.status === 499 && attempt.status === 0) continue;
        addOutcome(attempt.provider, false, [429, 402].includes(attempt.status), log.ts);
      }
    }
    if (!log.ok) continue;
    // 旧版的端到端耗时含失败回退，没有单次上游耗时时只采用直接成功的样本。
    const ms = log.upstreamMs ?? (!log.attempts?.length ? (log.stream ? log.ttftMs : log.latencyMs) : null);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const key = timingKey(log.provider, log.model, !!log.stream);
    if (!groups.has(key)) groups.set(key, []);
    const samples = groups.get(key);
    if (samples.length < SAMPLE_LIMIT) samples.push({ ms, ts: log.ts });
  }
  const timing = (provider, model, stream) => {
    const samples = groups.get(timingKey(provider, model, stream));
    if (!samples) return null;
    const values = samples.map(({ ms }) => ms).sort((a, b) => a - b);
    const lower = values[Math.floor((values.length - 1) / 2)];
    const upper = values[Math.floor(values.length / 2)];
    return { ms: Math.round((lower + upper) / 2), samples: values.length, lastAt: samples[0].ts };
  };
  timing.reliability = (provider) => {
    const samples = outcomes.get(provider) || [];
    let total = 4, failures = 0.5, limits = 0;
    for (const sample of samples) {
      const weight = Math.pow(0.5, (now - sample.ts) / (2 * 3600000));
      total += weight;
      if (!sample.ok) failures += weight;
      if (sample.limited) limits += weight;
    }
    return { failureRate: failures / total, limitRate: limits / total, samples: samples.length };
  };
  return timing;
}

function routeScore(candidate) {
  const reliability = candidate.reliability;
  const { rpm, maxConcurrent, windows, probe } = candidate.routing;
  const quotaPressure = Math.max(candidate.routing.usdPressure || 0, ...windows.map((w) => (w.percent || 0) / 100));
  const requestLimit = Math.min(Infinity, ...windows.filter((w) => w.type === 'requests' && w.limit != null).map((w) => w.remaining));
  const latency = candidate.timing?.ms ?? 8000;
  return latency + 5000 * (candidate.routing.load || 0) ** 2 + 30000 * reliability.failureRate + 45000 * reliability.limitRate +
    12000 * quotaPressure ** 3 + 10000 / Math.max(1, rpm) +
    4000 / Math.max(1, maxConcurrent) + 20000 / Math.max(1, requestLimit) +
    (probe ? 5000 : 0);
}

export function speedOrder(candidates, timing, { stream, recheck }) {
  const ordered = candidates.map((candidate) => ({
    ...candidate,
    reliability: timing.reliability(candidate.providerId),
    timing: timing(candidate.providerId, candidate.modelId, stream),
  })).map((candidate) => ({ ...candidate, score: routeScore(candidate) })).sort((a, b) => Number(b.free) - Number(a.free) ||
    Number(a.routing.load >= 1) - Number(b.routing.load >= 1) ||
    (a.reasoning?.rank ?? 0) - (b.reasoning?.rank ?? 0) ||
    a.score - b.score);

  if (!recheck || ordered.length < 2) return ordered;
  const peers = ordered.filter((candidate) => candidate.free === ordered[0].free && candidate.reasoning?.rank === ordered[0].reasoning?.rank && candidate.routing.load < 1 && !candidate.routing.probe && candidate.score <= ordered[0].score + 15000);
  if (peers.length < 2) return ordered;
  const key = JSON.stringify([ordered[0].canonical, stream]);
  const next = ((dispatches.get(key) || 0) + 1) % RECHECK_EVERY;
  if (!dispatches.has(key) && dispatches.size >= 500) dispatches.delete(dispatches.keys().next().value);
  dispatches.set(key, next);
  if (next !== 0) return ordered;

  // 复测只替换本次正常调用的首选，每次仍顺序发送，不额外消耗探测请求。
  const oldest = peers.reduce((a, b) => (a.timing?.lastAt ?? 0) <= (b.timing?.lastAt ?? 0) ? a : b);
  return [oldest, ...ordered.filter((candidate) => candidate !== oldest)];
}
