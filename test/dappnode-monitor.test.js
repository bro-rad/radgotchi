'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const modulePath = path.join(__dirname, '../src/main/dappnode-monitor.js');
const api = fs.existsSync(modulePath) ? require(modulePath) : {};
test('rejects invalid schema, duplicate identities and bounded inventory overflow', () => {
  const invalid = [null, {}, { packages: {} }];
  for (const mutate of [
    x => x.packages.push(x.packages[0]),
    x => x.packages[0].containers.push(x.packages[1].containers[0]),
    x => { x.packages[1].containers[0].id = ''; },
    x => { x.packages[0].id = 'a'.repeat(129); },
    x => { x.packages[0].id = ' bad\nname'; },
    x => { x.packages[1].containers[0].serviceName = 42; },
    x => { x.packages[1].containers[0].state = 'healthy'; },
    x => { x.packages[1].containers[0].health = 'running'; },
    x => { x.packages = Array.from({ length: 257 }, (_, i) => ({ id: `p${i}`, containers: [] })); },
    x => { x.packages[0].containers = Array.from({ length: 2049 }, (_, i) => ({ id: `c${i}`, serviceName: 's', state: 'exited' })); },
    x => { x.private = 'a'.repeat(1024 * 1024); }
  ]) { const value = fixture(); mutate(value); invalid.push(value); }
  for (const value of invalid) assert.throws(() => api.sanitizeSnapshot(value), /Invalid inventory/);
});

test('monitor tracks freshness, keeps last good sanitized data and exposes only safe errors', async () => {
  assert.equal(typeof api.createMonitor, 'function');
  let now = 1000;
  let fail = false;
  const monitor = api.createMonitor({ url: 'http://127.0.0.1/inventory', staleAfterMs: 100,
    clock: { now: () => now }, fetch: async () => {
      if (fail) throw new Error('private credential');
      return new Response(JSON.stringify(fixture()));
    } });
  assert.equal(monitor.getState().status, 'error');
  await monitor.poll();
  assert.equal(monitor.getState().status, 'connected');
  assert.equal(monitor.getState().observedAt, 1000);
  assert.equal(monitor.getState().freshUntil, 1100);
  now = 1100;
  assert.equal(monitor.getState().status, 'stale');
  fail = true;
  await monitor.poll();
  assert.equal(monitor.getState().status, 'stale');
  assert.equal(monitor.getState().observedAt, 1000);
  assert.equal(monitor.getState().lastAttemptAt, 1100);
  assert.equal(monitor.getState().error, 'Inventory unavailable');
  assert.ok(!JSON.stringify(monitor.getState()).includes('private'));
  const copy = monitor.getState(); copy.snapshot.packages.length = 0;
  assert.equal(monitor.getState().snapshot.packages.length, 2);
  fail = false;
  await monitor.poll();
  assert.equal(monitor.getState().status, 'connected');
  monitor.stop();
});

test('unconfigured never fetches; invalid configured URLs are rejected', async () => {
  let calls = 0;
  const monitor = api.createMonitor({ fetch: () => { calls++; } });
  monitor.start(); await monitor.poll(); monitor.stop();
  assert.equal(calls, 0);
  assert.equal(monitor.getState().status, 'unconfigured');
  for (const url of ['file:///secret', 'ftp://host', '/relative', 'http://user:secret@localhost', 'http://localhost/#secret']) {
    assert.throws(() => api.createMonitor({ url }), /Invalid inventory URL/);
  }
});

test('loopback HTTP rejects redirects, failures and oversized streaming responses', async t => {
  const http = require('node:http');
  let redirected = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/target' }); return res.end(); }
    if (req.url === '/target') redirected++;
    if (req.url === '/error') { res.writeHead(500); return res.end(JSON.stringify(fixture())); }
    if (req.url === '/big') { res.write(' '.repeat(64)); return res.end(JSON.stringify(fixture())); }
    if (req.url === '/bad') return res.end('{');
    res.end(JSON.stringify(fixture()));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const route of ['/redirect', '/error', '/big', '/bad', '/good']) {
    const monitor = api.createMonitor({ url: base + route, maxBytes: route === '/big' ? 32 : 4096 });
    await monitor.poll();
    assert.equal(monitor.getState().status, route === '/good' ? 'connected' : 'error', route);
    monitor.stop();
  }
  assert.equal(redirected, 0);
});

test('poll deduplicates work, times out and stop aborts without publishing late data', async () => {
  let now = 0;
  const timers = new Map(); let next = 0;
  const clock = { now: () => now, setTimeout(fn, ms) { const id = ++next; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); } };
  let calls = 0; let signal; let finish;
  const monitor = api.createMonitor({ url: 'http://localhost/inventory', clock, timeoutMs: 20, intervalMs: 50,
    fetch: (_, opts) => { calls++; signal = opts.signal; return new Promise(resolve => { finish = resolve; }); } });
  const first = monitor.poll(); const second = monitor.poll();
  await Promise.resolve();
  assert.equal(calls, 1);
  const deadline = [...timers.values()].find(x => x.ms === 20);
  assert.ok(deadline); now = 20; deadline.fn();
  await Promise.all([first, second]);
  assert.equal(signal.aborted, true);
  assert.equal(monitor.getState().status, 'error');
  monitor.start(); await Promise.resolve();
  assert.equal(calls, 2);
  monitor.stop();
  assert.equal(signal.aborted, true);
  finish(new Response(JSON.stringify(fixture())));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitor.getState().snapshot, null);
  assert.equal(timers.size, 0);
  await monitor.poll(); assert.equal(calls, 2);
  monitor.start(); await Promise.resolve();
  finish(new Response(JSON.stringify(fixture())));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitor.getState().status, 'connected');
  const scheduled = [...timers.values()].find(x => x.ms === 50);
  assert.ok(scheduled); scheduled.fn(); await Promise.resolve();
  assert.equal(calls, 4);
  monitor.stop();
});

test('immediate restart polls without waiting for the prior abort to settle', async t => {
  let calls = 0;
  const monitor = api.createMonitor({ url: 'http://localhost/inventory', intervalMs: 1000,
    fetch: (_, { signal }) => {
      calls++;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => queueMicrotask(() => reject(new Error('Aborted'))), { once: true });
      });
    } });
  t.after(() => monitor.stop());
  monitor.start();
  await Promise.resolve();
  assert.equal(calls, 1);
  monitor.stop();
  monitor.start();
  await Promise.resolve();
  assert.equal(calls, 2);
  monitor.stop();
});

test('rejects unsafe resource settings', () => {
  for (const opts of [{ maxBytes: 0 }, { maxBytes: 1048577 }, { timeoutMs: Infinity }, { intervalMs: -1 }, { staleAfterMs: NaN }]) {
    assert.throws(() => api.createMonitor(opts), /Invalid monitor option/);
  }
});

test('stop before the request microtask prevents any fetch', async () => {
  let calls = 0;
  const monitor = api.createMonitor({ url: 'http://localhost', fetch: async () => { calls++; return new Response('{}'); } });
  const pending = monitor.poll(); monitor.stop(); await pending;
  assert.equal(calls, 0);
});

test('loopback deadline includes a stalled response body', async t => {
  const server = require('node:http').createServer((req, res) => { res.writeHead(200); res.write('{'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const monitor = api.createMonitor({ url: `http://127.0.0.1:${server.address().port}`, timeoutMs: 30 });
  await monitor.poll();
  assert.equal(monitor.getState().status, 'error');
  assert.equal(monitor.getState().snapshot, null);
  monitor.stop();
});

const fixture = () => ({ packages: [
  { id: 'empty.dnp', containers: [] },
  { id: 'node.dnp', secret: 'never expose', containers: [
    { id: 'stable-1', serviceName: 'execution', state: 'running', environment: 'private' },
    { id: 'stable-2', serviceName: 'backup', state: 'exited', health: 'unhealthy' }
  ] }
], private: 'hidden' });

test('sanitizes inventory while preserving empty packages, stopped containers and unknown health', () => {
  assert.equal(typeof api.sanitizeSnapshot, 'function');
  const result = api.sanitizeSnapshot(fixture());
  assert.deepEqual(result, { packages: [
    { id: 'empty.dnp', containers: [] },
    { id: 'node.dnp', containers: [
      { id: 'stable-1', serviceName: 'execution', state: 'running' },
      { id: 'stable-2', serviceName: 'backup', state: 'exited', health: 'unhealthy' }
    ] }
  ] });
});
