import { createHash } from 'node:crypto';
import { execFile, fork } from 'node:child_process';
import { createServer, request } from 'node:http';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const [project, state] = process.argv.slice(2);
const liveData = join(project, 'data');
const manifest = join(state, 'release.json');
const port = 8790;
const exec = promisify(execFile);
let lastCrash;
let worker;
let active = 0;
let released;
let previous;
let rejected;
let observed;
let prepared;
let stopping = false;
const children = new Set();
await mkdir(state, { recursive: true, mode: 0o700 });
try { ({ released, previous } = JSON.parse(await readFile(manifest, 'utf8'))); } catch {}

async function snapshot() {
  const files = [];
  for (const dir of ['server', 'public']) {
    const names = await readdir(join(project, dir), { recursive: true, withFileTypes: true });
    for (const entry of names) {
      if (entry.isFile()) files.push(join((entry.parentPath || entry.path).slice(project.length + 1), entry.name));
    }
  }
  files.push('.env', 'data/catalog.json', 'package.json');
  const hash = createHash('sha256');
  const contents = new Map();
  for (const name of files.sort()) {
    const bytes = await readFile(join(project, name));
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
    contents.set(name, bytes);
  }
  if (!Array.isArray(JSON.parse(contents.get('data/catalog.json')).providers)) {
    throw new Error('供应商目录缺少 providers 数组');
  }
  return { id: hash.digest('hex'), contents };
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

function proxy(req, res) {
  const target = worker;
  if (!target) {
    // 版本启动期间暂存连接，保留请求体背压。
    const deadline = Date.now() + 10000;
    const timer = setInterval(() => {
      if (res.destroyed || worker || Date.now() >= deadline) {
        clearInterval(timer);
        if (res.destroyed) return;
        if (worker) return proxy(req, res);
        res.writeHead(503, { 'Retry-After': '2' }).end('FreeHub is starting');
      }
    }, 50);
    return;
  }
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

function track(next) {
  worker = next;
  next.child.once('exit', () => {
    if (worker === next) {
      worker = undefined;
      // 同一版本短时间内重复崩溃时使用上一版。
      const now = Date.now();
      if (previous && lastCrash?.id === next.id && now - lastCrash.at < 30000) rejected = next.id;
      lastCrash = { id: next.id, at: now };
    }
  });
}

async function update() {
  if (!worker && released) {
    const ids = [...new Set([released, previous])].filter((id) => id && id !== rejected);
    for (const id of ids) {
      try { track(await start(id)); break; }
      catch (error) { console.error('恢复版本失败', id.slice(0, 12), error.message); }
    }
  }
  const { id, contents } = await snapshot();
  if (id !== observed) { observed = id; prepared = undefined; rejected = undefined; return; } // 等待编辑器写入稳定
  if (id === worker?.id || id === rejected) return;
  const root = join(state, id);
  if (id !== released && id !== previous && id !== prepared) {
    for (const [name, bytes] of contents) {
      const file = join(root, name);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, bytes, { mode: 0o600 });
    }
    for (const name of contents.keys()) {
      if (/\.[cm]?js$/.test(name)) await exec(process.execPath, ['--check', join(root, name)]);
    }
    const probe = await start(id, true);
    probe.child.kill();
    prepared = id;
  }
  if (active) return;
  const old = worker;
  worker = undefined;
  try {
    const next = await start(id);
    const keep = old?.id === id ? previous : old?.id || released;
    try {
      await writeFile(manifest + '.tmp', JSON.stringify({ released: id, previous: keep }), { mode: 0o600 });
      await rename(manifest + '.tmp', manifest);
    } catch (error) {
      next.child.kill();
      throw error;
    }
    released = id;
    previous = keep;
    track(next);
    old?.child.kill();
    console.log('版本已上线', id.slice(0, 12));
  } catch (error) {
    if (old && old.child.exitCode === null) worker = old;
    throw error;
  }
}

const server = createServer(proxy);
server.on('error', (error) => { console.error(error.message); process.exit(1); });
server.listen(port, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stopping = true;
    for (const child of children) child.kill();
    server.close(() => process.exit(0));
  });
}

while (!stopping) {
  try { await update(); }
  catch (error) {
    if (observed) rejected = observed;
    console.error('更新未启用', error.message);
  }
  for (const dir of await readdir(state, { withFileTypes: true })) {
    if (dir.isDirectory() && /^[a-f0-9]{64}$/.test(dir.name) &&
        ![released, previous, observed, worker?.id].includes(dir.name)) {
      await rm(join(state, dir.name), { recursive: true, force: true });
    }
  }
  await delay(1000);
}
