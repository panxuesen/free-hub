// 轻量 JSON 持久化：原子写入 + mtime 缓存
import fs from 'fs';
import path from 'path';
import { PATHS } from './config.mjs';

const cache = new Map(); // file -> { mtimeMs, data }

export function readJson(file, fallback) {
  try {
    const st = fs.statSync(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.data;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    cache.set(file, { mtimeMs: st.mtimeMs, data });
    return data;
  } catch {
    return fallback;
  }
}

export function writeJson(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch {}
  try {
    const st = fs.statSync(file);
    cache.set(file, { mtimeMs: st.mtimeMs, data });
  } catch {}
}

export function ensureDataFiles() {
  fs.mkdirSync(PATHS.data, { recursive: true });
  fs.mkdirSync(PATHS.secrets, { recursive: true, mode: 0o700 });
}
