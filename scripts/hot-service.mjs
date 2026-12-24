import { createHash } from 'node:crypto';
import { execFile, fork } from 'node:child_process';
import { createServer, request } from 'node:http';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const [project, state] = process.argv.slice(2);
const { serveStatic, sendText } = await import(pathToFileURL(join(state, 'static.mjs')));
const liveData = join(project, 'data');
const manifest = join(state, 'release.json');
const port = Number(process.env.FREEHUB_SERVICE_PORT || 8790);
const exec = promisify(execFile);
const children = new Set();
let lastCrash;
let worker;
let active = 0;
let released; // 最新已发布网站快照
let backend; // 当前网关代码快照，纯前端更新时保持不变
let backendDigest;
let previous;
let previousRelease;
let rejected;
let observed;
let prepared;
let draining = false;
let stopping = false;
const queued = new Set();
await mkdir(state, { recursive: true, mode: 0o700 });
try {
  ({ released, backend, backendDigest, previous, previousRelease } = JSON.parse(await readFile(manifest, 'utf8')));
  backend ||= released;
} catch {}

function digestFiles(contents, include) {
  const hash = createHash('sha256');
  for (const [name, bytes] of contents) {
    if (include(name)) hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }
  return hash.digest('hex');
}

async function snapshot(root = project) {
  const files = [];
  for (const dir of ['server', 'public']) {
    const names = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
    for (const entry of names) {
      if (entry.isFile()) files.push(join((entry.parentPath || entry.path).slice(root.length + 1), entry.name));
    }
  }
  files.push('.env', 'data/catalog.json', 'package.json');
  const contents = new Map();
  for (const name of files.sort()) contents.set(name, await readFile(join(root, name)));
  if (!Array.isArray(JSON.parse(contents.get('data/catalog.json')).providers)) {
    throw new Error('供应商目录缺少 providers 数组');
  }
  if (!contents.has('public/index.html') || !contents.has('public/app.js')) {
    throw new Error('网站入口文件缺失');
  }
  return {
    id: digestFiles(contents, () => true),
    backendDigest: digestFiles(contents, (name) => !name.startsWith('public/')),
    contents,
  };
}

async function saveRelease(next) {
  await writeFile(manifest + '.tmp', JSON.stringify(next), { mode: 0o600 });
  await rename(manifest + '.tmp', manifest);
  ({ released, backend, backendDigest, previous, previousRelease } = next);
}

function start(id, probe = false) {
  const root = join(state, id);
  const child = fork(join(root, 'server/index.mjs'), [], {
    cwd: root,
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: '0',
      FREEHUB_DATA_DIR: probe ? join(root, 'probe') : liveData,
      FREEHUB_PROBE: probe ? '1' : '',
    },
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return new Promise((resolve, reject) => {
    const fail = (error) => {
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    const exited = () => fail(new Error('网关子进程启动失败'));
    const timer = setTimeout(() => fail(new Error('网关子进程启动超时')), 5000);
    child.once('error', fail);
    child.once('exit', exited);
    child.once('message', async ({ port }) => {
      try {
        if (!Number.isInteger(port) || port < 1 || child.exitCode !== null) throw new Error('无效的监听端口');
        for (const path of ['/api/health', '/v1/models', '/']) {
          const result = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(1500) });
          if (!result.ok) throw new Error(`${path} 返回 HTTP ${result.status}`);
          await result.arrayBuffer();
        }
        clearTimeout(timer);
        child.removeListener('exit', exited);
        resolve({ child, port, id });
      } catch (error) { fail(error); }
    });
  });
}

async function stop(target) {
  if (!target || target.child.exitCode !== null || target.child.signalCode !== null) return;
  await new Promise((resolve) => {
    target.child.once('exit', resolve);
    target.child.kill();
  });
}

function flushQueue() {
  if (!worker || draining) return;
  for (const entry of queued) {
    queued.delete(entry);
    clearTimeout(entry.timer);
    entry.res.removeListener('close', entry.cancel);
    if (!entry.res.destroyed) proxy(entry.req, entry.res);
  }
}

function queueRequest(req, res) {
  // 请求体保持未读取状态，避免把大模型请求积压在内存中。
  const entry = { req, res };
  entry.cancel = () => {
    clearTimeout(entry.timer);
    queued.delete(entry);
  };
  entry.timer = setTimeout(() => {
    entry.cancel();
    if (!res.destroyed) res.writeHead(503, { 'Retry-After': '2' }).end('FreeHub is starting');
  }, draining ? 10 * 60 * 1000 : 10000);
  res.once('close', entry.cancel);
  queued.add(entry);
}

function proxy(req, res) {
  const target = worker;
  if (!target || draining) return queueRequest(req, res);
  active++;
  const upstream = request({
    host: '127.0.0.1', port: target.port, method: req.method,
    path: req.url, headers: req.headers, agent: false,
  }, (response) => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end('FreeHub worker unavailable');
    else res.destroy();
  });
  res.once('close', () => {
    upstream.destroy();
    active--;
  });
  req.pipe(upstream);
}

function handler(req, res) {
  let url;
  try { url = new URL(req.url, 'http://127.0.0.1'); }
  catch { return sendText(res, 400, 'Bad Request'); }
  // 前端由常驻入口直接提供，和正在生成的模型请求完全解耦。
  if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/v1/') && released) {
    res.setHeader('X-FreeHub-Release', released);
    return serveStatic(req, res, url, join(state, released, 'public'));
  }
  // 版本探测不参与排空，网站和测试脚本可观察实际发布进度。
  if (url.pathname === '/api/health' && req.method === 'GET' &&
      /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host || '')) {
    res.writeHead(worker || draining ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: !!worker || draining, time: new Date().toISOString(), release: released || null, backend: worker?.id || null, updating: draining }));
  }
  return proxy(req, res);
}

function track(next) {
  worker = next;
  next.child.once('exit', () => {
    if (worker === next) {
      worker = undefined;
      const now = Date.now();
      if (previous && lastCrash?.id === next.id && now - lastCrash.at < 30000) rejected = next.id;
      lastCrash = { id: next.id, at: now };
    }
  });
  flushQueue();
}

async function prepare(release, backendChanged) {
  const root = join(state, release.id);
  let exists = false;
  try {
    exists = (await snapshot(root)).id === release.id;
  } catch {}
  if (!exists) {
    // 快照不可变：先完整写入暂存目录，再原子发布。避免修改正在服务的文件。
    if ([released, backend, previous, previousRelease, worker?.id].includes(release.id)) {
      throw new Error('已发布快照校验失败');
    }
    const draft = join(state, '.prepare-' + release.id);
    await rm(draft, { recursive: true, force: true });
    try {
      for (const [name, bytes] of release.contents) {
        const file = join(draft, name);
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(file, bytes, { mode: 0o600 });
      }
      await rm(root, { recursive: true, force: true });
      await rename(draft, root);
    } finally {
      await rm(draft, { recursive: true, force: true });
    }
  }
  for (const name of release.contents.keys()) {
    if (/\.[cm]?js$/.test(name) && (backendChanged || name.startsWith('public/'))) {
      await exec(process.execPath, ['--check', join(root, name)]);
    }
  }
  if (backendChanged) await stop(await start(release.id, true));
}

async function update() {
  if (!worker && backend && !draining && !stopping) {
    const ids = [...new Set([backend, previous])].filter((id) => id && id !== rejected);
    for (const id of ids) {
      try {
        const next = await start(id);
        const digest = id === backend && backendDigest ? backendDigest : (await snapshot(join(state, id))).backendDigest;
        if (id !== backend) {
          await saveRelease({
            released: previousRelease || id, backend: id, backendDigest: digest,
            previous: backend, previousRelease: released,
          });
        } else backendDigest = digest;
        track(next);
        break;
      } catch (error) { console.error('恢复版本失败', id.slice(0, 12), error.message); }
    }
  }

  const release = await snapshot();
  const { id } = release;
  if (id !== observed) {
    observed = id;
    prepared = undefined;
    rejected = undefined;
    return; // 等待编辑器写入稳定
  }
  if ((id === released && worker) || id === rejected) {
    draining = false;
    flushQueue();
    return;
  }
  const backendChanged = !worker || release.backendDigest !== backendDigest;
  if (prepared !== id) {
    await prepare(release, backendChanged);
    prepared = id;
  }

  if (!backendChanged) {
    await saveRelease({ released: id, backend: worker.id, backendDigest, previous, previousRelease });
    draining = false;
    flushQueue();
    console.log('前端版本已上线', id.slice(0, 12), '网关进程保持运行');
    return;
  }

  // 新请求先入队，让正在运行的老版本请求自然结束，避免一直等不到空闲时刻。
  draining = true;
  if (active) return;
  const old = worker;
  worker = undefined;
  let next;
  try {
    // 同一时间只允许一个真实工作进程写入凭证、配额和账本。
    await stop(old);
    next = await start(id);
    await saveRelease({
      released: id, backend: id, backendDigest: release.backendDigest,
      previous: old?.id || backend, previousRelease: released,
    });
    draining = false;
    track(next);
    console.log('后端版本已上线', id.slice(0, 12));
  } catch (error) {
    await stop(next);
    if (old) {
      try { track(await start(old.id)); }
      catch (restoreError) { console.error('恢复上一版失败', restoreError.message); }
    }
    draining = false;
    flushQueue();
    throw error;
  }
}

const server = createServer(handler);
server.on('error', (error) => { console.error(error.message); process.exit(1); });
server.listen(port, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stopping = true;
    for (const entry of queued) entry.res.destroy();
    for (const child of children) child.kill();
    server.close(() => process.exit(0));
  });
}

while (!stopping) {
  try { await update(); }
  catch (error) {
    if (observed) rejected = observed;
    draining = false;
    flushQueue();
    console.error('更新未启用', error.message);
  }
  for (const dir of await readdir(state, { withFileTypes: true })) {
    if (dir.isDirectory() && /^[a-f0-9]{64}$/.test(dir.name) &&
        ![released, backend, previous, previousRelease, observed, worker?.id].includes(dir.name)) {
      await rm(join(state, dir.name), { recursive: true, force: true });
    }
  }
  await delay(500);
}
