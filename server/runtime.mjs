// 运行时状态：供应商密钥、网关密钥、健康检查、设置
import crypto from 'crypto';
import fs from 'fs';
import { PATHS, CONFIG, envProviderKeys } from './config.mjs';
import { readJson, writeJson } from './store.mjs';

export function maskKey(k = '') {
  if (!k) return '';
  if (k.length <= 10) return k.slice(0, 2) + '…' + k.slice(-2);
  return k.slice(0, 5) + '…' + k.slice(-4);
}

export function newGatewayKey() {
  return 'sk-hub-' + crypto.randomBytes(20).toString('hex');
}

export function loadCatalog() {
  return readJson(PATHS.catalog, { providers: [], targetModel: null });
}

function defaultRuntime() {
  const now = new Date().toISOString();
  const dLocal = new Date();
  const nextMidnight = new Date(dLocal.getFullYear(), dLocal.getMonth(), dLocal.getDate() + 1, 0, 0, 0, 0).getTime();
  const rt = {
    version: 1,
    createdAt: now,
    keys: {},
    enabled: {},
    baseUrlOverrides: {},
    quotaGuards: {},
    health: {},
    gatewayKeys: [],
    settings: { autoChain: ['deepseek-v4.1-flash'], maxAttempts: 10, capacityRetries: 2, logRetention: 500 },
    customProviders: [],
  };
  if (CONFIG.inferaftKey) {
    rt.keys.inferaft = CONFIG.inferaftKey;
    rt.enabled.inferaft = true;
  }
  if (CONFIG.amdRadeonKey) {
    rt.keys['amd-radeon'] = CONFIG.amdRadeonKey;
    rt.enabled['amd-radeon'] = true;
  }
  if (CONFIG.aetherKey) {
    rt.keys.aethercompute = CONFIG.aetherKey;
    rt.enabled.aethercompute = true;
  }
  if (CONFIG.fortytwoKey) {
    rt.keys.fortytwo = CONFIG.fortytwoKey;
    rt.enabled.fortytwo = true;
    // 已知状态：2026-12-24 实测账户余额为 0，调用返回 402 insufficient_quota；先标记到次日 00:00，不拖慢 auto 路由
    rt.routing ||= { circuits: {}, exhausted: {} };
    rt.routing.exhausted ||= {};
    rt.routing.exhausted.fortytwo = { until: nextMidnight, reason: '预付费余额不足（402 insufficient_quota，账户余额为 0）', source: 'upstream', at: Date.now(), code: 'insufficient_quota' };
  }
  const catalog = loadCatalog();
  // 通用：.env 里所有 *_API_KEY，只要目录（或已存在的自定义供应商）中有对应 id 且尚未保存密钥，就自动写入
  const knownIds = new Set([...(catalog.providers || []).map((p) => p.id), ...(rt.customProviders || []).map((p) => p.id)]);
  for (const { providerId, key } of envProviderKeys()) {
    if (!knownIds.has(providerId) || rt.keys[providerId]) continue;
    rt.keys[providerId] = key;
    rt.enabled[providerId] = true;
  }
  for (const p of catalog.providers || []) {
    if (p.quotaGuard && !rt.quotaGuards[p.id]) rt.quotaGuards[p.id] = { ...p.quotaGuard };
  }
  rt.gatewayKeys.push({
    id: 'gk_' + crypto.randomBytes(4).toString('hex'),
    name: '默认密钥',
    key: newGatewayKey(),
    createdAt: now,
    lastUsedAt: null,
    requests: 0,
  });
  return rt;
}

export function getRuntime() {
  let rt = readJson(PATHS.runtime, null);
  if (!rt) {
    rt = defaultRuntime();
    writeJson(PATHS.runtime, rt, 0o600);
    return rt;
  }
  // 兼容/补齐字段
  rt.keys ||= {};
  rt.enabled ||= {};
  rt.baseUrlOverrides ||= {};
  rt.quotaGuards ||= {};
  rt.health ||= {};
  rt.gatewayKeys ||= [];
  rt.settings ||= { autoChain: ['deepseek-v4.1-flash'], maxAttempts: 10, capacityRetries: 2, logRetention: 500 };
  rt.customProviders ||= [];
  rt.providerOverrides ||= {};
  rt.deletedProviders ||= [];
  const canSeed = (id) => !rt.keys[id] && rt.enabled[id] !== false && !rt.deletedProviders.includes(id);
  // 若 env 提供了新 key 而运行时没有，则补齐
  if (CONFIG.inferaftKey && canSeed('inferaft')) {
    rt.keys.inferaft = CONFIG.inferaftKey;
    rt.enabled.inferaft = true;
    writeJson(PATHS.runtime, rt, 0o600);
  }
  if (CONFIG.amdRadeonKey && canSeed('amd-radeon')) {
    rt.keys['amd-radeon'] = CONFIG.amdRadeonKey;
    rt.enabled['amd-radeon'] = true;
    if (!rt.quotaGuards['amd-radeon']) rt.quotaGuards['amd-radeon'] = { model: 'DeepSeek-V4.1-Flash', dailyUsd: CONFIG.amdDailyUsd };
    writeJson(PATHS.runtime, rt, 0o600);
  }
  if (CONFIG.aetherKey && canSeed('aethercompute')) {
    rt.keys.aethercompute = CONFIG.aetherKey;
    rt.enabled.aethercompute = true;
    writeJson(PATHS.runtime, rt, 0o600);
  }
  if (CONFIG.fortytwoKey && canSeed('fortytwo')) {
    rt.keys.fortytwo = CONFIG.fortytwoKey;
    rt.enabled.fortytwo = true;
    writeJson(PATHS.runtime, rt, 0o600);
  }
  // 通用：.env 新增的 <PREFIX>_API_KEY 自动接入目录中的同名供应商（仅在没有保存过密钥时）
  {
    const catalog = loadCatalog();
    const knownIds = new Set([...(catalog.providers || []).map((p) => p.id), ...(rt.customProviders || []).map((p) => p.id)]);
    let changed = false;
    for (const { providerId, key } of envProviderKeys()) {
      if (!knownIds.has(providerId) || !canSeed(providerId)) continue;
      rt.keys[providerId] = key;
      rt.enabled[providerId] = true;
      changed = true;
    }
    if (changed) writeJson(PATHS.runtime, rt, 0o600);
  }
  rt.quotaSnapshot ||= {};
  if (!rt.gatewayKeys.length) {
    rt.gatewayKeys.push({
      id: 'gk_' + crypto.randomBytes(4).toString('hex'),
      name: '默认密钥',
      key: newGatewayKey(),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      requests: 0,
    });
    writeJson(PATHS.runtime, rt, 0o600);
  }
  return rt;
}

export function saveRuntime(rt) {
  writeJson(PATHS.runtime, rt, 0o600);
}

/** 合并目录和运行时状态，返回内部视图（含密钥）。 */
export function listProvidersInternal() {
  const rt = getRuntime();
  const order = new Map((rt.settings.providerOrder || []).map((id, index) => [id, index]));
  const list = [...(loadCatalog().providers || []), ...rt.customProviders]
    .filter((p) => !rt.deletedProviders.includes(p.id))
    .map((source) => {
      const p = { ...source, ...rt.providerOverrides[source.id] };
      const apiKey = rt.keys[p.id] || '';
      return {
        ...p,
        baseUrl: rt.baseUrlOverrides[p.id] || p.baseUrl,
        apiKey,
        keyMasked: maskKey(apiKey),
        connected: !!apiKey,
        enabled: rt.enabled[p.id] !== false && !!apiKey,
        health: rt.health[p.id] || null,
        quotaGuard: rt.quotaGuards[p.id] || null,
        custom: !!p.custom,
      };
    });
  return list.sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size) ||
    (a.priority ?? 100) - (b.priority ?? 100));
}

export function getProviderInternal(id) {
  return listProvidersInternal().find((p) => p.id === id) || null;
}

/** 面向浏览器的供应商视图（不含完整密钥） */
export function publicProvider(p) {
  const { apiKey, ...rest } = p;
  return rest;
}

/** 汇总 canonical 模型视图 */
export function canonicalModels() {
  const providers = listProvidersInternal();
  const map = new Map();
  for (const p of providers) {
    for (const m of p.models || []) {
      const canonical = m.canonical || m.id;
      if (!map.has(canonical)) {
        map.set(canonical, {
          canonical,
          name: m.name || canonical,
          vendor: p.vendor,
          context: m.context || null,
          maxOutput: m.maxOutput || null,
          modality: m.modality || 'text',
          notes: m.note || '',
          tier: m.tier || 'standard',
          pricing: { input: null, output: null },
          free: false,
          available: false,
          providers: [],
        });
      }
      const c = map.get(canonical);
      c.providers.push({
        providerId: p.id,
        providerName: p.name,
        modelId: m.id,
        free: !!m.free,
        available: m.available !== false,
        connected: p.connected && p.enabled,
        input: m.input ?? null,
        output: m.output ?? null,
      });
      c.free = c.free || !!m.free;
      c.available = c.available || (p.connected && p.enabled && m.available !== false);
      if (m.context && (!c.context || m.context > c.context)) c.context = m.context;
      if (m.maxOutput && (!c.maxOutput || m.maxOutput > c.maxOutput)) c.maxOutput = m.maxOutput;
      if (m.name && canonical === (loadCatalog().targetModel?.canonical)) c.name = loadCatalog().targetModel.name;
      if (m.input != null && (c.pricing.input == null || m.input < c.pricing.input)) c.pricing.input = m.input;
      if (m.output != null && (c.pricing.output == null || m.output < c.pricing.output)) c.pricing.output = m.output;
      if (m.note && !c.notes) c.notes = m.note;
    }
  }
  return [...map.values()];
}
