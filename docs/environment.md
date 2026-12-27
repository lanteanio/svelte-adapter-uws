# Environment variables

[Package overview](../README.md) | [Public entry points](./entry-points.md)

All variables are set at **runtime** (when you run `node build`), not at build time.
Set `envPrefix` to a string such as `'MY_APP_'` in your adapter options
to read `MY_APP_PORT` instead of `PORT`. The default is `''`. With a
prefix, the built server rejects unknown names starting with it.

The Vite plugin uses that same prefix. For instance, set `MY_APP_ORIGIN`
to pin the development authentication URL and same-origin checks.
Bare `ORIGIN` is ignored in that configuration.

Four settings are flags. Use `0` for off and `1` for on.

| Flag | Default | Changed only by |
| --- | --- | --- |
| `PROXY_PROTOCOL`, `WS_DEBUG`, `RESTART_ON_STATE_DIVERGENCE` | off | `1` |
| `SSL_WATCH` | on | `0` |

Every other value leaves the default in place, `PROXY_PROTOCOL=true` and
`SSL_WATCH=false` included. The server starts and warns once, naming the
setting, unless the value is empty or the word for the default (`false` for the
first three, `true` for `SSL_WATCH`).

`RECONNECT_DISPERSAL_MS` defaults to 5000 when empty or unset. Use whole
milliseconds. For compatibility the server reads the leading decimal integer
with `parseInt(value, 10)`, so ` 12ms` and `12.5` both give 12. A negative
result, a missing number or a result outside the finite number range gives
5000 with a warning. The cluster primary reads these five settings again after
`primaryInit`, before it starts workers.

## Server settings

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address. `::` listens on IPv6 and, on most systems, IPv4 as well; an IPv4 client is still reported as its IPv4 address, and IPv4 entries in `TRUSTED_PROXIES` match it |
| `PORT` | `3000` | Listen port |
| `ORIGIN` | _(derived)_ | Fixed origin (e.g. `https://example.com`). Required for same-origin WebSockets unless you use native TLS, a trusted `HOST_HEADER` or an authenticating `upgrade()` hook. |
| `CANONICAL_HOST_ALIASES` | _(disabled)_ | Comma-separated host authorities redirected to `ORIGIN` with 308 before static, prerendered and SSR handling. Example: `www.example.com,preview.example.com:8443`. Matching ignores case and preserves explicit ports; no wildcards. `ORIGIN` must be an HTTP(S) origin without credentials, path, query or fragment and cannot be listed as an alias. |
| `SSL_CERT` | - | Path to TLS certificate file |
| `SSL_KEY` | - | Path to TLS private key file |
| `SSL_CIPHER_POLICY` | `aead` | TLS 1.2 ECDHE AEAD-only cipher policy; `compatibility` explicitly retains native defaults. TLS 1.3 is unchanged. An empty or unknown value stops startup, even without TLS configured. |
| `SSL_WATCH` | `1` | Hot-reload the cert on disk change (SNI swap, no restart); `0` disables |
| `SSL_RELOAD_DEBOUNCE_MS` | `500` | Debounce (ms) for the cert-reload watcher |
| `SSL_SNI_HOSTS` | _(cert SAN)_ | Comma-separated SNI host override for cert hot-reload |
| `PROTOCOL_HEADER` | - | Header for protocol detection (e.g. `x-forwarded-proto`) |
| `HOST_HEADER` | - | Header for host detection (e.g. `x-forwarded-host`) |
| `PORT_HEADER` | - | Header for port override (e.g. `x-forwarded-port`) |
| `ADDRESS_HEADER` | - | Header for client IP (e.g. `x-forwarded-for`) |
| `XFF_DEPTH` | `1` | Position from right in `X-Forwarded-For`, counted across every `X-Forwarded-For` line of the request (a proxy that appends its own line per hop, as HAProxy's `option forwardfor` does, is counted the same as one comma-joined line). Trailing `:port` on IPv4 and brackets/optional `:port` on IPv6 are stripped from each entry (non-address tokens such as `unknown` stay verbatim and count as unlisted). With `TRUSTED_PROXIES` set, the resolver walks present entries from the right up to `XFF_DEPTH` and returns the first unlisted hop, falling back to the effective transport address only if every entry in a short chain is listed; without `TRUSTED_PROXIES`, a chain shorter than `XFF_DEPTH` falls back to the effective transport address |
| `TRUSTED_PROXIES` | - | Comma-separated proxy IPs/CIDRs; when set, PROXY protocol is honored only from a listed peer, `ADDRESS_HEADER` only when the peer, the PROXY-protocol source and each `X-Forwarded-For` entry `XFF_DEPTH` skips are listed, and `HOST_HEADER`, `PROTOCOL_HEADER` and `PORT_HEADER` only when the peer and the PROXY-protocol source are listed. A nonempty value naming no proxy stops startup |
| `PROXY_PROTOCOL` | - | `1` accepts a PROXY protocol v2 preamble as the client address (combine with `TRUSTED_PROXIES`) |
| `BODY_SIZE_LIMIT` | `512K` | Max request body size in bytes. Supports `B`, `K`/`KB`, `M`/`MB`, and `G`/`GB` with powers of 1024 for the larger units. A complete numeric literal takes precedence, so `0xBB` is 187 bytes. |
| `SHUTDOWN_DELAY_MS` | `0` | Milliseconds to keep serving after readiness flips to 503, so a load balancer can deregister this instance before its sockets close. Only applies to `SIGTERM` / `SIGINT` (in cluster mode the primary waits it once for the whole fleet). `0` is right for a single server. [Several servers behind a proxy](./proxies.md#several-servers) need more |
| `SHUTDOWN_TIMEOUT` | `30` | Seconds the whole shutdown sequence may take, measured from the end of `SHUTDOWN_DELAY_MS`: the `shutdown` hook, the in-flight request drain, the `dispose` hook with the `close` hooks it waits for, and the `sveltekit:shutdown` listeners share this one budget. When it expires the close path continues, the phase that ran out is named in the log, and the process exits. `0` means no budget at all - every phase is awaited for as long as it takes, so a hook that never settles holds the process until a second stop signal or the supervisor forces it to exit |
| `RECONNECT_DISPERSAL_MS` | `5000` | Graceful-shutdown reconnect dispersal window (ms); `0` disables the advisory |
| `CLUSTER_WORKERS` | - | Number of worker threads (or `auto` for CPU count) |
| `CLUSTER_MODE` | _(auto)_ | `reuseport` (Linux default) or `acceptor` (other platforms) |
| `CLUSTER_RELAY_RING_KB` | `256` | Shared-memory relay ring size per direction per worker (KB). The cross-worker publish fan-out rides SharedArrayBuffer rings instead of structured-clone `postMessage`; `0` falls back to `postMessage`, whose queues carry no per-worker spill ceiling - the two rows below it describe the ring only, while `CLUSTER_RELAY_MAX_FRAME_KB` applies to both |
| `CLUSTER_RELAY_MAX_PENDING_KB` | `4096` | Maximum producer spill retained for one receiving worker after its relay ring fills (KB). Crossing it quarantines and cleanly restarts that lagging worker instead of growing the primary without bound |
| `CLUSTER_RELAY_MAX_PENDING_MS` | `5000` | Maximum age of the oldest producer spill for one receiving worker (ms). A small spill that remains stuck past this ceiling triggers the same quarantine even without another publish. Measured from the last time that worker made drain progress, so a worker that is behind but still reading is not quarantined for being slow. A worker still booting is not judged at all: the primary hands it no relay frames until it reports its reader live, so its ring stays empty however long its `init` hook takes |
| `CLUSTER_RELAY_MAX_FRAME_KB` | `CLUSTER_RELAY_MAX_PENDING_KB` | Maximum size in KB of one serialized relay envelope. Refused `publish` and `batched` frames still reach local subscribers. A refused `relayCoalesced` reaches no worker. See [relay limits](#relay-limits). Set `0` to disable. |
| `RESTART_ON_STATE_DIVERGENCE` | - | Set to `1` to terminate a worker the primary detects as diverged (see [Cross-worker state-divergence detection](./clustering.md#cross-worker-state-divergence-detection)). Default: log + metric only |
| `STATE_HASH_EPOCH_MS` | `0` | Width in milliseconds of the interval the cluster primary uses to group worker state hashes. `0` uses twice the worker's reporting interval. Set `websocket.stateHashIntervalMs` to enable reporting. |
| `WORKER_BOOT_TIMEOUT_MS` | `60000` | Clustered mode: how long a worker may run its `init` hook before the primary treats a non-acking boot as wedged and escalates the slot. A healthy async init keeps acking the primary's heartbeats and is never affected regardless of how long it takes; only a boot that blocks the event loop (a sync loop / native hang) and stops acking hits this deadline. `0` disables it; a value below two heartbeat intervals (20s) is raised to that floor |
| `WS_DEBUG` | - | Set to `1` to enable structured WebSocket debug logging: one line per upgrade outcome (`runtime.websocket-upgrade.admitted` with a keyed reference to the session (`sessionRef`, the same for a `resume` handled by the same worker) and whether admission pacing deferred it, `.refused` with the HTTP status and the refusing gate, `.aborted` when the client left while the upgrade waited), each carrying only the request id and an address class, with `addressSource` saying whether it is the transport peer's (refusals before the headers are read) or the client address the proxy settings resolve, plus open, close, subscribe and publish |

## Request head size

`UWS_HTTP_MAX_HEADERS_SIZE` is the largest request head in bytes: the request
line and all headers together, of pages and WebSocket handshakes alike. The
default is `16384`, as in Node. Raise it when a login splits a large session
over several cookies. A larger head is answered `400` with uWebSockets.js 20.72
(`431` with older versions) before the adapter runs, so no log line shows it.

uWebSockets.js reads this variable itself, so `envPrefix` does not apply to its
name. An empty value counts as not set. Any other value that is not a positive
whole number stops the start.

## Relay limits

`CLUSTER_RELAY_MAX_FRAME_KB` limits one outbound envelope. The pending
limits control what a receiving worker can queue. Both use serialized
UTF-8 bytes. Small envelopes need only a string length check.

A sender decides once per publish, even without the rings. Each refusal
reports `cluster-relay.frame-refused` without consuming a relay ordinal,
creating a remote gap or changing a topic epoch.

When raising the frame limit, allow several times the largest frame in
`CLUSTER_RELAY_MAX_PENDING_KB`. With the default one-to-one relationship,
one large frame can occupy most of a worker's spill budget. More traffic
may exhaust it while the worker is still draining.

## Graceful shutdown

Readiness, liveness and accepting new connections are three separate things, and the shutdown sequence moves them at three different moments.

The signal has to reach the server, and whoever sends it has to wait long enough. `npm start`
and PM2 often fail one of the two, see [Start and stop](./deployment.md#start-and-stop).

On `SIGTERM` or `SIGINT`, the server:

1. Reports **not ready** - `readinessCheckPath` (default `/readyz`) answers `503` with the body `draining`, so a load balancer stops routing new work here. The server keeps accepting and serving; liveness (`healthCheckPath`, default `/healthz`) keeps answering `200`, so a liveness probe never restarts an instance that is shutting down on purpose.
2. Waits `SHUTDOWN_DELAY_MS` (default `0`) for that readiness change to propagate to the balancer. The listener stays open. Ordinary HTTP/1.1 responses that start during shutdown signal `Connection: close`, overriding any static keep-alive header. Downloads already sending their bodies keep their original headers.
3. Runs the `hooks.ws` `shutdown` hook, then closes the listen socket and sends every WebSocket client a clean `1001 Going Away`. From the start of the hook a new WebSocket upgrade, or one still waiting for the `upgrade` hook, gets `503` with a `Retry-After` of a few seconds that varies between clients, so they do not all return at once. HTTP requests are still served, also those that arrive while the listen socket closes. For them the server takes all waiting connections before it closes the socket, and waits 20 ms afterwards for what the last ones send. While new connections keep coming, taking them goes on for up to 2 seconds, but never longer than a quarter of the `SHUTDOWN_TIMEOUT` that is left.
4. Waits for in-flight SSR work and pending HTTP responses, including static downloads and replies waiting for a request body to finish. Admin requests stay outside this wait. On SSR and admin requests, `request.signal` aborts on a client disconnect for GET and HEAD, and while a request body is still arriving. Once a body has arrived in full, including a form post without fields, a disconnect leaves the signal active so the action can finish. When the shutdown budget runs out, the signal aborts with a reason naming the shutdown even if the body arrived in full.
5. Runs the `hooks.ws` `dispose` hook, if there is one. It starts once every `close` hook has finished, the promises they returned included, so this is the place to stop what those hooks use.
6. Runs the `sveltekit:shutdown` listeners on `process` and **awaits** them, so a database pool close or a final durable write completes before the process goes away.
7. Closes the connections that are still open and exits. An answer that was handed to the operating system still reaches a client that reads it later.

Steps 3 to 6 share ONE budget, `SHUTDOWN_TIMEOUT` seconds (default 30), which starts after the delay in step 2. Application code runs in steps 3 to 6, and none of it can hold the process past that budget: when it expires the sequence continues, the phase that ran out is named on stderr, and the exit still happens.

The hook and the listeners receive an `AbortSignal` and the deadline, and each request still open has its own `request.signal` aborted, so all of them can give up cleanly on their own terms.

Set `SHUTDOWN_TIMEOUT=0` to remove the automatic deadline: every phase is awaited to completion, and the hook receives `signal: null, deadline: null`. A hook that never settles holds the process until an operator forces it to exit, so the server logs that it is running without a budget.

A second `SIGTERM` or `SIGINT` forces shutdown, including during initialization or the load-balancer delay. It aborts outstanding request signals, bypasses unfinished hooks and cleanup, and exits with status 1. In a cluster, workers first close their own native handles; a worker that cannot respond reaches the existing five-second `SIGKILL` fallback. The first signal retains the normal graceful shutdown behavior.

Readiness stays `503` during **startup**. A single process or a reuseport worker starts listening before it calls `init`. Clients that reach it directly can connect and [subscribe during initialization](./hooks.md#wire-subscribe-authorization). Readiness requires `init` to resolve and any configured warmup to finish. An acceptor worker receives its first connection only after those steps. If `init` throws, readiness never turns green. The 503 body is `starting` while booting and `draining` once shutdown has begun.

Connected WebSocket clients are advised to reconnect on a jittered schedule before the socket closes, so a draining node's clients scatter across `RECONNECT_DISPERSAL_MS` (default 5000ms) instead of all reconnecting at once and stampeding the replacement node. Set `RECONNECT_DISPERSAL_MS=0` to restore the exact legacy shutdown.

To drain a node without shutting it down (e.g. ahead of a rolling deploy), call `platform.adviseReconnect({ windowMs })` yourself - it broadcasts the advisory (optionally to a `filter`ed subset) and returns the count advised.

```js
// Register once in server code, for example in src/hooks.server.js.
import { onShutdown } from "svelte-adapter-uws/shutdown";

const dispose = onShutdown(async (reason, { signal, deadline }) => {
  console.log(`Shutting down: ${reason}`);
  await db.close();
});
```

The built server awaits this listener after the request drain. Call `dispose()` to
unregister it. `signal` and `deadline` are both `null` when `SHUTDOWN_TIMEOUT=0`.
Existing `process.on("sveltekit:shutdown", listener)` registrations still work.

```js
// Or, closer to the app, in src/hooks.ws.js - this one runs BEFORE the socket
// closes, which is where flushing app state belongs.
export async function shutdown({ platform, reason, signal, deadline }) {
  await flushMetrics({ signal });
}

// Runs once the close hooks and the last requests are done with the bus.
export async function dispose() {
  await bus.close();
}
```

### A stop while `init` runs

This is about the `init` hook of `hooks.ws`, not the one of `hooks.server.js`. The shutdown starts at
once, but before step 3 it waits up to 5 seconds for `init`, so that one that is nearly through can
finish. The wait counts against `SHUTDOWN_TIMEOUT` and takes at most half of it. With
`SHUTDOWN_TIMEOUT=0` there is no limit. A server that is stopping does not report ready when `init`
finishes.

If `init` is not done by then, or has thrown, the server goes on without it: the
`shutdown` and `dispose` hooks do **not** run, because what they undo is not complete. Everything else
happens as above, and the exit code is 0. An error of `init` is logged as
[`ws.init-hook.threw`](./errors.md#adapter-err-ws-init-hook-threw). In a cluster each worker does this for itself. A stop while
`primaryInit` runs ends the process at once.

Code in `init` can register its own cleanup for each thing it has opened, before it
waits for the next one. These listeners run in step 6 in every mode, also when `init` never finishes.
`init` itself goes on meanwhile, so a listener waits for work that still needs what it closes:

<!-- doc-code: ambient names="takeLock,migrate" -->
```js
// src/hooks.ws.js
import { onShutdown } from "svelte-adapter-uws/shutdown";

export async function init() {
  const lock = await takeLock();
  const work = migrate();
  onShutdown(async () => {
    await work.catch(() => {});
    await lock.release();
  });
  await work;
}
```

This way a long migration gets the whole `SHUTDOWN_TIMEOUT` instead of 5 seconds. Set that to what it
may take, and let the supervisor wait longer than that before it kills. A migration that never ends
holds the server until `SHUTDOWN_TIMEOUT`, and the lock is then not released.

To end a wait at once, listen for the signal itself with `process.once("SIGTERM", ...)` and
`"SIGINT"`, and throw, or return if `shutdown` can undo what is there. That works in a single
process only: Node delivers no signals to worker threads, so there the 5 seconds apply. An `init`
that blocks the event loop, for example in a long synchronous loop, cannot be stopped this way.

## Examples

```bash
# Simple HTTP
node build

# Custom port
PORT=8080 node build

# Behind nginx (single host)
HOST=127.0.0.1 ORIGIN=https://example.com ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 node build

# Behind a proxy serving multiple host names (proxy must refuse unknown hosts)
HOST=127.0.0.1 PROTOCOL_HEADER=x-forwarded-proto HOST_HEADER=x-forwarded-host ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 node build

# Native TLS
SSL_CERT=./cert.pem SSL_KEY=./key.pem node build

# Everything at once
SSL_CERT=./cert.pem SSL_KEY=./key.pem PORT=443 HOST=0.0.0.0 BODY_SIZE_LIMIT=10M SHUTDOWN_TIMEOUT=60 node build
```

## Rotate TLS certificates

The adapter watches for changes to your certificate and key. Set
`SSL_WATCH=0` to disable this. An update keeps the listener and all WebSockets
open.

1. The boot certificate remains in the default TLS context. Clients
   without SNI or with unmatched SNI keep using it until restart.
2. When a renewed certificate has a different fingerprint, the server
   validates the certificate and key, then registers its SAN hosts for
   SNI with the same routes. Matching handshakes use the new certificate.
3. In a cluster, the primary broadcasts the reload. Each worker checks
   the files and fingerprint again before switching.

The first renewal after a start closes no connection. Each later one closes the
HTTP connections that were opened with SNI since then, because uWebSockets.js
cannot replace a certificate under them. Browsers and proxies open new ones on
their own. The server waits up to 10 seconds for a moment in which no request is
waiting for its answer, then it closes them all the same. So a large download, an
event stream or another answer that takes longer can be cut off, and on a busy
server also a short one. A client can go on with a cut download by a range request.
A second renewal within 16 seconds of the first waits until they are over.

A change in the folder of `SSL_CERT` is seen at once. The status of both files
is also compared once a minute. That covers a key in another folder, links to
files in another folder and network folders, so certificate and key can arrive
in either order. Reading a file's status needs no right to list its folder.
If something other than a regular file takes the place of one, such as a named
pipe, the server keeps the old certificate and warns once.

Allow filesystem watching on both the certificate directory and its
parent. The parent watch detects directory removal, movement or replacement.
If watching fails, the server reports it and relies on the check every minute.

A failed validation or swap keeps the previous certificate in service.
Readiness stays unchanged. If watching or reloading is degraded and the
served certificate expires within 14 days, the server reports its expiry
and remaining validity on stderr every hour.
