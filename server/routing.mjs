// 路由策略：把目录里的「免费规则」转成可执行的额度窗口、熔断与自适应切换
import { getRuntime, saveRuntime, listProvidersInternal } from './runtime.mjs';
import { usageInWindow } from './usage.mjs';

// ---------- 规则 → 额度窗口 ----------
/** 合并目录规则与用户在控制台的覆盖值（runtime.quotaGuards），返回该供应商的额度窗口列表 */
export function providerWindows(provider) {
  const wins = ((provider.rules && provider.rules.windows) || []).map((w) => ({ ...w }));
  const g = provider.quotaGuard || {};
  if (g.dailyTokens != null) {
    let w = wins.find((x) => x.id === 'daily_tokens' || (x.type === 'tokens' && x.period === 'daily'));
    if (!w) { w = { id: 'daily_tokens', type: 'tokens', period: 'daily' }; wins.push(w); }
    w.limit = Number(g.dailyTokens) || 0;
    if (g.model) w.model = g.model;
  }
  if (g.dailyUsd != null) {
    let w = wins.find((x) => x.id === 'daily_usd' || (x.type === 'usd' && x.period === 'daily'));
    if (!w) { w = { id: 'daily_usd', type: 'usd', period: 'daily' }; wins.push(w); }
    w.limit = Number(g.dailyUsd) || 0;
  }
  // limit <= 0 表示关闭该窗口保护
  return wins.map((w) => ({ ...w, limit: w.limit == null ? null : Number(w.limit) })).filter((w) => w.limit === null || w.limit > 0);
}

/** 周期重置时间（毫秒时间戳）；daily 用本机时区次日 00:00（本机为北京时间，与 AMD 的 00:00 CST 重置一致） */
export function windowResetAt(period, now = Date.now(), hint = null) {
  if (hint) return Number(hint);
  const d = new Date(now);
  if (period === 'daily') {
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
    return next.getTime();
  }
  if (period === 'weekly') return now + 7 * 24 * 3600 * 1000;
  if (period === 'monthly') return now + 30 * 24 * 3600 * 1000;
  return null; // one_time 不重置
}

function windowLabel(w) {
  const p = w.period === 'daily' ? '每日' : w.period === 'weekly' ? '每周' : w.period === 'monthly' ? '每月' : '一次性';
  const t = w.type === 'usd' ? `$${w.limit}` : w.type === 'tokens' ? `${Number(w.limit).toLocaleString('en-US')} tokens` : w.type === 'requests' ? `${w.limit} 次请求` : `${w.limit}`;
  return `${p} ${t}`;
}

// ---------- 供应商可用性评估（额度 + 熔断） ----------
export function evaluateProvider(provider, now = Date.now(), model = null) {
  const rt = getRuntime();
  const circuits = (rt.routing && rt.routing.circuits) || {};
  const exhausted = (rt.routing && rt.routing.exhausted) || {};
  const snap = (rt.quotaSnapshot && rt.quotaSnapshot[provider.id]) || null;
  const reasons = [];
  const freshUsd = snap?.resetAt > now && Number.isFinite(snap.remainingUsd);
  const freshRpm = Date.parse(snap?.updatedAt) > now - 60000 && snap.rpmLimit > 0;

  const windows = providerWindows(provider).filter((w) => !model || !w.model || [model.id, model.canonical, ...(model.aliases || [])].includes(w.model) || (provider.models || []).some((m) => m.id === w.model && m.canonical === model.canonical)).map((w) => {
    const limit = w.limit == null ? null : Number(w.limit);
    const canonical = (provider.models || []).find((m) => m.id === w.model || m.aliases?.includes(w.model))?.canonical;
    const used = usageInWindow(provider.id, canonical ? { ...w, model: canonical } : w);
    const hint = w.type === 'usd' && snap?.resetAt > now ? snap.resetAt : null;
    const resetAt = windowResetAt(w.period, now, hint);
    const ok = limit == null || used < limit;
    return {
      id: w.id || `${w.type}_${w.period}`, type: w.type, period: w.period, model: w.model || null,
      limit, used, remaining: limit != null ? Math.max(0, limit - used) : null,
      percent: limit ? Math.min(100, Math.round((used / limit) * 1000) / 10) : null,
      ok, resetAt, adaptive: limit == null, note: w.note || '',
    };
  });

  let status = 'ok';
  let probe = false;
  const badWin = windows.find((w) => !w.ok);
  if (badWin) {
    status = 'exhausted';
    const resetTxt = badWin.resetAt ? `，${new Date(badWin.resetAt).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} 重置` : '';
    reasons.push(`免费额度已用完（${windowLabel(badWin)}，已用 ${badWin.type === 'usd' ? '$' + Number(badWin.used).toFixed(4) : Math.round(badWin.used)}${resetTxt}）`);
  }

  if (freshUsd && snap.remainingUsd <= 0) {
    status = 'exhausted';
    reasons.push('上游返回的今日剩余额度为零');
  }
  const ex = exhausted[provider.id];
  if (ex && ex.until > now) {
    status = 'exhausted';
    reasons.push(`${ex.reason || '上游提示额度用尽'}${ex.until ? `（${new Date(ex.until).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} 自动恢复）` : ''}`);
  }

  const c = circuits[provider.id] || null;
  if (c && c.state === 'open' && c.until > now) {
    status = 'cooldown';
    reasons.push(`熔断冷却中：${c.reason || '近期调用失败'}（约 ${Math.max(1, Math.ceil((c.until - now) / 1000))} 秒后自动恢复）`);
  } else if (c && c.state === 'open' && c.until <= now) {
    probe = true; // 半开：放行一次探测请求
  }

  const rules = provider.rules || {};
  return {
    ok: status === 'ok',
    status,
    probe,
    reasons,
    windows,
    circuit: c,
    adaptiveExhausted: ex && ex.until > now ? ex : null,
    usdPressure: freshUsd && snap.dailyLimitUsd > 0 ? Math.max(0, 1 - snap.remainingUsd / snap.dailyLimitUsd) : 0,
    rpm: freshRpm ? Math.min(snap.rpmLimit, rules.rpm || provider.rpm || Infinity) : rules.rpm || provider.rpm || null,
    maxConcurrent: rules.maxConcurrent || provider.maxConcurrent || null,
  };
}

// ---------- 记录调用结果 → 更新熔断 / 自适应额度状态 ----------
const QUOTA_RE = /(quota|daily|exceed|insufficient|credit|balance|allowance|usage limit|额度|余额|超出|上限)/i;
const RPM_RE = /(per minute|rpm|tpm|rate.?limit|too many requests|slow down|concurrency|每分钟|并发|限流)/i;

export function isQuotaMessage(text = '') {
  return QUOTA_RE.test(String(text)) && !RPM_RE.test(String(text));
}

/**
 * @param {string} providerId
 * @param {{type:'success'|'auth'|'quota'|'rate_limit'|'server'|'network'|'model_missing'|'fatal'|'aborted'|'clear', reason?:string, retryAfterMs?:number, resetAt?:number, code?:string}} outcome
 */
export function recordOutcome(providerId, outcome) {
  const rt = getRuntime();
  rt.routing ||= { circuits: {}, exhausted: {} };
  rt.routing.circuits ||= {};
  rt.routing.exhausted ||= {};
  const circuits = rt.routing.circuits;
  const exhausted = rt.routing.exhausted;
  const now = Date.now();
  const c = (circuits[providerId] ||= { state: 'closed', failures: 0, until: null, reason: null, kind: null, openedAt: null, lastError: null });

  switch (outcome.type) {
    case 'success': {
      // 并发中较早发出的请求完成时，仍需遵守其他请求刚收到的冷却时间。
      if (c.until > now || exhausted[providerId]?.until > now) return;
      c.state = 'closed'; c.failures = 0; c.until = null; c.reason = null; c.kind = null; c.lastSuccessAt = now;
      if (exhausted[providerId] && exhausted[providerId].source === 'upstream') delete exhausted[providerId];
      // 上游响应头显示额度已归零 → 直接标记到重置时间
      const snap = rt.quotaSnapshot && rt.quotaSnapshot[providerId];
      if (snap && (!snap.resetAt || snap.resetAt > now) && snap.remainingUsd != null && snap.remainingUsd <= 0.0000001) {
        rt.routing.exhausted[providerId] = { until: snap.resetAt || windowResetAt('daily', now), reason: '上游额度已用完', source: 'upstream', at: now };
      }
      break;
    }
    case 'auth': {
      c.failures += 1; c.state = 'open'; c.kind = 'auth'; c.openedAt = now;
      c.until = now + 10 * 60 * 1000;
      c.reason = `鉴权失败（${String(outcome.reason || '').slice(0, 60)}）`;
      break;
    }
    case 'quota': {
      rt.routing.exhausted[providerId] = {
        until: outcome.resetAt || windowResetAt('daily', now),
        reason: outcome.reason || '上游提示免费额度已用完', source: 'upstream', at: now, code: outcome.code || null,
      };
      c.state = 'closed'; c.failures = 0; c.until = null; c.reason = null; c.kind = 'quota';
      break;
    }
    case 'rate_limit': {
      c.failures += 1; c.state = 'open'; c.kind = 'rate_limit'; c.openedAt = now;
      c.until = now + Math.max(5000, outcome.retryAfterMs || 30000);
      c.reason = outcome.reason || '上游限流';
      break;
    }
    case 'server':
    case 'network': {
      c.failures += 1;
      const cooldown = Math.min(5 * 60 * 1000, 15000 * Math.pow(2, Math.min(5, c.failures - 1)));
      c.state = 'open'; c.kind = outcome.type; c.openedAt = now;
      c.until = now + Math.max(cooldown, Math.min(outcome.retryAfterMs || 0, 5 * 60 * 1000));
      c.reason = outcome.reason || (outcome.type === 'network' ? '网络不可达' : '上游服务异常');
      break;
    }
    case 'model_missing':
    case 'fatal':
    case 'aborted':
      return; // 请求级错误，不惩罚供应商
    case 'clear': {
      delete circuits[providerId];
      delete exhausted[providerId];
      break;
    }
    default:
      return;
  }
  c.updatedAt = now;
  if (outcome.reason) c.lastError = String(outcome.reason).slice(0, 200);
  saveRuntime(rt);
}

/** 清空所有（或指定）供应商的熔断与自适应耗尽状态 */
export function clearRoutingState(providerId = null) {
  const rt = getRuntime();
  rt.routing ||= { circuits: {}, exhausted: {} };
  rt.health ||= {};
  if (providerId) {
    delete rt.routing.circuits?.[providerId];
    delete rt.routing.exhausted?.[providerId];
    delete rt.health[providerId]; // 同时清除健康标记，让该供应商重新参与优先级排序
  } else {
    rt.routing = { circuits: {}, exhausted: {} };
    rt.health = {};
  }
  saveRuntime(rt);
}

/** 给前端用的路由状态摘要（所有已接入供应商） */
export function routingOverview() {
  const now = Date.now();
  return listProvidersInternal().filter((p) => p.connected).map((p) => {
    const ev = evaluateProvider(p, now);
    return {
      id: p.id, name: p.name, status: ev.status, ok: ev.ok, probe: ev.probe, reasons: ev.reasons,
      windows: ev.windows.map((w) => ({ id: w.id, type: w.type, period: w.period, limit: w.limit, used: w.used, remaining: w.remaining, percent: w.percent, ok: w.ok, resetAt: w.resetAt, adaptive: w.adaptive })),
      circuit: ev.circuit ? { state: ev.circuit.state, failures: ev.circuit.failures, until: ev.circuit.until, reason: ev.circuit.reason, kind: ev.circuit.kind } : null,
    };
  });
}
