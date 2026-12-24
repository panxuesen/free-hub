// 从成功对话估计每个上游模型的耗时。普通与流式调用分别统计。
import { loadUsage } from './usage.mjs';

const SAMPLE_AGE_MS = 6 * 60 * 60 * 1000;
const SAMPLE_LIMIT = 7;
const RECHECK_EVERY = 10;
const dispatches = new Map();
const timingKey = (provider, model, stream) => JSON.stringify([provider, model, stream]);

export function recentChatTimings(now = Date.now()) {
  const groups = new Map();
  for (const log of loadUsage().logs) {
    if (!log.ok || log.ts < now - SAMPLE_AGE_MS || log.ts > now) continue;
    // 旧版的端到端耗时含失败回退，没有单次上游耗时时只采用直接成功的样本。
    const ms = log.upstreamMs ?? (!log.attempts?.length ? (log.stream ? log.ttftMs : log.latencyMs) : null);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const key = timingKey(log.provider, log.model, !!log.stream);
    if (!groups.has(key)) groups.set(key, []);
    const samples = groups.get(key);
    if (samples.length < SAMPLE_LIMIT) samples.push({ ms, ts: log.ts });
  }
  return (provider, model, stream) => {
    const samples = groups.get(timingKey(provider, model, stream));
    if (!samples) return null;
    const values = samples.map(({ ms }) => ms).sort((a, b) => a - b);
    const lower = values[Math.floor((values.length - 1) / 2)];
    const upper = values[Math.floor(values.length / 2)];
    return { ms: Math.round((lower + upper) / 2), samples: values.length, lastAt: samples[0].ts };
  };
}

export function speedOrder(candidates, timing, { stream, recheck }) {
  const ordered = candidates.map((candidate) => ({
    ...candidate,
    timing: timing(candidate.providerId, candidate.modelId, stream),
  })).sort((a, b) => Number(b.free) - Number(a.free) ||
    (a.reasoning?.rank ?? 0) - (b.reasoning?.rank ?? 0) ||
    (a.timing?.ms ?? Infinity) - (b.timing?.ms ?? Infinity));

  if (!recheck || ordered.length < 2) return ordered;
  const peers = ordered.filter((candidate) => candidate.free === ordered[0].free && candidate.reasoning?.rank === ordered[0].reasoning?.rank && !candidate.routing.probe);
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
