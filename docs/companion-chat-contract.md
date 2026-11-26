# Opt-in companion chat transport (core only)

Status: **not wired to any route, session, browser, environment variable, or deployment**. Importing the module does not connect. Construction is disabled unless `enabled === true`; there is no default endpoint or model. Tests contact only synthetic ephemeral loopback HTTP servers, not an installed model.

## Preserved original contract

Inspected `src/main/llm.js`: its disabled local default references Ollama's OpenAI-compatible `/v1/chat/completions`, not native `/api/chat`. `sendChatMessage` sends `model`, a system message followed by conversation messages, `max_tokens: 200`, and `temperature: 0.8`, and returns `{ content }`. This adapter preserves that basic JSON chat protocol, short Radgotchi persona, generation settings and caller-owned text history. It does **not** import the legacy module (which imports skill loading and desktop integrations), restore global memory, fabricate XP/vitals, expose configuration profiles or allow skill rounds. Compatibility here is source-contract evidence plus fixtures, not a live Ollama qualification or a claim about an owner's installed version.

No native Ollama NDJSON or incremental SSE output is supported. Requests explicitly use `stream: false`. HTTP chunked responses are incrementally byte-counted and assembled within the cap before JSON parsing; SSE/NDJSON content types are refused. No partial output escapes before complete validation. Tool/function-call responses are refused even when accompanied by text. Plain text containing code, HTML or commands is returned **only as inert text**, never interpreted or executed. The eventual UI must render with `textContent`, not HTML or an executable markdown bridge.

## Backend-only API

```js
const { createCompanionChatProvider } = require('./src/main/companion-chat-provider');
const provider = createCompanionChatProvider(); // disabled, no I/O
// Future trusted server construction must supply all owner values below.
// await provider.chat({ prompt, history, signal }); -> { content: string }
// provider.close(); // permanent, idempotent; aborts active requests
```

For enabled construction the owner must supply:

- `enabled: true` as an explicit boolean (strings do not enable).
- `endpoint`: the **complete canonical** `http://` or `https://` URL, with the exact port and `/v1/chat/completions` path. No credentials, query, fragment, alternate path, implicit rewriting, hostname, public address or link-local address. Default ports must be omitted because URL canonicalization removes them. IPv4 must use canonical dotted decimal; IPv6 is limited to `[::1]`.
- `model`: the exact installed model identifier (1–128 characters; starts alphanumeric, remaining characters alphanumeric or `._:/-`). No model discovery, downloading, auto-selection or wildcard matching.
- `allowedModels`: backend-controlled array containing that exact model. No per-request model selection. Owner must independently confirm installation and protocol support.
- `allowPrivateNetwork: true` **only if** the fixed literal endpoint uses RFC1918 IPv4. Otherwise only `127.0.0.1` and `[::1]` are accepted. This flag is a trust acceptance for the one configured endpoint, not permission for browser-selected private URLs.
- Optional `limits` may lower the following defaults/absolute ceilings; positive safe integers only, unknown limit keys rejected:

| Key | Ceiling/default | Meaning |
| --- | ---: | --- |
| `promptBytes` | 8192 | UTF-8 prompt text |
| `historyBytes` | 32768 | Sum of UTF-8 history content |
| `historyMessages` | 24 | Prior messages |
| `requestBytes` | 65536 | Entire encoded JSON request, including system message/escaping |
| `responseBytes` | 65536 | Entire raw JSON response body, not just assistant content |
| `timeoutMs` | 30000 | Absolute transport deadline, including connect, headers and body |
| `concurrency` | 2 | Active requests per provider instance; no queue |

Response headers are separately capped at 8192 bytes. Compression is refused; no decompression bombs. The generation token setting is a request hint, not a trusted provider-side resource guarantee. Timeouts are Node event-loop deadlines, not real-time guarantees if the process is blocked. Cancellation destroys the local request/socket; it cannot guarantee that a remote engine stops generating.

`chat` accepts only `{ prompt, history?, signal? }`. `prompt` is a nonblank string; history is an array of `{ role: 'user' | 'assistant', content: string }`, with no additional fields. Browser endpoint/model overrides, system/tool roles, attachment arrays, images and tool specifications are refused. `signal` is a server-created `AbortSignal`, not a JSON request field. Inputs are projected to fresh message objects before I/O. Configuration is copied at construction, so later mutation cannot retarget a request. The adapter stores no conversation between calls and writes/logs nothing.

## SSRF, transport and proxy decisions

- No DNS resolution of configurable hostnames: literal addresses prevent DNS rebinding. Link-local metadata, public IPs, IPv4 shorthand/encoded forms and non-loopback IPv6 are denied. A fixed canonical path prevents using this client as a generic private HTTP proxy.
- Private IP access is deliberately opt-in because an authenticated browser must not gain arbitrary access to Docker/Dappnode control services. The operator must verify that the one endpoint is the intended text-only inference service and restrict network egress to that IP/port. RFC1918 by itself is not proof a service is trustworthy.
- Native Node HTTP(S), a fresh non-pooled agent per request, no cookie jar, no authorization headers, no user-provided headers, no forwarded browser credentials and **no environment HTTP(S) proxy support**. Redirects of every kind are refused, never followed.
- HTTP is plaintext even on a private LAN or bridge. Owner must accept confidentiality risk for that specific hop or use HTTPS. HTTPS uses normal Node certificate/IP validation; no insecure TLS override or custom CA option is exposed. A certificate needs the configured IP SAN. Hostname-only TLS deployments are intentionally unsupported by this core.
- If an owner puts a reverse proxy at the approved literal IP, the owner trusts its routing and downstream egress. The adapter cannot prevent that proxy from forwarding elsewhere or the provider from logging prompts. Proxy config, service isolation, provider logging/retention, access control and TLS trust must be reviewed separately. Container loopback is the application's namespace, **not** automatically the host or another Dappnode package.
- This core supports no provider secrets. A provider requiring API-key authentication needs a separately reviewed backend secret mechanism; do not pass secrets in the URL or chat history, reuse the UI session token, or log raw provider errors.

## Safe failure and later session binding

Rejections are `Error` objects with matching fixed `code`/`message` and no upstream cause/body: `CHAT_DISABLED`, `CHAT_CONFIG` (construction), `CHAT_INPUT`, `CHAT_BUSY`, `CHAT_TIMEOUT`, `CHAT_CANCELLED`, `CHAT_CLOSED`, `CHAT_TRANSPORT`, `CHAT_RESPONSE`, `CHAT_TOO_LARGE`. Never return/log stacks or original provider payloads from an eventual route. Errors cannot echo model, URL, prompt, remote exception or abort reason.

The parent integration must authenticate **before** invoking chat, enforce exact same-origin/CSRF policy, bound the incoming HTTP body before JSON parsing, create an abort controller for disconnect/logout/session expiry, and keep history scoped to the authenticated session/account. Do not trust a browser-supplied account identifier or reuse legacy global conversation persistence. Use one application-scoped provider to enforce its shared concurrency cap, plus per-user rate limits/fairness; constructing one provider per request would bypass the cap. The provider holds only active operations, not shared history. Call `close()` on shutdown; do not close the shared provider on a single user's logout—abort that user's requests instead.

No auth routes, server wiring, manifests, packaged asset allowlists or deployment settings are changed here. Browser streaming, live provider acceptance, model selection and owner endpoint enrollment remain intentionally pending.

## Synthetic verification

Run `node --test test/companion-chat-provider.test.js`. Fixtures cover disabled state; actual JSON request/response; isolated histories; endpoint/model/input misuse; UTF-8 byte limits; chunked response bounds and multibyte splits; tool/function-call refusal and inert command-like text; redirects without a target hit; safe protocol/network errors; header/body stalls; absolute drip deadline; cancellation; concurrency refusal; immutable configuration; socket/listener cleanup and permanent teardown. No live provider calls are part of this test.
