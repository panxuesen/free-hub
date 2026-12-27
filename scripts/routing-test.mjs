import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PATHS } from '../server/config.mjs';
import { writeJson } from '../server/store.mjs';
import { handleGateway } from '../server/api.mjs';
import { getRuntime, saveRuntime } from '../server/runtime.mjs';
import { loadUsage } from '../server/usage.mjs';
import { resolveCandidates } from '../server/gateway.mjs';

const dir = mkdtempSync(join(tmpdir(), 'freehub-test-'));
for (const key of ['runtime', 'usage', 'catalog']) PATHS[key] = join(dir, key + '.json');
const calls = [];
let mode = 'limit';
const upstream = http.createServer((req, res) => {
  req.resume();
  const id = req.url.split('/')[1];
  calls.push(id);
  if (mode === 'quota' || (id === 'first' && mode === 'limit')) {
    res.writeHead(429, { 'Retry-After': '360' });
    return res.end(JSON.stringify({ error: { code: mode === 'quota' ? 'insufficient_quota' : 'rate_limit_exceeded' } }));
  }
  if (mode === 'json') return res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  res.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
  if (mode === 'stall') return;
  res.end(mode === 'limit' ? 'data: [DONE]\n\n' : '');
});
const gateway = http.createServer((req, res) => handleGateway(req, res, new URL(req.url, 'http://localhost')));
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}
try {
  const base = await listen(upstream);
  const hub = await listen(gateway);
  const providers = ['first', 'second', 'paid'].map(id => ({
    id, name: id, baseUrl: base + '/' + id, headerTimeoutMs: 300,
    models: [{ id: 'test', free: id !== 'paid' }],
  }));
  writeJson(PATHS.catalog, { providers });
  writeJson(PATHS.runtime, { gatewayKeys: [{ key: 'test' }], enabled: {
    inferaft: false, 'amd-radeon': false, aethercompute: false, fortytwo: false,
  } });
  const rt = getRuntime();
  rt.settings = { autoChain: ['test'], providerStrategy: 'manual' };
  rt.keys = { first: 'fake', second: 'fake', paid: 'fake' };
  saveRuntime(rt);
  async function request(model, stream, path = 'chat/completions') {
    const response = await fetch(hub + '/v1/' + path, {
      method: 'POST', signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ model, stream, _hub: { freeOnly: model !== 'free' }, messages: [{ role: 'user', content: 'ok' }] }),
    });
    return { status: response.status, text: await response.text() };
  }
  const success = await request('free', true);
  assert.match(success.text, /DONE/);
  assert.deepEqual(calls, ['first', 'second']);
  assert.ok(rt.routing.circuits.first.until > Date.now() + 350000);
  assert.equal(rt.health.first.ok, false);
  assert.equal(rt.health.second.ok, true);
  mode = 'quota';
  assert.equal((await request('free', false)).status, 429);
  for (const path of ['chat/completions', 'messages']) {
    for (const model of ['free', 'test', 'paid/test']) {
      const denied = await request(model, false, path);
      assert.equal(denied.status, 429);
      assert.match(denied.text, /free_providers_unavailable/);
    }
  }
  assert.equal(calls.length, 3);
  delete rt.routing.exhausted.second;
  for (mode of ['truncate', 'stall']) {
    delete rt.routing.circuits.second;
    const broken = await request('free', true);
    assert.match(broken.text, /stream_interrupted/);
    assert.equal(loadUsage().logs[0].ok, false);
    assert.equal(rt.health.second.ok, false);
    assert.equal(rt.routing.circuits.second.state, 'open');
  }
  rt.routing.circuits.second.until = Date.now() - 1;
  mode = 'json';
  assert.equal((await request('free', false, 'messages')).status, 200);
  assert.equal(rt.routing.circuits.second.state, 'closed');
  rt.settings.providerStrategy = 'speed';
  const candidate = resolveCandidates('free').candidates[0];
  assert.ok(candidate.reliability.failureRate > 0.2);
  assert.equal(calls.includes('paid'), false);
  console.log('PASS', { calls, samples: candidate.reliability.samples });
} finally {
  for (const server of [gateway, upstream]) {
    server.close();
    server.closeAllConnections();
  }
  rmSync(dir, { recursive: true, force: true });
}
