// 配置加载：读取 .env、路径常量
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 极简 .env 解析（不覆盖已有环境变量）
function loadEnvFile() {
  const p = path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return;
  for (const raw of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}
loadEnvFile();

const dataDir = process.env.FREEHUB_DATA_DIR || path.join(ROOT, 'data');

export const PATHS = {
  data: dataDir,
  public: path.join(ROOT, 'public'),
  catalog: path.join(ROOT, 'data', 'catalog.json'),
  runtime: path.join(dataDir, 'runtime.json'),
  usage: path.join(dataDir, 'usage.json'),
  secrets: path.join(ROOT, '.secrets'),
};

export const CONFIG = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 8787),
  version: '1.0.0',
  appName: 'FreeHub',
  inferaftKey: process.env.INFERAFT_API_KEY || '',
  inferaftDailyFreeTokens: Number(process.env.INFERAFT_DAILY_FREE_TOKENS || 5000000),
  amdRadeonKey: process.env.AMD_RADEON_API_KEY || '',
  aetherKey: process.env.AETHERCOMPUTE_API_KEY || '',
  fortytwoKey: process.env.FORTYTWO_API_KEY || '',
  amdDailyUsd: Number(process.env.AMD_DAILY_USD || 5),
};

/**
 * 通用环境变量密钥映射：<ENV_PREFIX>_API_KEY → 目录中的 provider id。
 * 以后接入新供应商时，只要目录里有对应 id，并在 .env 写上它的 <PREFIX>_API_KEY，首次启动就会自动写入 runtime。
 * 例：FORTYTWO_API_KEY → fortytwo；AMD_RADEON_API_KEY → amd-radeon；TENCENT_TOKENHUB_API_KEY → tencent-tokenhub。
 */
export const ENV_KEY_MAP = {
  INFERAFT_API_KEY: 'inferaft',
  AMD_RADEON_API_KEY: 'amd-radeon',
  AETHERCOMPUTE_API_KEY: 'aethercompute',
  FORTYTWO_API_KEY: 'fortytwo',
  ZRO_API_KEY: 'zro',
  HMS_API_KEY: 'hms',
  TOKENROUTER_API_KEY: 'tokenrouter',
};

/** 扫描 .env 中声明的所有 *_API_KEY，返回 [{ providerId, key, envName }]（未知前缀按小写连字符转换，如 MY_PROVIDER_API_KEY → my-provider） */
export function envProviderKeys() {
  const out = [];
  const seen = new Set();
  const p = path.join(ROOT, '.env');
  const names = [];
  if (fs.existsSync(p)) {
    for (const raw of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i < 0) continue;
      names.push(line.slice(0, i).trim());
    }
  }
  for (const [envName, v] of Object.entries(ENV_KEY_MAP)) names.push(envName);
  for (const envName of names) {
    if (!/^[A-Z0-9_]+_API_KEY$/.test(envName) || seen.has(envName)) continue;
    seen.add(envName);
    const key = String(process.env[envName] || '').trim();
    if (!key) continue;
    const providerId = ENV_KEY_MAP[envName] || envName.replace(/_API_KEY$/, '').toLowerCase().replace(/_/g, '-');
    out.push({ providerId, key, envName });
  }
  return out;
}
