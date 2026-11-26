'use strict';

function failure(code) {
    const error = new Error(code);
    error.code = code;
    return error;
}

const CEILINGS = Object.freeze({ promptBytes: 8192, historyBytes: 32768, historyMessages: 24,
    requestBytes: 65536, responseBytes: 65536, timeoutMs: 30000, concurrency: 2 });

function configure(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw failure('CHAT_CONFIG');
    if (input.enabled !== true) return { enabled: false };
    try {
        const endpoint = new URL(input.endpoint);
        const host = endpoint.hostname;
        const octets = host.split('.').map(Number);
        const privateV4 = require('node:net').isIPv4(host) && (octets[0] === 10 ||
            (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
            (octets[0] === 192 && octets[1] === 168));
        if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.href !== input.endpoint ||
            endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
            endpoint.pathname !== '/v1/chat/completions' ||
            !(host === '127.0.0.1' || host === '[::1]' || (input.allowPrivateNetwork === true && privateV4)) ||
            typeof input.model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(input.model) ||
            !Array.isArray(input.allowedModels) || !input.allowedModels.includes(input.model)) throw 0;
        const limits = { ...CEILINGS, ...input.limits };
        for (const key of Object.keys(limits)) {
            if (!Object.hasOwn(CEILINGS, key) || !Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > CEILINGS[key]) throw 0;
        }
        return { enabled: true, endpoint: endpoint.href, model: input.model, limits };
    } catch { throw failure('CHAT_CONFIG'); }
}

function createCompanionChatProvider(input = {}) {
    const config = configure(input);
    const active = new Set();
    let closed = false;
    return {
        async chat(input) {
            if (config.enabled !== true) throw failure('CHAT_DISABLED');
            if (closed) throw failure('CHAT_CLOSED');
            if (!input || typeof input !== 'object' || Array.isArray(input) ||
                Object.keys(input).some(key => !['prompt', 'history', 'signal'].includes(key))) throw failure('CHAT_INPUT');
            const { prompt, history = [] } = input;
            const { limits } = config;
            if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > limits.promptBytes ||
                !Array.isArray(history) || history.length > limits.historyMessages) throw failure('CHAT_INPUT');
            let historyBytes = 0;
            const messages = history.map(message => {
                if (!message || Object.keys(message).some(key => !['role', 'content'].includes(key)) ||
                    !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string') throw failure('CHAT_INPUT');
                historyBytes += Buffer.byteLength(message.content);
                if (historyBytes > limits.historyBytes) throw failure('CHAT_INPUT');
                return { role: message.role, content: message.content };
            });
            const body = JSON.stringify({ model: config.model, stream: false, max_tokens: 200, temperature: 0.8, messages: [
                { role: 'system', content: 'You are Radgotchi, a radbro themed virtual pet assistant. Keep responses short and punchy, using tech/hacker slang.' },
                ...messages, { role: 'user', content: prompt }
            ] });
            if (Buffer.byteLength(body) > limits.requestBytes) throw failure('CHAT_INPUT');
            const { signal } = input;
            if (signal !== undefined && !(signal instanceof AbortSignal)) throw failure('CHAT_INPUT');
            if (signal?.aborted) throw failure('CHAT_CANCELLED');
            if (active.size >= limits.concurrency) throw failure('CHAT_BUSY');
            return new Promise((resolve, reject) => {
                let req;
                let response;
                let settled = false;
                let timer;
                const cancel = () => finish('CHAT_CANCELLED');
                const finish = (code, content) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', cancel);
                    active.delete(finish);
                    response?.destroy();
                    req?.destroy();
                    if (code) reject(failure(code));
                    else resolve({ content });
                };
                active.add(finish);
                timer = setTimeout(() => finish('CHAT_TIMEOUT'), limits.timeoutMs);
                signal?.addEventListener('abort', cancel, { once: true });
                try {
                    const transport = config.endpoint.startsWith('https:') ? require('node:https') : require('node:http');
                    req = transport.request(config.endpoint, {
                        method: 'POST', agent: false, maxHeaderSize: 8192,
                        headers: { 'Content-Type': 'application/json', Accept: 'application/json',
                            'Accept-Encoding': 'identity', 'Content-Length': Buffer.byteLength(body) }
                    }, res => {
                        response = res;
                        res.on('error', () => finish('CHAT_TRANSPORT'));
                        res.on('aborted', () => finish('CHAT_TRANSPORT'));
                        if (res.statusCode !== 200 ||
                            !/^application\/json(?:\s*;|$)/i.test(res.headers['content-type'] || '') ||
                            (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity')) return finish('CHAT_RESPONSE');
                        if (Number(res.headers['content-length']) > limits.responseBytes) return finish('CHAT_TOO_LARGE');
                        const chunks = [];
                        let bytes = 0;
                        res.on('data', chunk => {
                            bytes += chunk.length;
                            if (bytes > limits.responseBytes) return finish('CHAT_TOO_LARGE');
                            chunks.push(chunk);
                        });
                        res.on('end', () => {
                            if (settled) return;
                            try {
                                const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
                                const choice = json.choices?.[0];
                                const message = choice?.message;
                                if (!Array.isArray(json.choices) || json.choices.length !== 1 ||
                                    !message || message.role !== 'assistant' ||
                                    Object.hasOwn(message, 'tool_calls') || Object.hasOwn(message, 'function_call') ||
                                    ['tool_calls', 'function_call'].includes(choice.finish_reason) ||
                                    typeof message.content !== 'string' || !message.content.trim()) return finish('CHAT_RESPONSE');
                                finish(null, message.content);
                            } catch { finish('CHAT_RESPONSE'); }
                        });
                    });
                    req.on('error', () => finish('CHAT_TRANSPORT'));
                    req.end(body);
                } catch { finish('CHAT_TRANSPORT'); }
            });
        },
        close() {
            closed = true;
            for (const finish of active) finish('CHAT_CLOSED');
        }
    };
}

module.exports = { createCompanionChatProvider };
