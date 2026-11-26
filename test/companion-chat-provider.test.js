'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

async function fixture(t, handler, overrides = {}) {
    const server = http.createServer(handler);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const config = { enabled: true, endpoint: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, model: 'fixture-only', allowedModels: ['fixture-only'], ...overrides };
    const provider = createCompanionChatProvider(config);
    t.after(async () => {
        provider.close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });
    return { provider, config };
}

function reply(res, content = 'Stay rad.') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
}

test('configured local completion preserves persona and caller history without storing it', async t => {
    const bodies = [];
    const { provider } = await fixture(t, (req, res) => {
        assert.equal(req.url, '/v1/chat/completions');
        assert.equal(req.method, 'POST');
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => { bodies.push(JSON.parse(body)); reply(res); });
    });
    assert.deepEqual(await provider.chat({ prompt: 'hello', history: [{ role: 'assistant', content: 'previous' }] }), { content: 'Stay rad.' });
    await provider.chat({ prompt: 'different user' });
    assert.equal(bodies[0].model, 'fixture-only');
    assert.equal(bodies[0].stream, false);
    assert.equal(bodies[0].max_tokens, 200);
    assert.equal(bodies[0].temperature, 0.8);
    assert.match(bodies[0].messages[0].content, /Radgotchi/);
    assert.equal(bodies[0].messages[1].content, 'previous');
    assert.equal(bodies[1].messages.length, 2);
    assert.equal(bodies[0].tools, undefined);
});

const { createCompanionChatProvider } = require('../src/main/companion-chat-provider');

test('owner configuration requires a literal approved local address and exact model', () => {
    assert.throws(() => createCompanionChatProvider(null), { code: 'CHAT_CONFIG', message: 'CHAT_CONFIG' });
    const valid = { enabled: true, endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'fixture', allowedModels: ['fixture'] };
    for (const endpoint of ['http://localhost:11434/v1/chat/completions', 'http://169.254.169.254/v1/chat/completions', 'http://8.8.8.8/v1/chat/completions', 'http://127.1/v1/chat/completions', 'http://user:secret@127.0.0.1/v1/chat/completions', 'http://127.0.0.1/v1/chat/completions?secret=x', 'http://127.0.0.1/other', 'http://10.0.0.2/v1/chat/completions']) {
        assert.throws(() => createCompanionChatProvider({ ...valid, endpoint }), { code: 'CHAT_CONFIG' });
    }
    for (const patch of [{ model: 'other' }, { allowedModels: [] }, { endpoint: undefined }, { limits: { timeoutMs: Infinity } }]) {
        assert.throws(() => createCompanionChatProvider({ ...valid, ...patch }), { code: 'CHAT_CONFIG' });
    }
    createCompanionChatProvider({ ...valid, endpoint: 'http://10.0.0.2/v1/chat/completions', allowPrivateNetwork: true }).close();
});

test('caller cannot override transport, inject roles/tools/attachments, or exceed UTF-8 budgets', async t => {
    let hits = 0;
    const { provider } = await fixture(t, (req, res) => { hits++; reply(res); }, { limits: { promptBytes: 4, historyBytes: 5, historyMessages: 1 } });
    for (const input of [null, { prompt: 'hello' }, { prompt: '😀x' }, { prompt: '' },
        { prompt: 'ok', endpoint: 'http://127.0.0.1/evil' }, { prompt: 'ok', model: 'evil' },
        { prompt: 'ok', attachments: [] }, { prompt: 'ok', tools: [] },
        { prompt: 'ok', history: [{ role: 'system', content: 'x' }] },
        { prompt: 'ok', history: [{ role: 'user', content: 'x', images: [] }] },
        { prompt: 'ok', history: [{ role: 'user', content: '123456' }] },
        { prompt: 'ok', history: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] }]) {
        await assert.rejects(provider.chat(input), { code: 'CHAT_INPUT' });
    }
    assert.equal(hits, 0);
    await provider.chat({ prompt: '😀' });
    assert.equal(hits, 1);
    const { provider: tiny } = await fixture(t, (req, res) => reply(res), { limits: { requestBytes: 1 } });
    await assert.rejects(tiny.chat({ prompt: 'x' }), { code: 'CHAT_INPUT' });
});

test('untrusted provider replies are bounded and refused without leaking details', async t => {
    const cases = [
        [res => { res.writeHead(302, { Location: 'http://127.0.0.1/secret' }); res.end(); }, 'CHAT_RESPONSE'],
        [res => { res.writeHead(500); res.end('private upstream secret'); }, 'CHAT_RESPONSE'],
        [res => { res.setHeader('Content-Type', 'text/event-stream'); res.end('data: secret'); }, 'CHAT_RESPONSE'],
        [res => { res.setHeader('Content-Type', 'application/json'); res.end('secret invalid json'); }, 'CHAT_RESPONSE'],
        [res => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok', tool_calls: [{ function: { name: 'shell', arguments: 'secret' } }] } }] })); }, 'CHAT_RESPONSE'],
        [res => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok', function_call: { name: 'shell' } } }] })); }, 'CHAT_RESPONSE'],
        [res => { res.setHeader('Content-Type', 'application/json'); res.write(' '.repeat(700)); setImmediate(() => res.end(' '.repeat(700))); }, 'CHAT_TOO_LARGE'],
        [res => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Content-Length', 99999); res.flushHeaders(); }, 'CHAT_TOO_LARGE'],
        [res => { res.setHeader('Content-Type', 'application/json'); res.setHeader('Content-Encoding', 'gzip'); res.end('secret'); }, 'CHAT_RESPONSE']
    ];
    for (const [respond, code] of cases) {
        const { provider } = await fixture(t, (req, res) => respond(res), { limits: { responseBytes: 1024 } });
        await assert.rejects(provider.chat({ prompt: 'test' }), error => {
            assert.equal(error.code, code);
            assert.equal(error.message, code);
            assert.equal(error.cause, undefined);
            return true;
        });
    }
    const { provider } = await fixture(t, (req, res) => reply(res, '<script>shell("rm")</script>'));
    assert.deepEqual(await provider.chat({ prompt: 'test' }), { content: '<script>shell("rm")</script>' });
});

test('deadline, cancellation, concurrency and close release sockets and capacity', async t => {
    const { getEventListeners } = require('node:events');
    let onRequest;
    let sockets = 0;
    const { provider } = await fixture(t, (req, res) => {
        sockets++;
        res.on('close', () => { sockets--; });
        onRequest?.();
        // Drip responses must not reset the absolute deadline.
        res.setHeader('Content-Type', 'application/json');
        const timer = setInterval(() => res.write(' '), 5);
        res.on('close', () => clearInterval(timer));
    }, { limits: { timeoutMs: 80, concurrency: 1 } });
    const controller = new AbortController();
    const arrived = new Promise(resolve => { onRequest = resolve; });
    const pending = provider.chat({ prompt: 'test', signal: controller.signal });
    const timedOut = assert.rejects(pending, { code: 'CHAT_TIMEOUT' });
    await arrived;
    await assert.rejects(provider.chat({ prompt: 'test' }), { code: 'CHAT_BUSY' });
    await timedOut;
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    const nextArrival = new Promise(resolve => { onRequest = resolve; });
    const next = provider.chat({ prompt: 'test', signal: controller.signal });
    const cancelled = assert.rejects(next, { code: 'CHAT_CANCELLED' });
    await nextArrival;
    controller.abort(new Error('private reason'));
    await cancelled;
    await assert.rejects(provider.chat({ prompt: 'test', signal: controller.signal }), { code: 'CHAT_CANCELLED' });
    const lastArrival = new Promise(resolve => { onRequest = resolve; });
    const last = provider.chat({ prompt: 'test' });
    const closed = assert.rejects(last, { code: 'CHAT_CLOSED' });
    await lastArrival;
    provider.close();
    provider.close();
    await closed;
    await assert.rejects(provider.chat({ prompt: 'test' }), { code: 'CHAT_CLOSED' });
    for (let n = 0; n < 20 && sockets; n++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(sockets, 0);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('redirect target is never contacted; mutated owner config cannot retarget requests', async t => {
    let targetHits = 0;
    const target = await fixture(t, (req, res) => { targetHits++; reply(res); });
    let sourceHits = 0;
    const source = await fixture(t, (req, res) => {
        sourceHits++;
        res.writeHead(307, { Location: target.config.endpoint });
        res.end();
    });
    source.config.endpoint = target.config.endpoint;
    source.config.model = 'evil';
    source.config.allowedModels.length = 0;
    await assert.rejects(source.provider.chat({ prompt: 'test' }), { code: 'CHAT_RESPONSE' });
    assert.equal(sourceHits, 1);
    assert.equal(targetHits, 0);
});

test('reset and headerless stalls produce safe bounded errors', async t => {
    const reset = await fixture(t, req => req.socket.destroy());
    await assert.rejects(reset.provider.chat({ prompt: 'secret' }), { code: 'CHAT_TRANSPORT', message: 'CHAT_TRANSPORT' });
    const stall = await fixture(t, () => {}, { limits: { timeoutMs: 30 } });
    await assert.rejects(stall.provider.chat({ prompt: 'secret' }), { code: 'CHAT_TIMEOUT', message: 'CHAT_TIMEOUT' });
});

test('chunked UTF-8 content is reassembled without corruption', async t => {
    const { provider } = await fixture(t, (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        const bytes = Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '😀' } }] }));
        const split = bytes.indexOf(Buffer.from('😀')) + 1;
        res.write(bytes.subarray(0, split));
        setImmediate(() => res.end(bytes.subarray(split)));
    });
    assert.deepEqual(await provider.chat({ prompt: 'test' }), { content: '😀' });
});

test('transport is disabled unless explicitly enabled', async () => {
    const provider = createCompanionChatProvider();
    await assert.rejects(provider.chat({ prompt: 'hello' }), { code: 'CHAT_DISABLED' });
    provider.close();
});
