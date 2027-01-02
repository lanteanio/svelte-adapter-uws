# Adapter options

[Package overview](../README.md)

```js
adapter({
  // Output directory for the build
  out: "build", // default: 'build'

  // Precompress static assets with brotli, zstd and gzip
  precompress: true, // default: true

  // Prefix for environment variables (e.g. 'MY_APP_' -> MY_APP_PORT)
  envPrefix: "", // default: ''

  // Liveness probe, GET or HEAD - 200 whenever the process is up, even during a drain (false to disable)
  healthCheckPath: "/healthz", // default: '/healthz'

  // Readiness probe, GET or HEAD - 200 when ready, 503 during graceful shutdown so a load balancer drains this instance (false to disable)
  readinessCheckPath: "/readyz", // default: '/readyz'

  // Optional span provider module and incoming trace policy
  // tracing: "./src/lib/server/tracing.js",
  trustTraceparent: "always", // default: 'always', also 'proxy' or 'never'

  // WebSocket configuration
  websocket: true, // or false, or an options object (see below)
});
```

See [trace context](./observability.md#correlation-and-trace-context) for provider links and how `trustTraceparent` uses `TRUSTED_PROXIES`.

Choose a dedicated output directory such as `build` or `dist/server`. The adapter removes its previous contents before writing the build. A relative path resolves from the working directory where you run the build, even with a separate Vite root. Absolute paths and shared output folders such as `../../dist/web` work too. You can build through a linked parent directory. If the output itself is a link, the build replaces it with a directory. Empty paths, the project and working directories, and their parents are refused, also when written as another path to the same directory, such as `\\localhost\C$\app`. So are `.git`, `node_modules`, SvelteKit's `outDir` and the folders set in `kit.files`, such as `src` and `static`. Other folders with files of yours, such as `../api`, are not recognized.

Use booleans for `precompress` and `websocket`, or pass a WebSocket options object to enable a custom handler. For both switches, `null`, `''` and `0` turn the feature off.

In JavaScript, the number `1` and the strings `"true"`, `"1"`, `"yes"` and `"on"` also turn the feature on, ignoring case and surrounding whitespace. Any other nonempty string, including `"false"`, `"0"` or whitespace alone, fails the build. For an environment switch, use an explicit comparison such as `websocket: process.env.WEBSOCKET === 'true'` or `precompress: process.env.PRECOMPRESS === 'true'`.

An unrecognized option key (top-level or under `websocket`) is warned about and ignored, with a closest-match suggestion - a config carrying a newer version's key still builds on an older adapter. A recognized key whose value the option cannot honor fails the build instead, with an error naming what the option accepts.

The two probes answer different questions, and wiring them the other way round is the classic rolling-deploy outage:

- `healthCheckPath` is **liveness**: `200` for as long as the process runs, in every state including the whole drain. Wire a liveness probe here and nothing else.
- `readinessCheckPath` controls **routing**. It returns `503 starting` until `init` and boot warmup finish, `200 ready` while serving and `503 draining` once shutdown begins. Point the load balancer and the readiness probe here. A route of your own can read [`platform.ready`](./platform.md#platformready) instead. A single process or reuseport worker can already be [accepting connections](./environment.md#graceful-shutdown) during startup.

  **Boot warmup** renders `/` through the real SSR engine by default so the first routed request avoids a cold render. Every serving worker warms before reporting ready. Compute workers skip warmup. Set `warmup: { paths: ['/', '/dashboard'] }` to warm more routes or `warmup: false` to disable it. A warmup render runs your `hooks.server.js`. Call `platform.isWarmupRequest(event.request)` in the handle hook to skip per-visit side effects. If a render throws, the adapter logs the error and continues startup.

- Both answer `GET` and `HEAD` with `Cache-Control: no-store`, so no cache in between replays an old state.
- Accepting connections is neither: the socket stays open through the drain delay, so that the proxy can move on first. [Several servers](./proxies.md#several-servers) has the whole setup.
- Both probes, like every path the adapter answers ahead of your routes - the auth path, the waiting-room pages, the WebSocket path while an admission ceiling answers its GETs - are matched on the target **as sent**. A target that resolves or decodes onto one of them without being spelled as it, such as `/x/../healthz` or `/%68ealthz`, or that SvelteKit answers as a data or route-resolution request for one of them, such as `/healthz/__data.json`, is refused with `400` rather than handed to your router. So is any request target carrying a byte outside visible ASCII or a `#`, which RFC 9112 does not allow in a request line: send such characters percent-encoded, as browsers and HTTP libraries do.
- Application routing accepts origin-form targets such as `/app?view=full`. Other forms never reach the application router. The Vite plugin returns `400` for standard HTTP requests it receives with an asterisk-form or absolute-form target. The native parser can refuse a request before the adapter receives it.
- Because a mount is matched as sent, every mounted path (`healthCheckPath`, `readinessCheckPath`, `websocket.path`, `websocket.authPath`, `websocket.adminPath`, `waitingRoom.path` and `waitingRoom.admitCheckPath`) must be spelled the way a client sends it: the WHATWG URL spelling browsers, fetch and the `ws` client produce, with uppercase escapes. Write `/gesundheit-pr%C3%BCfung` rather than `/gesundheit-prüfung`, `/a%20b` rather than `/a b`, and a literal `%` as `%25`; a raw character clients encode, an escape in lowercase hex, an escape of a character clients send as it is (`%70`, `%2F`), a `%` that starts no escape, a tab, line feed or carriage return (which the URL parser drops, so no spelling can carry one), a `.` or `..` segment or a `\` fails the build with an error naming the option and the spelling to use. A segment may not start with `:` or `*`, which the router reads as a parameter and a wildcard; inside a segment both are plain characters (`/v1/items:get`). `websocket.adminPath` takes no escapes at all, because the guard that keeps encoded spellings out of the admin prefix reads ASCII escapes only: spell it with letters, digits and `- . _ ~ ! $ & ' ( ) * + , ; = : @ | [ ]`. Two exact mounts may not share a spelling and no mount may sit at or under `websocket.adminPath`, which answers every path beneath it; exact mounts may nest, and `/healthz` and `/healthz/` are two routes. A mount that is not in use - the WebSocket paths with `websocket: false`, the admin prefix when disabled, the waiting-room pages without an admission ceiling, a `healthCheckPath` of `false`, `null` or `''` - is not checked for overlaps. `createTestServer` applies the same rule to its own path options.

### WebSocket options

```js
adapter({
  websocket: {
    // Path for WebSocket connections
    path: "/ws", // default: '/ws'

    // Path to your custom handler module (auto-discovers src/hooks.ws.js if omitted)
    handler: "./src/lib/server/websocket.js", // default: auto-discover

    // Max message size in bytes (connections sending larger messages are closed)
    maxPayloadLength: 1024 * 1024, // default: 1 MB

    // Seconds of inactivity before the connection is closed.
    // 0 DISABLES the idle timeout entirely - a silent connection is then never
    // closed and holds its slot until the client goes away, so pair it with
    // upgradeAdmission.maxConnections if you set it.
    idleTimeout: 120, // default: 120

    // Max bytes of backpressure per connection before messages are dropped.
    // uWS defaults to 64 KB; this adapter uses 1 MB to handle pub/sub spikes.
    // Lower this if you expect many slow consumers.
    maxBackpressure: 1024 * 1024, // default: 1 MB

    // Close a connection that stays pinned over maxBackpressure instead of
    // shedding its frames forever - the bounded-recovery knob for a chronically
    // slow consumer that would otherwise wedge a worker. Default false keeps the
    // zero-config shed-and-continue behavior. Watch platform.pressure.maxBufferedBytes.
    closeOnBackpressureLimit: false, // default: false

    // Maximum ms a backpressured socket waits for drain so a deferred ws.end()
    // close frame can be written before escalating to a forceful ws.close().
    closeDrainTimeoutMs: 5000, // default: 5000

    // Enable per-message deflate. Default false (byte-identical to no
    // compression). `true` = SHARED_COMPRESSOR; a uWS constant (e.g.
    // uWS.DEDICATED_COMPRESSOR_4KB) for finer control. Applied per frame,
    // not blanket - see "WebSocket compression" below.
    compression: false, // default: false

    // Automatically send pings to keep the connection alive
    sendPingsAutomatically: true, // default: true

    // Seconds before an async upgrade handler is rejected with 504 (0 to disable)
    upgradeTimeout: 10, // default: 10

    // Sliding-window rate limit: max WebSocket upgrade requests per IP per window.
    // Prevents connection flood attacks. Uses a sliding window so a client cannot
    // double the effective rate by placing requests at a fixed-window boundary.
    // Set to 0 to disable.
    upgradeRateLimit: 10, // default: 10
    upgradeRateLimitWindow: 10, // window size in seconds, default: 10

    // Allowed origins for WebSocket connections
    // 'same-origin' - only accept where Origin matches Host and scheme (default)
    // '*' - accept from any origin
    // ['https://example.com'] - whitelist specific origins
    // Requests without an Origin header (non-browser clients) are rejected
    // unless an upgrade handler is configured to authenticate them.
    allowedOrigins: "same-origin", // default: 'same-origin'
  },
});
```

**`websocket.adminAuthAcknowledged`** (default `false`) silences the startup warning
when the adapter mounts your `admin(request)` handler under `websocket.adminPath`
(default `/__realtime`). Set it to `true` only after verifying that your handler
authenticates and authorizes requests. The flag changes logging only. To
disable the automatic mount, set `websocket.adminPath` to `false`.

### Vite plugin options

Pass these options directly to `uws()` in `vite.config.ts`. The plugin reads
the handler, both endpoint paths and `authorizeWireSubscribe` from the adapter.
If you also name a handler or path on the plugin, the two settings must agree.
Keep custom paths on the adapter so the production server uses them too. A
different `authorizeWireSubscribe` on the plugin applies to development only
and prints a warning. So does `true` or `'strict'` on the plugin when the adapter
does not set the option, because the build then uses its default.

For matching policies in development, repeat each other relevant setting at the
top level of `uws({ ... })`. For example, `adapter({ websocket: {
messageAdmission: limits } })` and `uws({ messageAdmission: limits })`
can share the same `limits` object. The last three options apply only to dev.

A build without the plugin bundles the handler on its own. `$env/static` then
follows the mode of the `vite build --mode` command. Add the plugin if the mode
comes from elsewhere, such as `mode` in `vite.config.js` or a script that calls
Vite's `build()`.

| Plugin option | Where to configure it | Production key | Development behavior |
| --- | --- | --- | --- |
| `handler` | Read from the adapter config | `websocket.handler` | Loads the handler module. By default looks for `src/hooks.ws` with a supported extension. |
| `path` | Read from the adapter config | `websocket.path` | WebSocket endpoint, default `/ws`. |
| `authPath` | Read from the adapter config | `websocket.authPath` | Authentication preflight POST endpoint, default `/__ws/auth`. Must differ from `path`. |
| `allowedOrigins` | Repeat on the plugin | `websocket.allowedOrigins` | Accept `'same-origin'` (default), `'*'` or an array of allowed origins. |
| `authPathRequireOrigin` | Repeat on the plugin | `websocket.authPathRequireOrigin` | Check the preflight request's origin or equivalent headers. Defaults to `true`. |
| `allowSystemTopicSubscribe` | Repeat on the plugin | `websocket.allowSystemTopicSubscribe` | Permit client subscriptions to reserved `__` topics. Defaults to `false`. |
| `allowNonAsciiTopics` | Repeat on the plugin | `websocket.allowNonAsciiTopics` | Allow non-ASCII topic names from clients. Defaults to `false`. |
| `authorizeWireSubscribe` | Read from the adapter config | `websocket.authorizeWireSubscribe` | With `upgrade` and no application subscription hook, grants are required by default. Choose `false`, `true` or `'strict'` for [client subscription authorization](./hooks.md#wire-subscribe-authorization). |
| `maxPayloadLength` | Repeat on the plugin | `websocket.maxPayloadLength` | Maximum inbound message size in bytes, default `1048576`. |
| `messageAdmission` | Repeat on the plugin | `websocket.messageAdmission` | [Limit application messages](#layered-admission-upgrade-path--message-path) on established connections. Off by default. |
| `egress` | Repeat on the plugin | `websocket.egress` | Set per-topic or per-tenant publish limits. Off by default. |
| `dashboard` | Set on the plugin only | None | [Loopback dashboard](./dev-dashboard.md) at `/__uws/dashboard` by default. Pass `false` to disable it or `{ path }` to move it. |
| `devSkipOriginCheck` | Set on the plugin only | None | Defaults to `false`. When enabled, skips the upgrade Origin check and Vite's Host policy on upgrades and authentication. Preflight keeps its Origin check unless `authPathRequireOrigin` is `false` as well. |
| `timeoutMs` | Set on the plugin only | None | Default timeout for `platform.request()` in dev, in milliseconds. Defaults to `5000`. |

### Backpressure and connection limits

These options control how the server handles misbehaving or slow WebSocket clients. `websocket.idleTimeout` accepts whole seconds from 8 through 960 inclusive, or `0` to disable the idle timeout and automatic ping. Its default is 120 seconds.

`closeOnBackpressureLimit` and `sendPingsAutomatically` accept `true` or `false`. Convert environment variable strings before passing either value. `sendPingsAutomatically` defaults to `true` in the native runtime. The test server keeps automatic native pings enabled, and Vite uses its own WebSocket implementation.

`maxBackpressure` accepts whole byte counts from 1 to 2147483647. Numeric `compression` constants must be integers from 0 to 2147483647, and boolean values are also accepted.

**`maxPayloadLength`** (default: 1 MB) - the maximum size of a single incoming WebSocket message. If a client sends a message larger than this, uWS closes the connection immediately (not just the message - the entire connection is dropped). Set this based on the largest message your application expects to receive. uWS's own default is 16 KB, which the adapter previously matched; the 1 MB default ships now to handle typical app payloads in a single frame without forcing chunked-upload frameworks into ~12 KB chunks (which the previous 16 KB cap did). For a stricter cap, pin an explicit value (e.g. `16 * 1024` for the uWS-matching 16 KB).

**`maxTopicSeqEntries`** (default: 1,000,000) - the ceiling on the per-topic sequence registries a worker retains (the publish counters and the highest-observed map). A high-cardinality topic scheme - a topic per user, per document, per match - previously grew these maps for the worker lifetime with only a one-shot warning. At the cap, inserting a new topic evicts the oldest entry that has no live subscribers and no open resume buffer, and both registries forget it together. Eviction is safe for a resuming client because a forgotten counter is never **reused**: the evicted value is carried in a bounded floor map, and once that map is full every floor in it collapses into a single high-water number, so a re-published topic always resumes above what any forgotten topic reached. A counter may therefore skip numbers; it never repeats one, no epoch changes, and no client is asked to rehydrate. The search for a victim is a bounded sweep that rotates whatever it passes over to the back, so a block of busy or subscribed topics cannot occupy the front of the registry indefinitely; when the sweep still finds nothing, the insert is admitted over the cap and the cardinality warning fires with the real size. Subscriber protection is best-effort - an exact-topic subscriber count does not see a wildcard subscription - and correctness does not depend on it, because the carried floor holds either way. In a **cluster**, eviction additionally takes only topics the cross-worker state reporter has judged quiet: a sibling worker that still holds a busy topic this worker forgot would otherwise read the difference as active divergence, which is the signal `RESTART_ON_STATE_DIVERGENCE` acts on. A topic is therefore unevictable until the reporter has judged it, which makes the effective clustered ceiling `maxTopicSeqEntries + newTopicsPerSecond * 2 * stateHashIntervalMs/1000` - two reporter intervals of arrivals, a full minute of them at the recommended 30s interval. Size the option with that second term in mind rather than from the cap alone. Note that a registry which rises above the cap **holds** that level rather than draining back to it: eviction is what stops further growth, not a compactor, so a gauge sitting a little above `maxTopicSeqEntries` is the bound working, not failing. Set `0` to disable the bound (the pre-existing unbounded behavior). Topics published with `seq: false` never enter these registries, still the right first choice for genuinely ephemeral families. The carried floor covers the counter this worker issues; a topic sequenced by an external authority (a numeric `seq`) is that authority's to keep continuous, and its numbers are deliberately not folded into this worker's counters. The option applies to the production runtime and `createTestServer`; `vite dev` stamps per-topic sequences only on the `game` lane, so its registry is bounded by one dev session's rooms and needs no ceiling. The default equals the long-standing warning threshold, so zero-config behavior only changes where a deployment was already in warned pathology.

**`maxBackpressure`** (default: 1 MB) - the per-connection outbound send buffer, AND the threshold above which `publish` / `send` / `publishBatched` skip a subscriber. When a specific subscriber's buffer is over this size, uWS drops that frame _for that subscriber only_ while continuing to deliver to every non-backpressured subscriber. This makes `publish` / `send` / `publishBatched` volatile-by-default for slow consumers (the right behavior for cursor positions, typing indicators, presence pings - see "Volatile / fire-and-forget delivery" below). A client that announced `relay.resync:1`, as the browser client does, is told [which topics to load again](./source-gaps.md#events-skipped-for-a-slow-client) once it reads. The `drain` hook fires per-connection when the buffer empties again. `platform.pressure.droppedFrames` / `.droppedBytes` report the drops uWS named in the last pressure window, and `ws_dropped_frames_total` / `ws_dropped_bytes_total` retain cumulative counts. Of several events under 16 KB that it skips for one connection in one turn, uWS names only the first, so these are lower bounds. The bounded queue-depth gauges remain headroom telemetry; they are not used to infer loss. A client that stops reading but keeps sending can hold up to `maxBackpressure` of unsent data for as long as it stays connected, and `closeOnBackpressureLimit` does not trip below that size. Budget at least `maxConnections * maxBackpressure` of memory per worker, plus kernel socket buffers: 10,000 connections at the default come to roughly 10 GB. Lower this if you want subscribers shed sooner; raise it if you prefer to keep the connection queued and absorb temporary slowness. uWS's own default is 64 KB; this adapter sets 1 MB to favor keeping the connection alive under pub/sub spikes.

**`closeOnBackpressureLimit`** (default: `false`) - when `true`, uWS **closes** a connection that stays pinned over `maxBackpressure` instead of perpetually shedding its frames. The default shed-and-continue behavior keeps the connection alive and silently drops frames past the cap, which is correct for a transient spike but lets a permanently-slow client tie up buffer memory indefinitely; opt in to drop such a client instead. This is the bounded-recovery knob for a chronically slow consumer that would otherwise wedge a worker's outbound queue. Watch `platform.pressure.maxBufferedBytes` / `platform.pressure.backpressuredConnections` (or the `ws_backpressure_max_bytes` / `ws_backpressure_connections` metrics gauges) to decide whether your workload needs it. Default `false` is byte-identical to the previous behavior.

**`closeDrainTimeoutMs`** (default: `5000`) - maximum milliseconds a backpressured socket may wait for `drain` so a deferred `ws.end(code, reason)` close frame can be delivered before the adapter forcefully terminates the socket with `ws.close()`. In `uWebSockets.js`, calling `ws.end()` while `ws.getBufferedAmount()` is at or near `maxBackpressure` drops the close frame and sends only a TCP FIN, so the client observes `1006` instead of the server's close code (`4429`, `4403`, `1013`, `1008`, etc.). Both the production runtime and `createTestServer` intercept backpressured closes, immediately mark the socket closing (refusing further outbound sends, native topic fan-out, and inbound messages), emit the exact close frame as soon as `drain` clears headroom, and terminate after `closeDrainTimeoutMs` if the peer never drains. A deferred close calls the server close hook when the connection drains enough to send the frame, the peer disconnects, or the deadline expires. At the deadline the client can see `1006`, while the hook receives the original explicit code and reason for application cleanup. Without backpressure the close frame goes out at once and no timer is armed, with two exceptions: a `ws.end()` inside `ws.cork()` closes when the cork is over, and one in `open` when `open` returns if the upgrade had to wait, for example for an async `upgrade` hook. Under `vite dev`, Node's `ws` library queues close frames on the underlying `net.Socket` writable buffer past backpressure rather than dropping them.

**`compression`** (default: `false`) - per-message deflate for outbound frames. The default is byte-identical to no compression. Set `true` for `SHARED_COMPRESSOR` (one shared sliding window across all sockets), or pass a uWS constant like `uWS.DEDICATED_COMPRESSOR_4KB` (a per-socket window whose memory grows with connection count). When a compressor is configured, compression is applied **per frame, not blanket**: text frames (`publish` / `send`) compress by default, binary codec frames (`publishWire` / `sendWire`) are opt-in, the **cursor** plugin stays uncompressed (its 60 Hz hot path), and the **presence** plugin opts in (low-frequency). This split matters because permessage-deflate CPU scales **per subscriber** - uWS does not compress-once-and-fan-out, even for `SHARED_COMPRESSOR`. Measure your own subscriber count and payload with `node bench/ws-compression-cpu.mjs`; for a high-frequency, high-fan-out **text** topic, pass `{ compress: false }` to `publish` / `send` to opt it out. None of this applies until you enable compression.

**`upgradeRateLimit`** (default: 10 per 10s window) - sliding-window rate limit on WebSocket upgrade requests per client IP and worker. Clients exceeding the limit get a `429 Too Many Requests` response. An upgrade refused for its `Origin` does not count, so a page of another site cannot use up the limit of its visitors. The IP rate map is capped at 10,000 entries, enforced when an entry is inserted rather than only by the 60s sweep, so a flood of rotating client identities cannot grow it unbounded in between. At the cap the least active entry in a rotating sample is evicted and the new client is admitted, rather than the new client being refused - refusing would let one host rotating `X-Forwarded-For` fill the map and lock every other client out until the next sweep. Keys are truncated to 128 characters, matching the accepted single-address-header ceiling, so the entry cap bounds memory rather than only entry count while accepted identities remain distinct; longer `X-Forwarded-For` chains sharing that prefix share a limiter bucket. Set to `0` to disable.

**`authPathRateLimit`** (default: 30 per 10s window) - the same sliding-window limit, also per worker, on the auth preflight endpoint, the request `connect({ auth: true })` clients POST before upgrading. Over the limit they get `429 Too Many Requests` with a `Retry-After` of about one window, jittered, and your `authenticate` hook is never called, so a credential check against a database cannot be driven at full server speed from one address. The default is higher than `upgradeRateLimit` on purpose: every reconnect that preflights also upgrades, so this door sees at least as much traffic during a reconnect wave, and matching them would make the preflight refuse traffic the upgrade limit would have admitted. `authPathRateLimitWindow` sets the window; a fractional window is rounded up to whole seconds before adding `Retry-After` jitter. `authPathRateLimit: 0` disables the limit. Same client-address resolution as `upgradeRateLimit`, so the same proxy caveat applies.

> **Behind a proxy?** The limit is keyed on the client IP, which is the socket peer address unless you set `ADDRESS_HEADER`. Every spelling of one address shares a key: an IPv4 client of a dual-stack listener counts as its IPv4 address, an IPv6 client counts as its /64 network, and a port is never part of the key. If the server sits behind a reverse proxy, an L4 load balancer, or docker's `userland-proxy` (its default) that rewrites the source address, **every client arrives as the same gateway IP** and the "per-IP" limit silently collapses into a single **global** cap - 10 new connections per 10s for the entire site, trivially tripped by normal traffic or a crawler. The runtime emits a one-time warning the first time it rejects an upgrade keyed on a private/loopback address while `ADDRESS_HEADER` is unset. To restore real per-IP limiting, set `ADDRESS_HEADER=x-forwarded-for` (with [`XFF_DEPTH`](./environment.md#environment-variables) for the trusted-proxy hop count) so the limiter sees the real client, set docker `userland-proxy: false` so iptables DNAT preserves the source IP, or set `upgradeRateLimit: 0` if you rate-limit upstream. For every `X-Forwarded-For` entry (with or without `TRUSTED_PROXIES`), the resolver strips any trailing `:port` on IPv4 and brackets/optional `:port` on IPv6, keeping non-address tokens such as `unknown` trimmed verbatim. Match `XFF_DEPTH` to the number of hops that actually append: without `TRUSTED_PROXIES`, a value larger than the real chain falls back to the effective transport address, which can resolve every client to the gateway again - the exact collapse this callout is about. With `TRUSTED_PROXIES` set, list every proxy whose address the counted part of the chain carries: the resolver walks present entries from the right up to `XFF_DEPTH` to return the first unlisted entry (treating non-address tokens as unlisted) even on a shorter chain, and falls back to the effective transport address only when every entry in a short chain is listed. The same applies to SSR `getClientAddress()` and the per-message [`plugins/ratelimit`](https://github.com/lanteanio/svelte-adapter-uws-extensions), which key on the same resolved address.

**`upgradeAdmission`** sets independent, opt-in limits on pending upgrades and open connections. All default to disabled except the queue bound when pacing is enabled.

- `maxConcurrent` caps how many upgrades may be in flight at once. Crossed requests get a fast `503 Service Unavailable` before any per-request work, so a connection storm can be shed without spending CPU on TLS, header parsing, or cookie decoding. Set this just above your steady-state in-flight count to act as a circuit breaker.
- `maxConnections` caps pending upgrades plus live sockets per worker. The worker reserves a slot before running the upgrade hook and releases it on refusal, abort or close. When full, it replies with `503` and closes that connection. If this option is zero or absent, the built server warns once at startup and keeps accepting connections. Choose a ceiling that fits the file descriptor and memory budget of one worker. Clients that stop reading can queue up to `maxConnections * maxBackpressure`, see `maxBackpressure` above.
- `maxConnectionsPerIp` caps the same reservations per client address on each worker. It uses the address resolution and IPv6 grouping of `upgradeRateLimit`, even when that rate limit is off. At the limit the next upgrade receives `429` and counts toward `ip_rate_limit`. Other addresses keep their slots. The one-time warning about clients that share a proxy address covers this limit too. Allow for clients sharing a proxy or NAT, multiple tabs and separate cursor sockets. Use a non-negative safe integer. Zero disables the limit.
- `firstMessageTimeoutMs` closes the socket with code `1008` if no text or binary message arrives within the configured time after opening. Any message counts, including `hello` or a subscription. Transport pings and pongs do not count. Use an integer from 0 to 2147483647. Leave the default of zero for receive-only clients.
- `perTickBudget` caps how many actual `res.upgrade()` calls run per Node.js event-loop tick. Once the budget is spent, subsequent calls are deferred via `setImmediate` so the loop is not starved by 10K synchronous handshakes from one I/O batch. Pre-upgrade work (origin check, rate limit, hook dispatch) still runs in the original tick; only the hand-off to the C++ upgrade path is paced. Start with `64` and adjust based on your peak burst envelope.
- `maxDeferred` caps callbacks retained behind `perTickBudget` per worker. It defaults to `1024` whenever pacing is enabled. Once full, a new upgrade is released and answered with `503 Service Unavailable` instead of retaining another response closure; `0` allows only the current tick budget and queues nothing. The queue is an O(1) ring rather than a front-removing array. Watch `upgrade_deferred_depth`, `upgrade_deferred_oldest_age_seconds`, and `upgrade_deferred_rejected_total`.
- `waitingRoom` upgrades the over-capacity rejection from a bare `503` to a content-negotiated waiting room: a browser navigation gets a self-polling HTML holding page that reloads itself when capacity frees, while a WebSocket upgrade or non-HTML client keeps a `503` with a jittered `Retry-After`. On by default once `maxConcurrent > 0`, `maxConnections > 0`, or `perTickBudget > 0`; set `waitingRoom: false` to disable polling. Opted-out HTML navigations still receive a minimal accessible `503` document; WebSocket upgrades and non-HTML clients retain the exact bare text body. Every refused lane - waiting room on or off, cursor lane included - carries the jittered `Retry-After`, drawn over a band of at least two whole seconds (base `2` when no room configures one) so refusals are never answered one constant second. The page polls a read-only `/__admit-check` endpoint (`202` with a waiting-count body while full, `200` when capacity exists) that consumes no gate slot. Tune with `waitingRoom: { path, admitCheckPath, retryAfterSeconds, pollIntervalMs, appName, statusUrl, supportUrl, incidentId, template, renderer }`.
  - The built-in page is deliberately unbranded: no adapter name or logo. Add only the host identity visitors need with the optional `appName`, `statusUrl`, `supportUrl`, and `incidentId` fields. Text and link attributes are trimmed and HTML-escaped, and a link is rendered only for a relative URL or the `http`, `https`, `mailto`, and `tel` schemes - one safe-scheme set for both link fields. Its palette follows the visitor's light/dark preference and is expressed through semantic `--waiting-room-*` CSS custom properties; a full `template` remains the escape hatch for a different page or language.
  - The built-in page carries a `Pause live updates` control. A paused page keeps polling but hands the visitor a `Reload now` button instead of navigating for them. `/__admit-check` reports live capacity and reserves nothing, so a slot it offers can be taken by another browser first: the page keeps polling across an offer, withdraws it when a later check disagrees, and pressing `Reload now` after that simply re-serves the holding page.
  - The page states the capacity situation and, when a count is available, the approximate number of recent availability checks. The poll body's `queueDepth` counts requests over a rolling two-window counter using `pollIntervalMs`; repeated polls from the same browser each contribute. It is neither a count of unique visitors nor a queue position. `estimatedSeconds` projects that count at a nominal one slot per second, without measuring a drain rate; the built-in page shows no wait estimate. Both values are display-only and never affect admission. A deployment that wants a real position and a real estimate has to implement a ticketed queue and render it through `waitingRoom.template`.
  - String templates are compiled when the adapter is configured. Unknown tokens and an unclosed `{{` fail immediately with the offending token and the supported list; repeated supported tokens are valid. Besides the live capacity tokens, `{{appName}}`, `{{statusUrl}}`, `{{supportUrl}}`, and `{{incidentId}}` expose the same escaped optional identity fields. Write `{{{{token}}}}` when the page should display literal `{{token}}` text rather than substitute it. Every template is parsed and validated against `AccessibleWaitingDocument`: doctype, valid `html[lang]` and `html[dir]`, non-empty title and body, exposed main landmark and non-empty status live region, plus an exposed enabled named recovery control or non-empty safe link. Comments and hidden, inert, template, script, and style subtrees do not count. A fragment is not a holding page.
  - For per-request localization, set `renderer` to a server module path instead of `template`. The module synchronously default-exports a function (a named `renderWaitingRoom` export also works) receiving the live queue context plus `request.method`, `request.url`, and `request.headers.get(name)`. It returns `AccessibleWaitingDocument` as `{ body, lang, dir, headers? }`: the body meets the same document baseline, `lang` is a BCP 47 tag, and `dir` is one of `ltr`, `rtl`, or `auto`. The adapter makes those values authoritative on `<html>`, validates the final document, and emits `Content-Language` plus `Vary: Accept-Language` on localized holding-page responses. Adapter-owned content/framing/cache/language headers and the transport-owned Date header cannot be overridden. The returned body is trusted application HTML, so the renderer must escape any request or configuration values it interpolates. Request metadata is snapshotted before the native request expires; rendering remains synchronous so an overload response never retains a response while application code waits. A throw, promise, or invalid result is logged once and safely falls back to the built-in English page while retaining `Vary: Accept-Language`. `renderer` and `template` are mutually exclusive.

Accessible string-template starter:

```js
const waitingRoomTemplate = `<!doctype html>
<html lang="en" dir="ltr">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Please wait</title>
  </head>
  <body>
    <main>
      <h1>Server at capacity</h1>
      <p role="status" aria-live="polite" aria-atomic="true">
        Waiting for a free slot. Recent availability checks: {{queueDepth}}.
      </p>
      <form method="get"><button type="submit">Try again</button></form>
    </main>
  </body>
</html>`;

adapter({
  websocket: {
    upgradeAdmission: {
      maxConcurrent: 1000,
      waitingRoom: { template: waitingRoomTemplate },
    },
  },
});
```

```js
// src/lib/server/waiting-room.js
export function renderWaitingRoom({ request, admitCheckPath }) {
  const german = request.headers.get("accept-language")?.startsWith("de");
  const lang = german ? "de" : "en";
  const title = german ? "Bitte warten" : "Please wait";
  const retry = german ? "Erneut versuchen" : "Try again";
  const escapedPath = admitCheckPath.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character],
  );
  return {
    body: `<!doctype html><html><head><title>${title}</title></head><body>
      <main><h1>${title}</h1>
        <p role="status" aria-live="polite">The server is at capacity.</p>
        <form method="get"><button type="submit">${retry}</button></form>
        <p><a href="${escapedPath}">Service status</a></p>
      </main>
    </body></html>`,
    lang,
    dir: "ltr",
    headers: { "content-security-policy": "default-src 'self'" },
  };
}

// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    upgradeAdmission: {
      maxConcurrent: 1000,
      waitingRoom: { renderer: "./src/lib/server/waiting-room.js" },
    },
  },
});
```

- `cursorLane` reserves a fraction of `maxConcurrent` (default `0.25`, at least one slot) for a deprioritised cursor-only upgrade lane - a second WebSocket that requests the `svelte-realtime-cursor` subprotocol. A cursor upgrade is admitted only while both the main ceiling and the cursor sub-budget have room, so a flood of cursor connects can never starve main-WebSocket admission; the main lane never waits on the cursor sub-budget. The cursor lane is refused first and, under `siege`, refused entirely - always with a bare `503` (never the holding page, since the cursor connection is not a browser). Omit `cursorLane` to disable the lane: the second counter never increments and admission is unchanged. Set it with `cursorLane: { fraction }`.

```js
adapter({
  websocket: {
    upgradeAdmission: {
      maxConcurrent: 1000,
      maxConnections: 50000,
      perTickBudget: 64,
      maxDeferred: 1024,
    },
  },
});
```

`maxConcurrent` limits handshakes in progress. To limit sockets that remain open, use `maxConnections`. A per-address ceiling alone leaves the worker total unlimited and does not enable the waiting room.

**`protection`** (default: `'normal'`) - a graduated admission posture layered over `upgradeAdmission`. `'auto'` escalates under sustained pressure and relaxes on recovery with asymmetric dwell hysteresis (escalate fast, relax slow) to damp brief spikes; `'normal'` / `'elevated'` / `'siege'` pin a level for incident response.

- `elevated` widens the refusal `Retry-After` jitter (and tightens any loaded per-IP / capability-cookie extensions).
- `siege` refuses every new upgrade (the waiting-room holding page or a `503`) and makes `/__admit-check` always poll-again. Existing connections are never touched at any level. In automatic mode, siege steps down to elevated after ten consecutive samples (normally about ten seconds) with the rolling admission-capacity rejection rate below the siege threshold, whatever `platform.pressure` reports. Elevated returns to normal after ten samples with no base pressure and no such rejection. Refusals made solely by siege increment the `siege` refusal metric without counting as fresh admission-capacity rejects, so the recovery dwell can complete; a refused cursor-lane upgrade likewise never counts as a fresh admission-capacity reject, so a flood of cursor connects cannot drive the posture toward `siege`. Under a continuing upgrade flood, automatic mode therefore probes `elevated` after the rolling rate decays and the dwell window elapses (while configured admission ceilings continue enforcing handshake and connection bounds) and re-escalates to `siege` if over-capacity rejections persist.

`platform.protection` reads the live level. While a posture is engaged, `platform.pressure.reason` can surface `CAPACITY` (precedence `MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS`). Default `'normal'` is a true no-op - the reject path and pressure are byte-identical to before.

**Kernel pressure sources** (on by default where the host exposes them, invisible elsewhere) - two signals the process-local counters cannot see feed the same pressure surface:

- **PSI stall time** (`cpu.pressure`, `memory.pressure`, and `io.pressure` in the process's own cgroup v2 directory, PSI-enabled Linux kernels): the share of the last 10 seconds tasks spent stalled on a contended resource. Fires the `PSI` reason at `pressure.psiCpuSome` (cpu `some`, default `60`), `pressure.psiMemoryFull` (memory `full` - thrash, which fires meaningfully earlier than an OOM-adjacent heap ratio; default `15`), or `pressure.psiIoFull` (default `50`). Each accepts `false` to disable.
- **CFS quota throttling** (cgroup `cpu.stat`, v1 and v2 layouts): the fraction of the sample window the container's CPU quota held the whole process suspended. A quota-throttled worker is not merely contended - it is periodically STOPPED, a failure mode PSI `some` can miss - so it fires its own `CPU_QUOTA` reason at `pressure.cpuThrottledRatio` (default `0.25`).

The sampler resolves `/proc/self/cgroup` through `/proc/self/mountinfo`, including v1 CPU controllers on hybrid hosts and mount-root suffixes. It uses the maximum throttle ratio across visible quota-bearing ancestors, excluding unlimited groups and the host root. Counter decreases, replaced inodes, and membership changes start new delta baselines. Membership and mount discovery refresh every 60 samples, or immediately when a known source disappears or a sampled CPU counter's inode changes; a move that leaves the old files intact is followed within that bound. This avoids a kernel cgroup-lock read on every tick. Missing readings are `null`; an absent discovery interface disables file reads, while a visible hierarchy with temporarily unavailable pressure or quota files remains armed. The readings ride `platform.pressure.psi` / `platform.pressure.cpuThrottle` and fold into the `platform.pressure.value` saturation scalar worst-of.

**`postureExport`** (default: off) - a local stream socket where an external process follows the live posture without speaking the app's protocol:

```js
adapter({ websocket: { postureExport: "/run/app/posture.sock" } });
```

Consumers connect to the unix socket (or a `\\.\pipe\...` named pipe on Windows) and receive newline-delimited JSON - `{"v":1,"posture":"elevated","reason":"PSI","value":0.83,"psi":{...},"cpuThrottle":{...}}` - once on connect, once on every posture/reason transition, and once per pressure sample. The steady 1 Hz cadence doubles as a liveness contract: a consumer that stops receiving lines knows the adapter is gone (killed, frozen, deadlocked) with no extra protocol. Built for an edge-defense daemon or an external watchdog; local-only, read-only (inbound bytes are ignored), and payload-free - posture, reason, and kernel pressure numbers only. The export can never hurt the server it reports on: a failed listen logs once and is tried again every two seconds until the path is free, serialization is skipped entirely with zero consumers, and a consumer that stops draining is disconnected rather than buffered without bound. With `workers` configured the line describes the **deployment**, not a thread: one socket cannot have several owners, so each worker reports its posture inward and the primary serves the highest posture any worker is in, carrying that worker's own `reason` and pressure numbers plus a `workers` count of the threads it summarizes - a daemon has to react to the thread under the most pressure, and a worker that exits is dropped rather than remembered. The liveness contract is then the **primary's**: a worker that freezes keeps its last reported posture on the line until the heartbeat watchdog acts (about 30 seconds): it is asked to exit, and when it stays blocked the whole process ends, so worker liveness is enforced by the watchdog rather than read off the cadence. Single-process deployments are unchanged and carry no `workers` field. Nothing at the path is ever deleted except a socket that no process serves any more, such as the one a crash leaves behind. While another process listens there, a new one waits and takes the path over when it stops. Servers built with 0.6.0-next.87 to 0.6.0-next.99 deleted any file, link or socket at the path when they started and stopped, so check a path before you give it to one of these.

**systemd integration** (automatic under a `Type=notify` unit, a no-op everywhere else) - the runtime detects `NOTIFY_SOCKET` and sends `READY` once the service actually accepts traffic (after the app's `init` hook resolves in single-process mode; on first listen in clustered modes), `STOPPING` when a graceful shutdown begins, and - when `WatchdogSec=` is set - a `WATCHDOG` ping at half the timeout from a main-loop timer. `Type=notify` is the startup/readiness gate: systemd does not consider the unit started before `READY=1`. A frozen event loop stops watchdog pings. The messages go through the `systemd-notify` helper, which on systemd 246 and later waits until the manager has processed each one before it exits; an older manager may fail to attribute a datagram whose sender has already exited and silently drop it, so below systemd 246 run the unit as `Type=simple` without `WatchdogSec=`.

The restart policy is not optional. Fatal primary paths and the last-resort recovery for a worker whose event loop is too wedged to close its uWS App deliberately terminate the process (including with `SIGKILL`); without an external supervisor that is a permanent outage. Notifications go through the `systemd-notify` helper, so use `NotifyAccess=all` and pair the watchdog with an explicit restart and stop budget. The unit [`examples/deployment/svelte-adapter-uws.service`](../examples/deployment/svelte-adapter-uws.service) has all of it. [Put the app into production](./deployment.md#systemd) says what to change in it.

**`metrics`** (default: built-in lazy registry) - an optional **module path** whose default export (or a named `metrics` / `registry` export) is a Prometheus-style registry that makes the whole admission stack chartable. When left unset, `platform.metrics` and `platform.metricsSnapshot()` lazily activate the adapter's own built-in Prometheus-compatible registry on first use, so a `/metrics` scrape route and custom counters in `init()` work with zero configuration while applications that never touch metrics pay nothing:

```js
// src/hooks.ws.js (zero configuration)
let ordersTotal;
export function init({ platform }) {
  ordersTotal = platform.metrics.counter("app_orders_total", "Completed orders");
}

// src/routes/metrics/+server.js (zero configuration)
export const GET = async ({ platform }) =>
  new Response(await platform.metricsSnapshot(), {
    headers: { "content-type": "text/plain; version=0.0.4" },
  });
```

The built-in registry reserves the [adapter metric names](./observability.md#adapter-metric-inventory), including plugin counters, the three `metrics_snapshot_*` gauges and the `_bucket`, `_count` and `_sum` samples of each adapter histogram. Registering an application instrument under one of them throws. For example, a counter named `http_request_duration_seconds_count` would collide with the adapter's request count. Use a prefix such as `app_`.

Any custom registry implementing the four-method contract below can replace the built-in registry via `websocket.metrics` or `platform.setMetrics(registry)` - the `createMetrics()` registry from [`svelte-adapter-uws-extensions/prometheus`](https://github.com/lanteanio/svelte-adapter-uws-extensions) fits as-is and owns naming concerns like a global prefix.

When using `websocket.metrics`, pass a module path (like `handler`), not a live object: adapter options are serialized into the build, so a registry passed inline to `adapter()` never reaches the production runtime. Put the registry in its own module; the adapter populates it and exposes it on `platform.metrics`. With the Vite plugin (the standard setup) the module is bundled into the app's own server graph, so `platform.metrics` and a direct import read the **same instance**; without the plugin the build falls back to a standalone bundle, warns, and only `platform.metrics` reaches the populated copy.

Alternatively, leave `websocket.metrics` unset and attach your app's single runtime registry inside `init({ platform })` with `platform.setMetrics(registry)`. That keeps your metrics module strictly inside the app's own server graph (zero duplicate bundling or double boot side effects), replaces an untouched built-in registry cleanly, binds every adapter instrument - including pre-hook upgrade refusals (`403` `bad_origin`, `429` `ip_rate_limit`, `503` `connection_capacity` / `deferred_overflow` / `over_capacity` / `siege`), transport RED metrics, and `platform.metricsSnapshot()` - and replays any pre-attach boot-window upgrade counts onto the registry. Calling `platform.setMetrics(registry)` again with the same reference is idempotent; passing a different registry after another user registry is configured, or after custom instruments have already been registered on the built-in `platform.metrics` registry, throws.

Register application instruments after `setMetrics()` returns. Read `platform.metrics` again to get the active registry. During replacement and after it succeeds, calling `counter()`, `gauge()` or `histogram()` on the old built-in registry throws. If binding fails, the original registry accepts registrations again.

```js
// src/hooks.ws.js (runtime attachment without websocket.metrics)
import { metrics } from "#lib/server/metrics.js";

export function init({ platform }) {
  platform.setMetrics(metrics);
}
```

```js
// src/lib/server/metrics.js
import { createMetrics } from "svelte-adapter-uws-extensions/prometheus";
export const metrics = createMetrics();

// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    upgradeAdmission: {
      maxConcurrent: 1000,
      maxConnections: 50000,
      perTickBudget: 64,
      maxDeferred: 1024,
    },
    protection: "auto",
    metrics: "./src/lib/server/metrics.js",
  },
});

// src/routes/metrics/+server.js  (scrape endpoint)
export const GET = ({ platform }) =>
  new Response(platform.metrics.serialize(), {
    headers: { "content-type": "text/plain; version=0.0.4" },
  });
```

The registry contract is four methods, two of them optional:

| Method | Required | Returns, and what a registry must get right |
| ---------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `counter(name, help, labelNames?)` | yes      | `{ inc(labels?, value?) }`. Implement `value`: `ws_publishes_total` is incremented once per pressure sample with the whole window's publish count, so a registry that ignores `value` reports roughly one publish per second on a server doing thousands - a wrong number that looks plausible. The relay-gap counter increments in bulk the same way. |
| `gauge(name, help)`                | yes      | `{ set(value), remove?() }`. No label names: every adapter gauge is unlabelled, and `set` receives the bare number. Optional `remove()` drops a sample that became unavailable.                                                                                                                                                                        |
| `histogram(name, help, options?)`  | no       | `{ observe(labels?, value?) }`. Takes an **options object** - `{ labelNames, buckets }` - not a positional `labelNames`, because a registry that cannot be told which buckets to use silently falls back to its own.                                                                                                                                   |
| `serialize()`                      | no       | Prometheus text exposition. Any route that renders `platform.metrics` itself needs it, and that is always one worker's view; [`platform.metricsSnapshot()`](#cluster-wide-metrics) is built from mirrored values and never calls it.                                                                                                                   |

Durations are **seconds with fractional bucket bounds**; sizes are **bytes** with a `_bytes` suffix. That convention matters most for `histogram`: buckets that start at `1` put a 5 ms call and a 900 ms call in the same bucket and measure nothing. **`createMetrics()` defaults to millisecond-shaped buckets beginning at `1`**, so every adapter duration histogram passes an explicit seconds-valued bucket list. A registry may omit the optional `histogram` factory for backward compatibility; counters still register, while duration families are absent and the public manifest says so instead of silently using wrong defaults.

Every metric below declares how it combines across worker threads, and that column is not documentation - it is the law [`platform.metricsSnapshot()`](#cluster-wide-metrics) executes when it merges the cluster. `sum` means the workers hold disjoint parts of one whole; `max` means they report the same underlying quantity (or the worst one is the useful answer); `min` is freshness, where the stalest worker is the honest cluster-level reading.

| Metric | Type | Across workers | What it charts |
| --------------------------------------------------------- | --------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http_requests_total{method,outcome}`                     | counter   | sum            | Completed HTTP requests. `method` is a bounded verb or `other`; `outcome` is `ok`, `client_error`, `server_error`, or `aborted`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `http_request_duration_seconds{method,outcome}`           | histogram | sum            | Time until an answer is ready and handed to the socket. A streamed one counts until its last piece is out, so a slow visitor adds to it. Explicit fractional-second buckets from 1 ms through 10 s.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `upgrade_admitted_total`                                  | counter   | sum            | Upgrades accepted (the `res.upgrade()` actually ran).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `upgrade_rejected_total{reason}`                          | counter   | sum            | Upgrades rejected before open. Reasons, in the order the upgrade path can reach them, except `ambiguous_framing`, which comes first of all when the handshake's own `Transfer-Encoding` is unreadable and again below for the shapes only the whole header set shows: `shutdown` (from the start of the `shutdown` hook), `siege`, `over_capacity`, `cursor_lane`, `connection_capacity`, `duplicate_header` (a repeated `Host`, `Origin`, `Authorization`, `Proxy-Authorization` or `Content-Type`, which cannot be given one reading), `ambiguous_framing` (a header that says where the body ends two ways, or says it twice, on a handshake that carries no body - the connection is closed with the refusal), `malformed_handshake` (answered before any capacity check: `400` without exactly one Upgrade line naming `websocket`, a Connection that lists `upgrade`, exactly one key that is the base64 of 16 bytes, or with a repeated version line or a query outside visible ASCII or carrying a `#`; `426` with `Sec-WebSocket-Version: 13` for any version but 13), `bad_origin`, `ip_rate_limit`, `deferred_overflow`, `auth_timeout`, `auth_rejected`, `hook_error`. One more, `auth_rate_limit`, is emitted on the auth preflight POST rather than on an upgrade - it shares this counter because it refuses the same client at the door in front of the handshake. That preflight also answers a repeated framing header with a `400`, and that rejection is counted on no series, so a dashboard built on this counter sees duplicate-header refusals from the upgrade path only. |
| `upgrade_duration_seconds{outcome}`                       | histogram | sum            | Time from upgrade callback entry to admit, reject, abort, or error, with explicit 1 ms through 10 s buckets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `upgrade_rate_map_evicted_total{door}`                    | counter   | sum            | Rate-limit entries evicted to make room at the map cap. `door` is `upgrade` or `auth` - a sustained rate on either door means rotating client identities are churning that limiter's map faster than the periodic sweep reclaims it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `upgrade_inflight`                                        | gauge     | sum            | Live count of upgrades between admission and open. |
| `upgrade_max_concurrent` | gauge | sum | Configured concurrent upgrade limit (zero disables the limit). |
| `upgrade_per_tick_budget` | gauge | sum | Configured upgrade handoffs per tick (zero disables pacing). |
| `upgrade_admission_saturated` | gauge | sum | Workers awaiting a free upgrade slot after an over-capacity refusal. |
| `upgrade_admission_recoveries_total` | counter | sum | Concurrent upgrade capacity recoveries after a refusal. |
| `upgrade_deferred_depth`                                  | gauge     | sum            | Upgrade callbacks retained by the bounded per-worker pacing queue.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `upgrade_deferred_oldest_age_seconds`                     | gauge     | max            | Age of the oldest callback retained by any worker's pacing queue; `0` when empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `upgrade_deferred_rejected_total`                         | counter   | sum            | Upgrade callbacks shed because the bounded pacing queue was full. The same decisions also increment `upgrade_rejected_total{reason="deferred_overflow"}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ws_connection_headroom`                                  | gauge     | sum            | Remaining per-worker `maxConnections` permits across reserved upgrades and live sockets. Registered only when the finite ceiling is enabled and updated on every acquire/release.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `waiting_room_queue_depth`                                | gauge     | sum            | Recent waiting-room poll requests, including repeated polls (sampled; `0` with the room off).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `protection_posture_state`                                | gauge     | max            | The live posture: `0` normal, `1` elevated, `2` siege (sampled). Levels are severity-ordered, so the cluster reads as the most defensive posture any worker has engaged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `protection_posture_transitions_total{from,to}`           | counter   | sum            | Posture level changes - chart it next to the rejected reasons for an incident timeline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ws_connections`                                          | gauge     | sum            | Live WebSocket connections on this worker (sampled).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ws_connection_duration_seconds{outcome}`                 | histogram | sum            | Connection lifetime, split into `clean` (1000/1001) and `abnormal` closure, with explicit 1 s through 24 h buckets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ws_messages_total{kind,outcome}`                         | counter   | sum            | Completed inbound text/binary messages, split into successful and throwing handler outcomes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ws_message_admission_rejected_total{reason,scope}`       | counter   | sum            | Application messages shed before app-hook, binary-ingress, or game-publish work by established-message admission. `reason` is `rate_limit`, `concurrency_limit`, or `queue_full`; `scope` is `connection` or `global`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ws_message_duration_seconds{kind,outcome}`               | histogram | sum            | End-to-end inbound message handling duration, including awaited hooks, with explicit 100 us through 1 s buckets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `ws_subscriptions`                                        | gauge     | sum            | Live topic subscriptions across this worker's connections (sampled). Divide by `ws_connections` for the subscriber ratio - the two are exported separately rather than as a precomputed ratio, because averaging per-worker ratios is not the cluster ratio, while summing numerator and denominator is.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ws_publishes_total`                                      | counter   | sum            | Publish calls made on this worker. Counts publishes, never per-recipient deliveries: uWS fans out in C++, and counting recipients would mean walking the subscriber set in JS on every publish. A counter rather than the sampler's precomputed rate, so the query picks its own window.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ws_publish_outcomes_total{outcome}`                      | counter   | sum            | Every native C++ TopicTree publish result, classified as `delivered` or `no_subscribers`; aggregate only, never a recipient walk. Per native call, not per logical publish: a publish that excludes a socket takes the per-socket walk and is absent from this counter, while a publish on a `shared: true` codec's topic makes one native call per cohort it publishes to and is counted once for each, so a `no_subscribers` there answers for one cohort and says nothing by itself about what the other call delivered. `ws_publishes_total` counts the logical publishes.                                                                                                                                                                                                                                              |
| `ws_backpressure_max_bytes`                               | gauge     | max            | Worst per-connection outbound buffered bytes over the sampled connection set (`0` when healthy). Compare against `maxBackpressure` for headroom before uWS sheds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ws_backpressure_connections`                             | gauge     | sum            | Sampled connections holding a backpressured outbound queue (`0` when healthy).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `ws_dropped_frames_total`                                 | counter   | sum            | Outbound frames uWS reported as shed at the backpressure limit. A lower bound: it names one of several small events it skips for a connection in one turn. A frame put together from several publishes counts as that many.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `ws_dropped_bytes_total`                                  | counter   | sum            | Payload bytes in those frames, a lower bound as well.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `egress_refused_total{scope}`                             | counter   | sum            | Publishes refused pre-hoc by a configured [`websocket.egress`](#publish-egress-budget-websocketegress) ceiling: no local delivery, worker relay or sequence number, unlike the backpressure drops above, which shed frames already accepted for delivery. A [Redis bus](./tenancy.md#external-bus-egress-configuration) can still relay them. `scope` is `topic` or `tenant`; per-window figures ride `platform.pressure.egress`.                                                                                                                                                                                                                                                                                                                                                                      |
| `egress_window_evicted_total{scope}`                      | counter   | sum            | Live usage windows dropped at the egress ledger key cap, one per evicted key. The evicted key stops being held to its ceiling for the rest of its window, and because the symptom is FEWER refusals, this is the only signal that distinguishes a budget out of ledger room from traffic that simply fits. `scope` is `topic` or `tenant`.                                                                                                                                                                                                                                                                                                                                     |
| `pressure_saturation`                                     | gauge     | max            | Worker saturation scalar, `0` healthy to `1` at the configured thresholds.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pressure_reason`                                         | gauge     | max            | The live pressure reason as a severity-ordered code: `0` none, `1` subscribers, `2` publish rate, `3` psi, `4` cpu quota, `5` capacity, `6` memory. Ordered so the cluster reads as the worst reason any worker reported, matching the precedence the sampler itself applies.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `pressure_reason_transitions_total{from,to}`              | counter   | sum            | Pressure reason changes, including both incident entry and recovery. The bounded reason vocabulary keeps the transition matrix low-cardinality, and the counter preserves a brief incident that starts and recovers between scrapes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `pressure_sample_timestamp_seconds`                       | gauge     | min            | Unix time of the most recent completed pressure sample. The sampling timer is `unref`'d; if it ever stops, every sampled gauge above keeps serving its last value while the target still reports up. **Alert on the age of this timestamp** - it is the only thing that separates healthy-and-steady from frozen.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `resident_memory_bytes`                                   | gauge     | max            | Resident set size of the process. Worker threads share one address space, so every worker reports the same value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `heap_used_ratio`                                         | gauge     | max            | Used fraction of the nearest memory wall: heap against the V8 `heap_size_limit`, resident set against the cgroup memory limit, worst-of. The heap arm is per-isolate; the rss arm is process-wide, so workers converge when the container wall dominates. The worst worker is the one nearest a wall. The sample is absent when no memory wall is available; optional gauge.remove() clears an unavailable sample, while registries without removal omit cgroup-only samples. Above 0.7 the send gate grants flow-controlled connections smaller windows, half-size at the default 0.85 MEMORY threshold.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `psi_cpu_some_avg10`                                      | gauge     | max            | Kernel pressure-stall CPU `some` avg10: percent of the last 10s any task was stalled on CPU. Registered when service cgroup discovery is available or its probe is inconclusive; an unavailable service PSI reading emits `NaN`, not a zero that reads as "no pressure". After registration, a transient read failure emits `NaN` for that sample instead of serving a stale value beside a fresh generic timestamp.                                                                                                                                                                                                                                                                                                                               |
| `psi_memory_full_avg10`                                   | gauge     | max            | Kernel pressure-stall memory `full` avg10. Same startup availability and transient-`NaN` semantics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `psi_io_full_avg10`                                       | gauge     | max            | Kernel pressure-stall IO `full` avg10. Same startup availability and transient-`NaN` semantics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `cpu_throttled_ratio`                                     | gauge     | max            | Fraction of the sampled window the cgroup CPU quota held this process suspended. Registered when service cgroup discovery is available or its probe is inconclusive; only visible quota-bearing ancestors contribute. A transient failure emits `NaN`; recovery establishes a new delta baseline so a multi-window gap cannot fabricate a throttle spike.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `state_divergence_total{role}`                            | counter   | sum            | Cross-worker state-hash divergence detections (clustered mode, when [`stateHashIntervalMs`](./clustering.md#cross-worker-state-divergence-detection) is set). `role` is `majority` or `minority`. No topic strings or client identity - the hash is structure-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `relay_gap_frames_total`                                  | counter   | sum            | Relayed frames proven lost to this worker (interior relay gaps). Counts frames, not incidents, so one lost burst reads as the burst it was. A lower bound: losses inside an already-reported window fold into that report.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `relay_spill_quarantines_total{reason}`                   | counter   | sum            | Lagging cross-worker relay peers quarantined at the finite spill ceiling. `reason` is `bytes` or `age`; the normal clean-exit supervisor replaces the worker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `relay_spill_dropped_bytes_total`                         | counter   | sum            | Pending relay bytes discarded when the lagging peer is quarantined. Counts only producer spill already outside the shared ring, not an inferred application-delivery total.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `relay_spill_pending_age_seconds`                         | gauge     | max            | Worst oldest-pending relay spill age observed at quarantine; `0` until a worker has seen one, so healthy is queryable as zero rather than absent. The age measures time since the peer last made drain progress - a stall detector - not how long a backlog has merely existed, so a peer draining steadily while behind never accrues it. A peer that has not yet attached its relay reader is handed no frames at all, so it never accrues one either. Compare with `CLUSTER_RELAY_MAX_PENDING_MS`; no topic or client identity is exposed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `relay_frame_refused_total{lane}`                         | counter   | sum            | Publishes refused by this worker's sender-side relay frame ceiling ([`CLUSTER_RELAY_MAX_FRAME_KB`](./environment.md#environment-variables)) or the fixed 65535-byte UTF-8 name limit. For `publish` and `batched`, local subscribers received the message; only the cross-worker copy was dropped. `coalesced` performs no local subscriber delivery and refused values reach no sibling workers. `lane` is `publish`, `batched`, or `coalesced`; a `batched` refusal is wholesale, because the whole `publishBatched` array travels as one frame. |
| `relay_frame_oversized_total`                             | counter   | sum            | Relay frames the primary refused to reassemble, decided from the length prefix before allocating for the frame. A frame this far past the sender ceiling means a peer not applying it, or a corrupt stream; the sender's relay stream is stopped and its own spill ceiling then retires it. A primary-side incident, attributed once to a surviving worker's registry like the quarantines.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `open_fds`                                                | gauge     | max            | File descriptors currently open by the process (sampled every ~5 pressure intervals). Registered only where an fd directory exists (Linux, macOS). Reads `NaN` while that directory cannot be read, for example when every descriptor is in use. Worker threads share one process-wide table, so every worker reports the same whole-process value - `max()`, never `sum()`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `fd_soft_limit`                                           | gauge     | max            | The soft file-descriptor limit; new sockets fail with `EMFILE` at this count. Chart `open_fds` against it for connection headroom. Registered only where the limit is readable. Same whole-process note as `open_fds`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `framework_assertion_violations_total{category,severity}` | counter   | sum            | Framework invariant violations, mirroring the queryable `platform.assertions` Map. `severity` is `soft` (a recoverable `assert`) or `fatal` (a hard-tier termination). Category cardinality is bounded by the source-declared categories - never user input.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `framework_resource_growth_suspected_total{resource}`     | counter   | sum            | Sustained-growth suspicions raised by the optional resource-growth auditor. Registered only when `resourceGrowthAuditIntervalMs` is set (off by default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `smooth_commands_evicted_total{queue}`                    | counter   | sum            | Queued commands evicted at `queueCap` by the smooth authority (`queue` is `client` or `server`). Registered only when `createSmoothAuthority({ metrics })` receives a registry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `metrics_snapshot_workers_expected`                       | gauge     | max            | Workers a [`metricsSnapshot()`](#cluster-wide-metrics) asked for a report. Present only in a snapshot document; no worker registers it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `metrics_snapshot_workers_reporting`                      | gauge     | max            | Workers that answered before the deadline with every required counter registered and every required worker gauge sampled. Below `_expected` means the merged document is partial - every summed series may be understated, and a dip must not be read as a real drop in traffic.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `metrics_snapshot_degraded`                               | gauge     | max            | `1` when the collection did not complete at all - the primary could not be reached, or the deadline expired - so the document is one worker rather than the cluster. A worker that never heard back cannot know how many siblings it has, so `_expected` and `_reporting` would agree with each other and the document would read as complete. **This is the flag to alert on**; the expected/reporting difference catches the partial case, this catches the total one.                                                                                                                                                                                                                                                   |

The compact table below is the canonical machine-checked contract behind the operator notes above. `count` maps to the manifest's dimensionless `null` unit; `worker` and `merge` in Origin distinguish factories the runtime calls from families written only by `metricsSnapshot()`. A dash means no labels or no derived formula.

| Metric | Factory/type | Labels | Unit | Scope | Aggregate | Origin | Formula | Help |
| ------------------------------------------- | ------------ | ----------------- | ------- | ------- | --------- | ------ | --------------------------------------------- | --------------------------------------------------------------------------------------- |
| `http_requests_total`                       | counter      | method,outcome    | count   | worker  | sum       | worker | -                                             | Completed HTTP requests by bounded method and outcome                                   |
| `http_request_duration_seconds`             | histogram    | method,outcome    | seconds | worker  | sum       | worker | -                                             | HTTP request completion duration in seconds                                             |
| `upgrade_admitted_total`                    | counter      | -                 | count   | worker  | sum       | worker | -                                             | WebSocket upgrades accepted                                                             |
| `upgrade_rejected_total`                    | counter      | reason            | count   | worker  | sum       | worker | -                                             | WebSocket upgrades rejected before open                                                 |
| `upgrade_duration_seconds`                  | histogram    | outcome           | seconds | worker  | sum       | worker | -                                             | WebSocket upgrade decision duration in seconds                                          |
| `upgrade_rate_map_evicted_total`            | counter      | door              | count   | worker  | sum       | worker | -                                             | Rate-limit entries evicted at the map cap                                               |
| `upgrade_inflight`                          | gauge        | -                 | count   | worker  | sum       | worker | -                                             | Upgrades currently between admission and open                                           |
| `upgrade_max_concurrent` | gauge | - | count | worker | sum | worker | - | Configured concurrent upgrade limit (zero disables the limit) |
| `upgrade_per_tick_budget` | gauge | - | count | worker | sum | worker | - | Configured upgrade handoffs per tick (zero disables pacing) |
| `upgrade_admission_saturated` | gauge | - | count | worker | sum | worker | - | Workers awaiting a free upgrade slot after an over-capacity refusal |
| `upgrade_admission_recoveries_total` | counter | - | count | worker | sum | worker | - | Concurrent upgrade capacity recoveries after a refusal |
| `upgrade_deferred_depth`                    | gauge        | -                 | count   | worker  | sum       | worker | -                                             | Upgrade callbacks waiting in the bounded pacing queue                                   |
| `upgrade_deferred_oldest_age_seconds`       | gauge        | -                 | seconds | worker  | max       | worker | -                                             | Age of the oldest callback in the bounded upgrade pacing queue                          |
| `upgrade_deferred_rejected_total`           | counter      | -                 | count   | worker  | sum       | worker | -                                             | Upgrade callbacks shed because the bounded deferral queue was full                      |
| `ws_connection_headroom`                    | gauge        | -                 | count   | worker  | sum       | worker | -                                             | Remaining reserved-or-live WebSocket connection permits                                 |
| `waiting_room_queue_depth`                  | gauge        | -                 | count   | worker  | sum       | worker | -                                             | Recent waiting-room poll requests, including repeated polls                                              |
| `protection_posture_transitions_total`      | counter      | from,to           | count   | worker  | sum       | worker | -                                             | Protection posture level changes                                                        |
| `protection_posture_state`                  | gauge        | -                 | enum    | worker  | max       | worker | -                                             | Current protection posture (0 normal, 1 elevated, 2 siege)                              |
| `ws_connections`                            | gauge        | -                 | count   | worker  | sum       | worker | -                                             | Live WebSocket connections                                                              |
| `ws_connection_duration_seconds`            | histogram    | outcome           | seconds | worker  | sum       | worker | -                                             | WebSocket connection lifetime in seconds                                                |
| `ws_messages_total`                         | counter      | kind,outcome      | count   | worker  | sum       | worker | -                                             | Completed inbound WebSocket messages by kind and outcome                                |
| `ws_message_admission_rejected_total`       | counter      | reason,scope      | count   | worker  | sum       | worker | -                                             | Application WebSocket messages shed by established-message admission                    |
| `ws_message_duration_seconds`               | histogram    | kind,outcome      | seconds | worker  | sum       | worker | -                                             | Inbound WebSocket message handling duration in seconds                                  |
| `ws_subscriptions`                          | gauge        | -                 | count   | worker  | sum       | worker | `sum(ws_subscriptions) / sum(ws_connections)` | Live topic subscriptions; divide by ws_connections for the subscriber ratio             |
| `ws_publishes_total`                        | counter      | -                 | count   | worker  | sum       | worker | -                                             | Publish calls made, never per-recipient deliveries               |
| `ws_publish_outcomes_total`                 | counter      | outcome           | count   | worker  | sum       | worker | -                                             | Publish calls by aggregate delivery outcome                                      |
| `ws_backpressure_max_bytes`                 | gauge        | -                 | bytes   | worker  | max       | worker | -                                             | Worst per-connection outbound buffered bytes over the sampled set                       |
| `ws_backpressure_connections`               | gauge        | -                 | count   | worker  | sum       | worker | -                                             | Sampled connections holding a backpressured outbound queue                              |
| `ws_dropped_frames_total`                   | counter      | -                 | count   | worker  | sum       | worker | -                                             | Outbound WebSocket frames dropped under backpressure                      |
| `ws_dropped_bytes_total`                    | counter      | -                 | bytes   | worker  | sum       | worker | -                                             | Outbound WebSocket payload bytes dropped under backpressure               |
| `egress_refused_total`                      | counter      | scope             | count   | worker  | sum       | worker | -                                             | Publishes refused by a local egress ceiling. No local delivery or worker relay. A Redis bus can still relay them |
| `egress_window_evicted_total`               | counter      | scope             | count   | worker  | sum       | worker | -                                             | Live usage windows evicted at the ledger cap; each one stops enforcing its ceiling for the rest of its window |
| `pressure_saturation`                       | gauge        | -                 | ratio   | worker  | max       | worker | -                                             | Worker saturation, 0 healthy to 1 at the configured thresholds                          |
| `pressure_reason`                           | gauge        | -                 | enum    | worker  | max       | worker | -                                             | Pressure reason as a severity-ordered code (0 none to 6 memory)                         |
| `pressure_reason_transitions_total`         | counter      | from,to           | count   | worker  | sum       | worker | -                                             | Pressure reason changes, including incidents and recoveries                             |
| `pressure_sample_timestamp_seconds`         | gauge        | -                 | seconds | worker  | min       | worker | -                                             | Unix time of the most recent pressure sample; alert on its age                          |
| `resident_memory_bytes`                     | gauge        | -                 | bytes   | process | max       | worker | -                                             | Resident set size of the process                                                        |
| `heap_used_ratio`                           | gauge        | -                 | ratio   | worker  | max       | worker | -                                             | Used fraction of the nearest memory wall (heap vs the V8 limit, resident set vs the cgroup memory limit, worst-of) |
| `psi_cpu_some_avg10`                        | gauge        | -                 | percent | process | max       | worker | -                                             | Kernel pressure-stall CPU some avg10                                                    |
| `psi_memory_full_avg10`                     | gauge        | -                 | percent | process | max       | worker | -                                             | Kernel pressure-stall memory full avg10                                                 |
| `psi_io_full_avg10`                         | gauge        | -                 | percent | process | max       | worker | -                                             | Kernel pressure-stall IO full avg10                                                     |
| `cpu_throttled_ratio`                       | gauge        | -                 | ratio   | process | max       | worker | -                                             | Fraction of the window the cgroup CPU quota held the process suspended                  |
| `open_fds`                                  | gauge        | -                 | count   | process | max       | worker | -                                             | File descriptors currently open by the process                                          |
| `fd_soft_limit`                             | gauge        | -                 | count   | process | max       | worker | -                                             | Soft file-descriptor limit; new sockets fail with EMFILE at this count                  |
| `state_divergence_total`                    | counter      | role              | count   | worker  | sum       | worker | -                                             | Cross-worker state hash divergence detections                                           |
| `relay_gap_frames_total`                    | counter      | -                 | count   | worker  | sum       | worker | -                                             | Relayed frames proven lost to this worker                                               |
| `relay_spill_quarantines_total`             | counter      | reason            | count   | worker  | sum       | worker | -                                             | Workers quarantined after a relay spill ceiling                                         |
| `relay_spill_dropped_bytes_total`           | counter      | -                 | bytes   | worker  | sum       | worker | -                                             | Pending relay bytes discarded when a lagging worker was quarantined                     |
| `relay_spill_pending_age_seconds`           | gauge        | -                 | seconds | worker  | max       | worker | -                                             | Worst oldest-pending age observed at relay spill quarantine                             |
| `relay_frame_refused_total`                 | counter      | lane              | count   | worker  | sum       | worker | -                                             | Publishes refused by the sender-side relay frame ceiling or the fixed 65535-byte UTF-8 name limit; publish/batched lanes retain local delivery, coalesced performs none and refused values reach no sibling workers |
| `relay_frame_oversized_total`               | counter      | -                 | count   | worker  | sum       | worker | -                                             | Relay frames refused at the reassembly ceiling; the sending worker relay stream was stopped |
| `framework_assertion_violations_total`      | counter      | category,severity | count   | worker  | sum       | worker | -                                             | Framework production-assertion violations by category and severity                      |
| `framework_resource_growth_suspected_total` | counter      | resource          | count   | worker  | sum       | worker | -                                             | Sustained resource-growth suspicions raised by the optional auditor                     |
| `smooth_commands_evicted_total`             | counter      | queue             | count   | worker  | sum       | worker | -                                             | Smooth authority queued commands evicted at queueCap by queue                           |
| `metrics_snapshot_workers_expected`         | gauge        | -                 | count   | process | max       | merge  | -                                             | Workers the cluster metrics snapshot asked for a report                                 |
| `metrics_snapshot_workers_reporting`        | gauge        | -                 | count   | process | max       | merge  | -                                             | Workers with complete metric reports before the deadline                                |
| `metrics_snapshot_degraded`                 | gauge        | -                 | count   | process | max       | merge  | -                                             | 1 when the collection did not complete and this document is one worker, not the cluster |

Each posture change also logs one `[ws] protection posture <from> -> <to>` line with the rolling reject rate and the base pressure reason at the moment of transition. When enabled, HTTP/upgrade/message wrappers read one monotonic timer and emit bounded-label counters/histograms; native publishes add one boolean outcome increment; sampled gauges still ride the existing 1 Hz pressure timer. When metrics are off the original route and WebSocket handlers are registered unchanged, the publish hook is null, and no timer, label object, request closure, WeakMap entry, or subscriber walk is created. Instrument failures are contained (a registry that throws on emit logs once and is silenced; one that throws at instrument creation fails at startup, loudly). No client identity (IP, session) ever appears in a label - the per-IP picture lives in the extensions per-IP bucket's own `upgrade_bucket_*` counters, and capability-cookie failures in its `capability_cookie_misses_total{reason}` (an app hook that rejects on a cookie miss surfaces here as `auth_rejected`).

#### Package-attributed diagnostics

Adapter, extensions, and realtime structured diagnostics share one one-line
prefix. Its four routing fields are stable even when the human message or JSON
attributes evolve:

```text
[lantean/diagnostic source=svelte-adapter-uws component=runtime.listener event=runtime.listen.failed severity=fatal] ... {"schemaVersion":1,...}
```

Use the universal `svelte-adapter-uws/observability` entry point to emit the
same contract from an integration, or to normalize a mixed-version log stream:

```js
import {
  emitOperationalEvent,
  formatDiagnostic,
  parseDiagnostic,
  setOperationalEventSink,
} from "svelte-adapter-uws/observability";

const line = formatDiagnostic({
  source: "my-realtime-plugin",
  component: "runtime.delivery",
  event: "delivery.rejected",
  severity: "warn",
  message: "delivery was rejected",
  attributes: { reason: "queue-full" },
});

const parsed = parseDiagnostic(line);
// { format: 'canonical', record: { source, component, event, severity, ... } }

// This sink receives lifecycle events as well as failures from all three packages.
// Omit this to keep the default console output.
const restore = setOperationalEventSink((record) => {
  productionLogger[record.severity]({ operationalEvent: record });
});

emitOperationalEvent({
  source: "my-realtime-plugin",
  component: "runtime.delivery",
  event: "delivery.failed",
  severity: "error",
  message: "delivery failed",
});

// Tests and hot-reload owners can unregister this sink. Nested registrations
// resume the newest still-active sink; out-of-order disposal never resurrects one.
restore();
```

The adapter, `svelte-adapter-uws-extensions` and `svelte-realtime` share the
sink through a global symbol in each JavaScript realm. To capture the version
banner and all workers, register the sink in a preload module and start the
server with `node --import ./logging.mjs build/index.js`. Worker threads run
the preload in their own realm. A sink registered later in an application
hook receives only subsequent events in that thread.

The server sends lifecycle messages to the installed sink once with component
`runtime.lifecycle` and severity `info`. Without a sink it keeps the original
console lines. A throwing or rejecting sink sends the event and an
`operational.sink.failed` notice to the canonical console fallback. Sinks run
without delaying shutdown for pending promises. Application logs, opt-in
WebSocket debug lines and legacy console warnings and errors remain separate.

| Phase | Lifecycle events |
| --- | --- |
| Startup | `runtime.version`, `runtime.kit.initialized`, `runtime.static.indexed` |
| Routes | `runtime.websocket.auth-registered`, `runtime.websocket.registered`, `runtime.websocket.client-path`, `runtime.admin.registered` |
| Serving | `runtime.listen.bound`, `runtime.warmup.done`, `runtime.ready` |
| TLS | `tls.watch.started`, `tls.reload.served`, `tls.reload.recovered`, `tls.primary.watch-started`, `tls.primary.recovered` |
| Shutdown | `runtime.shutdown.started`, `runtime.draining`, `runtime.shutdown.waiting`, `runtime.shutdown.unbounded`, `runtime.init.unfinished`, `runtime.shutdown.complete` |
| Cluster | `cluster.starting`, `cluster.worker.registered`, `cluster.worker.listening`, `cluster.compute.ready`, `cluster.worker.restarting`, `cluster.acceptor.bound`, `cluster.acceptor.paused` |
| Cluster shutdown | `cluster.boot.cancelled`, `cluster.boot.shutdown-pending`, `cluster.shutdown.started`, `cluster.draining`, `cluster.shutdown.waiting`, `cluster.shutdown.unbounded` |

Use `attributes.durationMs` for elapsed milliseconds and `attributes.port` on
the bound event for the actual listening port. Redact host names and paths in
your sink as needed. Lifecycle strings are capped at 512 UTF-16 code units.
`tls.reload.served` includes the full `hostCount` and up to 16 `hosts` of 255
code units each. Operational callbacks such as realtime `onError` remain
supported and do not suppress framework diagnostics.

The `message` is fixed package-owned English fallback text. Topics, paths,
names, errors, and other externally supplied values remain in `attributes`,
so collectors can route on `event` without parsing prose. Canonical physical
lines are ASCII-safe: control, bidirectional, and non-ASCII message characters
are rendered as visible `\uXXXX` sequences, while the JSON suffix uses JSON
Unicode escapes and `parseDiagnostic()` restores the original attribute values.
An HTML dashboard must still escape those values and wrap each one in
`<bdi dir="auto">`; the terminal formatter deliberately emits no markup. See
[`translating.md`](./translating.md#bidirectional-text) for the rendering
boundary.

`parseDiagnostic()` returns `null` for unknown or malformed lines. During the
0.6 compatibility window it also returns `format: 'legacy'` for the adapter,
Bun and ws adapters, extensions, and realtime prefixes in the packaged inventory:
[`docs/legacy-diagnostic-prefixes.v1.json`](./legacy-diagnostic-prefixes.v1.json).
Assertions and the migrated operational events use the canonical prefix; other
owned warning/error sites keep those parser-covered families for this window.
Each package runs `scripts/check-diagnostic-attribution.js` in `npm run check`,
whose executable family manifest rejects a new unattributed or unparseable
warning/error prefix and prints the bounded residual call-site counts.
Attribution is not findability, so `scripts/check-console-index.js` also holds
every console failure under `src` - bar the build-time adapter and browser
halves, excluded by name - to printing through the registry, through a
diagnostic formatter, or with a reason recorded in that gate.

#### Cluster-wide metrics

The scrape route above reads `platform.metrics.serialize()`, and in a clustered deployment that is **one worker's registry, chosen at random**. Every worker thread builds its own registry, and they all serve the same port - `reuseport` lets the kernel pick, the acceptor mode picks for you - so consecutive scrapes land on different workers. Counters look like they jump backwards, gauges alias, and every `rate()` over them is noise. There is no per-worker port to scrape instead.

`platform.metricsSnapshot()` is the whole picture. It asks the primary to collect every live worker's values and merges them under the aggregation law in the table above. Cross-runtime integrations use `createMetricProfile` from `svelte-adapter-uws/observability` to declare [measurement availability and drop coverage](./transport-availability.md#metric-sources); the native adapter retains its full inventory:

```js run
// src/routes/metrics/+server.js
export const GET = async ({ platform }) => {
  const body = await platform.metricsSnapshot();
  return new Response(body, {
    headers: { "content-type": "text/plain; version=0.0.4" },
  });
};
```

- **It works without configuration.** When neither `websocket.metrics` nor `platform.setMetrics()` was configured, `platform.metricsSnapshot()` activates the built-in registry lazily and includes both adapter metrics and custom instruments registered on `platform.metrics`.
- **It merges in a single process too**, so the document has the same shape whether or not clustering is on. Turning `CLUSTER_WORKERS` on does not change what your dashboard reads.
- **Partial answers announce themselves.** Every document carries `metrics_snapshot_workers_expected` and `metrics_snapshot_workers_reporting`. Reporting counts only workers whose required counter factories are registered and whose required worker gauges have produced a real sample; a worker that answers IPC while empty, restarting, or partly initialized does not claim a complete metrics report. When a worker misses the deadline or lacks those families the counts differ, and every summed series may be understated for that scrape - alert on the difference rather than reading the dip as a real drop in traffic. A collection that fails outright sets `metrics_snapshot_degraded` to `1` instead: a worker that never heard back cannot know how many siblings it has, so the expected/reporting pair alone would read as complete. Alert on both.
- **Supplied registries stay adapter-only in snapshots.** When you supply your own registry via `websocket.metrics` or `platform.setMetrics(registry)`, what crosses the thread boundary is still only the values the adapter itself wrote, keyed by the names in its manifest - never your registry's rendered text. Custom metrics registered on an external registry are read from `platform.metrics` per worker. Custom instruments registered on the built-in registry are included in `platform.metricsSnapshot()` (summed across workers).
- **Prefix semantics are intentionally split by surface.** `createMetrics({ prefix: 'app_' })` makes the operator registry's own `platform.metrics.serialize()` output use names such as `app_open_fds`. `platform.metricsSnapshot()` always emits the canonical unprefixed manifest names such as `open_fds`: recognition and merge happen upstream of the registry's renderer. The snapshot never emits a mixture of prefixed and unprefixed adapter families.
- **One collection runs at a time, cluster-wide.** A scrape route is often unauthenticated, and one request that fans out to every worker is an amplifier. The bound lives in the primary, not in each worker: a request arriving while a collection is open joins it. Two scrapes microseconds apart want the same answer anyway.
- **It does not need `serialize()`.** The snapshot is built from mirrored values, so a registry that cannot render Prometheus text still gets a correct cluster document. `serialize()` is only needed for the single-worker `platform.metrics` route.
- **Cumulative families do not decrease.** Prometheus reads a decreasing counter or histogram bucket/count as a reset and spikes `rate()`. A worker that **exits** has its final counters and cumulative histogram state carried forward, up to its last moment when it ends itself, up to its last report when it is killed; a **live** worker that misses the deadline contributes its last known cumulative state; and a **degraded** document omits those families instead of publishing one worker's fraction. Gauges are never carried: a stale connection count is a wrong number rather than a lagging one, so gauges can dip when a worker is missing. `metrics_snapshot_workers_reporting` makes that partial view explicit. The residual is one-directional: a cumulative total can lag reality by up to one collection interval of one worker's traffic, and does not go backwards.

`timeoutMs` (default 2000, clamped to 50-10000) bounds the wait. The ceiling is deliberately below a default Prometheus scrape timeout: a snapshot slower than that is of no use to the thing asking for it, and a generous deadline on one caller would otherwise become the wait for every caller that joins its collection. The primary uses a slightly shorter budget than the caller, so the normal partial-answer path is the primary reporting who was missing, and the caller's own timer is only a backstop for a primary that never answers at all.

#### Shipped queries, alerts and a runbook

The aggregation laws above are the kind of thing an adopter reads once and then writes the wrong query against anyway. So they ship as executable artifacts rather than prose, in [`examples/observability/`](../examples/observability/):

- **[`queries.md`](../examples/observability/queries.md)** - the canonical expression for every metric, with its cross-worker law. Generated from the adapter's signal manifest, and regenerated by a test, so a new metric cannot ship without an entry.
- **[`rules.yml`](../examples/observability/rules.yml)** - Prometheus recording and alerting rules, for Prometheus 2.42 or newer (`keep_firing_for`). The recording rules encode the derived quantities most often written wrongly by hand: the subscriber ratio (numerator and denominator, never an average of per-worker ratios), descriptor headroom, the upgrade reject share, and the age of the pressure sample.
- **[`runbook.md`](../examples/observability/runbook.md)** - what each alert means, what to check, and what not to do. Every alert names a section, and a test fails if one points at a section that does not exist.
- **[`dashboard.v1.json`](../examples/observability/dashboard.v1.json)** - a compact Grafana dashboard with target filters and legends on every query, so independent deployments are never folded into one line.
- **[`rule-tests.v1.yml`](../examples/observability/rule-tests.v1.yml)** - official `promtool test rules` fixtures for low-volume rejection math, target isolation, missing completeness families, degraded snapshots, sampler stalls, down-target suppression, and unrelated-target isolation.

Every metric must either be covered by a rule or appear in the runbook's explicit no-alert list, and that is also enforced by a test. In a rules file "nobody thought about this metric" and "we decided not to alert on it" look identical; the list forces them apart.

The shipped rules identify adapter deployments by a constant scrape target
label: add `adapter: svelte-adapter-uws` under `labels:` in the
`static_configs` entry (or via a `relabel_configs` rule) of every scrape job
that reads `platform.metricsSnapshot()`. Without it the whole pack evaluates
over an empty set and never fires. The pack's `AdapterTargetMissing`
meta-alert pages when no target carries the label, so a forgotten relabel
surfaces as an alert instead of permanent silence; the deployment contract in
[`runbook.md`](../examples/observability/runbook.md) shows the exact config.

The dashboard and rule-test corpus carry an explicit version in their filenames;
the dashboard also carries it in its payload. Treat a later version as a reviewed
migration rather than silently rewriting an imported dashboard. The alert rules read the deployer's
`adapter_runbook_url` external label, so Alertmanager receives an absolute
base URL instead of a repository-relative link it cannot resolve.

#### Layered admission: upgrade-path + message-path

Use `websocket.upgradeAdmission` to limit handshakes and live sockets.
On established connections, `websocket.messageAdmission` limits calls to
application and plugin `message` hooks, binary `0x03` ingress and JSON `game`
publishes. Protocol controls such as unsubscribe and recovery stay available
under load. Both gates can run together.

```js
adapter({
  websocket: {
    upgradeAdmission: { maxConcurrent: 1000, maxConnections: 50000 },
    messageAdmission: {
      perConnectionRate: 30,
      globalConcurrent: 100,
      maxQueue: 50
    }
  }
});
```

All settings below belong to `websocket.messageAdmission`. Use safe integers.
A zero limit disables that limit. Each worker tracks its own connections, so
`global` covers only the connections on that worker.

| Key | Default | Scope and effect |
| --- | --- | --- |
| `perConnectionRate` | `0` | Frames per connection per window |
| `globalRate` | `0` | Frames per worker per window |
| `perConnectionBytesRate` | `0` | Incoming frame bytes per connection per window |
| `globalBytesRate` | `0` | Incoming frame bytes per worker per window |
| `rateWindowMs` | `1000` | Positive refill period in milliseconds for all four rates |
| `perConnectionConcurrent` | `0` | Application messages in progress on one connection |
| `globalConcurrent` | `0` | Application messages in progress across one worker |
| `maxQueue` | `0` | Messages waiting for concurrency slots in the worker's shared queue. A positive value requires at least one concurrency limit. |

Each rate is a token bucket that starts full and refills continuously. A frame
must fit every enabled bucket. A byte limit smaller than a single frame will
always refuse that frame. Rate refusals are immediate. Only concurrency limits
can put a frame in the queue.

A connection whose frame is refused receives `{ type: 'message-overloaded', reason, scope, retryAfterMs? }`,
at most once a second for each reason and scope, and not again before
`retryAfterMs` has passed. Every refused frame counts in
`ws_message_admission_rejected_total`.
The `scope` is `'connection'` or `'global'`. A `'rate_limit'` refusal includes
`retryAfterMs` as a retry hint. The other reasons are `'concurrency_limit'`
when queueing is disabled and `'queue_full'` when no waiting slot remains.

One guard is always on and has no option, for frames of every kind, protocol
controls and refused ones included. uWebSockets.js goes on reading one connection
while more waits than fits into one read (512 KiB), and nobody else on the worker
gets an answer meanwhile. When this has lasted 250 ms and more than 8 MiB went by, the
connections that sent more than 1 MiB of it are closed with **4429**, and
[`ADAPTER-ERR-LOOP-HELD`](./errors.md#adapter-err-loop-held) names them in the log. A ping
counts as 64 bytes.
A client that sends up to 8 MiB at once does not reach this by itself, however slow
the work for its messages is. A message counts with its size after decompression and
8 bytes more. An import that sends more than that at once to a hook with slow
synchronous work can be: send it in parts and wait for an answer to each. Many
connections that flood together still slow the worker down, up to some seconds for
each turn, so limit the connections of an address as well. The guard is in
the built server and `createTestServer`; Vite dev reads in small pieces and does not need it.

For a distributed rate limit shared across workers or instances, see
[`svelte-adapter-uws-extensions`](https://github.com/lanteanio/svelte-adapter-uws-extensions).
To gate individual calls inside a handler, import the admission helper.

```js
import { createAdmissionControl } from "svelte-adapter-uws-extensions/admission";
```

#### Publish-egress budget (`websocket.egress`)

The admission layers above bound what comes IN. `websocket.egress` bounds what goes OUT: every publish-family fan-out (`publish`, `publishWire`, `publishWireBatch`, `publishBatched`, `publishGame`, `sendTo`) is charged once per logical publish as serialized wire bytes times local recipients, and optional per-window ceilings refuse a publish before anything happens - no sequence is stamped, no frame is built, nothing reaches the native layer or the cross-worker relay, so subscribers never see a sequence gap. The caller gets the refusal shape (`false`, a zero count, or `{ seq: null, delivered: 0 }` on the game lane); relayed frames from sibling workers are charged once at their origin and never refused. [docs/tenancy.md](./tenancy.md) carries the cross-surface contract. The limit holds on the publishing instance: a [Redis bus](./tenancy.md#external-bus-egress-configuration) can still relay a refused publish.

```js
adapter({
  websocket: {
    egress: {
      windowMs: 1000, // default; floor 100
      topic: { messages: 5000, bytes: 10_000_000, deliveries: 500_000 },
      tenant: { messages: 2000, bytes: 4_000_000, deliveries: 200_000 },
    },
  },
});
```

Each ceiling is a non-negative safe integer per window; `0` (or omitted) disables that ceiling deliberately, and a misshaped value refuses the build on every intake surface. `messages` and `deliveries` refuse the publish that would cross them; `bytes` refuses once the window's charge has reached it (byte weight exists only after serialization, which must not precede admission), so the crossing publish is delivered and the next is refused. A batch frame is atomic - admitted whole against the pooled weight of every topic it spans, or refused whole, though [platform.batch()](./platform.md#platformbatchmessages) is a loop over independent publishes rather than one frame - so size ceilings above your largest single publish: one heavier than the whole window allowance never fits and is refused every time. The `tenant` ceilings key on the tenant a publish is charged to: the sender's [`attribution`](./plugins.md#authorization-model) tenant id on the game lane, or the handler module's `egressTenantOf(topic)` export - a pure synchronous `topic -> tenantId | null` resolver, which is how a framework's topic namespace (svelte-realtime's `@t/<id>/` prefix) plugs in without the adapter hardcoding topic grammar. Unattributed publishes fall under `topic` ceilings only; `principalId` is deliberately not a budget key here (per-principal budgets are the inbound rate limiter's job; egress budgets are tenant fair-share). Ceilings are tracked in a per-scope ledger bounded to 4096 keys unless `egress.maxKeys` sizes it (a safe integer 1024..2^24, rounded up to the next power of two - V8 sizes the backing table to a power of two either way, so the rounded bound holds no fewer keys in the same memory); memory is paid only for keys actually seated, so size it to the keys LIVE inside one window when `egress_window_evicted_total{scope}` shows sustained churn, and `egress.evictionSample` (default 8) widens the at-cap victim sample to match a much larger cap. [docs/tenancy.md](./tenancy.md) carries the sizing math.

Protocol control frames - `welcome`, subscribe acks, `lease-ok`, the flow-control window grants - are charged against no **egress** budget, and that part is a design position rather than an oversight: those budgets meter application-data fan-out, and charging control frames to them would let an exhausted tenant budget refuse the very grant frames that pace a client down, wedging the flow-control loop exactly when it is needed.

They carry their own ceiling instead, because the channel amplifies: a client names a topic in a few bytes and is answered with a whole frame. One measured shape on this runtime is an 8,191-byte `subscribe-batch` with numeric `ref: 1`, 256 distinct topics and empty overflow entries: 2,496 replies carry 177,042 payload bytes, about **21.6 times** the request size. Filling the same byte budget with a 128-character ASCII ref instead yields 2,453 replies and 490,383 payload bytes, about **59.9 times**. These are measured examples, not upper bounds: every reply echoes the ref, and longer refs can amplify further. Counts exclude the welcome frame and WebSocket/TCP framing.

Each connection may be sent **4 MiB of control frames per 10-second window**, after which it is closed with **4429**, the throttle code the bundled client already reconnects on. The ceiling is fixed, with no configuration option: a JSON subscription acknowledgement costs about 60 bytes plus its topic, while a shared binary codec also needs a wire-id announcement of about 40 bytes plus its topic. Restore size depends on topic names, refs and negotiated codecs; long names can exhaust the budget well below 70,000 topics. The measured numeric-ref overflow shape reaches the budget from about 20 KB/s of sustained inbound traffic; larger echoed refs need less. Application `send` and `publish` traffic is never charged here. See [`ADAPTER-ERR-CONTROL-EGRESS-EXHAUSTED`](./errors.md#adapter-err-control-egress-exhausted).

#### Per-topic publish rate (`pressure.publishRateFor`)

To shed or throttle one topic, look up that topic rather than the worker total. `platform.pressure.publishRateFor(topic)` answers from the last completed sample window, counting the publish-family calls this worker originated and admitted (not frames relayed in from other workers or instances, not egress-refused publishes, not `sendTo`) with a frozen `{ messagesPerSec, bytesPerSec, deliveriesPerSec, exact }`. The window keeps exact figures for its 4096 busiest topics; a topic outside them reads exact zeros when no topic was left out, and otherwise the highest figures among the left-out topics with `exact: false` - an upper bound, never an under-estimate. It returns `null` before the first sample and on `createTestServer` and Vite dev, which run no sampler, and throws `TypeError` for a non-string topic. The lookup allocates nothing and the topic never reaches metrics or introspection.

```js run
function publishUnlessHot(platform, topic, event, data) {
  const rate = platform.pressure.publishRateFor(topic);
  if (rate !== null && rate.messagesPerSec > 100) return false; // shed this topic only
  return platform.publish(topic, event, data);
}
```

`platform.pressure.topPublishRates(limit)` lists the `limit` busiest topics of the same window, up to those 4096, as `{ topics, omittedMax }`. `topics` has the entries of [`topPublishers`](./platform.md#per-topic-publish-rate-detection), which stops at five. `omittedMax` holds the highest `messagesPerSec`, `bytesPerSec` and `deliveriesPerSec` among the topics left out, and zeros when none was. Each worker lists only its own publishes. Add both up over all workers of all servers to rank topics across a cluster: a topic that a worker does not list published at most `omittedMax` there. It returns `null` where `publishRateFor` does and throws `TypeError` unless `limit` is a positive integer. Every call goes through the table of the window, so call it once per sample, not per message.

### Security configuration

Defense-in-depth opt-ins layered on top of `allowedOrigins`. All default to safe values; flip them only after the documented audit step.

- **`websocket.authPathRequireOrigin`** (default `true`) - the `/__ws/auth` POST endpoint refuses `Sec-Fetch-Site: cross-site`. A request with an `Origin` passes only when that origin passes `allowedOrigins`; one without passes under `allowedOrigins: '*'`, with `Sec-Fetch-Site: same-origin`, or, when `Sec-Fetch-Site` is absent, with `x-requested-with: XMLHttpRequest`, which the adapter client always stamps. Set `false` to accept native (non-browser) clients that send neither. A request that names an `Origin` still has to pass `allowedOrigins`, then also when it is cross-site, so list the origin of a webview or of a page on another site that uses the endpoint. `Sec-Fetch-Site: cross-site` without an `Origin` stays refused.
- **`websocket.compressCredentialedResponses`** (default `false`) - requests carrying `Cookie` or `Authorization` skip dynamic compression to defend against the [BREACH](https://en.wikipedia.org/wiki/BREACH) attack (compressed length leaks attacker-influenced reflected input alongside a secret). Set `true` only after auditing the page surface for BREACH defenses (random per-response masking, prefix randomization, no secrets reflected with attacker input). Build-time precompressed static files are unaffected.
- **`websocket.unsafeSameOriginWithoutHostPin`** (default `false`) - when `allowedOrigins: 'same-origin'` is paired with no fronting trust (no `ORIGIN` env, no `HOST_HEADER` env, no native TLS, no `upgrade()` hook), the runtime throws at startup because the same-origin check then compares two attacker-controlled headers (Origin vs Host). Set `true` to restore the previous warn-only behavior. Pin the deployment shape first (`ORIGIN`, `HOST_HEADER`, native TLS, or an `upgrade()` hook).

`websocket.allowSystemTopicSubscribe` (default `false`) and `websocket.allowNonAsciiTopics` (default `false`) are documented in [Topic validation](./hooks.md#topic-validation); `websocket.authorizeWireSubscribe` is documented in [Wire-subscribe authorization](./hooks.md#wire-subscribe-authorization). The Vite plugin mirrors all of these flags. It reads `authorizeWireSubscribe` from the adapter; repeat the other two in `vite.config.js` (for example, `uws({ allowNonAsciiTopics: true })`). `devSkipOriginCheck` (default `false`) on the plugin disables the dev-mode `allowedOrigins` enforcement for local-only scenarios.

`allowSystemTopicSubscribe`, `allowNonAsciiTopics`, `authPathRequireOrigin`, `compressCredentialedResponses`, `earlyConnection`, `unsafeSameOriginWithoutHostPin`, and `adminAuthAcknowledged` accept only `true` or `false` (or `undefined` for the default). Convert environment variable strings to booleans before passing them.

#### Upgrade refusal accounting

An application `upgrade()` hook that returns `false` produces HTTP `401`
in production, Vite development, and `createTestServer`. The server
evaluates each arriving request. Node's built-in WebSocket client was
observed retrying a refused `401` once on Node 24.23.0 and 26.14.0, using
the same handshake key. A returned `Response` is sent as it is and counts
under the same reason. If both requests reach `upgrade()`, it runs twice.
Each hook refusal increments `upgrade_rejected_total{reason="auth_rejected"}`
where metrics are enabled. Each request that reaches the production
per-address limiter uses its own unit. Keep refusal-side effects idempotent
and interpret rejection counts as requests.

`null`, `undefined`, `0`, `NaN` and `''`, bare or as the user data of
`upgradeResponse()`, are refused like `false`: only an object accepts, and
`{}` accepts a visitor without user data. The server reports such an answer
as `ADAPTER-ERR-UPGRADE-HOOK`, at most once a minute for each hook.
`subscribe` differs on purpose: it answers a question about one topic, so
nothing means no objection, while `upgrade` says who the visitor is.

On uWebSockets.js 20.72 and newer, the native HTTP parser refuses
`Transfer-Encoding` alongside `Content-Length` (including an empty
`Transfer-Encoding`), malformed `Host` headers, non-HTTP/1.1 request lines,
oversized header blocks, and raw target bytes before the upgrade callback runs.
Those requests receive the library's HTML `400` page and a closed connection
and are not counted on `upgrade_rejected_total`.

### Outbound SSRF gate (`svelte-adapter-uws/safe-url`)

Server-side code that fetches a user-supplied URL - an outbound webhook, a link preview, an avatar import - is a classic SSRF target. `isSafeUrl` returns whether the literal URL passes the configured policy, and never throws. It does not establish the destination of a later connection:

```js
import {
  isSafeUrl,
  checkUrl,
  classifyAddress,
} from "svelte-adapter-uws/safe-url";

if (!isSafeUrl(userWebhookUrl)) throw new Error("Webhook URL is not allowed");

checkUrl("http://168.63.129.16/"); // Azure WireServer, reason: 'metadata'
checkUrl("http://169.254.169.254/"); // { safe: false, reason: 'metadata' }
classifyAddress("8.8.8.8"); // null, i.e. a real public address
```

It is pure and synchronous, classifying the URL's _literal_ host: loopback, link-local, RFC1918, CGNAT, cloud metadata (v4, v6 and by hostname), and the IPv4-embedding IPv6 forms - IPv4-mapped, NAT64, 6to4, ISATAP - are unwrapped to the embedded IPv4 and re-checked, so `http://[64:ff9b::a9fe:a9fe]/` cannot smuggle the metadata IP past an IPv4-only check. Non-http(s) schemes are refused in every mode. The async `checkUrlResolved` also classifies the address snapshot returned by a caller-supplied resolver and returns the checked `addresses` and `hostname`; it does not connect by itself.

**On a NAT64 network, declare your prefix.** The default classifier recognises NAT64 embeddings across `64:ff9b::/32`; if your translator uses a Network-Specific Prefix elsewhere, `nat64Prefix` is required for SSRF protection because that range otherwise looks like ordinary public IPv6. Inside the recognised range, an IPv6 address still does not record which of the six RFC 6052 prefix lengths produced it, so without a declaration the embedded IPv4 is read at all of them and the URL refused if _any_ reading looks private. That is fail-closed but costs real destinations - the readings that do not match your prefix decode prefix bits into a phantom address, which refuses roughly a quarter of public destinations at `/48` and a third at `/32` and `/40`. For a `/96` inside `64:ff9b:1::/48` the subnet id becomes the phantom's leading octets, so about a quarter of subnet ids refuse _everything_.

```js
isSafeUrl(url, { nat64Prefix: "64:ff9b::/96" }); // or '64:ff9b:1:a::/96', or your own NSP
```

One reading is then taken instead of six, which removes the over-block entirely. A private embedded address is still refused, so a _correct_ declaration cannot re-open a blocked destination.

> **Declare the exact prefix your translator uses.** Treat this option as a trusted assertion about your network. A parseable wrong length in _either_ direction can turn an address the guard would otherwise refuse into an allowed one. A shorter declaration reads prefix bits as the destination; a longer declaration reads destination and suffix bits. For example, declaring a parent `/48` for a real `/96` can miss `169.254.169.254`, while declaring `/64` for a real `/48` can read private `10.8.8.8` as public `8.8.0.0`. The real prefix length is not recoverable from the address text, and trying every length would restore the false positives this option exists to remove. A non-zero suffix proves some mismatches and is refused, but a clean suffix does not prove the declaration correct. A value that cannot be read, such as one without its length, with a length other than 32, 40, 48, 56, 64 or 96, or with quotes around it, refuses every URL and address with `invalid-nat64-prefix` until it is corrected, except in mode `off`. White space around the value is ignored, and a blank value means that the option is not set. At `/96`, RFC 6052 also requires bits 64-71 of the prefix itself to be zero; a `/96` declaration that breaks that rule refuses the whole range rather than none.

The dead-subnet problem is not confined to `/96` either: a `/56` on an unlucky subnet byte refuses 100% of destinations, and a `/40` averages ~44% across subnet bytes for the same reason. Nothing about the prefix tells you whether yours is one of the bad ones, which is the whole argument for declaring it.

Note `allow` (in `allowlist` mode) narrows the permitted set - it never widens it. The range checks run first, so allowlisting a private host does not re-open it, and `allow` is not an escape from the over-block above.

**Guarantee:** In `strict` and `allowlist` modes, literal private, local,
metadata and supported IPv4-embedding forms fail closed; resolved addresses
receive the same range classification. `off` bypasses address range checks and
skips the resolver. Every mode retains the http(s) scheme gate.

**Requires:** A resolved check validates one DNS snapshot. Retain that snapshot
and bind the actual transport to its checked addresses; calling ordinary
`fetch(url)` afterward may resolve the hostname again. Preserve the original
hostname for HTTP Host, TLS SNI and certificate verification. Disable automatic
redirect following and validate and pin each redirect destination before
connecting. A proxy or connection pool must preserve that destination policy.
Declare the exact translator prefix on a NAT64 network whose prefix is not
safely inferable.

A safe connection sequence is: call `checkUrlResolved` with a `resolve`
callback, pass the result's `addresses` and `hostname` to
`createPinnedLookup(addresses, { hostname })`, and make the request with
`{ lookup, agent: false }`, so the socket reaches only a checked address while
`Host`, SNI and certificate verification keep the original name.
`createPinnedLookup` throws for a blocked address unless `allowPrivate: true`.
Like `dns.lookup`, the lookup never calls back before it has returned.
Turn off automatic redirects and check each `Location` with
`validateRedirectHop(fromUrl, location, options)`, which refuses an `https:` to
`http:` downgrade unless `allowDowngrade: true` and returns the next hop's
`url`, `addresses` and `hostname`. The adapter's webhook delivery transport
performs its own pinned lookup.

**Verified:** The executable address, DNS, allowlist, NAT64, 6to4, ISATAP, and
metadata corpus is in [`test/safe-url.test.js`](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/test/safe-url.test.js).

### Verifying a received webhook (`svelte-adapter-uws/plugins/webhooks`)

`verifyWebhookSignature` is the receiving half of the delivery signature, shipped as code rather than a prose snippet because the contract has four ways to get subtly wrong and every receiver that re-implements it from documentation gets to make those mistakes independently.

```js run
import { verifyWebhookSignature } from "svelte-adapter-uws/plugins/webhooks";

export async function POST({ request }) {
  const headers = Object.fromEntries(request.headers);
  // The RAW bytes, before any JSON round-trip.
  const rawBody = await request.arrayBuffer();

  if (
    !verifyWebhookSignature(headers, rawBody, {
      secret: process.env.WEBHOOK_SECRET,
    })
  ) {
    return new Response("bad signature", { status: 401 });
  }
  const event = JSON.parse(new TextDecoder().decode(rawBody));
  // ...
}
```

**Pass the body as bytes, not as a parsed object.** Any byte container works - a Node `Buffer`, the `ArrayBuffer` from `request.arrayBuffer()`, a typed-array view over one, or the raw string. A parsed object is refused rather than coerced, because `JSON.stringify` does not reproduce the bytes the sender signed: key order, whitespace and number formatting all differ, so a re-serialized body verifies against nothing.

It returns a boolean and never throws, including when `options` is omitted entirely - every malformed input fails closed. The signature covers `"<timestamp>.<body>"`, and the timestamp is required and checked against a freshness window (`toleranceSeconds`, default 300) so a captured delivery cannot replay forever. Comparison is constant-time. During a secret rotation pass `secrets: [next, previous]`; the sender emits both entries in one header and either one accepts.

> **Breaking receiver change: update receivers before upgrading senders.** A
> receiver that still verifies `HMAC(secret, body)` rejects every delivery from
> the timestamped sender. The sender deliberately does not emit a second,
> body-only signature: accepting that legacy entry would keep captured
> deliveries replayable forever while making the migration look secure.

Within the five minutes a copy of a delivery still verifies. To handle each event
once, remember an event ID from inside the signed body. If there is none, remember
a hash of what was signed. Two events with the same body in the same second then count
as one:

```js
import { createHash } from "node:crypto";

// The same for every copy of a delivery. Call it after the verification.
export function deliveryId(headers, rawBody) {
  // A header that came twice can be an array. The verification reads the first entry.
  const [timestamp] = [headers["x-webhook-timestamp"]].flat();
  return createHash("sha256")
    .update(timestamp + ".")
    .update(rawBody instanceof ArrayBuffer ? Buffer.from(rawBody) : rawBody)
    .digest("hex");
}
```

Do not remember the `x-webhook-signature` header. It is a list and is accepted when
one entry fits, so a copy with another entry added verifies and looks new. The
`idempotency-key` header is not signed.

**Guarantee:** Verification covers the received timestamp and exact body bytes,
uses constant-time digest comparison, rejects stale or malformed inputs, and
returns `false` rather than throwing for invalid input shapes.

**Requires:** Preserve the raw bytes, configure at least one secret, keep the
freshness check enabled, and add application deduplication when replay inside
the accepted window matters.

**Verified:** Byte-container, rotation, freshness, malformed-input, and sender
round-trip cases are executable in
[`test/webhooks-delivery.test.js`](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/test/webhooks-delivery.test.js).

### Sending a webhook (`deliverWebhook` and the delivery controls)

`deliverWebhook(config, topic, event, data, hooks?)` performs one outbound delivery and returns its terminal outcome. It never throws and reports nothing - the caller owns reporting and dead-letter capture. The optional `hooks` are three independent controls; omit them and delivery behaves as it always has, with first attempts unrationed and retries bounded only by `retry.attempts` (default 3).

```js
import {
  deliverWebhook,
  createWebhookAdmission,
  createRetryBudget,
  createWebhookBreaker,
} from "svelte-adapter-uws/plugins/webhooks";

// One set of controls per process, shared by every delivery.
const admission = createWebhookAdmission(); // first attempts, per destination address
const budget = createRetryBudget(); // retries, per hooks.key
const breaker = createWebhookBreaker(); // endpoint ejection, per hooks.key

const outcome = await deliverWebhook(
  {
    url: "https://hooks.example.com/inbox",
    secret: process.env.WEBHOOK_SECRET,
  },
  "orders",
  "created",
  { id: 17 },
  { admission, budget, breaker, key: registrationId },
);

if (!outcome.ok) {
  if (outcome.err.code === "WEBHOOK_ADMISSION_DENIED")
    queue.push(event); // over allowance, retry later
  else if (outcome.err.code === "WEBHOOK_CIRCUIT_OPEN")
    deadLetter(event); // endpoint ejected
  else deadLetter(event, outcome.err, outcome.attempts);
}
```

`timeoutMs` (one attempt) and `callbackTimeoutMs` (one of your callbacks) default to 10000 and go from 1 to 2147483647 milliseconds. With any other value, `Infinity` included, nothing is sent and the outcome is `ok: false` with `attempts: 0`.

The same holds for `maxRedirects` (an integer of 0 or more, default 5) and for `retry`: `attempts` (an integer of 1 or more, default 3), `initialDelayMs` (100), `maxDelayMs` (5000) and `backoffMultiplier` (2), each 0 or more. Text that is a number, such as `'0'` from an environment variable, counts as that number. Empty text does not, and neither does a `retry` that is no object: `retry: false` sends nothing. Use `retry: { attempts: 1 }` for a single request.

The same happens when `idempotencyKey` returns more than 256 characters or one that an HTTP header cannot carry. Tab, printable ASCII and Latin-1 are allowed; hash or encode other text, such as an order number in Chinese.

Three controls, three different questions, and the scoping differs on purpose:

| Hook              | Rations                              | Keyed by                                                                                             | Denial                                                                                     |
| ----------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `hooks.admission` | the FIRST attempt of each delivery   | `<address>:<port>` - every address the SSRF gate pinned the socket to (not `hooks.key`, not the URL) | terminal `attempts: 0`, `WebhookAdmissionDeniedError` (`code: 'WEBHOOK_ADMISSION_DENIED'`) |
| `hooks.budget`    | each RETRY, before its backoff       | `hooks.key`                                                                                          | terminal, carrying the last delivery error                                                 |
| `hooks.breaker`   | every attempt to an ejected endpoint | `hooks.key`                                                                                          | terminal `attempts: 0`, `WebhookCircuitOpenError` (`code: 'WEBHOOK_CIRCUIT_OPEN'`)         |

Use `err.code === 'WEBHOOK_CIRCUIT_OPEN'` to handle an open circuit across
package versions. Separate copies of the breaker that share the error brand
also recognize each other's errors with `instanceof WebhookCircuitOpenError`.

The admission gate ignores both `hooks.key` and the URL because a scheduler typically holds one registration (and one key) per subscription, and several registrations routinely point at the same endpoint. Keying the first-attempt ceiling on the caller's key would give each of them a full allowance, so the configured ceiling would come out multiplied by the number of registrations. Keying on the URL or its origin only narrows that, because the caller picks the hostname too - `127.0.0.1:8080`, `localhost:8080`, `localhost.:8080` and any number of wildcard-DNS names are distinct URLs reaching one listener. A pinned address is the one part the caller cannot rename, so registrations, aliases, path rewrites and per-event `url` callbacks that land on one address draw on one bucket.

The gate charges every address in the pin, not one chosen member of it: which member the socket ends up on is decided by the connect logic, and the caller orders its own DNS answer, so a single-member rule would name a bucket a padded answer can point away from. Charging the set settles it - whichever address the request goes to has paid for it.

What that does not cover, stated so nobody has to discover it:

- One endpoint published on several addresses (separate IPv4 and IPv6 literals, or DNS answers whose address sets differ) is several destinations, holds one allowance each, and a delivery to it spends one unit at each of them. A caller who controls its own DNS answer can therefore spend an unrelated address's allowance without sending it any traffic. What holds without qualification is narrower: a request cannot be put on an address **at the first hop** without spending that address's unit - see the redirect bullet below for what happens after it.
- A refusal part-way through a multi-address set keeps the units already taken (the interface only takes), so a refused delivery can cost more than it sent, never less.
- A DNS answer wider than 32 addresses is pinned to its first 32, so the socket may use only those and only those are charged.
- The in-process gate is per process, so a cluster multiplies allowances by replica count until a shared implementation with the same `take(destination)` interface is injected through the same seam.
- A redirect hop is not charged. The redirect target is chosen by the endpoint being delivered to, so charging it would let anyone who can register a webhook drain a bystander's allowance by answering `302` to that bystander. Size what that leaves unmetered from both knobs rather than from `maxRedirects` alone: delivery is attempted once per hop and retries inside each hop, so one admitted delivery can issue up to `(maxRedirects + 1) * retry.attempts` requests - **18** at the defaults of `5` and `3` - and only the first hop's destination set is charged. The SSRF gate still runs on every hop, so none of them can reach an address the gate refuses; they are unmetered, not unchecked.

A URL the SSRF gate rejects costs nothing: the gate runs first, so an unparseable URL, a `file:` / `data:` / `gopher:` scheme and a blocked address (link-local metadata, private ranges) never spend a destination's allowance.

The gate checks the URL as written, so userinfo that URL parsing would drop (`https://@host/`, `https://a.com\@host/`) is refused, on the first hop and on every redirect `Location`. On a NAT64 network pass the same `nat64Prefix` to the delivery config that [the SSRF gate](#outbound-ssrf-gate-svelte-adapter-uwssafe-url) takes; it applies to the URL, to every resolved address and to every redirect hop. The response is closed as soon as its status line arrives, so a receiver that trickles a body holds no socket after the delivery has settled. A receiver that answers `101 Switching Protocols` or closes the connection without an HTTP response has its socket torn down immediately and fails the attempt, so retries, the circuit breaker and caller concurrency limits see the failure promptly rather than hanging indefinitely.

A denial is deliberately distinguishable from a delivery failure: nothing was sent and the endpoint said nothing about its health, so requeue the event rather than dead-lettering it, and note that the breaker is not moved by an admission denial (only outcomes with `attempts > 0` move it). When a half-open probe ends with `attempts: 0`, `deliverWebhook` calls the release function returned by `breaker.guard(key)` so the next delivery can probe again without counting the pre-network refusal as a failure. Only a definite no from an injected gate (`false`, or the `0` a Lua-scripted shared backend replies with) refuses a delivery - a throw, or an implementation that answers with nothing, admits, because a shared backend having a bad minute must not become an outbound outage.

### Capacity model

Every internal `Map` / `Set` that grows with client behaviour or topic cardinality has an explicit upper bound and a defined behaviour at saturation. The defaults are deliberately generous (1,000,000 for the retained-state caps, except subscriptions per connection at 65,536, since each landed subscription is also a native topic-tree entry of about 700 bytes and one admitted connection must not be able to hold hundreds of megabytes) - far above any healthy single-connection use, even at uWS's million-connection scale - so the cap catches obvious bugs and runaway clients without ever biting real apps. Aggregate live-connection memory is bounded separately by the opt-in `upgradeAdmission.maxConnections`; per-connection caps are not the right place to defend against a 1M-connection DoS.

One row is deliberately far tighter than the rest: subscribe attempts **in authorization** are capped at 4,096 rather than a retained-state figure, because each one is a live invocation of your `subscribe` / `subscribeBatch` hook - typically a database or session-store query - and not a Set entry. It bounds concurrency, not ownership, so it is transient by construction: every attempt that settles frees its slot, the refusal is the retryable `RATE_LIMITED`, and the stock client re-asks for a topic refused that way on a jittered exponential backoff, giving up after a few attempts and leaving the denial on the `denials` store. The landed-subscription cap in the row above is what bounds how many topics one connection may end up holding.

| Site                                            | Default cap                        | Behaviour at saturation                                               | Override                                             |
| ----------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------- |
| Subscriptions per connection                    | 65,536                             | `subscribe-denied` with reason `'RATE_LIMITED'`                       | not exposed                                          |
| Subscribe attempts in authorization per connection | 4,096                           | `subscribe-denied` with reason `'RATE_LIMITED'`; the attempt never reaches the hook | not exposed                            |
| Pending `platform.request` calls per connection | 1,000,000                          | promise rejects with "pending requests exceeded"                      | not exposed                                          |
| `sendCoalesced` keys per connection             | 131,072                            | drop the entry queued first and tell the client                       | not exposed                                          |
| Topic seq registry (`topicSeqs`)                | 1,000,000                          | one structured `console.warn` with topN publishers; publish continues | not exposed (resume protocol depends on persistence) |
| Shared binary topic registry (`sharedTopics`)   | 4,096 subscribed shared topics per worker | unsubscribed topics never enter; at cap, bounded idle-slot reclamation protects active cohorts, overflow subscribed topics fall back to JSON locally (relay still carries binary codec metadata), and `wire.shared-topics.full` warns once per 60 s | not exposed                                          |
| Runaway-publisher warn dedup                    | 1,000,000                          | FIFO-evict oldest entry on insert                                     | not exposed                                          |
| `envelopePrefixCache`                           | 8192 event and topic pairs         | Sample misses and admit repeats at capacity. Trim a full cache by half every 60 s. A pair whose topic and event exceed 512 characters together is not held. | not exposed                                          |
| `decodeCache`                                   | 256                                | FIFO half-evict                                                       | not exposed                                          |
| SSR dedup in-flight                             | 500 renders, at most four `Accept` values per key | a request that cannot lead renders on its own                         | not exposed                                          |
| SSR dedup keys answered publicly within 30 s    | 1,024 keys of up to 2,048 characters, each with up to four `Accept` values of up to 512 characters | drop the key, or the key's `Accept` value, used least recently on insert; a longer key or value is not held | not exposed                                          |
| SSR dedup body buffer per request               | 512 KB                             | response replays without dedup                                        | not exposed                                          |
| Upgrade rate-limit IP map                       | 10,000 entries, 128-character keys | least active of rotating sample, at insertion                         | not exposed                                          |
| Auth-preflight rate-limit IP map                | 10,000 entries, 128-character keys | least active of rotating sample, at insertion                         | not exposed                                          |
| Connections of the process                      | the limit of file descriptors less a reserve | close the new connection, see [near the limit](./tuning.md#what-happens-near-the-limit) | not exposed                                          |
| Aggregate live connections per worker           | unbounded by default               | reject upgrade with 503 once `maxConnections` permits are held        | `upgradeAdmission.maxConnections`                    |
| Live connections per address and worker         | unbounded by default               | reject further upgrades with 429 for that address                    | `upgradeAdmission.maxConnectionsPerIp`               |
| Wait for the first text or binary message       | disabled by default                | close with 1008 after the configured delay                           | `upgradeAdmission.firstMessageTimeoutMs`             |
| Upgrade callbacks deferred per worker            | 1,024 when pacing is enabled       | reject upgrade with 503; O(1) FIFO drain                              | `upgradeAdmission.maxDeferred`                       |
| Outbound buffer per connection                  | 1 MB                               | uWS drops the frame for that subscriber only                          | `wsOptions.maxBackpressure`                          |

Both rate-limit maps key IPv6 on its **/64 prefix**, not the full address: a /64 is the smallest block a host is routinely given, so keying on the /128 would let one ordinary attacker source every request from a fresh address and never share a bucket with itself. IPv4 keeps its full address, and so does anything whose /64 is shared by unrelated clients - IPv4-mapped, NAT64 (`64:ff9b::/32`), Teredo (`2001::/32`) and link-local. A 6to4 address (`2002::/16`) encodes its site allocation and is keyed coarser, on its **/48 site prefix**, so the whole site shares one bucket. Note the consequence for legitimate traffic: clients behind one /64 (a campus, an office, a VPN) share a bucket.

**Plugin caps** use finite defaults and fail by refusing work or evicting bounded state:

| Plugin                  | Cap                                                                                                                                                                                                                                                              | Behaviour at saturation                                                                                                                                                                                                                  | Override                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `replay`                | `maxTopics: 100`, ring `size: 1000`                                                                                                                                                                                                                              | LRU topic loses its messages / ring overwrite                                                                                                                                                                                            | per-topic options                                                                      |
| `presence`              | `maxConnections: 1_000_000`, `maxTopics: 1_000_000`, `maxTopicsPerConnection: 100`                                                                                                                                                                               | drop oldest registry entry; leave a connection out of further rosters, logged once                                                                                                                                                       | constructor options                                                                    |
| `cursor`                | `maxConnections: 1_000_000`, `maxTopics: 1_000_000`                                                                                                                                                                                                              | drop oldest insertion-order entry; pending throttle timers cleared                                                                                                                                                                       | constructor options                                                                    |
| `throttle` / `debounce` | `maxTopics: 1_000_000`                                                                                                                                                                                                                                           | flush pending then drop oldest topic                                                                                                                                                                                                     | second arg to `throttle(interval, options)` / `debounce(...)`                          |
| `lock`                  | `maxKeys: 1_000_000`                                                                                                                                                                                                                                             | new-key `withLock` rejects with "active key count exceeded"                                                                                                                                                                              | constructor options                                                                    |
| `ratelimit`             | `maxBuckets: 1_000_000`                                                                                                                                                                                                                                          | evict the least active unbanned bucket of a sample on insert; `onEvict` callback fires                                                                                                                                                   | constructor options                                                                    |
| `queue`                 | `maxSize: 1_000_000` per key, `maxKeys` / `maxPendingTotal` / `maxRunningTotal` `1_000_000` aggregate                                                                                                                                                            | `push` rejects with a typed `err.code`, `onDrop` fires with the bound that tripped; work over `maxRunningTotal` waits its turn rather than being rejected                                                                                | constructor options (pass `Infinity` to opt out)                                       |
| `dedup`                 | `maxEntries: 10_000`                                                                                                                                                                                                                                             | soft + hard cap, oldest insertion-order evicted                                                                                                                                                                                          | constructor options                                                                    |
| `session`               | `maxEntries: 10_000`                                                                                                                                                                                                                                             | soft + hard cap, oldest insertion-order evicted                                                                                                                                                                                          | constructor options                                                                    |
| `groups`                | `maxMembers: 1_000_000` per group                                                                                                                                                                                                                                | `join` returns `false`, `onFull` callback fires                                                                                                                                                                                          | constructor options (pass `Infinity` to opt out)                                       |
| `crdt`                  | `maxUpdateBytes: 262_144` (256 KiB), `maxDocumentBytes: 1_048_576` (1 MiB, retained + pending structs/deletes), `maxClusterUpdateBytes: maxDocumentBytes + maxUpdateBytes`, `maxRootTypes: 1024`, `maxSubdocuments: 1024`, `maxSamePositionInserts: 256` (budget `64 * 256` comparisons), `maxUpdateStructs: Infinity`, `maxUpdateCopies: 268_435_456` array values | refuse before mutating the live `Y.Doc` (`admitUpdate` returns `UPDATE_TOO_LARGE` / `DOCUMENT_TOO_LARGE` / `ROOT_TYPES_LIMIT_EXCEEDED` / `UPDATE_TOO_COMPLEX` / `MALFORMED_UPDATE`; past the comparison budget items get their neighbours as anchors; `persist.load` rejects with `CrdtAuthorityError`; `diff` falls back to canonical full state) | `createCrdtAuthority` options                                                          |
| `smooth`                | `queueCap: 1024` per entity per queue (client & server), `maxCommandsPerTick: Infinity`                                                                                                                                                                          | evict oldest queued commands; per-entity and aggregate counts exposed via `stats()`, optional `onEvict` callback, and `smooth_commands_evicted_total{queue}`                                                                             | `createSmoothAuthority` options                                                        |
| `webhooks`              | opt-in: `createWebhookAdmission` `capacity: 100`, `refillPerSec: 10` per destination address, `maxKeys: 1024` destinations, so an aggregate 102,400 admitted deliveries in a burst / 10,240 per second per process; same per-key figures for `createRetryBudget` | delivery refused with `WEBHOOK_ADMISSION_DENIED` (admission) / retries stop early (budget); at `maxKeys` only a bucket refilled to full is reclaimed, and a destination that cannot be tracked is refused rather than admitted untracked | factory options (lower `maxKeys` to lower the aggregate); omit the hook for no ceiling |

The `webhooks` row is the only opt-in one: those caps exist only once you pass the hooks to `deliverWebhook`, so the row states the default figures of the control rather than of the plugin. `capacity: 100` bounds one destination and `maxKeys * capacity` bounds the process, but both count ADMITTED DELIVERIES rather than HTTP requests, so neither is the figure to size an outbound path off on its own: one admitted delivery may issue up to `retry.attempts` x (`maxRedirects` + 1) requests - 18 on the delivery defaults - and the path has to carry that multiple. Lower `retry.attempts` or `maxRedirects` to shrink the multiplier, `maxKeys` to shrink the aggregate. A delivery to a host answering with several addresses spends one unit at each of them, so both figures are upper bounds on deliveries rather than exact counts of them.

Two policy notes:

- **Per-conn cap math at uWS scale.** The per-conn caps catch single-connection bugs (a `for (i=0; i<N; i++) ws.subscribe('topic-' + i)` loop, a misbehaving extension) and, for subscriptions, bound what one admitted connection can pin in native memory (about 46 MB at 65,536). They do not pretend to OOM-protect a 1M-connection server on their own: set the per-worker `upgradeAdmission.maxConnections` ceiling for the aggregate.
- **`topicSeqs` is warn-only.** The seq registry cannot evict entries - the resume protocol depends on each topic's monotonic counter persisting for the process lifetime, and dropping a row would corrupt any reconnecting client trying to resume that topic. The cap fires a single structured `console.warn` with the topN recent publishers when the threshold is first crossed; ops sees the leak shape and can reduce topic cardinality (or opt out with `{ seq: false }` per publish) before OOM.

### Static file behavior

All static assets (from the `client/` and `prerendered/` output directories) are loaded once at startup and served directly from RAM. A symbolic link or junction is indexed only when its real target lies inside the same output directory and is not an excluded dot path, and a directory reachable through two paths is indexed once, under its real path. Browser-encoded names match indexed filenames, including Unicode names with a tilde on Windows. Large responses advance through the cached buffer as each socket becomes writable, so a slow reader does not retain a separate copy of the unsent body. Full responses and open-ended ranges retain their complete requested length. Prerendered clean URLs also accept a composed Unicode alias when it remains non-ASCII and does not conflict with a real name; directory-style aliases keep their trailing slash. Each response automatically includes:

- `Content-Type`: detected from the file extension, with `charset=utf-8` for plain text (`.txt`, `.text`, `.log`, `.conf`, `.ini`), CSV, TSV, Markdown, HTML, CSS, JavaScript, WGSL, calendar, WebVTT, and YAML. XML and RTF retain their in-band encoding declarations.
- `Vary: Accept-Encoding`: required for correct CDN/proxy caching when serving precompressed variants
- `Accept-Ranges: bytes`: enables partial content requests (e.g. for download resume)
- `X-Content-Type-Options: nosniff`: prevents MIME-type sniffing in browsers
- `ETag`: computed once from the file contents when the cache is built. Unchanged content keeps its validator across builds and can revalidate with `304 Not Modified`. Each content-coding is a distinct representation and carries its own validator, with the coding appended inside the quotes (`"digest"`, `W/"digest-br"`, `W/"digest-gzip"`), so revalidation cannot cross representations. `If-None-Match` uses weak comparison: the selected tag matches with or without its `W/` prefix, including in a list. `If-Match` keeps the adapter's exact-issued-validator policy: a complete tag issued for any coding succeeds, and so does `W/"digest"`; removing `W/` from a coded tag does not
- `Cache-Control: public, max-age=31536000, immutable`: for versioned assets under `/_app/immutable/`. These assets omit `ETag` and `Last-Modified`, but `If-None-Match: *` still answers `304` for GET and HEAD because the representation exists. `If-Match: *` succeeds; a specific tag cannot match and answers `412`. Date conditions are ignored without `Last-Modified`.
- `Cache-Control: no-cache`: for all other assets by default (forces ETag revalidation); matching `staticCacheControl` rules replace this value. With `staticLastModified: true`, files whose modification time is before 1900 or newer than the held indexing clock omit `Last-Modified` and ignore date conditions; their ETag remains available for revalidation. The clock refreshes once per second, so very recent files can also omit this validator for the lifetime of that cache entry.

By default, static and prerendered files use entity tags for revalidation. The server omits `Last-Modified` and ignores `If-Modified-Since` and `If-Unmodified-Since`. Set `staticLastModified: true` to enable file dates and date-based preconditions.

**Range requests (HTTP 206)** let players seek through audio and video imported by a component. Static files support a single byte range such as `bytes=0-499`, `bytes=-500` or `bytes=500-`. The [range unit](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.1) is case-insensitive. An end past the last byte stops there. A suffix longer than the file selects the entire file.

The server applies the range to the negotiated representation. If it selects Brotli, a `206` contains Brotli bytes and carries `Content-Encoding: br`. Its `Content-Range` uses the Brotli length, so the client can append the bytes to the compressed prefix it already has.

- A versioned asset under `/_app/immutable/` has no validator because its URL names its content. A single satisfiable range returns `206`. An unsatisfiable range or a request with `If-Range` returns the full asset.
- For other files, an unsatisfiable range, including `bytes=-0`, returns `416 Range Not Satisfiable` with `Content-Range: bytes */N`, where `N` is the negotiated length. `If-Range` requires a strong match with that representation's ETag. The identity tag can resume a download. A weak tag for compressed content or a tag from another representation returns the full body.
- The server ignores malformed and multiple ranges and serves the full negotiated response, including compression.

Files with extensions that browsers cannot render inline (`.zip`, `.tar`, `.tgz`, `.exe`, `.dmg`, `.pkg`, `.deb`, `.apk`, `.iso`, `.img`, `.bin`, etc.) automatically receive `Content-Disposition: attachment` so browsers prompt a download dialog instead of attempting to display them.

If `precompress: true` is set in the adapter options, brotli (`.br`), zstd (`.zst`, built with Node 22.15+ or 24+) and gzip (`.gz`) precompressed variants are loaded at startup and served by the weights in the client's `Accept-Encoding` header, read as RFC 9110 12.5.3 reads them: `q=0` refuses a coding, the highest weight wins, brotli and then zstd win a tie, `*` stands for the codings not named, and identity is served when no coding is acceptable. Dynamic SSR compression negotiates the same way. Precompressed variants are only used when they are smaller than the original file. Each variant is a separate representation: mutable assets carry a separate ETag for each coding, byte ranges into it are measured against its own length, and `Vary: Accept-Encoding` is sent on every response - including `304 Not Modified`, which repeats the validated representation's `ETag`, `Cache-Control` and every configured `staticHeaders` entry, so a shared cache updates the right stored variant under the right freshness policy and a revalidating client keeps seeing its security headers.

With precompression enabled, a file such as `foo.tar.gz` shipped alongside `foo.tar` is reserved as a compression variant of `foo.tar`. Requests for `foo.tar.gz` have no separate static entry in that case. With `precompress: false`, both files are served under their own names.

#### Cache policy for versioned custom assets (`staticCacheControl`)

Custom assets keep `Cache-Control: no-cache` by default. If your application
puts a content hash or version in a font, picture, or logo filename, opt that
path into a longer policy without adding request-time hooks:

```js
adapter({
  staticCacheControl: [
    {
      pattern: "/fonts/",
      cacheControl: "public, max-age=31536000, immutable",
    },
    {
      pattern: "/pictures/",
      cacheControl: "public, max-age=86400",
    },
    {
      pattern: "/logo.v2.svg",
      cacheControl: "public, max-age=31536000, immutable",
    },
  ],
});
```

Patterns are relative to SvelteKit's configured base path. A pattern ending in
`/` selects that directory tree; any other pattern selects one exact asset.
The most specific matching pattern wins. The adapter validates the rules at
construction and resolves them once while building the in-memory static index,
so serving remains a precomputed header loop. SvelteKit's built-in
`/_app/immutable/` policy always wins. Configured custom assets retain their
ETag and byte-range support.

Only use `immutable` when changing the asset also changes its URL. Applying it
to a stable filename can leave clients on obsolete bytes for the full max age.

#### Security headers on static assets (`staticHeaders`)

> **Important:** security headers set in `hooks.server.ts` (`handle`) apply to **SSR responses only**. Static and prerendered assets are served from the in-memory fast path that returns _before_ SSR is reached, so they never see the `handle` hook. A CSP, HSTS, or `X-Frame-Options` you set in `handle` will be missing on `/llms.txt`, `favicon.ico`, `robots.txt`, `.well-known/*`, and every prerendered page.

Use the top-level `staticHeaders` adapter option to attach app-chosen headers to every static and prerendered response:

```js
adapter({
  staticHeaders: {
    "content-security-policy": "default-src 'self'",
    "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "geolocation=(), camera=()",
  },
});
```

Pass a plain object with case-insensitive keys and string values; non-plain containers such as `Map`, `Headers`, `Set`, or arrays fail the build. Headers are merged once while the static index is built, rather than on each request. The handler's own transfer / caching / range headers cannot be overridden - `content-type`, `content-encoding`, `content-range`, `content-length`, `transfer-encoding`, `date`, `etag`, `last-modified`, `cache-control`, `vary`, `accept-ranges` - supplying one logs a build warning and is ignored. Use `staticCacheControl` for path-specific cache policies. Every other header (including overriding the default `x-content-type-options`) is applied, provided the name is an RFC 9110 token and the value carries no control character - a name or value that could split the response fails the build rather than reaching the wire. To keep headers identical across SSR and static responses, set the same values in both `handle` and `staticHeaders`.

#### Dotfiles are not served (`staticDotfiles`)

A path with a dot-prefixed segment (`/.env`, `/deep/.hidden`, anything under
`/.git/`) is left out of the static index and responds `404`. What lands in
`static/` by accident is what is sensitive - a stray `.env`, an
`.htpasswd`, editor backups, an unpacked `.git` - and `adapter-node` refuses
plain dotfiles too, so a migrating app keeps that posture. The exclusion is
segment-wise and decided once while the index is built: no per-request check to
bypass, and an encoded `/%2Eenv` decodes to a key the index never contained.

A top-level `.well-known/` keeps serving its own non-dot files - RFC 8615
discovery (`security.txt`, ACME HTTP-01 challenges) is documented static surface
above. The carve-out exempts that first path **segment**, not the tree beneath
it: `x/.well-known/y` is no escape hatch and a dotfile inside `.well-known/` is
still refused - both stricter than `adapter-node`, which keeps that whole tree.

The build warning names each refused path once - a refused directory is one
entry, and a `.br`/`.gz` sibling is covered by its source file - so the mistake
surfaces at build time instead of as a production `404`. To serve them anyway:

```js
adapter({
  staticDotfiles: true, // index and serve every dotfile
});
```

Dev and preview serve `static/` through SvelteKit's own pipeline, which ignores
`staticDotfiles` and matches neither the rule above nor each other: `vite dev`
calls `sirv` with `dev: true`, a branch with no dotfile filter, so `/.env`
answers `200` there but `404` in preview and production; preview's pre-built
list keeps everything under `.well-known/`, so `/.well-known/.nested-secret`
answers `200` in both where this adapter answers `404`. Fetching a dotfile
before building proves nothing - verify against the production build.

---

## Shared wire topic capacity

Shared binary fan-out keeps up to **4,096 topic-capability entries per worker**.
On a new topic at capacity the adapter checks the oldest entry. An idle topic
gives up its slot. A topic with subscribers or a live binary ID keeps its slot
and moves to the back, and this publish delivers the ordinary JSON envelope.
A later publish can promote a topic again. Current binary subscribers receive a
fresh shared wire-ID announcement before its first binary frame. Later joiners
receive that same ID while the cohort remains active.
