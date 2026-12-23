# Per-attempt connection URL provider (`resolveUrl`)

Deployments that admit WebSocket upgrades with single-use URL credentials
(signed tickets, short-lived grants, or edge-minted tokens) cannot reuse a
static `url` across reconnects: the first handshake consumes the credential, so
every subsequent reconnect needs a fresh URL.

In TypeScript, `ConnectOptions` is a union. To add application fields, use
`type AppOptions = ConnectOptions & { label: string }`. For options stored in
a variable, use `const options = { url, refreshOnUnauthorized: false } satisfies ConnectOptions`
to retain the literal `false` type. Enabling refresh requires a URL provider.

Pass `resolveUrl` to `connect()` to mint a fresh `ws:` or `wss:` URL on every
connect and reconnect attempt.

```js
import { connect } from "svelte-adapter-uws/client";

connect({
  async resolveUrl({ attempt, signal, lastCloseCode, lastCloseReason }) {
    const res = await fetch("/api/ws-ticket", {
      method: "POST",
      credentials: "include",
      signal,
    });
    if (res.status === 401 || res.status === 403) {
      return { status: "terminal", reason: "unauthorized" };
    }
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get("retry-after"));
      return {
        status: "unavailable",
        retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
      };
    }
    if (!res.ok) return { status: "unavailable" };
    const { url } = await res.json();
    return { status: "ok", url };
  },
});
```

## RPC-only clients

`connectCore(options)` accepts the same options as `connect()` and opens the
same singleton. Use it for `send()`, `sendQueued()`, `sendSerialized()`, and
`onRequest()`. The connection also exposes status, failure, overload and
revocation stores, and `close()` for shutdown.

Import `connectCore` from `svelte-adapter-uws/client` in bundles that only send
messages and answer requests. To defer topic code until a view needs it, import
`connectCore` from `svelte-adapter-uws/client/core` and dynamically import
`svelte-adapter-uws/client` in that view. The view's `on()` subscribes using the
already-open socket.

## Option validation and precedence

- `url` and `resolveUrl` are mutually exclusive: supplying both throws a
  `TypeError` so static and per-attempt configuration cannot silently shadow
  each other.
- `resolveUrl` must be a function when provided; otherwise `connect()` throws a
  `TypeError`.
- `refreshOnUnauthorized` must be a boolean. The default, `false`, works
  with either endpoint. Setting it to `true` without `resolveUrl` throws a
  `TypeError`.
- Like `url`, `resolveUrl` bypasses the `window` check so it works in non-DOM
  and native environments, and `ready()` waits for the connection to open (or
  rejects if the connection ends permanently).
- With `auth` and `resolveUrl`, the browser preflights against the page origin and
  calls the provider on success. A non-DOM environment calls the provider
  directly. The resolved endpoint's server applies its upgrade origin policy
  and the browser applies that endpoint's cookie policy.

## Provider context (`ResolveUrlContext`)

Each invocation receives:

- `attempt` (`number`) starts at `0` and resets on successful open.
  Consecutive retries use `1`, `2`, and so on. Browser wake events keep the
  remaining retry budget.
- `signal` (`AbortSignal`): aborted whenever the attempt is canceled by
  `close()`, `simulateOffline()`, `pagehide`, `freeze`, browser `offline`, or the
  15-second per-attempt timeout. Forward `signal` to `fetch()`.
- `lastCloseCode` (`number`): the most recent WebSocket close code, or `0`
  before any close since the last open.
- `lastCloseReason` (`string`): the most recent WebSocket close reason, or `''`
  before any close since the last open.

## Typed outcomes (`ResolveUrlResult`)

`resolveUrl` may return synchronously or asynchronously:

- **`string` (shorthand for `{ status: 'ok', url }`)** or **`{ status: 'ok', url }`**:
  Opens the socket to `url`. The client validates that `url` parses with
  `ws:` or `wss:` and has no `#fragment`. Invalid URLs degrade to `unavailable`
  without opening a socket or echoing the URL.
- **`{ status: 'refetch', delayMs? }`**:
  The credential expired or must be re-minted. Transitions `status` to
  `'disconnected'`, sets `failure` to
  `{ kind: 'url-provider', class: 'RETRY', status: 'refetch', ... }`, and
  schedules a bounded retry. When `delayMs` is omitted, the normal exponential
  backoff applies. When `delayMs` is a non-negative finite number, it is clamped
  to `[0, 300000]` ms and honored for up to three consecutive refetches without
  an open socket, after which exponential backoff applies so a broken loop
  cannot tight-spin. Every refetch counts toward `maxReconnectAttempts`.
- **`{ status: 'unavailable', retryAfterMs? }`**:
  The credential issuer or network is temporarily unavailable. Transitions
  `status` to `'disconnected'`, sets `failure` to
  `{ kind: 'url-provider', class: 'RETRY', status: 'unavailable', ... }`, and
  schedules bounded reconnect backoff with `retryAfterMs` (clamped to
  `[0, 300000]` ms) as a floor. Up to a quarter of it is added at random, so
  that clients told the same time do not return together.
- **`{ status: 'terminal', reason? }`**:
  Stops automatic retries immediately, sets `status` to `'failed'`, sets
  `failure` to
  `{ kind: 'url-provider', class: 'TERMINAL', status: 'terminal', ... }`, and
  rejects pending `ready()` promises. Wake events (`online`, `visibilitychange`,
  `resumeOnline`) never revive a terminal connection; call `close()` and then
  `connect()` once the user has re-authenticated.
- **Throws, rejections, timeouts, and malformed return values**:
  Any thrown error, rejected promise, malformed object, or provider that does
  not settle within 15 seconds (even if it ignores `ctx.signal`) is treated as
  `unavailable` with bounded backoff so the state machine never hangs.

## Lifecycle and cancellation guarantees

- Calling `close()` or `simulateOffline()`, freezing the page (`freeze`) or
  entering the back/forward cache (`pagehide`) immediately aborts
  `ctx.signal` and invalidates the active
  attempt generation. A late resolution from a canceled or timed-out attempt
  never opens a second WebSocket or mutates `status`, `failure`, or retry
  timers.
- Subscriptions, replay recovery offsets, `sendQueued()`, liveness probes,
  drain advisories, and tab-visibility suspend/resume work identically to a
  static `url`.
- [Cursor canvases](./plugins.md#canvas-rendering-worker-offload) in `auto` mode
  use this connection and render on the main thread. Explicit `worker` mode
  requires a reusable WebSocket URL and throws at `mount()` with a provider.

## Failed browser upgrades and close-contract compatibility

- **Failed browser upgrades**: Per the WebSocket API, browsers do not expose
  the HTTP status code of a rejected upgrade (such as `401` on a spent or
  expired ticket) - the client observes only a generic `1006` close. The client
  does not guess an auth failure from `1006`; it applies bounded backoff and
  invokes `resolveUrl` again with `{ lastCloseCode: 1006, lastCloseReason: '' }`
  so the HTTP credential issuer can decide whether to mint a fresh URL or
  return `{ status: 'terminal' }`.
- **Grant expiry vs revocation**:
  - Revocation (`4403`, with or without a registered token from
    `svelte-adapter-uws/connection`) and policy violation (`1008`) are **always
    terminal** and never re-invoke `resolveUrl`. A `4403` carrying a token sets
    the `revoked` store as usual.
  - By default (`refreshOnUnauthorized: false`), `4401` also stays strictly
    terminal per [PROTOCOL.md section 3.7](../PROTOCOL.md#37-errors). A server
    signaling a refreshable grant expiry closes with retry-class `4000` (for
    example `ws.end(4000, 'grant_expired')`), which invokes `resolveUrl` with
    `lastCloseCode: 4000` and `lastCloseReason: 'grant_expired'`. WebKit on
    Linux reports close codes 1012 to 1014 as 1006 without a reason.
  - Deployments whose server closes an expired grant with `4401` while
    reserving `4403` for permanent revocation can opt in with
    `connect({ resolveUrl, refreshOnUnauthorized: true })`: `4401` then
    schedules bounded backoff and re-invokes `resolveUrl` with
    `lastCloseCode: 4401`, while `4403` and `1008` remain strictly terminal.

## Privacy and credential hygiene

The client never stores the resolved single-use URL on the connection object
and never writes the URL, its query string, or raw provider error objects to
console output (even with `debug: true`), diagnostics, or the `failure` store.

## Capability detection

Libraries that support older adapter clients can detect `resolveUrl` support
through a namespace import without failing to link:

```js
import * as adapterClient from "svelte-adapter-uws/client";

const supportsResolveUrl = adapterClient.features?.resolveUrl === true;
```

## Migrating TypeScript wrappers

`ConnectOptions` distinguishes a static URL from a URL provider. Use
`type AppOptions = ConnectOptions & { label: string }` to add fields.
An interface cannot extend the whole union. A class can implement one
branch, as `Settings` does below.

Apply `Omit` or `Pick` to each branch individually. Applying either directly
to the union loses the relationship between `url` and `resolveUrl`.
For a partially assembled object, keep shared fields separate until you
know which endpoint to use. `configure` also handles two optional arguments
and avoids assigning a provider to an object already inferred as static.

```ts
import { connect, type ConnectOptions, type ResolveUrlProvider } from 'svelte-adapter-uws/client';

type WithoutAuth<T> = T extends unknown ? Omit<T, 'auth'> : never;
function openWithAuth(options: WithoutAuth<ConnectOptions>) {
	return connect({ ...options, auth: true });
}

type EndpointOf<T extends ConnectOptions> =
	T extends unknown ? Pick<T, 'url' | 'resolveUrl'> : never;
function openEndpoint(endpoint: EndpointOf<ConnectOptions>) {
	return connect(endpoint);
}

type StaticOptions = Extract<ConnectOptions, { resolveUrl?: undefined }>;
class Settings implements StaticOptions {
	url = 'wss://example.test/ws';
}

function configure(url?: string, resolveUrl?: ResolveUrlProvider): ConnectOptions {
	if (resolveUrl && url !== undefined) throw new TypeError('Choose a single endpoint');
	return resolveUrl ? { resolveUrl } : { url };
}
```

Use `Partial<StaticOptions>` when only the static branch is in play.
For dynamic options, supply the provider when creating the final object,
for example `{ ...defaults, resolveUrl } satisfies ConnectOptions`. A variable
typed as `Partial<ConnectOptions>` alone cannot promise that a refresh has
a provider. Keep a static `refreshOnUnauthorized` flag literal with
`satisfies ConnectOptions` or omit it.
