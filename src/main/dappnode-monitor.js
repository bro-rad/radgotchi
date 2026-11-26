'use strict';

const LIMITS = Object.freeze({ bytes: 1024 * 1024, packages: 256, containers: 2048, name: 128 });
const STATES = new Set(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead', 'unknown']);
const HEALTH = new Set(['healthy', 'unhealthy', 'starting', 'none', 'unknown']);

/** Wire contract (JSON): { packages: [{ id, containers: [{ id, serviceName,
 * state, health? }] }] }. IDs and service names are 1–128 ASCII characters,
 * [A-Za-z0-9][A-Za-z0-9_.:-]*. Package IDs are unique; container IDs are
 * globally unique and must be stable upstream identities (not array indexes).
 * State/health accept only the enumerations above. Missing health stays absent.
 * At most 256 packages, 2048 containers total, 1 MiB serialized UTF-8 input.
 * Extra fields are ignored, never forwarded. No Docker or manager shape is
 * assumed: an owner-provided backend adapter must produce this contract.
 */
function sanitizeSnapshot(input) {
  const invalid = () => { throw new Error('Invalid inventory'); };
  const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
  const name = x => typeof x === 'string' && x.length <= LIMITS.name && /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(x);
  try {
    if (Buffer.byteLength(JSON.stringify(input), 'utf8') > LIMITS.bytes) invalid();
  } catch { invalid(); }
  if (!object(input) || !Array.isArray(input.packages) || input.packages.length > LIMITS.packages) invalid();
  const packages = new Set();
  const containers = new Set();
  for (const pkg of input.packages) {
    if (!object(pkg) || !name(pkg.id) || packages.has(pkg.id) || !Array.isArray(pkg.containers)) invalid();
    packages.add(pkg.id);
    if (pkg.containers.length + containers.size > LIMITS.containers) invalid();
    for (const c of pkg.containers) {
      if (!object(c) || !name(c.id) || containers.has(c.id) || !name(c.serviceName) || !STATES.has(c.state) || (c.health !== undefined && !HEALTH.has(c.health))) invalid();
      containers.add(c.id);
    }
  }
  return { packages: input.packages.map(pkg => ({
    id: pkg.id,
    containers: pkg.containers.map(container => ({
      id: container.id,
      serviceName: container.serviceName,
      state: container.state,
      ...(container.health === undefined ? {} : { health: container.health })
    }))
  })) };
}

async function readResponse(response, maxBytes) {
  const reader = response.body?.getReader();
  try {
    if (!response.ok || response.redirected || !reader) throw new Error('Invalid response');
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) throw new Error('Invalid length');
    const chunks = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('Response too large');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    if (reader) { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
}

/** Backend-only factory. No endpoint/environment discovery and no credential API.
 * Options: url? (absolute HTTP(S), no userinfo/fragment), fetch? (WHATWG fetch),
 * clock? { now, setTimeout, clearTimeout }; injected fetch must honor AbortSignal.
 * Defaults: intervalMs=15000, timeoutMs=5000, staleAfterMs=60000, maxBytes=1 MiB.
 * Positive integer bounds: intervals/freshness <=1 day, timeout <=60s, bytes <=1 MiB.
 * poll() is single-flight; start() polls immediately then schedules after completion.
 * stop() aborts, disables polling until start(), and retains last good data.
 * getState() returns a detached allowlisted view. Timestamps are local epoch ms:
 * observedAt is successful receipt time (not upstream observation time), freshUntil
 * is its expiry, lastAttemptAt is request start. Before first success status=error;
 * failure with a snapshot or expiry means stale, even if containers are running.
 * This is adapter infrastructure, NOT a complete/live Dappnode inventory integration.
 */
function createMonitor(options = {}) {
  let url;
  if (options.url !== undefined) {
    try {
      url = new URL(options.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
    } catch { throw new Error('Invalid inventory URL'); }
  }
  const fetcher = options.fetch || globalThis.fetch;
  const now = options.clock?.now || Date.now;
  const later = options.clock?.setTimeout?.bind(options.clock) || setTimeout;
  const clear = options.clock?.clearTimeout?.bind(options.clock) || clearTimeout;
  function bounded(key, fallback, max) {
    const value = options[key] ?? fallback;
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('Invalid monitor option');
    return value;
  }
  const staleAfterMs = bounded('staleAfterMs', 60000, 86400000);
  const intervalMs = bounded('intervalMs', 15000, 86400000);
  const timeoutMs = bounded('timeoutMs', 5000, 60000);
  const maxBytes = bounded('maxBytes', LIMITS.bytes, LIMITS.bytes);
  let active = false;
  let stopped = false;
  let generation = 0;
  let scheduled = null;
  let inFlight = null;
  let controller = null;
  let snapshot = null;
  let observedAt = null;
  let lastAttemptAt = null;
  let error = null;
  function getState() {
    const freshUntil = observedAt === null ? null : observedAt + staleAfterMs;
    const status = !url ? 'unconfigured' : !snapshot ? 'error' : error || now() >= freshUntil ? 'stale' : 'connected';
    return { status, snapshot: snapshot ? JSON.parse(JSON.stringify(snapshot)) : null,
      observedAt, freshUntil, lastAttemptAt, error };
  }
  function poll() {
    if (!url || stopped) return Promise.resolve(getState());
    const requestGeneration = generation;
    if (inFlight?.generation === requestGeneration) return inFlight.promise;
    if (scheduled !== null) { clear(scheduled); scheduled = null; }
    lastAttemptAt = now();
    const request = new AbortController();
    controller = request;
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(new Error('Aborted'));
      request.signal.addEventListener('abort', abort, { once: true });
    });
    const deadline = later(() => request.abort(), timeoutMs);
    const work = Promise.resolve().then(async () => {
      if (request.signal.aborted) throw new Error('Aborted');
      const response = await fetcher(url.href, { signal: request.signal, redirect: 'error', credentials: 'omit' });
      if (request.signal.aborted) { void response.body?.cancel().catch(() => {}); throw new Error('Aborted'); }
      return sanitizeSnapshot(await readResponse(response, maxBytes));
    });
    let operation;
    operation = Promise.race([work, cancelled]).then(value => {
      if (!request.signal.aborted && generation === requestGeneration) {
        snapshot = value; observedAt = now(); error = null;
      }
    }, () => {
      if (!stopped && generation === requestGeneration) error = 'Inventory unavailable';
    }).finally(() => {
      clear(deadline);
      request.signal.removeEventListener('abort', abort);
      if (controller === request) controller = null;
      if (inFlight?.promise === operation) inFlight = null;
      if (generation === requestGeneration && active && !stopped) {
        scheduled = later(() => { scheduled = null; void poll(); }, intervalMs);
      }
    }).then(getState);
    inFlight = { generation: requestGeneration, promise: operation };
    return operation;
  }
  function start() {
    if (active || !url) return;
    active = true; stopped = false;
    void poll();
  }
  function stop() {
    active = false; stopped = true; generation++;
    if (scheduled !== null) { clear(scheduled); scheduled = null; }
    controller?.abort();
  }
  return { getState, poll, start, stop };
}

module.exports = { sanitizeSnapshot, createMonitor, LIMITS };
