# 0.6 prereleases from next.99 to next.93

[Changelog](../CHANGELOG.md) | [Earlier builds, next.92 to next.1](./early-prereleases.md)

## [0.6.0-next.99] - 2026-12-12

<!-- consumer-release-summary:start -->
### Consumer summary

- **Fixed: saving a live module in development keeps server state.** In `vite dev`, a save of a module that a plugin reloads itself, such as a svelte-realtime live module, now re-runs only that module, so HTTP routes and WebSocket handlers keep reading one shared server state, also after a save that fails to load.
  - **Affects:** `vite dev` projects whose Vite plugins re-import their own server modules after a save, such as svelte-realtime live modules, on SvelteKit 2 and 3.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Development only; production builds and `createTestServer` are unchanged. Edits to the WebSocket handler file or to modules it imports still reload the handler.
  - **Detail:** [Fixed engineering detail](#fixed).
<!-- consumer-release-summary:end -->

### Fixed

- In `vite dev`, a plugin that re-imports a module the WebSocket handler has already loaded, such as a live-module registry reloaded after a save, no longer makes the dev server reload the handler. That reload used to leave the save's update arriving while a handler import was pending, and the server then invalidated the whole SSR module graph: every server module, shared state included, got a new instance on each save, and after a save that failed to load, HTTP routes read the new instance while the handler kept the previous one. An edit that reaches a handler reload already in progress now re-evaluates only the edited module and the modules that import it, once the module fetches started so far have settled. The handler still follows an HTTP import that settles late with a dependency it loaded for the same edit.

## [0.6.0-next.98] - 2026-12-11

<!-- consumer-release-summary:start -->
### Consumer summary

- **Breaking Changes: the platform contract requires deliverReceived and setMetrics.** `PLATFORM_CONTRACT` and `TEST_PLATFORM_CONTRACT` from `svelte-adapter-uws/platform-contract` now list `platform.deliverReceived()` and `platform.setMetrics()`, so `assertPlatformContract` throws a `PLATFORM_ACTIVATION_FAILED` error naming both when a hand-built, wrapped or mocked platform that lacks them is activated.
  - **Affects:** Companion packages, wrappers and tests that build, wrap or mock a platform object and pass it where the adapter's platform contract is checked.
  - **Action:** Implement or forward both members: `deliverReceived(topic, event, data?, options?)`, which returns a boolean, and `setMetrics(registry)`, which returns nothing. A wrapper forwards both calls to the platform it wraps.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The check throws when the consumer calls `assertPlatformContract` at activation and never warns; the adapter's own runtime does not run it. The platforms of the production runtime, `vite dev`, `createTestServer` from `svelte-adapter-uws/testing` and the `svelte-adapter-uws/sim` simulator, which runs on `createTestServer`, already provide both, so tests built on them need no change.
  - **Detail:** [Breaking changes engineering detail](#breaking-changes).

- **Added: replay generation tokens ride on numbered live frames.** Connections that advertise `seq.epoch:1` now receive each numbered live frame paired with its uint32 replay generation token on JSON data-event envelopes and `0x04` binary frames, allowing the browser client to fence delayed old-generation frames without discarding a valid same-generation cursor or forcing a full reload after reconnect.
  - **Affects:** Applications and libraries using sequenced live publishes, `createReplay()`, binary wire codecs, or resume-on-subscribe across the production runtime, `createTestServer`, `vite dev`, `svelte-adapter-uws/sim`, and the bundled browser client.
  - **Action:** None; the bundled client negotiates `seq.epoch:1` automatically and pairs live `seq` cursors with their generation token. Callers publishing externally numbered events can pass an optional uint32 `options.epoch` to override `platform.topicEpoch(topic)`.
  - **Requires:** No new dependency or option; legacy peers that do not advertise `seq.epoch:1` continue receiving unchanged JSON envelopes and `0x03` binary frames.
  - **Compatibility:** Additive across all three server surfaces, cluster relay, resume buffers, and testing doubles; unsequenced frames omit `epoch` and stay on `0x03`, ingress binary frames stay on `0x03`, and invalid `options.epoch` values throw `TypeError`.
  - **Detail:** [Added engineering detail](#added).

- **Added: confirmed-membership replay authorization for external stores.** `authorizeReplay(ws, topic, platform, reqId?, callback)` runs the admission of `ReplayBuffer.handleReplay()` (pending-subscribe wait, membership and `checkSubscribe` checks, close guard, 64-operation limit), then hands the store a `send` that delivers history only while the connection keeps that membership, and otherwise emits the standard `denied` frame.
  - **Affects:** External replay stores (such as Redis or PostgreSQL replay backends) and custom `message` hooks serving `__replay:{topic}` history outside the in-memory buffer.
  - **Action:** Import `authorizeReplay` from `svelte-adapter-uws/plugins/replay` and serve history inside its callback through the `send` it receives; existing `createReplay()` callers need no change.
  - **Requires:** No new dependency, option, or wire field.
  - **Compatibility:** Additive across production, `createTestServer`, and `vite dev`; refusals emit the same `__replay:{topic}` `denied` event and reason codes as `handleReplay()`.
  - **Detail:** [Added engineering detail](#added).

- **Added: tracked subscriptions report why an attempt was refused.** `attemptTrackedSubscribe(ws, topic)` returns `{ ok: true }` for a successful or already-held join, otherwise `{ ok: false, reason }` with `invalid-topic`, `closed`, `subscription-cap`, or `native-error`, while performing the same accounted native and cohort operation as `trackedSubscribe`.
  - **Affects:** Server hooks, plugins, and companion packages that establish tracked topic membership and need to handle a specific refusal.
  - **Action:** Import `attemptTrackedSubscribe` from `svelte-adapter-uws/subscriptions` and branch on its typed result; existing `trackedSubscribe` callers need no change.
  - **Requires:** No new dependency, option, private constant, or separate cap/close precheck.
  - **Compatibility:** Additive; the boolean helper returns the same attempt's `ok` value, preserving successful, idempotent, and refused membership semantics.
  - **Detail:** [Added engineering detail](#added).

- **Added: `connect()` accepts an asynchronous per-attempt URL provider.** Pass `resolveUrl` to mint a fresh `ws:` or `wss:` URL on every connect and reconnect attempt for deployments that admit sockets with single-use URL credentials, returning `ok`, `refetch`, `unavailable`, or `terminal` without ever logging credentials or opening duplicate sockets after cancellation.
  - **Affects:** Browser and native clients connecting to deployments that authorize WebSocket upgrades with single-use URL credentials or short-lived grants.
  - **Action:** Pass `resolveUrl` instead of static `url` to `connect()`; optionally pass `refreshOnUnauthorized: true` when `4401` signals refreshable grant expiry while `4403` stays permanent revocation. Libraries can detect support via `features?.resolveUrl` through a namespace import.
  - **Requires:** No new dependency; static `url` and `resolveUrl` are mutually exclusive and throw a `TypeError` when both are supplied.
  - **Compatibility:** Additive; connections without `resolveUrl` behave unchanged, and `Failure` adds `{ kind: 'url-provider', class: 'TERMINAL' | 'RETRY', status: 'refetch' | 'unavailable' | 'terminal' }`.
  - **Detail:** [Added engineering detail](#added).

- **Added: runtime metrics attachment on platform.** Calling `platform.setMetrics(registry)` in `init` binds every adapter counter, gauge, and optional histogram, including pre-hook upgrade refusals for foreign origins, rate limits, and capacity ceilings, to the application's single shared registry without configuring `websocket.metrics` or bundling a second copy of the metrics module.
  - **Affects:** Applications that maintain a single metrics registry in their server module graph and scrape `/metrics` without passing `websocket.metrics` in adapter config.
  - **Action:** Leave `websocket.metrics` unset and call `platform.setMetrics(registry)` inside your `init({ platform })` hook; existing `websocket.metrics` configurations continue working unchanged.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive across the production runtime, `createTestServer`, and `vite dev`; pre-attach upgrade counts recorded during boot are replayed onto the registry, repeating the same reference is idempotent, and passing a different registry after one is already configured throws.
  - **Detail:** [Added engineering detail](#added).

- **Added: the browser client marks source-gap notices.** An event that is a complete external-source gap notice now carries `sourceGap: true`, checked on the frame as it arrived, so a consumer can reload its view on a notice without mistaking a same-name application or `game` event for one.
  - **Affects:** Applications and libraries that react to `__realtime.gap` notices in the browser, and `onReplay()` stores, which now deliver a notice from the replay window after the replayed messages.
  - **Action:** Check `event.sourceGap` instead of the event name; a library that also supports older clients detects the mark with `features?.sourceGap` through a namespace import.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive; events that are not notices are unchanged, and the `{ data }` value of `on(topic, event)`, `once(topic, event)` and `channel().on(event)` gains the field only for a notice.
  - **Detail:** [Added engineering detail](#added).

- **Added: the close contract is importable.** `svelte-adapter-uws/connection` exports the leave code, the revocation code with its registered reason tokens, and `mayHoldAfterClose(ctx)`, the rule that decides whether per-user state such as a presence entry or a room seat may be held across a reconnect after a close.
  - **Affects:** Server code and packages that revoke connections, or that hold per-user state across reconnects.
  - **Action:** None; code that kept its own copy of a close code, the token list or the hold-or-leave rule can import it instead.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive; the codes, the tokens and the presence plugin's `grace` behaviour are unchanged.
  - **Detail:** [Added engineering detail](#added).

- **Added: the replay buffer accepts your own sequence numbers.** `replay.publish(..., { seq })` stores and stamps the seq your source already assigned, so a topic numbered from a change log or stream offset has one sequence space in the buffer and in your source, and a resume can fall back from one to the other without translating cursors.
  - **Affects:** Applications and libraries that number replayed topics themselves.
  - **Action:** Pass `{ seq }` on every publish to such a topic, always above every seq already issued for that topic name; to start a numbering over, use a new topic name. A library that also supports older adapters detects the option with `features?.callerSeq` through a namespace import of the replay plugin.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive for topics published without `{ seq }`; a fifth argument that is not `undefined`, `null` or a plain object with no own key but `seq`, which was ignored before, now throws a `TypeError`. A topic refuses the other numbering until its buffer generation restarts.
  - **Detail:** [Added engineering detail](#added).

- **Added: replay publishing exposes commit and transport outcomes.** `replay.publishOutcome(...)` distinguishes pre-commit storage rejection, durable rows with failed fan-out, retention failures, degraded local delivery, and indeterminate outcomes, helping callers choose durability-first or availability-first handling without blindly repeating an event during recovery or rolling upgrades.
  - **Affects:** Applications and libraries that route publishes through in-memory or shared-backend replay buffers and need an explicit failure policy.
  - **Action:** Detect `publishOutcome` on the buffer, call it instead of `publish()` once per logical event, and permit local availability fallback only for `storage-rejected`; reconcile indeterminate outcomes idempotently.
  - **Requires:** No new dependency or option. A buffer without the companion keeps the legacy boolean-only path.
  - **Compatibility:** Additive; `publish()` truthiness and throws are unchanged, and the replay module adds `features.publishOutcome` plus the `ReplayPublishOutcome` and `ReplayPublishPhase` declarations.
  - **Detail:** [Added engineering detail](#added).

- **Added: the smooth authority counts and exposes queue evictions.** When client batches, drain rollbacks, or server injections drop queued commands at `queueCap`, the authority now tracks evictions per entity and by queue through `stats()`, invokes an optional `onEvict` callback, and emits `smooth_commands_evicted_total{queue}` when wired with a `metrics` registry.
  - **Affects:** Applications and libraries using `createSmoothAuthority` from `svelte-adapter-uws/plugins/smooth`.
  - **Action:** None; call `authority.stats()` or pass `onEvict` / `metrics` when you want to surface discarded input, or check `features?.evictionStats` through a namespace import.
  - **Requires:** No new dependency; pass `metrics` (such as `platform.metrics`) to register `smooth_commands_evicted_total{queue}`.
  - **Compatibility:** Additive. Per-entity counters clear on `remove` / `removeWs`, and throwing `onEvict` callbacks are contained and counted in `onEvictErrorsTotal`. `platform.metricsSnapshot()` includes the counter even when the app loads its own copy of the Smooth plugin or creates the authority before attaching its metrics registry.
  - **Detail:** [Added engineering detail](#added).

- **Added: replay hooks handle requests during subscription admission.** Route replay requests through `replay.hooks.message` or `replay.handleReplay()` to receive a typed denial when the server refuses a request, let the client retry after the next subscription acknowledgement, and keep replay handling consistent for requests that arrive while subscription admission is still pending.
  - **Affects:** Applications using the in-memory replay plugin with custom message hooks or reducers.
  - **Action:** Use the plugin hook or helper for replay requests and handle `denied` events in `onReplay()` subscribers and scan reducers.
  - **Requires:** The server and bundled client from this version for automatic retry after a subscription acknowledgement.
  - **Compatibility:** Existing replay data and truncation events keep their shapes. The client store also emits a denied event with a refusal code.
  - **Detail:** [Replay engineering detail](#added).

- **Added: outbound requests can pin the addresses a safe-url check approved.** `checkUrlResolved` returns the checked `addresses` and `hostname`, `createPinnedLookup` turns them into a `lookup` function for `http.request`, `https.request` or `net.connect`, and `validateRedirectHop` checks each redirect before it is followed, so a second DNS answer can no longer steer the request to a private address.
  - **Affects:** Server code that fetches user-supplied URLs, such as webhooks, link previews or avatar imports, through `svelte-adapter-uws/safe-url`.
  - **Action:** Pass `result.addresses` and `result.hostname` to `createPinnedLookup` and make the request with `{ lookup, agent: false }`; turn off automatic redirects and call `validateRedirectHop` for every `Location`.
  - **Requires:** A `resolve` callback on the check, for example a wrapper over `dns.promises.lookup(host, { all: true })`.
  - **Compatibility:** Additive; `checkUrlResolved` results gain optional `addresses` and `hostname`, and `resolve` may return `{ address }` records as well as strings.
  - **Detail:** [Added engineering detail](#added).

- **Added: joining and leaving topics needs fewer control frames.** A client that advertises `hello.ok:1`, `wire.id.batch:1` and `batch.hoist:1`, as the bundled WebSocket client does, gets one `hello-ok` in place of four confirmations, prefix-compressed `wire-id-batch` announcements with `wire-id-retire` evictions, and batches that name a shared topic once, and it leaves topics with `unsubscribe-batch`.
  - **Affects:** Applications with many topics per connection, such as spatial cells or rooms, and authors of third-party clients.
  - **Action:** None for the bundled client; a third-party client opts in by advertising the tokens in `hello.caps` as PROTOCOL.md sections 3.1 to 3.4 describe.
  - **Requires:** Server and client from this prerelease.
  - **Compatibility:** Capability-gated; a client that advertises none of the tokens keeps the separate `lease-ok`, `lease`, `ingress-ok` and `liveness` confirmations, single `wire-id` frames and full batch items. The server accepts `unsubscribe-batch` with up to 256 topics from any client.
  - **Detail:** [Added engineering detail](#added).

- **Added: clock sync rides the liveness capability.** On a connection that negotiated `liveness:1`, a `liveness` probe carrying a numeric `c` is answered with the server's Unix time in `s`, a 9-byte `0x05` binary ping gets a 17-byte pong, and the smooth client uses these probes while a channel is subscribed to estimate server time.
  - **Affects:** Applications using the smooth plugin, and third-party clients that negotiate `liveness:1`.
  - **Action:** None.
  - **Requires:** Server and client from this prerelease; `liveness:1` stays provisional (PROTOCOL.md section 3.12).
  - **Compatibility:** On a connection without `liveness:1`, `0x05` binary frames and `liveness` frames reach the message hook as before. On a negotiated connection a binary frame that starts with `0x05` is a clock-sync ping and never reaches the hook. A plain `connect()` sends no clock probes.
  - **Detail:** [Added engineering detail](#added).

- **Changed: binary frames use a new value encoding and an optional short header.** Compact values gain inline tags, wire ids are even per connection and odd for shared topics, and a `0x03` frame omits a zero `seq` toward peers that negotiate `wire.noseq:1`, so earlier 0.6.0 prereleases cannot read binary values from this one.
  - **Affects:** Deployments upgrading from an earlier 0.6.0 prerelease, including third-party clients and native servers that parse binary frames.
  - **Action:** Deploy server and client bundle together and reload open tabs that still run an older bundle; within the 0.6 prereleases client and server always move together.
  - **Requires:** No new option.
  - **Compatibility:** JSON frames are unchanged. This version still decodes a `0x03` frame with an explicit zero `seq` and the long-form value tags; an older decoder rejects the new tags, and the short header goes only to a peer that negotiated it. The protocol freezes with the 0.6.0 release (PROTOCOL.md, Meta).
  - **Detail:** [Changed engineering detail](#changed).

- **Changed: SSR compression stops at 1 MiB and weakens strong ETags.** Dynamic brotli or gzip compression skips bodies over 1 MiB so one large response cannot stall the event loop, and when the adapter compresses a body it sends the application's strong `ETag` with a `W/` prefix, as RFC 9110 requires for a transformed representation.
  - **Affects:** Pages and endpoints that return dynamic bodies over 1 MiB or set a strong `ETag` on a compressible response.
  - **Action:** Compress very large bodies yourself if they must go out compressed, and compare the `ETag` of a compressed response weakly, as `If-None-Match` already does.
  - **Requires:** No new option.
  - **Compatibility:** Bodies up to 1 MiB compress as before, uncompressed responses keep their strong tag, static files are unaffected, and a strong `If-Match` no longer matches a weakened tag.
  - **Detail:** [Changed engineering detail](#changed).

- **Fixed: backpressured native closes preserve server close intent.** Native WebSockets defer a close frame until it fits and retain an explicit close code and reason in the server hook if the drain deadline expires, so application cleanup can handle revocation and overload closes consistently.
  - **Affects:** Applications running on the production uWebSockets.js server or `createTestServer` whose slow consumers receive server-initiated closes (`4429`, `4403`, `1013`, `1008`, or custom codes) while backpressured.
  - **Action:** None; optionally tune `websocket.closeDrainTimeoutMs` (default `5000` ms) to bound how long an unresponsive peer waits before forceful termination.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive; normal non-backpressured closes execute synchronously with zero extra timers, `createTestServer` gains `maxBackpressure`, `closeOnBackpressureLimit`, and `closeDrainTimeoutMs`, and `vite dev` already queues close frames on Node `ws`.
  - **Detail:** [Fixed engineering detail](#fixed-1).

- **Fixed: the warning for an unregistered revocation reason describes the client correctly, in the simulator too.** Outside production, a `ws.end(4403, reason)` whose reason is not a registered token warns once; it used to claim the client reads such a close as a plain refusal, and the in-memory simulator did not warn at all.
  - **Affects:** Applications that close with 4403 and a reason other than a registered token, in development or under `svelte-adapter-uws/sim`.
  - **Action:** None; revoke with a registered token.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Warning text only; production stays silent and the close is unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-1).

- **Fixed: the install tuple declares SvelteKit 3.** The `installTuple` in the package manifest now advertises the SvelteKit range the adapter's peer dependency accepts and lists both SvelteKit versions the release is built against, so a tool that resolves the tuple for a dist-tag from registry metadata no longer reads SvelteKit 3 as unsupported.
  - **Affects:** Tools and scripts that read `installTuple` from `svelte-adapter-uws/package.json` or from registry metadata.
  - **Action:** None; the peer range already accepted SvelteKit 3, so installs are unaffected.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The tuple's SvelteKit range widens from `^2.0.0` to `^2.0.0 || ^3.0.0` and its tested versions are `2.70.4` and `3.4.1`. The release gate checks those ranges against the adapter manifest and the tested versions against its fixtures.
  - **Detail:** [Fixed engineering detail](#fixed-1).

- **Fixed: a cursor that `maxAge` expired comes back when its user moves.** A remote cursor that held still past `maxAge` used to stay hidden until the page reconnected, however much its user moved afterwards; it now shows again with the next position, in the plain `cursor()` store and on a canvas.
  - **Affects:** Applications that pass `maxAge` to `cursor()`.
  - **Action:** None; upgrade to get the fix.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Only positions expire now; a user's metadata stays until the server reports the user gone, periodic `roster` confirmations lapse after 90 s, or the next snapshot replaces it, and draws nothing meanwhile.
  - **Detail:** [Fixed engineering detail](#fixed-1).

- **Fixed: a whole-session `resume` frame no longer hands over topics the connection may not read.** Under an app subscribe hook or `authorizeWireSubscribe`, the `resume` hook now receives only topics the connection holds, and any other topic is recovered only through the subscribe that next names it, so naming a private topic no longer replays its history.
  - **Affects:** Apps that export a `resume` hook and serve clients that send the whole-session `resume` frame, such as the 0.5 bundled client; the 0.6 bundled client recovers with `recover` on its resubscribe.
  - **Action:** None for a client that resubscribes with a `ref`, as both bundled clients do: its gap-fill arrives with the resubscribe, or with its retry after `RATE_LIMITED` or `BATCH_OVERFLOW`. A client that resubscribes without a `ref` or with a `recover` field gets no gap-fill from the `resume` frame.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Malformed keys, and `__`-prefixed keys other than registered plugin channels without `allowSystemTopicSubscribe`, that the connection does not hold are refused with `__replay:{topic}` `denied`. Plugin channels the connection is not in are kept for their subscribe in every posture, and epochs without a seq are dropped. The app's subscribe hook is not run for the resume frame.
  - **Detail:** [Fixed engineering detail](#fixed-1).
- **Fixed: a game frame with an invalid event name no longer ends the server.** A granted client's `game` frame whose `event` is empty, longer than 256 UTF-16 code units, or contains a quote, backslash, control character or unpaired surrogate is now answered `game-denied` `INVALID` on both frame forms and every surface.
  - **Affects:** Apps that let clients publish `game` frames through `platform.grantPublish`.
  - **Action:** None. A client that sends an empty or over-long event name must rename it.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A JSON frame whose name held one of those characters used to exit the production worker, while `vite dev` and `createTestServer` passed it to the app's `message` hook and the binary `game:1` frame was dropped without an answer. An empty or over-long event used to be relayed and is now refused. A deeply nested game ID or payload that failed serialization could also terminate the production worker. The adapter now refuses that frame with `INVALID`. Failures inside adapter-owned control and ingress handling close only that connection with 1011 and report `ADAPTER-ERR-MESSAGE-WORK`.
  - **Detail:** [Fixed engineering detail](#fixed-1).

- **Fixed: async message and close hooks can read their data after an await.** The `data` a `message` hook receives and the close hook's `message` are now copies the hook owns on every server surface, so a hook that reads them after an `await` no longer meets a detached buffer, throws a `TypeError` and closes the connection with 1011.
  - **Affects:** Applications whose `message` or `close` hook is async and reads the frame or close reason after awaiting.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Each frame that reaches the `message` hook costs one copy of its payload. Binary ingress payloads given to a `registerIngress` decoder remain views that are valid only during the call.
  - **Detail:** [Fixed engineering detail](#fixed-1).

- **Fixed: a relay spill overflow replaces one worker instead of ending the process.** In a clustered deployment, a worker whose outbound relay ring overflows its spill ceiling now leaves through the clean worker exit and is replaced, where it used to call `process.exit` in a thread holding native handles, which on Linux aborted the primary and every other worker.
  - **Affects:** Clustered deployments using relay rings whose primary stops draining.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The overflowing worker still exits with code 1, and worker shutdown now also closes both relay rings.
  - **Detail:** [Fixed engineering detail](#fixed-1).

- **Security: the release workflow hands job outputs to the publish job as data.** The publish job no longer pastes the verify job's artifact name and digest into its scripts, where code run during verification could turn them into commands under the publication identity, and no longer names the tarball in a form npm reads as a GitHub repository.
  - **Affects:** Anyone who relies on the provenance of a tarball published by `.github/workflows/release.yml`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Workflow-only; the published package is unchanged.
  - **Detail:** [Security engineering detail](#security).

- **Security: concurrent SSR requests share a render only when its response is public.** Concurrent GETs without a cookie used to share one render unless it set a cookie or varied, so a route that authorizes on its own header, the client address or server state could hand one caller's answer to another.
  - **Affects:** Pages and endpoints answering GET requests that carry no cookie and no `Authorization`, where concurrent requests used to share one render.
  - **Action:** Mark a page that is the same for every visitor public, with `setHeaders({ 'cache-control': 'public, max-age=0' })` or a longer `max-age` that also lets browsers and CDNs reuse a copy, to keep sharing its render under load; leave anything else unmarked or `private`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A page without a public `Cache-Control` now renders once per request, which costs renders in a traffic spike and adds no latency; a public page shares as before once a render of it for the same `Accept` gave a complete public answer within the last 30 s. Requests with `Proxy-Authorization`, `Cache-Control: no-cache` or `no-store`, `Pragma: no-cache`, `Range`, a precondition or `x-sveltekit-pathname` render for themselves, and a request joins only a render started for the same `Accept`. Bodies are framed and compressed alike whether shared or not; a ready answer that sets a cookie or varies, which used to stream chunked, now gets a `Content-Length` and compression like any other.
  - **Detail:** [Security engineering detail](#security).

- **Security: server-named WebSocket subscriptions validate topic names before membership changes.** Calling `ws.subscribe` or adding to a plugin's logical subscription Set with a non-string topic or a refused string (empty, control bytes including NUL, quote, backslash, lone surrogate, or over 256 UTF-16 code units for non-prefixed names) now throws a `TypeError`, while `trackedSubscribe` returns `false` without altering membership.
  - **Affects:** Server hooks, plugins, and tests that call `ws.subscribe`, mutate a plugin's logical subscription Set, or call `trackedSubscribe` on the production handler, `vite dev`, `createTestServer`, or `svelte-adapter-uws/sim`.
  - **Action:** Validate or sanitize untrusted topic strings before subscribing; catch `TypeError` if hook code derives topics dynamically, since an uncaught throw inside an `open` hook closes the connection with code 1011.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Well-formed Unicode topics can use up to 256 UTF-16 code units. For registered derived or plugin-owned prefixes (`__presence:`, `__cursor:`, `__group:` or a prefix declared with `registerPluginOwnedPrefix`), the cap applies to the base topic. Invalid strings and non-string values, including `ArrayBuffer` and typed arrays accepted by raw uWS, cause `ws.subscribe` and logical Set additions to throw `TypeError`. `trackedSubscribe` returns `false` for those values.
  - **Detail:** [Security engineering detail](#security).

- **Security: accepted native bytes reach fresh installs.** The adapter bundles its accepted JavaScript wrappers and native binaries, declares their exact version so `npm ls --all` reports a healthy install as healthy, and verifies every file before loading it, so fresh installs use the accepted payload even when lifecycle scripts are disabled or an application installs a different addon.
  - **Affects:** Fresh installs, generated native servers, and applications installed with yarn or pnpm.
  - **Action:** Reinstall the adapter package if native integrity verification refuses its payload. Applications that use yarn need `"resolutions": { "uWebSockets.js": "https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz" }` in package.json; pnpm 12 runs the adapter install check once it is approved through `pnpm approve-builds`.
  - **Requires:** No new option or dependency.
  - **Compatibility:** The accepted native version and binary hashes are unchanged; ABI and platform requirements still apply.
  - **Detail:** [Security engineering detail](#security).

- **Security: the CRDT replica authority enforces update and retained-document byte ceilings.** `createCrdtAuthority` bounds single updates and total retained bytes, including pending Yjs structs and deletes, across client updates, cluster sync, persistence loads, and diffs, and stages edits when an exact post-merge byte count is needed.
  - **Affects:** Applications and libraries using `createCrdtAuthority` from `svelte-adapter-uws/plugins/crdt/replica`.
  - **Action:** Raise `maxUpdateBytes`, `maxDocumentBytes`, or `maxClusterUpdateBytes` if your documents legitimately exceed the 256 KiB update or 1 MiB document defaults; call `admitUpdate` to inspect typed refusal codes (`UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, `MALFORMED_UPDATE`).
  - **Requires:** No new dependency or option; safe finite defaults apply automatically.
  - **Compatibility:** Existing valid flows under 256 KiB per update and 1 MiB per document keep working unchanged (`applyUpdate` still returns `Uint8Array | null`); over-budget or malformed persisted blobs now reject `acquire()` with `CrdtAuthorityError`, and `diff()` falls back to canonical full state if a differential output expands past it.
  - **Detail:** [Security engineering detail](#security).

- **Security: Vite checks hosts on WebSocket upgrades and authentication.** Under an unpinned same-origin policy, the adapter uses Vite's configured host policy on both development routes, including over HTTPS, and returns HTTP 403 for a valid hostname that the policy does not allow.
  - **Affects:** Applications using the Vite development plugin with a custom hostname and no configured origin.
  - **Action:** Add the hostname to `server.allowedHosts` or set `ORIGIN` to pin your canonical origin.
  - **Requires:** No new option or dependency.
  - **Compatibility:** WebSocket upgrade requests using a method other than GET receive HTTP 405 before the application's upgrade hook runs.
  - **Detail:** [Security engineering detail](#security).

- **Security: forwarded host, protocol and port headers need a listed proxy.** With `TRUSTED_PROXIES` set, the adapter reads `HOST_HEADER`, `PROTOCOL_HEADER` and `PORT_HEADER` only from a listed peer, and behind PROXY protocol only when the named source is listed too, so a client that reaches the listener directly cannot choose the origin behind CSRF checks and `/__ws/auth`.
  - **Affects:** Deployments that set `TRUSTED_PROXIES` together with any of those headers, including HAProxy in HTTP mode with `send-proxy-v2`.
  - **Action:** List every proxy that writes the headers in `TRUSTED_PROXIES`, and with PROXY protocol also the source the preamble names, or pin `ORIGIN`. Behind an unlisted hop the adapter builds URLs from `Host` and the listener's own TLS state, and SvelteKit can then refuse form posts with 403.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Without `TRUSTED_PROXIES` the headers are read as before. `vite dev` and `createTestServer` read none of them.
  - **Detail:** [Security engineering detail](#security).

- **Security: the authentication endpoint decides on Origin first.** `/__ws/auth` refuses `Sec-Fetch-Site: cross-site`, decides a request that carries `Origin` by `allowedOrigins` alone, and counts `x-requested-with: XMLHttpRequest` only when neither `Origin` nor `Sec-Fetch-Site` is present, so a foreign page can no longer authenticate by sending that header along with its own `Origin`.
  - **Affects:** Applications that export `authenticate`, and native clients that call the endpoint.
  - **Action:** None for the bundled browser client. A native client sends either no `Origin` and `x-requested-with: XMLHttpRequest`, or an allowed `Origin`; set `websocket.authPathRequireOrigin: false` to accept clients that send neither.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Under `allowedOrigins: '*'` a request without `Origin` is accepted and a `cross-site` one is refused. Under `same-origin` an `Origin` must be the exact serialized origin, compared case-insensitively, on upgrades too, and the entries of an `allowedOrigins` array are canonicalized at startup in production and `vite dev`.
  - **Detail:** [Security engineering detail](#security).

- **Security: safe-url refuses more SSRF forms.** `isSafeUrl`, `checkUrl` and `checkUrlResolved` now refuse `*.localhost`, `localhost.localdomain`, the `metadata.goog` and `instance-data` metadata names, embedded userinfo, documentation address ranges, `100::/64`, empty or dot-only hosts and an empty resolver answer, and an unknown `mode` fails closed with `invalid-mode` instead of running as `strict`.
  - **Affects:** Code that uses `svelte-adapter-uws/safe-url`.
  - **Action:** Fix a mistyped `mode`, and handle the reasons `invalid-mode`, `userinfo` and `protocol-downgrade` if your code switches on `reason`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A URL that passed before can now be refused; public destinations and the existing reasons are unchanged.
  - **Detail:** [Security engineering detail](#security).

- **Security: static files stay inside the build output.** A symbolic link or junction in the client or prerendered output is indexed only when its real target lies inside the same output directory and is not an excluded dot path, so a link that points elsewhere answers 404 instead of serving files from outside the build.
  - **Affects:** Deployments whose build output contains links, such as a linked media folder.
  - **Action:** Update URLs to use the real directory name. For external targets or to keep an alias URL, copy the files to the desired path in the build output or serve them from a route.
  - **Requires:** No new dependency or option.
  - **Compatibility:** File links to permitted targets inside the same output still work. Directory aliases no longer serve files. For example, with `latest -> v3`, only `/v3/file.js` is indexed, and `/latest/file.js` returns 404.
  - **Detail:** [Security engineering detail](#security).
<!-- consumer-release-summary:end -->

### Breaking Changes

- `createSmoothAuthority().enqueue(key, commands)` drops a command whose id is not above the last id it accepted for that binding, on the JSON and binary paths alike, so a redundant or repeated command runs once; binding the key to another socket with `ensure` resets the counter. A client that numbers its own commands must send strictly increasing ids per binding (the bundled client does). An optional third argument, the sending socket, makes `enqueue` refuse a key whose entity another socket owns. PROTOCOL.md section 6.5 states the rule.

- `createSmoothAuthority().drain()` no longer stops at the first entity whose callback throws. It finishes the tick for every other entity and then throws one `SmoothDrainError` whose `partial` carries all committed output and whose `failures` lists each failed entity as `{ key, commandId, cause }`; `key`, `commandId` and `cause` on the error name the first. Code that inferred the failed entity from where the throw happened, or from the last context passed to `apply`, must read `failures` instead.

- `PLATFORM_CONTRACT` and `TEST_PLATFORM_CONTRACT` from `svelte-adapter-uws/platform-contract` require two worker members that 0.6.0-next.97 did not list: `deliverReceived(topic: string, event: string, data?: unknown, options?): boolean` and `setMetrics(registry: MetricsRegistry): void`. A platform that a consumer builds by hand, wraps or mocks and then passes to code that calls `assertPlatformContract(platform, contract, { context })`, as companion packages do when they activate, now fails that call with a `TypeError` whose `code` is `PLATFORM_ACTIVATION_FAILED` and whose `failures` list both members as `missing`. The check throws and never warns, and the adapter's own runtime does not run it. Implement both members, or forward both to the platform you wrap. The platforms of the production runtime, `vite dev`, `createTestServer` from `svelte-adapter-uws/testing` and the `svelte-adapter-uws/sim` simulator, which runs on `createTestServer`, already provide both, so tests built on them need no change.

### Added

- Numbered live frames carry their uint32 replay generation token (`epoch` on JSON data-event envelopes, `0x04` binary egress frames) for connections that negotiate `seq.epoch:1`, across production, `createTestServer`, `vite dev`, `svelte-adapter-uws/sim`, cluster relay, shared binary cohorts, resume buffers, and `createReplay()`. The browser client pairs each saved `seq` cursor with its generation token, fences delayed old-generation frames without discarding a valid same-generation cursor, and keeps same-generation live traffic resumable from the bounded replay buffer after reconnect while legacy peers keep unchanged JSON and `0x03` frames. A replacement replay buffer adopts the platform's topic epoch only while no buffer has numbered that topic under it, so a restarted buffer starts its own generation instead of splicing its new history after an old cursor.
- `svelte-adapter-uws/plugins/replay` exports `authorizeReplay(ws, topic, platform, reqId?, callback)` and the `ReplayAdmittedHandler` declaration so external replay stores reuse the exact pending-subscribe wait, confirmed-membership checks, `checkSubscribe(..., { requireGrant: true })` authorization, unsubscribe cancellation, socket-close handling, `RATE_LIMITED` concurrency ceiling, and `__replay:{topic}` `denied` wire contract used by `ReplayBuffer.handleReplay()`. The callback receives `(reqId, send)`; `send(event, data)` (typed `ReplaySend`) checks confirmed membership at every frame and refuses, with one `denied` frame, once the admitted membership ends during the store operation, even if it is granted again meanwhile, and throws when called after the callback settled. When `send` refused, `authorizeReplay` resolves to the refusal code, `FORBIDDEN` (or `INVALID_TOPIC` for an unregistered `__` topic), the same code admission gives an unheld topic.
- `svelte-adapter-uws/subscriptions` exports `attemptTrackedSubscribe(ws, topic)` and the `SubscriptionAttemptResult` / `SubscriptionAttemptRefusalReason` declarations. The helper performs the same synchronous native, registry, accounting and shared-cohort attempt as `trackedSubscribe`, returning `{ ok: true }` for a successful or already-held join and `{ ok: false, reason }` with `invalid-topic`, `closed`, `subscription-cap`, or `native-error` for a refusal. The existing boolean helper projects that result's `ok` value; no caller needs a private cap constant or a separate eligibility precheck.
- The `open` hook context exposes a read-only `message` attestation of the exact message hook mounted on the final handler, before any client frame. Composition layers can bind a preregistered fixed policy by function identity without `this` or a later message invocation; unregistered wrappers remain unproven and must fail closed for binary commands. The attested reference also remains the connection's ordinary and cursor dispatch target after handler mutation or live-export replacement, and getter failures are contained to connection setup.

- Production browser bundles omit spelling suggestions for unknown plugin options. Unknown keys still warn, and server builds retain suggestions.
- Use `connectCore()` from `svelte-adapter-uws/client` in applications that only send messages or answer server requests. Import it from `svelte-adapter-uws/client/core` and load `svelte-adapter-uws/client` dynamically to keep topic subscription code out of the initial bundle. Later topic consumers share the existing connection.

- Subscribe hooks expose original wire topics in their context so apps that rewrite topics with a prefix gate can pair setup with the wire topic passed to `unsubscribe`.

- Use `connectWebTransport` from [`svelte-adapter-uws/client/webtransport`](./client-webtransport.md) to run the bundled client over one reliable stream with a compatible HTTPS endpoint.

- The [WebTransport reliable-stream binding](../PROTOCOL.md#15-the-webtransport-reliable-stream-binding) is part of protocol Revision 1 and freezes with it at the 0.6.0 release. Use the `lantean.reliable:1` CONNECT capability for this carriage.

- Libraries can register a [subscribe gate for a topic prefix](./tenancy.md#library-owned-subscribe-gates) through `svelte-adapter-uws/subscriptions`. The gate runs before app hooks and can pass them a logical topic while keeping wire membership on the original topic. Use `hasPrefixSubscribeGate` and `getPrefixSubscribeGates` to verify installation.

- `publish`, `batch`, `publishBatched`, `publishWire` and `relayCoalesced` expose an `onCommit` callback for external bus adapters. `publishWireBatch` commit entries include `relayed` too. The flag reports sender-side relay admission, including writes accepted into ring spill. A closed or over-budget writer reports refusal, so a broker wrapper can keep its copy eligible for local siblings. After admission, spill overflow or worker exit can still discard a frame before sibling delivery. Each queued publish that requests a commit result flushes the pending relay batch during the call.

- External bus adapters can import `createEgressAccount`, `normalizeEgressOptions`, `assertEgressOptions`, `assertEgressTenantResolver`, `envelopeWireBytes`, `binaryFrameChargeBytes`, and `EGRESS_DEFAULT_WINDOW_MS` from `svelte-adapter-uws/egress`. The shared ledger applies the adapter's egress accounting to cross-instance publishes. Use `platform.deliverReceived()` to deliver a broker message locally without charging the receiver's egress ledger or relaying it again. It accepts explicit sequences and binary codecs, and plain JSON messages can carry `jitterMs`. Recipient authorization still applies.

- Cursor `move()` sends compact binary frames for finite `{ x, y }` positions after ingress negotiation. Other payloads and older servers keep the JSON path. Both paths deliver the logical cursor message to the application hook and preserve the sender echo.

- DOM cursor apps can import `cursor`, `move` and `reportViewport` from `svelte-adapter-uws/plugins/cursor/store`. The canvas client loads main-thread rendering and smoothing when that fallback is mounted.

- The replay plugin exposes `replay.hooks.message` and `replay.handleReplay(ws, topic, sinceSeq, platform, reqId, epoch)`. Use the hook or call the helper from your own message hook to handle replay requests, including a request that arrives while its subscription is being admitted.

- `connect()` accepts an optional per-attempt asynchronous connection URL provider (`resolveUrl`) and opt-in `refreshOnUnauthorized` for deployments that admit WebSocket upgrades with single-use URL credentials ([per-attempt connection URL provider](./connection-url-provider.md)). Passing both static `url` and `resolveUrl`, a non-function `resolveUrl`, or `refreshOnUnauthorized: true` without `resolveUrl` throws a `TypeError` without mutating singleton state. Each attempt receives `{ attempt, signal, lastCloseCode, lastCloseReason }` with an `AbortSignal` aborted on `close()`, `simulateOffline()`, `pagehide`, browser `offline`, or the 15-second per-attempt timeout; late resolutions after cancellation or timeout never open a second socket or mutate state. Providers may return a `ws:`/`wss:` URL string or `{ status: 'ok', url }`, `{ status: 'refetch', delayMs? }` (bounded delay clamped to 300s and escalated to exponential backoff after three consecutive refetches), `{ status: 'unavailable', retryAfterMs? }` (clamped to 300s as backoff floor), or `{ status: 'terminal', reason? }` (immediately stops retries and rejects `ready()`). Throws, rejections, timeouts, and non-`ws:`/`wss:` or fragmented URLs degrade cleanly to `unavailable` without logging URLs, query credentials, or raw errors. Failed browser upgrades (`1006`) apply bounded backoff and re-invoke `resolveUrl`; `4403` revocation (including registered tokens on `revoked`) and `1008` remain strictly terminal, `1013` refreshes via `resolveUrl` by default, and `refreshOnUnauthorized: true` lets `4401` refresh via `resolveUrl` while keeping `4403`/`1008` terminal. `svelte-adapter-uws/client` adds `resolveUrl: true` to `features` and declares `ResolveUrlContext`, `ResolveUrlResult`, `ResolveUrlProvider`, and the `url-provider` `Failure` variant in `src/client.d.ts`.

- `platform.setMetrics(registry)` attaches a live `MetricsRegistry` at runtime (typically inside `init({ platform })`) across the production runtime, `createTestServer`, and `vite dev`, without configuring a separate `websocket.metrics` module entry. All adapter instruments - including `upgrade_rejected_total{reason}` for pre-hook `403` `bad_origin`, `429` `ip_rate_limit`, and `503` capacity refusals, late-bound HTTP and WebSocket transport RED metrics, resource-growth auditing, `platform.metrics`, and `platform.metricsSnapshot()` - bind directly to the app's single shared registry instance, and any pre-attach upgrade counts recorded during the boot window are replayed onto it. Re-calling with the same reference is idempotent; passing an invalid object throws `TypeError`, and passing a different registry after one is already configured throws `Error`.

- Added the opt-in [identity revocation registry](./plugins.md#identity-revocation) to close an account's local sockets, refuse late arrivals and release existing presence holds.

- Added an independent bounded executable reference model (`createDeliveryQueueModel`), 10-invariant trace runner (`runDeliveryConformanceTrace`), delta-minimizing seeded history explorer (`exploreDeliveryConformance`), `DELIVERY_CONFORMANCE_SCHEMA_VERSION`, and portable trace corpus (`test-vectors/delivery-authorization-traces.json`) to `svelte-adapter-uws/sim` and [protocol conformance](./protocol-conformance.md#recipient-delivery-queue-conformance). Under delivery authorization, sending an application or control frame to a closed socket throws before reaching the transport. A send deferred inside a policy callback is dropped if the socket closes first. A refusal during drain stops further drain work even while the transport close is pending.

- Use `pendingSubscribe` from the subscriptions entry to cancel a plugin join when the connection leaves its topic during asynchronous setup.

- `presence.releaseHeld(topic, key)` lets trusted server code end one local grace-held membership after its last socket has gone. It frees the held capacity and attempts to publish the leave before returning.

- The browser client marks a complete external-source gap notice (PROTOCOL.md section 4.1) with `sourceGap: true`: on the event that `on(topic)` and the `events` store deliver, and on the `{ data }` value of `on(topic, event)`, `once(topic, event)` and `channel().on(event)`. The dispatched event keeps only numeric `seq` and `j` and drops `type` and `id`, so a consumer could not tell a notice from a same-name frame that carried `type`, `id`, or a `seq` or `j` that is not a number. The client now checks each JSON frame against the whole notice shape as it arrives, before that projection; binary frames are never marked. `WSEvent.sourceGap` and the `{ data, sourceGap? }` value types are declared in `client.d.ts` and the channels plugin types. `test/source-gap-client.test.js` drives the real client over real sockets, with the protocol schema deciding each hand-written frame, and covers frames that arrive before the topic plane attaches through a fake socket. `svelte-adapter-uws/client` also exports `features`, a frozen record of capabilities a consumer may need to detect, starting with `sourceGap: true`; a missing mark cannot tell "not a notice" from "a client without the mark", so a library reads `adapterClient.features?.sourceGap` through a namespace import, which an older client leaves undefined instead of failing to link. Flags are only added, with the behaviour they name, and never removed or set false within a major version; `test/client-features.test.js` pins the record.

- `svelte-adapter-uws/connection` exports the close contract: `LEAVE_CLOSE_CODE` (4410), `REVOCATION_CLOSE_CODE` (4403), `REVOCATION_REASONS` (frozen: `session_revoked`, `user_banned`, `tenant_suspended`, `replaced`, `policy`) with its `RevocationReason` type, and `mayHoldAfterClose({ code, leave, recovery })`, which is true only for 1000, 1001, 1005, 1006, 1011, 1012 and 1014 (and for 1013 when `recovery` is `true`) when `leave` is not `true`. The one definition is `src/runtime/utils/close-contract.js`, which imports nothing; the runtime, `createTestServer`, the Vite dev plugin, the client, the revocation warning and the presence plugin's `grace` decision all read it, and `ConnectionRevocationReason` from `svelte-adapter-uws/client` is now the same type as `RevocationReason`. The subpath's declarations import nothing, so the client's types do not reach the server's; `Attribution` is declared there and re-exported from the package root as before. PROTOCOL.md section 3.7 describes the hold-or-leave rule the reference server's presence plugin follows when it holds an entry across a reconnect, that a server removing a user on purpose closes with a refusal or a revocation, and that a revoked user's held state ends with the 4403 that revokes it. `docs/plugins.md` documents the exports and which closes are held, and the README's client section says that `connect()` on a connection that ended for good returns that same connection while `close()` then `connect()` with the same options creates a fresh one. `test/close-contract.test.js` checks the presence plugin against the rule for every close code below 5000, checks the codes section 3.7 names against it, refuses a 4410 or 4403 number in any other `.js` module under `src`, and refuses an array, switch or equality comparison on a held code there, apart from the two comparisons that label a transport metric.

- `replay.publish(platform, topic, event, data, { seq })` stores and stamps the caller's sequence number instead of the buffer's counter. The seq is a positive safe integer, number or bigint, strictly increasing per topic, with gaps allowed; the numbering belongs to the topic name and each seq is above every seq already issued for it, across `clearTopic()`, `clear()`, eviction and restarts, because the buffer cannot tell a restarted numbering from a continued one. The first publish of a buffer generation decides how the topic is numbered, and a topic name keeps one numbering for good: publishing the other way throws an `Error` with `code: 'REPLAY_SEQ_MODE'`, a seq at or below the current one throws a `RangeError` with `code: 'REPLAY_SEQ_NOT_INCREASING'`, and options other than a plain object with no own key but `seq`, or a `seq` that is not a positive safe integer, throw a `TypeError`; error messages name seqs, never the topic or a refused string. On such a topic `read()` ignores the epoch and answers `complete` from what the buffer has lost - the seq before the generation's first message, raised to every seq the ring overwrote - so gaps in the numbering are not reported as missing messages. `replay()` and `since()` still answer a stale epoch as a restart; otherwise `replay()` on a topic that holds messages marks its end `truncated` for a cursor below that floor or past the topic's seq. Generations and the transport epoch behave as before. The plugin entry exports `features`, frozen, with `callerSeq: true`, because an older buffer ignores the fifth argument; read it through a namespace import. `ReplayPublishOptions` and `features` are declared in the plugin's types; `test/replay-caller-seq.test.js` pins each rule.

- `replay.publishOutcome(...)` makes the same single publish attempt as the boolean API and returns a typed `ReplayPublishOutcome`: `committed`, `storage-rejected`, `degraded`, `fanout-failed`, `retention-failed`, or `indeterminate`, with nullable `persisted` and `broadcasted` fields, a `storage`/`retention`/`fanout`/`complete` phase, the attempted seq when known, and the operational error. The in-memory implementation observes the existing commit, rollback, nested-publish and fan-out path without changing `publish()` truthiness or throws; a false fan-out remains committed. Documentation defines durability-first and availability-first policies, including local `{ seq: false }` fallback only after confirmed pre-commit rejection, no duplicate replay/fan-out after committed or uncertain outcomes, and per-buffer feature detection for rolling versions. `test/replay-outcome.test.js` covers success, no-recipient false, caller seq, validation, transport rollback, retained nested publishes, and the real native serialization refusal.

- `svelte-adapter-uws/subscriptions` exports `observeSubscriptionRemovals(ws, listener)` and `isSubscriptionSettled(ws)` so plugins can release per-connection state when a topic is removed (`platform.unsubscribe`, `trackedUnsubscribe`, `releaseSubscription`, wire unsubscribe, or revoked subscribe unwind) or once with `null` after socket close settles accounting. The cursor plugin's viewport watcher uses the same helpers.

- `registerIngress(kind, handler)` accepts an optional synchronous `bind(ws, target, platform)` callback that approves or refuses each `{ type: 'ingress-bind' }` request before state attaches or the binding is stored. `bind()` and `route()` each receive an independent JSON-reparsed copy of the bounded `target`, a refused bind drops any prior binding for that id and replies with `{ type: 'ingress-refused', id }` across the native runtime, `createTestServer`, and `vite dev`, and `svelte-adapter-uws/plugins/smooth` exports frozen `features.ingressBind: true` so consumers can detect bind-time policy support through a namespace import.

- `createSmoothAuthority` in `src/plugins/smooth/server.js` now tracks every command evicted at `queueCap` across oversized client batches, client queue splice overflow, `drain()` rollback overflow under `maxCommandsPerTick`, and server-injected `inject()` shifts. Evictions are counted per entity separately for `client` and `server` queues (`get(key).clientEvicted` / `serverEvicted`, `stats(key)` in O(1), and `stats()` with cumulative `evicted`, `onEvictErrorsTotal`, and prototype-safe `byEntity`; per-entity state drops on `remove`/`removeWs`). Optional `onEvict(key, count, reason)` fires after queue mutations settle with throws contained, optional `metrics` registers and emits the manifest-declared optional counter `smooth_commands_evicted_total{queue}` (`queue` in `'client' | 'server'`, mirrored into `platform.metricsSnapshot()` once the registry is attached to the native runtime or test server, including when the app loads its own copy of the Smooth plugin or creates the authority before attaching the registry), and `features.evictionStats` is exported as `true`. Covered by `test/smooth-authority.test.js`, `test/smooth-drain-types.test.js`, and `test/metrics-label-contract.test.js`.

- `svelte-adapter-uws/safe-url` exports `createPinnedLookup(addresses, options?)` and `validateRedirectHop(fromUrl, location, options?)`, and `checkUrlResolved` returns `{ safe: true, addresses, hostname }` when a `resolve` callback was given and `mode` is not `off`: `addresses` is a frozen array of the checked canonical IPs in resolution order, and an IP-literal host is returned without calling `resolve`. `createPinnedLookup` returns a `dns.lookup`-compatible function that answers only from those addresses (single answer, `family` filter and `{ all: true }`), fails a lookup for another name with `ENOTFOUND` when `options.hostname` is set, and throws `TypeError` for an empty list, a non-IP entry, or a blocked address unless `allowPrivate: true`; pass it as `{ lookup, agent: false }` so `Host`, SNI and certificate verification keep the original name. `validateRedirectHop` resolves a relative or protocol-relative `Location`, keeps http(s), refuses an `https:` to `http:` downgrade with `protocol-downgrade` unless `allowDowngrade: true`, refuses embedded userinfo, and runs `checkUrlResolved` on the target, returning its `url` with `addresses` and `hostname` for the next hop. `resolve` may return `{ address }` records as well as strings. The declarations add `CheckUrlResolvedResult`, `PinnedLookupOptions`, `PinnedLookupFunction`, `ValidateRedirectOptions`, `ValidateRedirectResult` and `ResolvedAddressInput`.

- Four control frames cut handshake and topic-churn traffic, each behind a `hello.caps` token that the bundled WebSocket client advertises. With `hello.ok:1` the server folds `lease-ok`, the first `lease` grant, `ingress-ok` and the `liveness` confirmation into one `hello-ok` frame that carries the server's Unix-millisecond time `t` and `unsubscribeBatch: true`; the client connection exposes `t` as `baseEpochMs`, `null` before the frame arrives and after a disconnect. The WebTransport reliable lane advertises the same tokens as the WebSocket client except `liveness:1`. With `wire.id.batch:1` it announces wire ids in `wire-id-batch` frames (`p` prefix, `m` pairs of suffix and id, optional `r` ids to forget, optional `cap`, at most 128 pairs per frame) and forgets ids with `wire-id-retire` (`ids`) when a shared topic's last subscriber leaves or a connection's 512-entry announced-id cache evicts an unsubscribed entry; a still-live shared id survives a temporary unsubscribe, so re-entry needs no new announcement. With `batch.hoist:1` a `batch` frame whose items share a `topic` (and `event`) states it once at the top level; only a `type: 'batch'` frame with an `events` array is read as a batch, so a data envelope that carries its own `type` field still reaches the application. The production runtime, `createTestServer` and `vite dev` implement all four, `protocol.schema.json` defines them, PROTOCOL.md section 5.1 registers the new tokens with `smooth.protocol:2`, `cellsnap.protocol:1` and `cellsnap.protocol:2`, and the new section 5.1b registers the ingress kinds `smooth.command:1`, `smooth.command:2`, `game:1`, `cursor.move:1` and `crdt.update:1`.

- `unsubscribe-batch` (up to 256 topics, no `ref`, no ack) is accepted from every client, and the bundled client sends it when `hello-ok` advertised it. The client holds unsubscribes for one microtask to coalesce them and sends them before any later frame on that socket (a subscribe, a recovery subscribe, an application send, a request reply, an ingress bind or a binary ingress frame), so a release never overtakes later traffic; only `hello`, `request-n` and liveness frames, which never touch membership, are exempt.

- Clock sync rides the provisional `liveness:1` capability (PROTOCOL.md section 3.12). A probe `{"type":"liveness","c":<n>}` with a finite `c` and no other field is answered `{"type":"liveness","c":<n>,"s":<serverUnixMs>}`, and a 9-byte binary ping `[0x05][c:f64]` gets a 17-byte `[0x05][c:f64][s:f64]`, both outside message admission and inside the control-frame egress budget, on the production runtime, `createTestServer` and `vite dev`. A malformed `0x05` frame on a negotiated connection is dropped; without `liveness:1` it reaches the message hook as before. While a channel is subscribed the smooth client sends three probes 100 ms apart and then one every 5 seconds, and a plain `connect()` sends none. Appendix C.3 assigns the leading byte `0x05`.

- The `welcome` frame carries `maxPayloadLength`, the server's inbound message limit, on the production runtime, `createTestServer` and `vite dev`, and may carry a `caps` array of server capability tokens (PROTOCOL.md section 3.1). The client connection exposes both as `maxPayloadLength` and `serverCaps`, `null` until a `welcome` arrives and again after a disconnect; the limit is advisory and does not raise the client's own 1 MiB inbound guard, and the WebTransport client sizes its outbound record limit and pending-byte bound from it. A `resume` frame may carry a `ref`, which the server echoes on its `resumed` reply, and the WebTransport client correlates keyed replies one by one. A `wire-id` frame may carry `cap`, naming the codec that owns the binding: the bundled client routes by it and drops binary frames for an unknown `cap` instead of decoding them as `game.fanout:1`. The reference server does not send `cap`.

- The CRDT client channel sends updates upstream as raw bytes over a `crdt.update:1` binary ingress binding when its transport supplies `ingress` (the bind target) and `canSendBinaryUpdate(byteLength)` allows the update, and uses `sendUpdate` while the binding is not live or the predicate refuses. It sends them with `{ volatile: false }`, an option `IngressBinding.send(schemaVersion, payload, options?)` now accepts so a reliable payload is not dropped under backpressure. `svelte-adapter-uws/plugins/crdt` exports `CRDT_INGRESS_KIND`, `CRDT_INGRESS_SCHEMA_VERSION`, `encodeCrdtIngressUpdate`, `decodeCrdtIngressUpdate` (payload `[mountId:varint][update bytes]`; the decoded `bytes` is a zero-copy view, so copy it before keeping it past the ingress `route` call), `features` and `registerIngress`. The presence codec adds `presence.protocol:2` (`PRESENCE_CAPABILITY_V2`, `PRESENCE_SCHEMA_VERSION_V2` from `svelte-adapter-uws/plugins/presence`), which carries a diff's field `updates` as a binary op; the bundled presence client advertises both versions, and a connection that advertises only `presence.protocol:1` keeps the version 1 frames.

- Wire codecs passed to `publishWire`, `publishWireBatch`, `sendWire`, `sendWireBatch` and `platform.registerWireCodec` may declare `canEncode(event, data)`, a pure predicate whose `false` promises that `encode` returns `null` for that event and data in every connection state. A stateful codec's declined publish then goes out as one native JSON publish instead of a per-connection walk unless `excludeWs` is set, and `publishWireBatch` does the same when `<event>-batch` and every entry decline; a throw from `canEncode` refuses the publish. The smooth wire codec implements it, and `svelte-adapter-uws/plugins/smooth` exports the same predicate as `canEncodeSmooth(event, data)`.

- `platform.registerWireCodec(prefix, wire)` and the `sharedPrefix` / `sharedPrefixes` fields of a stateless `shared: true` codec register topic prefixes whose subscribers join the codec's binary or JSON cohort at subscribe time, so the first `publishWire` to a new topic under the prefix does not walk every live connection. Only stateless `shared: true` codecs with a string capability register prefixes, at most 128 per worker (further prefixes are ignored), and the longest matching prefix wins. `createCellWireCodec` from `svelte-adapter-uws/plugins/smooth` returns a codec carrying `sharedPrefix: CELL_TOPIC_PREFIX`.

- `registerWireCodec(prefix, codec)` from `svelte-adapter-uws/client` accepts an optional `parseTopic(topic)`. The client calls it once per announced wire id, and again after the codec registry changes, and passes its result to `decode` as a sixth argument; a throw is contained and leaves that argument `undefined`. The client caches the matched codec and parsed topic per wire id, so a binary frame costs one map lookup instead of a prefix scan.

- PROTOCOL.md section 14.8 specifies `lantean.dgram:1`, a provisional CONNECT capability that carries loss-tolerant `0x03` and `0x04` frames with stream-bound non-zero ids as QUIC datagrams beside the reliable stream, and `protocol.schema.json` adds it to `x-webtransport.connectCapabilities` with a `multiplexedDatagrams` block. The package does not implement this carriage.

- `createSmoothChannel` accepts `mode: 'pull'`, which schedules no `requestAnimationFrame` loop and no fallback flush timer. The caller drives the channel from its own frame loop with `sample(visitor?, monoNow?)`, which flushes queued commands, checks stalls, renders prediction and interpolation and returns a reused `SmoothSample` view, and with `forEachRemote(visitor)`, which visits the tracked remote entities at the last sample instant without allocating. `onFrame` throws in pull mode, a pull channel that never calls `sample()` never flushes commands, and a browser caller omits `monoNow` rather than passing the `requestAnimationFrame` timestamp. The client types add `SmoothRenderMode`, `SmoothRemoteVisitor`, `SmoothLocalSample` and `SmoothSample`.

- The smooth plugin adds the `smooth.command:2` ingress kind. `createCommandBundler({ send, maxBatch?, flushIntervalMs?, redundantCommands?, absolute? })` from `svelte-adapter-uws/plugins/smooth/client` packs consecutive commands into one batch frame with id deltas against a per-binding base, can resend up to 16 earlier commands for unreliable carriage, and sends `center`, `center-clear` and `shoot` sub-ops. `smoothCommandV2IngressCodec({ authority })` from `svelte-adapter-uws/plugins/smooth` decodes them into the authority's queue, acting only on an entity the sending socket owns (it calls `authority.enqueue(key, commands, ws)`, and the authority from `createSmoothAuthority` refuses a key another socket owns), and the server entry exports the encoders, decoders and constants (`encodeSmoothCommandV2`, `decodeSmoothCommandV2`, `CMD_OP_BATCH` and the rest) with `features.commandV2: true`.

- Operational event `wire.json-fallback.unserializable` ([ADAPTER-ERR-WIRE-FALLBACK-UNSERIALIZABLE](./errors.md#adapter-err-wire-fallback-unserializable)) reports a connection that needed a wire publish's JSON envelope only after its seq was stamped and found the value has none: its wire-id announcement was dropped under backpressure, it joined during the call, the last binary-capable connection left mid-call, or a stateful encode declined on a frame relayed from another worker. That connection is skipped and the call does not throw after the frame went out; the event carries capability and topic metadata only and is rate-bounded to one report per codec per minute with a counted summary.

- Hello capability `wire.noseq:1` negotiates the short `0x03` layout without a zero `seq`. The server answers `hello-ok` with `noSeq: true` when it will use that layout toward the connection, and the bundled client omits its ingress `seq` only after that answer, so a `registerIngress` handler receives `seq` 0 from it. `buildBinaryFrame` writes the full header unless the caller sets `WIRE_FLAG_NO_SEQ` in the schema-version argument, and `binaryFrameChargeBytes(payloadLength, seq, noSeq?)` from `svelte-adapter-uws/egress` charges the full header, the 0.6.0-next.97 result, unless its new third argument is true. PROTOCOL.md sections 3.1, 5.1 and 6 and `protocol.schema.json` describe both layouts.

### Changed

- `platform.batch()` publishes each message through the platform's built-in `publish`, not through a function assigned over `platform.publish` afterwards, on the production runtime and `createTestServer`. A wrapper that must see every message wraps `batch` and `publishBatched` too.

- The `0x03` binary header can omit `seq` when it is 0: the sender sets bit 7 (`0x80`) of the schema-version byte and leaves the varint out, so a plugin schema version uses the low 7 bits. It does so only toward a connection that negotiated `wire.noseq:1`, and on a shared binary cohort only while every connection on the worker did; every other peer, including a 0.6.0-next.97 one, receives the explicit `seq`. Decoders accept both layouts and refuse a `0x04` frame with bit 7 set. Per-connection wire ids are even numbers from 2 and shared-topic ids odd numbers from 1, so the first 64 shared topics fit a 1-byte varint where shared ids used to start at 2^32 ([migration note](./migrations/0.5-to-0.6.md#wire-and-storage-compatibility)).

- The compact value codec (`wire-value`, now specified in PROTOCOL.md section 6.3.1) that `game:1`, `game.fanout:1`, `smooth.command:1` and smooth literal fields use encodes integers from -32 to 95 in one byte, strings of up to 31 UTF-8 bytes and arrays of up to 15 elements with an inline length, finite numbers that survive `Math.fround` as `f32`, and a `Uint8Array` as raw bytes (`TAG_BYTES`, at most 1 MiB, decoded as an owned `Uint8Array`). Decoders accept the inline and the long forms alike and reject unassigned tags and non-finite floats. Schema versions are unchanged, so a 0.6.0-next.97 decoder rejects these payloads.

- On a connection that negotiated `liveness:1`, every control-prefixed `liveness` frame within the control-frame ceiling is a probe: one with extra fields is answered and no longer reaches the message hook. 0.6.0-next.97 treated only the exact 19-byte `{"type":"liveness"}` as a probe. A larger `welcome` (it now carries `maxPayloadLength`) adds a few bytes to `bytesOut` in the close hook context.

- `ADAPTER-ERR-RELAY-FRAME-REFUSED` no longer claims that local subscribers received the refused publish: its message prefix ends with "was not sent to other workers.", its consequence separates ordinary and batched publishes, whose local subscribers did receive it, from `platform.relayCoalesced`, which delivers nothing locally, and its next action tells a topic, event or codec capability over the fixed 65,535-byte UTF-8 name limit to shorten the name, because raising `CLUSTER_RELAY_MAX_FRAME_KB` cannot make it fit. The `relay_frame_refused_total` help text, `docs/errors.md`, the observability runbook and alert rules say the same. Log matchers that include the old prefix sentence need updating.

- A stateful `publishWire` whose event the codec declines through `canEncode` returns the native publish result, as a stateless JSON publish does: `false` when no subscriber on this worker holds the topic and nothing was relayed, where the per-connection walk returned `true`. Codecs without `canEncode` are unaffected.

- `ingress-bind` ids start at 1, and a bind with id 0 is not bound on any server surface. `protocol.schema.json` bounds the protocol's integer fields to `0..2^53-1` (ids and data-event `seq` from 1), makes `ingress-bind.target` optional and lets a data-event `id` be any number or a string. PROTOCOL.md section 6.3 requires canonical varints and caps stateful key dictionaries at 65,536 entries, and the cursor and smooth decoders enforce the cap.

- Dynamic SSR compression applies only to bodies of at most 1 MiB (`MAX_DYNAMIC_COMPRESS_BYTES`); a larger body goes out uncompressed so synchronous brotli or gzip cannot stall the event loop. When the adapter compresses a response, a strong `ETag` from the application is sent with a `W/` prefix (RFC 9110 section 8.8.3.3), on single-chunk and declared-length bodies alike, without changing the headers shared with deduplicated requests; an already weak tag is unchanged.

- `publishWire` and `publishWireBatch` with a stateless codec serialize `data` only when the call needs its JSON form: a subscriber reads JSON, the frame is relayed to another worker or held for a resuming client, or a delivery policy defers the call. 0.6.0-next.97 always serialized, so a value with no JSON form (a `BigInt`, a cycle, a `toJSON` that throws) was always refused. Now, while every connection decodes the codec, or a promoted `shared` topic has no JSON reader, the value is never serialized and goes out as binary; once a JSON reader is present the same call refuses it with a `TypeError` before any seq is stamped. The decision is made once per call, and once per `publishWireBatch`, before the first stamp. Convert such values before publishing to keep the outcome independent of who is connected. `vite dev` always serializes.

- Stateful `publishWire` and `publishWireBatch` serialize every value before the seq is stamped, as in 0.6.0-next.97, so a value with no JSON form throws before anything is committed. Envelope prefixes are cached per topic and event, at most 4,096 in total.

- `createSmoothAuthority().removeWs(ws)` finds a socket's entities through an index and returns their keys in link order.

- The address the adapter resolves for a client has one spelling: an IPv4-mapped IPv6 address in any form, including the expanded form uWS reports on a dual-stack listener, becomes the dotted quad, and other IPv6 addresses take their canonical short form. The upgrade hook's `remoteAddress`, `userData.remoteAddress`, and the auth event's `remoteAddress` and `getClientAddress()` carry that form, and so do SSR `event.getClientAddress()` without `ADDRESS_HEADER`, `createTestServer` and `vite dev` (including SvelteKit's dev `getClientAddress()`), so one client has one address everywhere. In 0.6.0-next.97 these surfaces returned the raw socket text, which for an IPv4 client of a dual-stack `HOST=::` listener is `0000:0000:0000:0000:0000:ffff:7f00:0001` on the native server and `::ffff:127.0.0.1` in `vite dev`, so keys and allowlists derived from them change: an app that stored or allowlisted those spellings must rewrite them to the canonical one.

### Fixed

- `createCrdtAuthority` no longer sends every later update on a topic through the exact staging rebuild once one frame has left pending structs or deletes behind (an edit ahead of its own client clock, an item anchored on an unseen client, or a delete of a range nobody has written yet). Updates that neither retry, apply nor reach past the retained pending buffers apply directly. The integrated history and the pending buffers are budgeted separately, so `maxDocumentBytes` still counts pending bytes and refusals still leave the replica unchanged.

- The server recognizes a control frame only by its exact first eight bytes, `{"type":`, on the native runtime, `createTestServer` and `vite dev`. Application text frames of 8 KiB or more whose fourth byte is `y`, such as `{"sync":...}` or `[{"y":...}]`, now reach the message hook instead of being refused with `CONTROL_FRAME_TOO_LARGE`. Two smaller consequences for hand-written clients and message hooks: a small frame such as `{"sync":1}` now reaches the message hook with `ctx.msg` undefined, and a frame with whitespace before the colon (`{"type" :"subscribe",...}`) is delivered to the application as data and gets no ack. PROTOCOL.md section 1.1 already requires compact JSON with `type` first, so clients that follow it are unaffected.

- `protocol.schema.json` now defines the `ingress-refused` frame as PROTOCOL.md section 3.8 specifies: `type` and an integer `id`, both required. A validator built from the 0.6.0-next.97 schema rejected the frame that the native runtime, `createTestServer` and `vite dev` send when a bind is refused.

- SSR streams with a declared length reuse the header cork for response chunks that are ready to write.

- CRDT admission checks ordinary anchored text inserts directly before Yjs applies them. Multi-item updates, unresolved anchors and pending merges use the full integration preview.

- A CRDT edit that arrives ahead of its own client clock can check the pending buffer without copying the integrated document. The document ceiling still covers the full snapshot and pending bytes.

- The upgrade-hook docs explain how HTTP 401 refusals are counted when a client retries the handshake. Each request can invoke the hook, record its own rejection, and consume its own production rate-limit unit.

- A refused WebSocket upgrade or an unanswered handshake now retries even when the runtime never emits a close event, as Node 22 can do. Each retry runs `resolveUrl` again when configured, and a late close from the abandoned socket cannot start a second retry.

- Delivery policies receive the addressed topic for `platform.requestTopic` with `kind: 'request'` on production, `createTestServer`, and Vite dev. The policy sees the topic even when the request waits. Direct `platform.request` deliveries have a null topic.

- Presence and cursor snapshots require a confirmed base subscription when the application exports a subscription hook without observer-check support. On a fresh dial with a tracked wire base topic, the bundled stores wait for the base subscribe acknowledgment before requesting a snapshot. Unarmed public wrappers can opt in through `markSideEffectHooks(hooks, names, { observerCheck: true })` and skip side effects while `ctx.authorizationOnly` is true.

- Cursor canvases use the main connection in `auto` mode with `resolveUrl`, WebTransport, or a managed-only base topic. Explicit `worker` mode requires a reusable WebSocket URL and refuses managed-only base topics. For a tracked wire base topic, the worker subscribes on its own WebSocket and waits for its own acknowledgment before requesting a snapshot. The additional base membership can run the app's subscribe hook and deliver base-topic traffic on both sockets.

- When a timed-out development handler `init` settles, its `shutdown` runs on the lifecycle queue. A reload queued after that settlement waits for cleanup to finish or reach its 30-second deadline before initializing the replacement.

- Adapter-owned control, game relay, and binary ingress failures close the affected connection with 1011 and report `ADAPTER-ERR-MESSAGE-WORK`. Other connections keep running. Vite and `createTestServer` now contain the same failures before the app's `message` hook. Raw application frames still reach that hook if they fail control parsing.

- A dropped `game.fanout:1` frame or `wire-id` announcement switches that room to JSON for the rest of the connection in production and `createTestServer`. Other rooms keep compact delivery. Previously, a dropped frame left compact delivery enabled and a dropped announcement could switch every room on the connection to JSON.

- Hook failures with application exception text reach configured sinks as `application` data. Apply the sink's application-data retention policy. The default console prints stable error IDs for unsubscribe, recover-on-subscribe, and late Groups `onJoin` failures.
  Trace providers receive bounded error details without the original stack or attached values. Attribution refusals log once per failure kind per minute and report suppressed repeats. Late Groups `onJoin` failures use `ADAPTER-ERR-GROUP-ASYNC-ON-JOIN`. Channel, lock, queue and webhook failures, shared option validation, and mount-path refusals describe invalid input without displaying its contents. Unknown Vite plugin options are described by shape, with suggestions drawn from documented keys.

- `platform.subscribe` returns `null` and counts one abort when the socket has closed before the call or closes while authorization is pending. A live application's authorization denial is returned to the caller.

- `onReplay()` delivers a `denied` event when a replay request is refused and retries once after a later subscription acknowledgement. The `__replay:{topic}` event carries `{ code, reqId? }`. The code is a string and can carry an application's authorization denial or an adapter reason such as `FORBIDDEN`, `INVALID_TOPIC`, `RATE_LIMITED`, or `INTERNAL_ERROR`. Each connection supports up to 64 in-flight replay requests. Handle `denied` alongside replay data and truncation in subscribers and scan reducers.

- Production and Vite report a configuration error for an empty or whitespace-only `BODY_SIZE_LIMIT`, or a unit suffix with no number. Earlier versions interpreted those values as a zero-byte limit.

- An empty SSR stream with a nonzero declared `Content-Length` closes the connection and reports `runtime.ssr.length-mismatch`. Earlier versions completed the response with `Content-Length: 0`.

- Wire publishes ignore `jitterMs` across production, Vite, and the test server. Vite previously included the jitter window in wire publish envelopes. The test server also snapshots publish options before serializing the payload, so application getters cannot change the selected sequence, relay, or compression settings mid-call.

- The adapter, Vite, and test server validate `maxBackpressure` as an integer from 1 to 2147483647 bytes and numeric `compression` as an integer from 0 to 2147483647. Previously, a backpressure value such as 4294967296 wrapped to 0 in native uWS, where 0 means unlimited buffering.

- WebSocket option validation requires booleans for `closeOnBackpressureLimit` and `sendPingsAutomatically`. Convert environment variable strings before configuring either option.

- Byte-limit parsing preserves a final hexadecimal `B` or `b` digit.

- Delivery authorization conformance reports use the installed package version unless a caller supplies a revision. The portable traces run against any package version.

- Browser builds can import the CRDT client and channel without resolving server socket utilities. CRDT and smooth cell clients keep only their decoding paths, and bundlers can drop unused codec modules while retaining plugin registration on import.

- Client bundles include binary ingress writers when an import uses ingress binding, and HTTP authentication preflight when they import `connect()`. An ingress consumer added after WebSocket negotiation can use the existing connection.

- Application routing requires origin-form request targets. The Vite plugin returns 400 for asterisk-form and absolute-form targets before application middleware runs.

- Native WebSocket closes (`ws.end(code, reason)`) on both the production runtime and `createTestServer` defer their close frame when `ws.getBufferedAmount()` is at or near `maxBackpressure`. When the close frame would exceed `maxBackpressure` (including TLS record headroom), the guard marks the socket closing immediately (blocking further sends, native TopicTree fan-out, control frames, and inbound messages), waits for `drain` to clear headroom before calling native `end(code, reason)`, preserves deferred recovery close attribution, and forcefully closes unresponsive peers after `websocket.closeDrainTimeoutMs` (default `5000` ms, also exposed on `createTestServer` alongside `maxBackpressure` and `closeOnBackpressureLimit`). If the deadline expires, the peer can observe `1006` and the server hook receives the explicitly requested code and reason. Normal non-backpressured closes stay synchronous with zero timers, and peer disconnects or forceful closes clear pending timers immediately.

- A backpressured WebSocket whose setup fails after upgrade now defers its `1011` close through the same drain and deadline guard on production and `createTestServer`, even when application data shadows `ws.end`. Setup-failure cleanup remains immediate and neither application open nor close hooks run for the failed connection. Closing the test server before that drain cancels the deadline and force-closes the socket without running those hooks, including when its native close callback arrives later. Upgrades that complete after teardown starts are refused, and a final sweep covers failures registered during shutdown. An initial `end()` that throws arms a delayed fallback only while its original teardown state remains active, allowing an already-scheduled terminal callback to cancel it. Transient fallback and teardown throws become retryable after that delay. Native attempts and strong retention are capped even without callbacks, and refused-open weak markers suppress duplicate or late application open/close callbacks.

- Destroying a CRDT client channel while a sync request is in flight now sends `transport.close(mountId)` immediately, and sends a follow-up close if that in-flight sync still resolves with a server reply after `destroy()`. Server mounts release cleanly under both close-after-claim and close-before-claim guard orderings without consuming the per-document mount limit.

- WebSocket hook and deferred-upgrade failures reach the operational sink with bounded details. Default console output identifies the failure without exposing application error text.

- Publishes inside an `authorizeDelivery` callback now serialize their JSON data during the call. Applications can catch serialization errors there. Queued deliveries reuse those bytes and preserve sequence continuity.

- SvelteKit 3 development keeps an unrelated route's incremental SSR update and shared module state when the WebSocket handler cannot import. Creating or repairing a module in the handler graph retries the handler.

- Serialization of a granted client's deeply nested game id or payload could previously exit the production worker. The adapter now refuses the frame with `INVALID`, omits an invalid id from the denial, and leaves the room sequence available for the next accepted frame. A `publishBatched` call with an unserializable entry delivers none of its entries, including to subscribers using per-event delivery.

- Compact binary decoders reject non-finite floating values and keep the existing nesting and value budgets.

- Clustered state-hash diagnostics retain up to 4,096 outbound topics and 4,096 inbound topic and origin pairs per worker. Recent ordinal progress gives a stream a second chance at capacity. A receiver that evicts a stream or sees an ambiguous return changes the topic epoch and asks opted-in subscribers to rehydrate.

- Shared binary fan-out retains up to 4,096 topic capabilities per worker. The first eligible publish with a local subscriber admits the topic, and unsubscribed topics stay outside the registry. Existing subscribers keep their cohort when the registry is full, and new topics can still deliver JSON. An admission skipped for lack of room emits `ADAPTER-ERR-SHARED-TOPICS-FULL` (`wire.shared-topics.full`), at most once per minute per worker.

- A sender-side relay frame refusal leaves the ordinal stream contiguous. Sibling workers now retain their topic epochs when a publish exceeds the configured frame limit.

- A configured Vite handler directory no longer delays unrelated SSR preloads. An early save preserves the selected module's query-qualified identity across HTTP and WebSocket startup.

- Vite development evaluates each module revision once when HTTP and WebSocket imports use different aliases during the same reload. Later edits invalidate the shared module normally.

- Vite development now resolves relative file-watcher paths against `server.watch.cwd` before invalidating the SSR module graph, so edits still reload both HTTP routes and the WebSocket handler when a custom watcher root is configured.

- Automatic protection returns from siege to elevated after ten consecutive samples with both base pressure clear and the rolling admission-capacity rejection rate below the siege threshold. Siege refusals have their own metric reason and add no fresh capacity rejects. During sustained upgrade demand with quiet base pressure, protection probes elevated after the rate decays and the ten-sample dwell completes, then returns to siege if over-capacity rejections persist. Configured admission ceilings apply throughout.

- IPv4 proxy entries and IPv4-mapped CIDRs now match IPv4 peers on dual-stack uWS listeners. A nonempty `TRUSTED_PROXIES` setting made of commas or whitespace, or a CIDR prefix without decimal digits, reports a startup error. SSR and the upgrade path use the same bounded forwarding-header parser, walking short chains to the first unlisted hop when `TRUSTED_PROXIES` is configured and falling back to the effective transport address when every entry in a short chain is listed or no allowlist is set. SSR `getClientAddress()` no longer throws when an `X-Forwarded-For` chain has fewer hops than `XFF_DEPTH` or exceeds 8,192 characters.

- Smooth authority drains continue past a failed entity. `SmoothDrainError` identifies each failed command and carries all committed output. Use `validateCommand` to reject malformed client commands before enqueue.

- Cursor roster keys use 96 random bits per tracked connection. An observer can follow two movers on different native I/O workers and remove either one independently.

- Close a declared-length SSR response when the buffer holding its final byte is detached before the source ends.

- Bound unread request bodies while a streamed response is in progress. A late read fails once the unclaimed queue fills, while a reader already held by the application can finish.

- Serve standalone gzip and Brotli downloads, preserve literal client files when a prerendered clean path matches, and keep encoded slashes inside their original path segment.

- Bound cursor viewport index walks by the number of movers. Viewports outside the safe grid range receive the whole flush on the indexed path (512 or more movers), while smaller flushes stay on the direct path and still cull them by exact bounds.

- Concurrent public SSR responses share the completed body buffer across slow clients. Each response still negotiates compression and releases its own writer on disconnect.

- Presence grace now keeps a member through the native runtime's recovery reconnect after an incomplete resume or an undeliverable relay gap notice. Application and policy closes with code 1013 still release the member immediately.

- The in-memory cursor tracker removes evicted cursors from live subscribers and confirms membership every 30 seconds. A dropped join recovers while the socket stays open, and clients release stale metadata after a missed removal. Position updates and their expiry keep their own cadence. Withdrawing a cursor subscription releases its viewport immediately. Each subscriber retains at most `maxTopics` rectangles.

- Publish jitter windows now clamp at 60000 ms on the native, Vite, and testing platforms, including per-event windows in a batch of JSON publications.

- `websocket.idleTimeout` and `createTestServer({ idleTimeout })` accept `0` to disable the idle timeout, or whole seconds from 8 through 960 inclusive (default 120). The adapter rejects other values before registering the native WebSocket route.
- Correction to 0.6.0-next.88: the published uWebSockets.js v20.69.0 binaries enable `UWS_WITH_PROXY` and `UWS_REMOTE_ADDRESS_USERSPACE`. The adapter uses a PROXY v2 address only with `PROXY_PROTOCOL=1`. [Native transport address policy](./native-security.md#proxy-protocol-v2-and-the-transport-address).

- Plugin option and rate-limit key errors describe the kind of value supplied. They omit the supplied contents.

- Runtime substitutions preserve comment endings in options such as a waiting-room template and escape the U+2028 and U+2029 line separators so a substituted value cannot end a line comment. The esbuild fallback skips reserved names when generating static environment exports.

- Rate-limit administration addresses the shared no-key bucket with `null`. `onEvict` reports the scoped principal name as `'\0' + tenantId + '\0' + key`. A caller key starting with NUL gains two leading NULs, the shared no-key name is `'\0'`, and connection names use `'\0\0conn:<n>'`. Update eviction handlers that parse these names. An `undefined` or object admin key, `clear('')`, or a `tenant` resolver that returns `false` or `0` from `consume()` now throws.

- `limiter.ban(key, duration?, tenantId?)` now rejects any supplied `duration` that is not a positive finite number within the safe timestamp range (`TypeError` for non-numbers including `null` and strings without echoing the value; `RangeError` for non-positive, non-finite, or overflowing values) instead of silently corrupting or clearing bans. `ban`, `reset`, `unban`, and `clear` also reject extra trailing arguments.

- Presence keeps anonymous keys distinct across `clear()` and escapes the generated-key prefix on caller-selected identities.

- Attribution validation errors now identify the field, type and length of a refused string without logging identity data.
- Subscription debug lines and unsubscribe hook failures identify a topic by its worker-local keyed reference.

- WebSocket upgrade and authenticate hooks now read the first value of a repeated cookie name, as SvelteKit routes do.

- TypeScript callers can now call `cursors.detach(ws, topic)` to leave a cursor room. Calls that pass a platform as a third argument still compile.

- Corrected the `checkUrlResolved` documentation, which previously overstated the helper as closing DNS rebinding. `checkUrlResolved` classifies one DNS snapshot and does not pin the socket by itself: pass its `addresses` and `hostname` to `createPinnedLookup` for the request, and check every redirect with `validateRedirectHop`.

- Creating a replay topic writes its first ring entry directly and checks for one eviction after the platform publish. A synchronous nested publish still protects every topic whose first publish is in progress.

- Replay keeps least-recently-used order on the topic's ring state, so publishing across many active topics does not update a second hash collection.

- `replay.publish()` advanced the topic's seq and could evict another topic before it copied the data, and stored the message before it called `platform.publish()`. A copy that failed left a seq used up, and a publish the platform refused - data the envelope cannot carry, a name that is not a string - also left a stored message that a later `replay()` covering it could fail to send. It now copies the data first, undoes its own store when `platform.publish()` throws (unless another publish to the topic ran inside that call), and evicts to make room for a new topic only once the platform has accepted the message. A publish made from inside `platform.publish()`, such as one from a delivery policy, still sees the outer publish's seq. `test/replay-caller-seq.test.js` covers counter-numbered and caller-numbered topics, the nested publish and the refused envelope over real sockets.

- `onReplay()` drops live events from subscribe until its replay ends, because the replay carries them, and it dropped an external-source gap notice in that window too, although no replay buffer holds one, so the notice never reached the store. It now holds the latest such notice, including one already in the topic's store when it subscribed, and delivers it right after the replayed messages, so the reload the notice asks for supersedes them. `test/source-gap-client.test.js` pins the order.

- The development warning for `ws.end(4403, reason)` with a reason that is not a registered token said clients read the close as a plain refusal, while the bundled client reports any token-shaped reason through `revoked` as sent. It now says what the client does. The in-memory simulator's socket `end()` did not give the warning at all; it now does, like the built runtime, `createTestServer` and `vite dev`, while a close the simulated client starts stays silent, as it does on a real server.

- `installTuple` in `package.json` declared `requires["@sveltejs/kit"]` as `^2.0.0` and `tested` as `2.70.2`, while the adapter's own peer range accepts `^2.0.0 || ^3.0.0` and the tree now builds its fixtures against SvelteKit `2.70.4` and `3.4.1`. The tuple now declares `^2.0.0 || ^3.0.0` and both versions, and the README tuple row, which is generated from it, says the same. The compatibility check requires Node, SvelteKit and Svelte prerequisites to match the adapter's own valid declarations, ignoring whitespace and the order of alternatives. It also checks that the tested list includes every SvelteKit version the release gate builds within that range.

- `scripts/check-uws-pin.js` reads the committed install qualification folders through the same accessors as `scripts/check-compatibility.js`. It used to validate the tuple without them, so once the tree moved past a published release that declares its own tuple it could not see that release's folder, stopped trusting the published records and reported the resolved native commit in the 0.5.12 reports as a stale install spec.

- The README told every multi-worker caller with an externally allocated seq to publish `{ seq, relay: false }`. That is right where the application runs its own subscriber and delivers locally, but behind a wrapper that performs the fan-out, such as a bus, `relay` is the wrapper's to set: a caller's `relay: false` can keep the event off that fan-out, so other workers and processes miss it. The explicit-seq paragraph and its Requires line, the scoped-topic and `platform.batch` examples, the `publishBatched` Requires line and the clustering section now say that the code performing the fan-out sets `relay: false` on its own local delivery, and that a caller publishing through such a wrapper passes the seq without `relay`. The clustering section also says that in a multi-worker runtime only `seq: false` publishes can keep the built-in relay with `platform.processId` filtering.

- A remote cursor that `maxAge` expired stayed hidden while its user kept moving, until the page reconnected: the sweep in `plugins/cursor/decode.js` removed the user's roster entry together with the stale position, and the server sends `join` only once per connection. The sweep now removes only the stale position and its timestamp, so the cursor shows again with its user's next position; only `catalog`, `join`, periodic `roster` confirmations (which add missing entries), `remove`, and the 90 s confirmation lapse (which removes unconfirmed entries) change the roster. This covers the plain `cursor()` store and the canvas worker, and `test/cursor-max-age-real.test.js` drives both over real sockets.

- The whole-session `resume` frame handed its `lastSeenSeqs` keys to the `resume` hook unfiltered unless `authorizeWireSubscribe` was armed and either strict or without an app subscribe hook, so a connection could pull any topic's buffered history by naming it. Each key is now decided synchronously before the hook runs (`src/runtime/utils/resume-authorization.js`, shared by the production handler, `vite dev` and `createTestServer`). A topic the connection holds with confirmed membership is handed over, whatever its name. Otherwise a malformed name, or a `__` one under the system-topic guard, is refused. While an authorization is in force - the gate armed, or any exported `subscribe` or `subscribeBatch` hook, a side-effect-only plugin hook included because it may still refuse - and always for a plugin-owned channel, the key's offset and epoch are kept on the connection for the topic's subscribe (next entry). With no authorization in force the key is handed over at once. The app's subscribe hook is never run for the resume frame itself, so its side effects, such as a presence join, cannot stand without a membership. Each refused key is answered with `{"topic":"__replay:<topic>","event":"denied","data":{"code":<reason>}}` as a control frame before `resumed`, the hook always receives fresh plain objects, and an epoch with no seq is dropped. `test/resume-authorization-real.test.js` and `test/resume-authorization-open-real.test.js` drive it on all three surfaces, including the resume-then-resubscribe order of the 0.5 client.

- A `resume` key kept for its subscribe is taken by the next `subscribe` or `subscribe-batch` frame naming the topic. When that frame carries a `ref` and no `recover` field, the topic is recovered through the recover lane: the app's hook authorizes it, live frames are held back and the membership lands after the gap-fill. A frame without a `ref` or with a `recover` field of its own, a malformed one included, recovers nothing from it. Whatever the frame does with the topic uses the offset up, unless it refuses the topic with `RATE_LIMITED` or `BATCH_OVERFLOW`, which ask the client to send the subscribe again: then the offset is handed back (`returnDeferredRecover`) for the retry, also when the topic went live without its history meanwhile. A subscribe-batch frame that names the topic twice and recovers it through one entry, landing it, hands nothing back for the other. An offset handed back after a later resume frame replaced the kept set stays out of it. A later resume frame replaces what was kept; the 8 KiB control-frame ceiling bounds how many keys one frame names. `test/helpers/resume-authz-suite.js` drives each rule on the built handler, `vite dev` and `createTestServer`, the in-flight budget and the duplicate topic included, and `test/resume-authorization.test.js` covers the replaced set and a topic that went live while its throttled subscribe waited.

- A granted client's JSON `game` frame whose `event` the envelope writer refuses (a quote, backslash, control character or unpaired surrogate) threw out of `esc()` inside the relay publish, and in production nothing caught it: the message callback's promise is not awaited by uWS, so the rejection was unhandled and the worker exited with every connection on it. Both game frame forms on every surface now share one check (`gameDenial` in `src/runtime/handler/game-ingress.js`) that answers `game-denied` `INVALID` for an event that is not a string or not a valid name, which also covers the empty name and one past 256 UTF-16 code units; nothing is relayed and no room seq is used. Separately, `runAdmittedMessageWork` now contains a throw or rejection from the work it runs for a JSON `game` frame on every surface: the connection is closed with 1011 and `ws.message-work.failed` is reported with `errorId` `ADAPTER-ERR-MESSAGE-WORK` through the operational event sink, and the common synchronous path adds no await. `test/game-event-name-real.test.js` drives the bad names on all three surfaces, `test/relay-oracle.test.js` covers both frame forms, and `test/message-work-boundary.test.js` covers the boundary.

- An SSR answer with status 206 and a compressible body of 1 KiB or more was compressed for a client that accepts gzip or br, while its `Content-Range` counts the bytes of the uncompressed representation. The SSR writer now leaves a partial answer uncompressed; `test/ssr-body-chunks-real.test.js` covers it.

- An SSR response whose status forbids a body (204, 205, 304) but that carries one, which only a Response whose status was changed after it was built can, is answered with a 500 wherever it is written instead of writing a body the client reads as the start of the next response; a HEAD request still gets its headers, and the body's producer is cancelled. Only a shared render refused it before, because rebuilding the response threw. `test/ssr-body-chunks-real.test.js` covers anonymous, credentialed and HEAD requests.

- A half-open probe delivery in `deliverWebhook` that ended with `attempts: 0` (admission denial, SSRF block, redirect refusal or loop, too many redirects, invalid idempotency key, or a thrown error after `guard`) left `createWebhookBreaker` stuck in `'probing'` because neither `success` nor `failure` ran. `createWebhookBreaker().guard(key)` now returns a release function (a shared no-op while healthy, or a one-shot release scoped to that probing generation that returns the key to `'broken'` without restarting `resetMs`), and `deliverWebhook` calls it whenever a guarded delivery exits without settling a verdict. `test/webhooks-controls.test.js` and `test/webhooks-delivery.test.js` cover the release contract and unsettled probe paths.

- An SSR request waiting on an in-flight shared render now releases immediately when its own client disconnects instead of staying parked until the leader finishes: `InflightRender` tracks waiting requests in a lazily allocated cancellable waiter set hooked into `state.cancelResponse`, so a departed waiter drops its waiter-set entry, pooled state, `AbortController`, and in-flight count at once without holding references on a slow leader (`test/ssr-sharing-real.test.js`). Separately, `listFlags` in `src/runtime/handler/ssr-dedup.js` now marks unterminated or malformed quoted directive syntax as malformed so `responseMayBeShared` and `requestMayShare` fail closed rather than swallowing later directives such as `private` or `no-cache` (`test/ssr-dedup-bufferable.test.js`).

- Guarded subscription-removal listeners during close accounting and single-topic removal in `src/runtime/utils/ws-symbols.js`: close accounting now releases every held membership and detaches listeners before invoking them, and each listener invocation is isolated so a throwing listener cannot abort accounting releases, close teardown, unsubscribe cleanup, or sibling listeners. Corrected the `ADAPTER-ERR-SUBSCRIPTION-SINK-DISPLACED` entry in `src/runtime/error-registry.js` and `docs/errors.md` to describe what actually displaces the worker sink (evaluating a second built adapter handler runtime or installing a sink directly, not a companion package importing `svelte-adapter-uws/subscriptions`) and how stale `topicSubscriberCounts` affect `relayPublishCoalesced`, `signalRelayGaps`, `signalRelayStreamReset`, and `websocket.egress`.

- In-memory presence now passes `relay: false` alongside `seq: false` on both `platform.publishWire` and `platform.publish` so diffs and heartbeats remain local to the worker that owns those connections. In multi-worker clusters, one worker's anonymous `__conn:N` heartbeats or departures and keyed multi-connection leaves no longer overwrite or delete members on another worker (`docs/plugins.md`, `test/presence-cluster-real.test.js`, `test/presence.test.js`).

- Presence `maxTopics` eviction now removes every evicted participant's `wsTopics` entry (deleting empty per-connection maps and freeing `maxConnections` and `maxTopicsPerConnection` capacity), cancels held grace timers, folds any buffered leaves for the evicted topic into one immediate leave diff covering every visible live and held member (discarding superseded buffered joins and updates), runs eviction reentrancy-safely before committing new topic membership, and unsubscribes non-observer participants from `__presence:<topic>` while keeping `sync` observers subscribed. Evicted members can rejoin cleanly afterwards, and a later leave, unsubscribe, or `update()` from an evicted socket can no longer remove or mutate a fresh member under the same key (`test/presence-eviction-real.test.js`, `test/presence.test.js`).

- Standalone `resume` authorization now fails closed on any truthy `subscribe` or `subscribeBatch` export across production, `vite dev`, and `createTestServer` rather than checking `typeof ... === 'function'`, so a non-function export never falls back to open access and serves client-named resume keys. `authorizeResumeTopics` in `src/runtime/utils/resume-authorization.js` now validates both served and kept `lastSeenSeqs` values as non-negative safe integers (`Number.isSafeInteger(v) && v >= 0`, normalizing `-0` to `0`), dropping invalid values and their corresponding epochs. The authority keeps only integer epochs for valid topic offsets, and all three surfaces skip invoking the `resume` hook when no topics survive into `lastSeenSeqs` while still emitting `resumed`. The `subscribe-batch` recover lane on all three surfaces also accounts for earlier unheld topics planned by the same batch against `exceedsSubscriptionCap` (`adding`) so topics crossing the landed subscription cap mid-batch neither replay early nor replay twice when `returnDeferredRecover` hands their kept offsets back on `RATE_LIMITED`. `test/resume-authorization-bad-subscribe-real.test.js`, `test/helpers/resume-authz-suite.js`, `test/resume-authorization.test.js`, and `test/subscribe-policy.test.js` cover these cases across all three surfaces.

- `lookup()` and `crud({ maxAge })` drop items whose key is missing or neither a string nor a number (including `initial` items), emitting a one-time `client.store.key.invalid` debug diagnostic. Exceptions thrown by any client store subscriber or invalidator (`status`, `on()`, `onDerived()`, `crud()`, `lookup()`, `presence()`, `cursor()`, etc.) are contained with a one-time `client.store.subscriber.failed` warning diagnostic rather than poisoning Svelte's subscriber queue. On a throwing local `apply`, the smooth client channel rolls back uncommitted optimistic events, stops prediction, and still sends the command to the authority while resyncing; a throwing acknowledgment replay restarts from server state and resyncs.

- Clarified the `vite dev` unsequenced publish contract in `README.md`, `docs/source-gaps.md`, and `src/index.d.ts`: `vite dev` validates `seq` options as in production (invalid values still throw) but leaves application publish envelopes unsequenced (default, `seq: true`, and explicit numeric/bigint `seq` alike) because the dev server holds no cross-reload sequence counters and HMR reloads would otherwise reset sequences; pass `{ seq: false }` on external-source gap notices (`__realtime.gap`) so all three surfaces agree.

- Vite dev now matches production and `createTestServer` when reporting peer-initiated closes with codes `1012`-`1014` and `3000`-`3999` to the application. The close hook receives `1006` and the reason `Received invalid close payload`, so presence applies its configured reconnect grace on each surface. Adapter-initiated closes retain their explicit code and reason.

- `createTestServer` now mirrors production's ambiguous-framing scan (`400` with connection close) on WebSocket handshake and path-GET refusals (malformed `426`/`400` handshakes, short `Sec-WebSocket-Key`, siege `503`, in-flight over-capacity `503`, connection-capacity `503`, and navigation `426`/`503`), covered over raw TCP sockets in `test/request-framing-real.test.js`.

- `X-Forwarded-For` parsing in `src/runtime/utils/trusted-proxies.js` strips trailing decimal `:port` on IPv4 entries and brackets with optional `:port` on IPv6 entries (including IPv4-mapped forms) before allowlist matching and return, while keeping bare IPv6 intact and leaving non-address tokens such as `unknown` trimmed verbatim as unlisted hops.

- Cursor clients now re-send their current viewport rectangle when the server's snapshot `catalog` arrives (after async `subscribe` admission installs the `__cursor:` tap) and after reconnects, and only record the last-sent viewport signature when an open socket accepts the frame. Covers `cursor(topic, { viewport })`, standalone `reportViewport()`, and the canvas render worker without requiring further client viewport movement (`test/cursor-viewport-real.test.js`, `test/cursor-viewport-client.test.js`, `test/cursor-worker.test.js`).

- `open_fds` reads `NaN` while the process cannot read its descriptor directory, including when every descriptor is in use, instead of keeping the last count, and reads the count again once the directory is readable.

- Each `createTestServer` instance mirrors metrics into its own store: `metricsSnapshot()` reports only that server's series, a closed server stops receiving plugin writes, and `platform.setMetrics()` on a closed server throws `Error('Test server is closed')`. Plugins given the same application registry still share that registry's counters, so give independent servers separate registries.

- Under `vite dev` with SvelteKit 3, a generated module loaded through a `resolve.alias` specifier that is not a path, such as `<sveltekit:generated>/env/config.js`, no longer fails with `ERR_MODULE_NOT_FOUND`: the module tracker rewrites only root-relative and drive-letter paths.

- Client-reported lease saturation enters worker pressure when the pressure sample is taken, weighted by the connections open at that moment, instead of being latched as a peak when the report arrives, so a client that reports saturation and disconnects before the sample no longer raises worker pressure. The close path deducts a connection's report before any later teardown step can throw.

- Under `authorizeDelivery`, a frame the transport drops while the socket's send buffer is empty (an oversized frame with `closeOnBackpressureLimit: false`) no longer stops later queued frames from draining, a deferred send dropped on overflow notifies its receipt, and a room whose wire id was announced for a binary codec and then reused by `publishGame` falls back to JSON when that announcement is dropped, on the production runtime and `createTestServer`.

- Under `vite dev`, the authentication endpoint applies its body pause and slow-reader checks only once 64 KiB of unread body is queued, as production does; a smaller unread remainder no longer fails the body.

- After a `vite dev` reload under Vite's environment runner (Vite 6, 7 and 8), the WebSocket handler re-imports only once `Date.now()` has passed the invalidation time, so Vite caches the transform and HTTP and WebSocket requests share one module evaluation, as legacy `ssrLoadModule` reloads already did.

- A clustered worker whose outbound relay ring overflows its spill ceiling exits through the clean worker exit with code 1 and is replaced; it used to call `process.exit(1)` inside a thread holding uWebSockets.js handles, which on Linux aborted the primary and every other worker. Worker shutdown and that exit close the worker's relay rings first, and a worker that receives a shutdown during boot attaches no ring.

- The smooth client's clock estimator keeps its upper bound in time buckets, like its lower bound, so one delayed sync sample no longer widens the clock uncertainty until that bound expires.

- The cluster primary's posture-export timer no longer keeps the process alive once everything else has stopped.

- The `data` passed to a `message` hook and the close hook's `message` are copies the hook owns, on the production runtime, `createTestServer` and `vite dev`. uWebSockets.js detaches the frame buffer when its callback returns, so an async hook that read either one after an `await` threw a `TypeError` and the connection closed with 1011. Binary ingress payloads given to a `registerIngress` decoder stay zero-copy views, valid only during the call.

- The production server answers a request whose target does not start with `/`, such as `OPTIONS * HTTP/1.1`, with 400 before static, prerendered or SSR handling, draining a declared or chunked body first within the 8 MiB drain limit, and `vite dev` refuses such a target before its middleware chain, the authentication path included.

- On the production runtime, `admin()`, `/__ws/auth` and the upgrade route no longer write a second `500` onto a response they had already started when a later step throws; a response aborted during a write no longer arms `onWritable` or a drain timer; a socket that closes while its `subscribe` or `subscribe-batch` hook is pending gets no `subscribed` answer, recovery or `resume` hook call after its `close` hook; and the relay fan-out skips a socket whose user data can no longer be read.

- The `vite dev` host policy compares DNS names ASCII-case-insensitively, so `Host: App.Example` matches `server.allowedHosts: ['app.example']`, never matches through Unicode case folding, and refuses a name with an empty label.

- Vite development handler reload now tracks in-flight SSR module-runner fetches across HMR updates, failed-import retries, and `server.hmr: false` reloads, rebuilding once after superseded fetches settle instead of comparing only entry namespace identity so a save racing a shared dependency's first transform never retains revision 1. On Vite 5, HTTP file-ID imports of a shared dependency use the same SSR evaluation as the WebSocket handler, including when HTTP starts at the update broadcast. On Vite 6 and later, it observes `evaluatedModules.invalidateModule` to reconcile HTTP and WebSocket imports during an SSR update. On SvelteKit 3 with `server.hmr: false`, the handler reimports after its own SSR graph processes the edit, including when an asynchronous `watchChange` hook delays the update. It follows `moduleGraph.onFileChange` on the SvelteKit 2 legacy path when `server.hmr: false` (coordinating with delayed async `watchChange` hooks), and tries the original key in `getModulesByFile` before resolving relative paths against `server.watch.cwd` so non-absolute virtual module lookups still succeed (`test/vite-watcher-startup.mjs`, `test/vite-runner-hmr.mjs`, `test/vite-kit-loading.test.js`).

### Security

- Return the original object from `upgradeResponse()` to set WebSocket handshake headers. Hand-built objects and copies carrying `__upgradeResponse` are now treated as application user data.

- Raw WebSocket `publish()` validates the topic before sending on production, Vite development, and `createTestServer`. It follows the same server-named topic rules as raw `subscribe()`.

- The CRDT authority checks that an item's live neighbors belong to the same container and that a live nested parent is a container. An inconsistent update is refused before it changes the document or goes to subscribers.

- Vite development checks WebSocket upgrade and authentication requests against Vite's configured Host policy when `allowedOrigins` is `'same-origin'` and `ORIGIN` is unset. Requests for valid hosts outside the policy receive HTTP 403, including over HTTPS. Add a custom hostname to `server.allowedHosts` or pin the canonical origin with `ORIGIN`. Requests to the adapter's WebSocket upgrade route that use a method other than GET receive HTTP 405 before the application upgrade hook runs.

- Hardened worker pressure signals and lease-window sizing against single-connection steering and fail-open sampling errors:
  - Client-reported `request-n` `queued` saturation now requires an active granted window, is deduplicated per connection per sample window, is deducted on socket close, and is averaged across live connections (`leaseWorkerSaturation`) so one lying peer on an N-connection worker contributes at most `1 / N` to `platform.pressure.value` while preserving 1:1 backpressure on a single-connection worker.
  - Lease-window sizing (`grantSizeFor`) now caps each connection's contribution to the worker-wide subscription mean at `LEASE_SUB_CONTRIBUTION_CAP` (100) in O(1) via `counters.excessSubscriptions` while narrowing the requesting connection against its own subscription count if higher, preventing one subscriber-heavy peer from collapsing healthy peers' windows.
  - Transient kernel (`psi`, `cpu.stat`, cgroup memory wall) and RSS read failures (for example `EMFILE` during descriptor exhaustion, or a zero/non-finite RSS read) now retain the last valid reading and mark `platform.pressure.stale = true` (and `postureExport` lines with `stale: true`) instead of clearing to `null`/zero and silently relaxing an elevated posture, while optional Prometheus kernel gauges continue emitting `NaN` until fresh reads resume.

- `createCrdtAuthority` in `src/plugins/crdt/replica.js` now enforces finite update and retained-document byte ceilings across every entry and exit path: `maxUpdateBytes` (default 256 KiB for client updates), `maxDocumentBytes` (default 1 MiB counting canonical encoded state plus unintegrated Yjs `pendingStructs` and `pendingDs` buffers), and `maxClusterUpdateBytes` (default `maxDocumentBytes` for `{ source: 'cluster' }` sync). The authority checks update length before copying and validates structure before Yjs decoding. It applies an edit directly when a conservative size bound fits and the merge leaves retained pending state untouched. Small delete-only cascades use a bounded traversal to estimate their growth. When it needs an exact byte count, it commits the staged `Y.Doc` only after verifying the post-merge size. Refused edits leave the live replica unchanged. Added typed `admitUpdate(topic, bytes, options?)` returning discriminated outcomes (`UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, `MALFORMED_UPDATE`, `UNLOADED`, `DESTROYED`, `DUPLICATE`), `documentBytes(topic)`, `CrdtAuthorityError` for rejected `persist.load` snapshots, `features.documentBudget: true`, and bounded `diff(topic, stateVector)` with state-vector validation and canonical full-state fallback when differential sync would expand past full state or `maxDocumentBytes`. Covered by `test/crdt-replica.test.js` and `test/smooth-drain-types.test.js`.

- Contained `process.memoryUsage()` failures (notably Linux `EMFILE` when libuv's `uv_resident_set_memory` opens `/proc/self/statm` under file-descriptor exhaustion) in the 1 Hz pressure sampler (`src/runtime/handler/pressure-metrics.js`) and process leak probes (`src/runtime/leak-probes.js`) so descriptor exhaustion can no longer crash a worker timer. On failure or a non-positive resident reading, the sampler falls back to in-process `v8.getHeapStatistics()` (zero file descriptors), preserves the greater of the last known resident memory and the committed V8 heap plus external memory floor so `memoryMB` never drops to zero and still tracks external-memory growth during storms, emits a per-phase monotonic rate-limited `pressure.sample-failed` (`ADAPTER-ERR-PRESSURE-SAMPLE`) warning, and resumes live readings automatically once descriptors recover. `createResourceGrowthAuditor` also isolates individual probe failures so sibling probes stay synchronized and leak detection continues (`test/pressure-sampler-emfile.test.js`, `test/pressure-emfile-linux-real.test.js`).

- Validate compact array and object counts before allocation. The binary value decoder bounds nested containers and shares its node allowance across values in a frame.

- With `TRUSTED_PROXIES` enabled, the HTTP proxy identified by a PROXY v2 source must be listed before the adapter accepts its address header. When `XFF_DEPTH` exceeds one, add each intervening proxy to the allowlist. SSR, authentication and upgrade rate limiting use the first unlisted intermediary or the address at the configured depth.

- `.github/workflows/release.yml` pasted the verify job's `sha256` and `filename` outputs into the publish job's PowerShell and bash scripts as `${{ }}` expression text. The verify job installs and runs third-party code, which can write any text as a step output, and the runner substitutes that text into a script before the shell parses it, so a crafted output would have run as a command under the publish job's `id-token: write` identity. Both publish steps now receive the outputs through `env:` and check them as data before use (a 64-character lowercase hex digest; an artifact name of `[a-z0-9._-]` ending in `.tgz`, checked case-sensitively in the verify job too). The publish command also named the tarball `release-artifacts/<name>`, which npm reads as a GitHub `owner/repo` shorthand by its shape alone, without checking for a file, so it would have cloned that repository, run its install scripts inside the publish job and published it rather than the verified bytes; it now names `./release-artifacts/<name>`. `scripts/check-release-workflow.js` pins both `env:` blocks exactly and refuses `${{ }}` in the `run:` or `shell:` of any step, or in a run default, of every workflow in the repository, so `leak-lane.yml` now reads its dispatch inputs, and `cross-repo-heads.yml` its runner values, from the environment as well. `test/release-workflow.test.js` runs both publish scripts with hostile outputs and checks that nothing in them executes, and parses the publish target with npm's own package-arg parser. The test workflow now runs on a pull request that changes any workflow, so the check sees every change to one; `test/ci-workflows.test.js` reads that trigger as parsed YAML, pins it to the path list alone, so no negated path, `paths-ignore` or branch or event-type filter can skip such a change, and checks that the suite job it starts runs the check with no condition and no `continue-on-error`.

- Concurrent uncredentialed GETs shared one SSR render on the strength of the request alone: without `Cookie` and `Authorization`, the leader's answer went to every waiter unless it set a cookie or varied on a request header, whatever its `Cache-Control` said. A route that authorizes on a header of its own (an API key, a scrape token), on the client address or on server state could hand one caller's answer, or its refusal, to another, and SvelteKit's own `private, no-store` answers were shared the same way. `responseMayBeShared` in `src/runtime/handler/ssr-dedup.js` now requires `Cache-Control` to carry `public` or `s-maxage` and none of `private`, `no-store` or `no-cache`, and refuses a 206, a `Set-Cookie`, a `Content-Encoding` the application chose and a `Vary` naming anything but `Accept-Encoding` and `Accept`. `requestMayShare` keeps requests with `Proxy-Authorization`, `Cache-Control: no-cache` or `no-store`, `Pragma: no-cache`, `Range`, a precondition, or SvelteKit's `x-sveltekit-pathname` / `x-sveltekit-search` / `x-sveltekit-error` out of sharing. `test/ssr-sharing-real.test.js` drives each case against the built runtime.

- A request waits for a render in flight only where sharing can pay off. A waiter joins only a render started for the same `Accept`, each key has at most one render per `Accept` that requests wait on (four at once), and a request leads a render others may wait for only when a render of its key for that `Accept` gave a complete public answer within the last 30 s. `PublicKeys` in `src/runtime/handler/ssr-dedup.js` remembers at most 1024 keys of up to 2048 characters with four `Accept` values of up to 512 each, and drops the key or value used least recently, so browsers that send different `Accept` headers for one page each keep sharing and a stream of new keys or values does not push out the ones requests lead on. A page that is not public, or that streams, runs past the cap or fails, holds no request back, and a non-public answer keeps others from sharing only until the next public one. When a leader's client goes away its waiters are let go at once and one of them leads the others; they used to wait out its render and then each render again. Every uncredentialed GET is read through the leader's buffered write, whether it may share or not, so framing and compression never depend on sharing; at most 500 requests render as leaders or read into the buffer at once, as before. `test/ssr-sharing-real.test.js` covers the waiting rules; the shared cases of `test/ssr-body-chunks-real.test.js` whose answers complete, `test/ssr-declared-length-real.test.js` and `test/ssr-streaming-backpressure.test.js` prime a public target so their requests lead a shared render.

- Server-named subscription paths (`ws.subscribe` across the production runtime, `vite dev`, `createTestServer`, and `svelte-adapter-uws/sim`, a connection's `LogicalSubscriptionSet`, and `trackedSubscribe`) now validate topic names through `isValidSubscriptionTopic` before changing native or logical membership. Refused names - empty strings, non-strings, control bytes including NUL, double-quotes, backslashes, unpaired surrogates, or non-prefixed names longer than 256 UTF-16 code units - throw a `TypeError` on `ws.subscribe` and `LogicalSubscriptionSet.prototype.add` (closing the connection with 1011 if uncaught in an `open` hook) and return `false` from `trackedSubscribe` without charging subscription accounting or entering internal transport cohorts. Names carrying a registered derived or plugin-owned prefix (`__presence:`, `__cursor:`, `__group:`, or any prefix registered via `registerPluginOwnedPrefix`) validate the prefix itself and apply the 256-code-unit cap to the non-empty base topic after the prefix, keeping 256-unit rooms working in presence and cursor plugins. `guardSocketSubscribe` now wraps both prototype-defined and own-method `subscribe` implementations while preserving raw transport enrollment for private cohort joins, and `test/plugin-topic-validation.test.js` and `test/sim.test.js` pin these rules.

- `copyUpgradeUserData` now drops top-level `__proto__` and native uWebSockets.js `WebSocket` method names before reading values so client-influenced upgrade user data cannot alter the socket prototype or shadow native transport methods, and early open setup runs inside containment (closing only the affected connection with code 1011).

- `parseCookies` trims ASCII spaces and horizontal tabs from cookie names and preserves other characters in the header value it receives. The native runtime passes the header through uWebSockets.js header normalization before the JavaScript cookie parser runs.

- With `TRUSTED_PROXIES` configured, `X-Forwarded-For` chains shorter than `XFF_DEPTH` are now walked from right to left to return the first unlisted hop instead of falling back immediately to the proxy transport address; fallback to the effective transport address applies only when every entry present in a short chain is listed (or when no allowlist is configured).

- With `TRUSTED_PROXIES` configured, `HOST_HEADER`, `PROTOCOL_HEADER` and `PORT_HEADER` are read only when the socket peer is listed and, when a PROXY protocol preamble replaced the transport address, the source it names is listed too; otherwise the request's origin comes from `Host` and the listener's own TLS state. The rule covers SSR `event.url` and the CSRF origin check, the shared-render key, `/__ws/auth` (its `request.url` and origin check), the upgrade origin check, `admin()` and canonical-host redirects. Without `TRUSTED_PROXIES` the headers are read as before; `vite dev` and `createTestServer` read none of them.

- The `/__ws/auth` CSRF check refuses `Sec-Fetch-Site: cross-site` in every configuration. A request that carries `Origin` is decided by `allowedOrigins` alone, so `x-requested-with` no longer admits a foreign `Origin`. Without `Origin`, `allowedOrigins: '*'` or `Sec-Fetch-Site: same-origin` admits the request, any other `Sec-Fetch-Site` value refuses it, and `x-requested-with: XMLHttpRequest` admits it only when `Sec-Fetch-Site` is absent. Under `same-origin` the upgrade and auth checks accept only an exact serialized http(s) `Origin` and compare host and scheme case-insensitively, so a trailing slash, a default port, userinfo, a path or a non-http scheme is refused. `allowedOrigins` arrays are canonicalized at startup in production and `vite dev` (lowercase scheme and host, default port and one trailing slash removed, IDN and IPv4 shorthand as a browser serializes them); an entry with a path, query, fragment, userinfo, backslash, whitespace or control character is kept verbatim and matches only that exact string.

- The SSRF classifier in `svelte-adapter-uws/safe-url` refuses `*.localhost` and `localhost.localdomain`, the metadata names `metadata.goog`, `instance-data` and `instance-data.ec2.internal`, the RFC 5737 documentation ranges, `2001:db8::/32` and `100::/64`, empty or dot-only hosts such as `http://./`, and URLs with embedded userinfo or an empty `@` (`userinfo`). An unknown, `null` or array `mode` fails closed with `invalid-mode` instead of being treated as `strict`, and a resolver that returns no address, or an entry that is not an IP, gives `unresolved-host`.

- The static index follows a symbolic link or junction in the client or prerendered output only when its real target lies inside that same output directory and is not an excluded dot path; other links, including a `.br` or `.gz` variant that links outside, are skipped at startup and answer 404. Each real directory is indexed once, under its real path, which also bounds link cycles, and a directory alias such as `latest -> v3` serves only under `v3`.

- Binary decoders refuse a non-canonical or overlong varint and any varint above 2^53-1. The cursor codec caps bulk and catalog entry counts, the presence decoder checks a roster count against the remaining bytes, and the smooth decoder bounds update-batch counts by the frame length. A connection may have at most 256 `resume` hooks in flight; a further `resume` frame closes it with 1013 `Too many concurrent resumes`. A `subscribe-batch` stops sending answers once the connection's control channel is gone.

- Upgrade and auth rate-limit keys fold every spelling of one client into one bucket: IPv4-mapped IPv6 in dotted, hex or fully expanded form and IPv4 with a port become the dotted quad, and a bracketed IPv6 address loses its port before the /64 fold, so rotating ports or spellings no longer yields fresh buckets. The private-address check behind the proxy warning classifies the expanded forms uWS reports the same way.

- **Accepted native bytes reach fresh installs.** The package bundles the accepted JavaScript wrappers and prebuilt native binaries, checks the exact publication archive against their digests, and loads only a verified payload. `package.json` declares the accepted version, `20.69.0`, in `optionalDependencies`; the bundled copy satisfies that edge, so `npm ls --all` and `npm ls uWebSockets.js` pass after a healthy install with npm, and the lockfile resolves the version to the accepted archive, whose resolved URL and integrity `check-uws-binaries` holds to `scripts/uws-accepted.json`. The package-local bundle is used whenever it exists, and a bundle that fails the per-file check refuses the load without a fallback. An install without the bundle loads the `uWebSockets.js` that Node module lookup reaches from the adapter after the same check, refuses a copy that fails it with that copy's path, and tells a linked source checkout without its dependencies to run `npm ci` there. Generated servers retain this boundary when the consumer installs another addon or disables lifecycle scripts. The declared version is not on the npm registry: npm and bun keep the bundle, pnpm 12 asks for `pnpm approve-builds` before the install check runs, and yarn needs the archive named in `resolutions`. The native-load error and `svelte-adapter-uws-preflight` name the step for each case.

## [0.6.0-next.97] - 2026-11-06

<!-- consumer-release-summary:start -->
### Consumer summary

- **Added: native HTTP route body budgets.** Applications can declare method and pathname limits that the native transport enforces before request bytes accumulate, including chunked uploads, so a large video endpoint can coexist with smaller avatar and image endpoints without granting every request the global upload allowance.
  - **Affects:** Applications with endpoints that accept different upload sizes.
  - **Action:** Configure bodyLimits with decoded absolute paths, methods and byte ceilings.
  - **Requires:** Native production adapter runtime; Vite retains its own HTTP transport.
  - **Compatibility:** Opt-in rules only lower BODY_SIZE_LIMIT, match the requested path before reroute and count multipart framing; a refused body gets its 413 once the rest is discarded, and closes its connection when it runs more than 8 MiB past the budget.
  - **Detail:** [Added engineering detail](#added-1).

- **Added: recipient authorization at delivery time.** An optional per-worker policy checks every outgoing application frame for each recipient, delivering synchronous approvals immediately and holding frames behind pending decisions in order, so an application can revoke active connections from current session or membership state, while refused connections reconnect through the admission hooks.
  - **Affects:** Applications that must revoke access after a subscription was admitted.
  - **Action:** Install platform.authorizeDelivery once during worker initialization; answer synchronously from state the worker holds where possible.
  - **Requires:** Application-owned authoritative policy; higher-level frameworks must forward their logical topic context.
  - **Compatibility:** Opt-in; with a policy, publish walks local connections instead of native fan-out; refusals close with 1013 and failures with 1011.
  - **Detail:** [Added engineering detail](#added-1).

- **Added: client liveness and page lifecycle recovery.** The bundled client detects a socket whose network path died without a close within about 45 seconds, through a small probe every server surface answers, and closes cleanly for the back/forward cache, reconnecting with resume when the page is restored or wakes from throttled timers.
  - **Affects:** Browser clients on mobile networks or behind NATs and proxies that drop idle paths, and pages restored from the back/forward cache.
  - **Action:** Rename any application message that is exactly {"type":"liveness"}, and expect presence and connection counts to drop while a page sits in the back/forward cache.
  - **Requires:** A server from this release for the probe; an older server is never probed and the previous silence detection still applies.
  - **Compatibility:** A `{"type":"liveness"}` frame from a client that advertised `liveness:1` is answered by the framework instead of reaching the message hook; other clients pass it through unchanged.
  - **Detail:** [Added engineering detail](#added-1).

- **Added: coalesced topics reach subscribers on every worker.** platform.relayCoalesced carries one latest-value message from the publishing worker to the other workers of a clustered process, which re-coalesce it onto their own subscribers, so a coalesced topic reaches every subscriber exactly once instead of only those on the publishing worker.
  - **Affects:** Multi-worker applications and frameworks that fan out latest-value data with sendCoalesced.
  - **Action:** After the local sendCoalesced loop, call platform.relayCoalesced with the same topic, event, value and coalesce key.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive; single-process, vite dev and createTestServer return false and send nothing, so their output is unchanged.
  - **Detail:** [Added engineering detail](#added-1).

- **Changed: native TLS defaults require forward-secret AEAD ciphers.** Native HTTPS and WSS listeners now restrict TLS 1.2 to ephemeral key exchange with authenticated encryption, including clustered acceptors and renewed SNI certificates, so clients offering only CBC or static RSA suites no longer negotiate a connection with the default deployment policy.
  - **Affects:** Native TLS deployments and older clients with limited cipher support.
  - **Action:** Keep the default aead policy or explicitly set SSL_CIPHER_POLICY=compatibility for the former native defaults.
  - **Requires:** No new dependency; the pinned native addon provides the cipher configuration.
  - **Compatibility:** Deliberate TLS 1.2 compatibility change; TLS 1.3 suites remain unchanged, and an empty or unknown policy stops startup.
  - **Detail:** [Changed engineering detail](#changed-1).

- **Changed: a declared Content-Length frames the SSR response body.** A response that declares its length is sent with that length on every lane, so downloads show their size and progress, and a body that does not match the length it declares ends as a truncated answer instead of being re-framed.
  - **Affects:** Endpoints that forward fetch() bodies with the upstream headers copied, and any Response whose content-length is not its body's byte count.
  - **Action:** Delete content-length (and content-encoding) from headers copied off a decoded fetch() response, as docs/proxy-responses.md shows, or set it to the body's length; watch for ADAPTER-ERR-SSR-LENGTH.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A body that declares none is answered as before; a streamed body that matches its declared length now goes out with that Content-Length instead of chunked, with the same bytes; a mismatched one used to reach the client whole under its actual length and now closes the connection short of the declared length, reported once per route.
  - **Detail:** [Changed engineering detail](#changed-1).

- **Changed: mounted paths must be spelled as clients send them.** The adapter refuses, when the config is read, a probe, WebSocket, auth, admin or waiting-room path no client can request as written, and mounts that would answer the same request.
  - **Affects:** Configurations whose mounted paths contain non-ASCII or other characters clients encode, lowercase or needless escapes, dot segments, a segment starting with `:` or `*`, escapes in `adminPath`, or a mount at or under `adminPath`.
  - **Action:** Use the spelling the build error names, for example `/pr%C3%BCfung` for `/prüfung`; for `adminPath` and the dev dashboard path, which take no escapes, spell the path in the plain ASCII the error lists. Move a mount out from under `adminPath`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Deliberate build-time refusal of configurations that built before. Most refused mounts were unreachable or shadowed; an escaped `adminPath` or a needless escape such as `/a%41b` answered its exact spelling before and is refused now, while `healthCheckPath: null` or `''` still disables the probe.
  - **Detail:** [Changed engineering detail](#changed-1).

- **Fixed: request streams cooperate with native input backpressure.** A request body the application reads slowly pauses native input for up to ten seconds at a time until the response starts, and final responses wait for incomplete bodies or close their connections.
  - **Affects:** Endpoints that read request bodies slowly, answer before reading them, or receive bodies over budget.
  - **Action:** None; continue consuming or cancelling request bodies through the standard Request API.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A peer that closes or resets during a pause aborts request.signal when that pause ends, within ten seconds, and a silent one at the receive timeout after it; a paused request still holds what the current read pass delivered beyond its 64 KiB queue.
  - **Detail:** [Fixed engineering detail](#fixed-2).

- **Fixed: a refused publish value no longer skips a sequence number.** A publish, wire publish, wire batch or game-lane publish whose value has no JSON form now throws before it takes a seq or raises the recovery watermark, so the next good publish carries the following number and a republished authoritative seq is no longer discarded on gap-fill.
  - **Affects:** Applications that can pass a BigInt, a cycle, a function, a symbol or a throwing toJSON to a publish call.
  - **Action:** None; a refused value still throws TypeError from the call, now without moving sequence state.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Only refused calls change; every delivered frame keeps its seq, and a batch with one refused value delivers and stamps none of its entries.
  - **Detail:** [Fixed engineering detail](#fixed-2).

- **Fixed: browser bundles keep only the client code they use.** An application reading only the connection status now ships 6.1 KB of client after brotli instead of 12.5 KB, one using `connect` or topic stores, as svelte-realtime does, 9.8 KB instead of 12.6 KB, and the whole client 11.3 KB instead of 14 KB.
  - **Affects:** Browser bundles that import svelte-adapter-uws/client, directly or through svelte-realtime and the plugin clients.
  - **Action:** None; rebuild the application.
  - **Requires:** A bundler that tree-shakes ES modules, as Vite, Rollup, esbuild and webpack do in production builds.
  - **Compatibility:** Exports, the wire and connection behaviour are unchanged; package.json now declares sideEffects, leaving only the browser client modules out of the list.
  - **Detail:** [Fixed engineering detail](#fixed-2).

- **Security: installs without deepmerge.** Installing the adapter no longer pulls in deepmerge, whose prototype-poisoning advisory has no patched release, because the production build now resolves bundled modules with its own resolver while export maps, entry fields, sideEffects declarations and the bundled server output stay exactly as they were.
  - **Affects:** Applications that audit the dependencies the adapter installs.
  - **Action:** None; reinstall to drop @rollup/plugin-node-resolve and the adapter's route to deepmerge from the lockfile.
  - **Requires:** No newly installed package; @rollup/pluginutils, already installed with the Rollup plugins, becomes a direct dependency in its place.
  - **Compatibility:** Resolution and bundled output are unchanged; a SvelteKit application still installs deepmerge through @sveltejs/vite-plugin-svelte.
  - **Detail:** [Security engineering detail](#security-1).
<!-- consumer-release-summary:end -->

### Added

- The reserved __realtime.gap event tells subscribers of an application topic that an external change source may have missed deliveries. It carries a source identifier and optional reason, leaves application sequences untouched, and lets capable consumers invalidate resume offsets and reload authoritative state with the existing jitter window. PROTOCOL.md and protocol.schema.json define its payload, trust boundary and recovery semantics.

- platform.processId is a random UUID string shared by every worker of a clustered process, worker respawns included, and different in every other process and after a restart; the primary mints it and hands it to each worker. Single-process production mints one per process, each createTestServer has its own, the cluster simulator gives every worker of its simulated process one id derived from the seed (respawns included, without drawing from the seeded uuid stream framework code uses), and the dev server has one. It is not a secret, so an external fan-out can stamp messages with it and drop the ones its own process published, leaving sibling workers to the built-in relay. PLATFORM_MEMBERS lists the new member.

- platform.relayCoalesced(topic, event, data, coalesceKey?) hands one latest-value message to every other worker of the process over the cluster relay, in order with that worker's other single-publish relays on both the ring and postMessage lanes. Each receiving worker re-coalesces it with sendCoalesced onto its own subscribers of the topic under the key `topic + '\0' + (coalesceKey ?? '')`. Nothing is delivered on the calling worker; the value is unsequenced, serialized once by the call on a clustered runtime (a value with no JSON form throws TypeError), and the relay frame ceiling measures it together with its topic, event and key; a refusal is reported as cluster-relay.frame-refused with lane coalesced, a value on relay_frame_refused_total. Single-process, vite dev and createTestServer return false and send nothing; createTestServer relays it under the cluster simulator's relay hook. PLATFORM_MEMBERS lists the new member.
- `platform.pressure.publishRateFor(topic)` returns one topic's `{ messagesPerSec, bytesPerSec, deliveriesPerSec, exact }` from the last completed sample window, counting the publishes this worker originated and admitted: exact for the window's 4096 busiest topics, exact zero for an absent topic when none was left out, otherwise the per-dimension maximum over the left-out topics with `exact: false`. `null` before the first sample and on the test server and Vite dev.
- `publishWireBatch` takes an `onCommit(entry)` option that reports each committed entry (`index`, the delivered `data` reference and the entry's resolved `seq`) in entry order, so a wrapper relaying a batch to other instances keeps the source call's validation, admission, return value and exceptions. Only delivered entries are reported, a refused batch reports nothing, and a throwing hook never masks a delivery exception (both arrive as an AggregateError).
- The cursor plugin adds `attach(ws, topic, platform)` and `detach(ws, topic, platform)` for room membership from trusted server code, with exported `SubscribeDeniedError` and `WsClosedError`, and `hooks.subscribe` for a wire subscribe to `__cursor:<topic>` where system topics are wire-subscribable. Authorization runs before the tap is subscribed, and the hook resolves to the observer decision without disarming `authorizeWireSubscribe`. A detach or unsubscribe landing while an attach waits on authorization cancels it, and both error classes are branded with registered symbols so `instanceof` holds across module copies.
- `svelte-adapter-uws/subscriptions` exports `registerPluginOwnedPrefix(prefix)` and `markSideEffectHooks(hooks, names)`, so a plugin package can claim its `__name:` namespace for its own subscribe hook and export hooks that never admit what the gate decides without disarming `authorizeWireSubscribe`. Both write process-wide registered slots and reach the runtime from a duplicated module copy.
- `svelte-adapter-uws/platform-contract` exports `PLATFORM_CONTRACT` and `TEST_PLATFORM_CONTRACT`, positive capability declarations giving each member's runtime kind and worker or connection scope, plus `definePlatformContract` for alternate adapters and `assertPlatformContract(platform, contract, { context })`, which reports every missing or wrong-kind member of an incomplete platform in one error while capabilities an alternate adapter does not declare stay absent. Errors carry the stable codes `INVALID_PLATFORM_CONTRACT` and `PLATFORM_ACTIVATION_FAILED` (the latter with a `failures` list), and the `svelte-adapter-uws` adapter-name namespace is reserved for the canonical contracts.
- The simulator exports shared leak-lane thresholds and verdict functions so external lanes use the same growth, retention and self-check rules as the adapter.
- Observability metric profiles declare supported measurement sources and direct-send versus all-delivery drop coverage. Unsupported families remain absent; the native snapshot retains its full completeness requirements.
- Native bodyLimits rules cap declared and chunked request bytes before buffering; a refusal waits for the rest of the body, read and discarded, closes the connection when the body runs more than 8 MiB past the budget, and cuts a response already under way. The request target is always read as a path, so a leading `//` or `/\` never names an authority; canonicalization and segment-boundary prefix matching keep endpoint budgets consistent, rules match before SvelteKit reroute and cannot name GET or HEAD, and a rule path containing `*/` survives the build substitution.
- Opt-in platform.authorizeDelivery checks every adapter-built frame carrying application data per recipient, including batches, replay (under the replayed topic, kind replay), resume flushes, relayed frames, requests (kind request) and binary wire frames; payload-free gap and truncation markers ride the control lane. Synchronous decisions deliver inline. A pending decision (any thenable) holds that frame and every later frame, control frames included, in a per-socket FIFO with one decision timer per socket; an application frame meeting unflushed transport bytes is held until drain, while a control frame waits only behind held frames. With a policy, publish walks every local connection (O(connections) per publish) and sends to each subscriber corked, one parse per adapter call, and still answers true when the topic had a subscriber.
- Delivery authorization's maxPendingBytes, default websocket.maxBackpressure, bounds held frames charged at twice their size for application text and once for control and binary frames, plus 128 bytes each; bufferedAmount and the pressure sample report the payload bytes held, in the production runtime drops past the bound count as droppedFrames, and closeOnBackpressureLimit closes the connection once the adapter call in progress finished.
- A delivery authorization refusal closes with retry-class 1013 and a throw, non-boolean answer, timeoutMs overrun or undescribable frame with 1011, each reported once as a delivery-authorization diagnostic with its reason; a request held and then refused rejects as never sent. Adapter-initiated closes and shutdown wait for held frames up to timeoutMs, and createTestServer close() closes what still waits once its budget is spent. Operations a policy issues through the adapter while a policy call is running run after the whole platform call being decided, in the order issued, on all three surfaces, a refused connection closes once that call finished, sendCoalesced keeps only the newest value while a policy call is running, and a closed connection answers as the closed socket. Binary frames are held by reference.
- parseDiagnostic attributes the ws adapter's legacy `[svelte-adapter-ws]`, `[adapter-ws]` and `[svelte-adapter-ws/<component>]` prefixes, and the package ships its legacy prefix table as `docs/legacy-diagnostic-prefixes.v1.json` for other packages to compare against.
- The bundled client advertises `liveness:1`. The production runtime, the Vite dev server and createTestServer confirm it with one `{"type":"liveness"}` frame after `hello` and answer each probe from that connection in kind, outside message admission (PROTOCOL.md 3.12). Only the exact 19-byte frame is a probe; any other liveness-typed frame, and every frame from a connection that never advertised the token, reaches the message hook. The client probes a socket that has received nothing for 30 to 35 seconds (drawn per connection) and drops it without waiting for a closing handshake when no frame of any kind arrives within 15 seconds of the probe. A probe whose budget timer ran late is sent again instead of condemning the socket; one queued behind outbound data gets more time while it drains and at most three more budgets while it does not.
- The client closes its socket with code 1000 on `pagehide` and reconnects on `pageshow`, or on the page turning visible first, with its resume offsets, so a page can enter the back/forward cache and nothing dials while it sits there.
- `WS_DEBUG=1` writes one debug line per WebSocket upgrade outcome: `runtime.websocket-upgrade.admitted` with the session id and whether admission pacing deferred it, `runtime.websocket-upgrade.refused` with the HTTP status and the refusing gate (hook refusal, hook error, upgrade timeout, origin, rate limit, capacity, handshake), and `runtime.websocket-upgrade.aborted` when the client leaves while the upgrade waits. Each line carries the request id and an address class only, never headers, cookies or user data; `addressSource` says whether the class is the transport peer's (refusals decided before the headers are read, including handshakes uWS hands to the GET route) or the resolved client address's. Without `WS_DEBUG` nothing is written.
- Each release declares its exact installable ecosystem tuple in `package.json` under `installTuple` (the `svelte-realtime` and `svelte-adapter-uws-extensions` versions, and the Node, SvelteKit and Svelte ranges the tuple accepts), readable from registry metadata and from the new `svelte-adapter-uws/package.json` export. Releases that predate the field are covered by qualified records with committed install reports. Tools resolve the tuple for `latest` or `next` from the version that dist-tag names, skipping any whose siblings are not yet published, that is deprecated or names a deprecated sibling, whose tuple is malformed, or whose peer graph does not close under npm's semantics; a tagged version without a tuple fails loudly. Each release's own tuple is qualified from the registry (by `scripts/qualify-install-tuple.js`, or the hand-started `qualify-install-tuple` workflow) before its channel tag moves, and the committed reports are gated. The README install commands pin those exact versions.
- The compatibility manifest gains a sveltekit column with the exact SvelteKit versions the release gate builds against, and the README train table names the exact sibling versions a row records instead of their series.
- The compatibility manifest gains realtime_adapter_floor and extensions_adapter_floor columns: the lowest exact svelte-adapter-uws release the paired svelte-realtime and svelte-adapter-uws-extensions releases accept as their peer, required on every tagged row inside its adapter series, checked against a workspace sibling at the recorded version and, with --registry, against the registry.
- The replay plugin names the generation of each topic's sequence: `replay.currentEpoch(topic)` (and the synchronous `replay.cachedEpoch(topic)`) is an opaque integer that changes whenever the topic's sequence restarts, on eviction past `maxTopics`, `clear()`, `clearTopic()` or a process restart. `since(topic, seq, epoch)` returns `null` for a cursor from another generation, `replay(ws, topic, since, platform, reqId, epoch)` answers it with a truncated end marker and no messages, and `onReplay(topic, { since, epoch })` sends the epoch with every request. Callers that pass no epoch behave as before. A restart also mints the topic a fresh `platform.topicEpoch(topic)`, so a resume hook comparing `lastSeenEpochs` cold-rehydrates it instead of gap-filling from the new sequence. A topic whose minted epoch is dropped from the bounded per-worker table no longer falls back to the process generation its earlier subscribe acks carried; it answers a derived generation that never repeats an earlier one, so many restarts or relay losses cannot let a pre-mint offset match again. The trade is deliberate and fails safe: past the 4096 minted epochs a worker holds exactly, each further restart sends about 1/65536 of all other topics' next resume to a cold rehydrate (about 1.5% after 1000 such restarts), never to a foreign history; size the replay buffer's `maxTopics` above the working set to stay clear of it.
- `replay.read(topic, sinceSeq, epoch)` answers `{ events, seq, epoch, complete }` from one read of the buffer, so a caller that gap-fills its own protocol can tell a complete recovery from an empty or partial one. `complete` is true only for a cursor in the topic's current generation whose next message the buffer still holds; a stale epoch, a malformed cursor or one past the counter answer no events and `complete: false`, a missing epoch answers the buffered run with `complete: false`, and a buffer that dropped the next message answers what is left with `complete: false`.
- The client's `close({ leave: true })` closes with code 4410, and the close hook context carries `leave`, true for that code, in production, `createTestServer` and Vite dev, so a server can tell a user who left from a dropped connection or a page entering the back/forward cache (1000). PROTOCOL.md section 3.7 defines the code and appendix C.7 registers it.
- The presence plugin's `grace` option (default 0) holds a member whose last connection dropped for that many milliseconds before its leave goes out; a connection that joins under the same presence key inside the window takes it back with no leave or join diff. Only closes a drop, a navigation or a restart produces (1000, 1001, 1005, 1006, 1011, 1012, 1014) are held; 4410, refusal and revocation codes, any other code, an explicit `leave()` and an unsubscribe leave at once, and held members count against `maxConnections`.
- A server revokes a connection by closing it with 4403 and a close reason of exactly one token: `session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy` (PROTOCOL.md section 3.7, appendix C.7, `x-close-reasons` in protocol.schema.json). The bundled client reports it on the new `revoked` store (top level and per connection) as `{ code: 4403, reason }`, a token it does not know included, logs `client.connection.revoked` under `debug`, reports the failure as TERMINAL and does not reconnect. A 4403 with any other reason stays a plain refusal. No free text travels with a revocation; serve any detail over HTTP after the close. Outside production the server warns once per process when a 4403 close carries any other reason, without printing it.

### Changed

- Streamed-response documentation gives HEAD and disconnect cancellation their own section with an SSE timer cleanup example.

- Topic and event names containing an unpaired surrogate are refused like quotes and backslashes, by platform calls (`Error`) and by plugin name validation (`TypeError`), so every text frame the adapter writes is valid UTF-8 and the topics the adapter's surface can name are the same on every runtime. `platform.grantPublish` returns `false` and binds nothing for a topic `platform.subscribe` would refuse as `INVALID_TOPIC`. The raw socket a hook receives keeps the runtime's own methods, unchecked. Vite dev's raw socket now sends the frame type `isBinary` names, any truthy value being binary, as the native socket does; a Buffer sent with the default `isBinary` arrives as text in dev, as in production.

- An SSR response that declares its `Content-Length` is framed by it on every lane, so a streamed download shows its size and progress instead of going out chunked. Each chunk goes out with `tryEnd` and is resumed from the write offset as the socket drains; a wait ends after 30 seconds without progress, so a slow reader that keeps reading is not cut. The last declared byte waits until the body has ended: a body that ends short of its length, or runs past it, closes the connection before the length completes, whether it streamed, arrived as one ready chunk or was buffered for sharing, and the client never receives more than the declared length less one byte. The mismatch is reported as `ADAPTER-ERR-SSR-LENGTH` (`runtime.ssr.length-mismatch`), with the request id and the two lengths, once per SvelteKit route id (the request path when no route pattern matches); after 1024 distinct routes the reported set starts over, so the report never goes quiet for good. A `Transfer-Encoding` on the response overrides its length and streams chunked, and a body the adapter compresses is framed by its coded length. Enqueued chunks are read as the socket drains, so a producer must not reuse a buffer it enqueued; a detached one fails the response.
- A rejection that escapes the SSR, `authenticate` or admin request chain no longer surfaces as an unhandled rejection that can end the process. The connection closes if the response is still open, the request is released, and the escape is recorded as an invariant violation (`ssr.request-escaped`, `authenticate.request-escaped` or `admin.request-escaped` in `platform.assertions`); under a test runner it throws. Every known failure is answered inside the chain, so the counter stays at zero unless the adapter has a defect. The chain tail costs less per request than the `finally()` it replaces.
- The SSR writer no longer arms and clears a check-phase timer for a ready string or bytes `Response` body. Its next read settles one microtask after the first check, so the writer waits that microtask before treating the read as pending; a body that is still pending gets the same check-phase bound as before.
- sendCoalesced on an idle socket, where the queue holds only the value just set, sends it without a Map iterator walk, reuses the connection data the call already read instead of reading it twice more, and so costs about 5 to 7 percent less per call on the production platform. Replacement, growth, reentrancy and yield behaviour are unchanged: anything a serializer leaves in the queue is handed to the general drain with the same remaining budget. createTestServer takes the same path.

- Documented forwarding decoded fetch responses without stale compression headers, while preserving application-compressed response bodies.
- OS pressure follows the service cgroup and quota-bearing ancestors, with bounded membership refresh and fresh baselines after migration or counter replacement.

- Documented EOF requirements for finite SSR response bodies.
- Adapter options and plugin references ship as packaged guides, with existing README routes retained. Each README section has its own size budget and explicit growth records.
- Documented the normalized-value identity-header exception for Fetch-only transports, with real Bun probes showing why valid credential commas cannot reveal repeated lines.
- SSL_CIPHER_POLICY defaults to aead across initial TLS, cluster acceptors and SNI reloads; compatibility explicitly restores native cipher defaults. An empty or unknown value stops startup: a single-process server and a cluster primary both refuse it with ADAPTER-ERR-TLS-CIPHER-POLICY, the primary before its init hook runs and again after it.
- The development and test lockfiles are updated past their published advisories. A few remain because the line each one pins has no patched release: `deepmerge` (GHSA-gcqx-w48m-w2h4) in every lockfile, reached through `@sveltejs/vite-plugin-svelte`; the SvelteKit 2 advisories fixed only in SvelteKit 3, in the trees that test against SvelteKit 2; and Svelte 4, Vite 5 and the esbuild Vite 5 requires, in the Svelte 4 compatibility fixture. The SvelteKit 3 fixture now builds with Vite 8.3.5, and the Svelte 4 fixture type-checks with svelte-check 4.7.7.
- When a page becomes visible, is unfrozen (`resume`) or reports online with its socket still open, the client re-arms its timers against their real deadlines: an overdue reconnect runs at once, and a socket quiet for more than five seconds is probed immediately. A socket dropped for a suspend gap or for server silence goes straight to the reconnect backoff instead of first waiting for a closing handshake a dead peer never answers.
- A request to a closed WebSocket reports that its frame was never sent on development, test, and production servers, even when the socket still exposes its user data. A send failure on an open transport keeps its distinct error detail.
- Metric coverage distinguishes the client revocation store and the cursor and presence maps from metric instruments.
- Install qualification recognizes prefix-only Node builtins on Node 22, including `node:test` and `node:sqlite`.
- The local smooth predictor can judge a correction from its newest measured motion without maintaining the peak of its 32-interval window. When the full peak is needed, a monotonic queue catches up on at most one window. Commands only record their intervals, and which corrections snap is unchanged.
- Mounted paths (`healthCheckPath`, `readinessCheckPath`, `websocket.path`, `authPath`, `adminPath`, `waitingRoom.path`, `waitingRoom.admitCheckPath`, the dev dashboard path and the matching `createTestServer` options) are refused when the config is read unless spelled the way a client sends them, since uWS matches a mount on the target as sent: the WHATWG URL spelling with uppercase escapes, by the current URL Standard on every supported Node (`^` is `%5E` although the URL parser in Node 22 leaves it raw), and no segment starting with `:` or `*`, which the router reads as a parameter or wildcard. The error names the spelling to use, such as `/pr%C3%BCfung` for `/prüfung`; a literal `%` is written `%25`, and a tab, line feed or carriage return, which the URL parser removes, is refused outright. The admin prefix and the dashboard path take no escapes, and their error lists the plain ASCII they may use. Two exact mounts with one spelling, and an exact mount at or under the admin prefix or the dev dashboard, are refused too. The catch-all now also refuses other spellings of an escaped mount (a lowercase escape, the raw character, a data request), as it does for plain ones, judged by the decoded path: a target that only decodes to the escaped spelling, such as `%2520` next to a `%20` mount, still reaches the app. The `websocket` path checks now run when the adapter is created instead of after bundling.
- `scripts/qualify-install-tuple.js` refuses to start while a `node_modules` directory sits in its work directory or any ancestor, along the path as given or its real path, since an import probe would resolve an undeclared package from it; it also refuses while a global CommonJS folder exists, which a `require()` in the native-load probe or a CommonJS package of the graph would consult. npm and the probes run without `NODE_OPTIONS` and `NODE_PATH`, so no inherited preload, loader or search path takes part.
- The leak lane opens its measurement window when the trailing eight settle rounds show no trend: their least-squares rise is within max(2 MiB, 1% of their mean), and either their r-squared is below 0.5 or that rise is within 256 KiB, the fit and slope floor the window verdict uses. Eight consecutive small steps are no longer required, so a stationary process whose collections return more than the band every few rounds settles, and a climb made of small steps does not. A process still steadily releasing memory beyond that floor at the 30-round cap (a falling fit with r-squared of at least 0.5) opens the window anyway, recorded and logged as settled-by-release, and the growth verdict judges it; a leak smaller than a release lasting the whole window is masked for that run, and a longer run sees it once the release ends. A climb at the cap still fails HEALTH.
- `platform.monotonic()` is documented as what it returns: milliseconds anchored to the Unix epoch at the moment the runtime loaded in the worker plus monotonic time since, so it is epoch-scale like `now()`. The value is unchanged; adapters that declare the member return the same scale.
- The presence, cursor, replay, rate limit and groups plugins read their options as the adapter reads its own config. `null` takes the default for every option, so rate limit `blockDuration`, `keyBy`, `tenant` and `budget`, replay `size` and `maxTopics`, and cursor `position` no longer throw on it. An unrecognized key logs one warning per distinct key set naming the closest documented key, including keys inside cursor `viewport` and `backpressure`.
- Plugin option values that used to be accepted and silently misread now throw a plain `Error` at creation: presence `binary`, cursor `binary`, `dictionary`, `viewport.enabled` and `backpressure.enabled` that are not booleans (`'false'` left binary on); presence `transient` and `clientUpdateFields` that are not arrays of strings (non-string entries were dropped); a presence `select` that is not a function (it failed at the first join); presence `heartbeat` and `topicThrottle` and cursor `throttle` and `topicThrottle` above 2147483647 ms (Node fired them every millisecond); and a group `meta` that is not a plain object (a string spread into indexed characters, a Map or Date flattened to nothing). Write a boolean, a string array or a plain object as the message says. `createPresenceWireCodec` and `createCursorWireCodec` apply the same boolean checks and take `null` as not set.
- A rate limit `keyBy` function's result is keyed by its string form, so `42` and `'42'` share a bucket, `undefined` and `null` share one no-key bucket kept apart from the strings `'undefined'` and `'null'`, and an object, function or symbol result throws on `consume`: an object built per call got a fresh bucket every time and was never limited. Return one string, such as `${user}:${ip}`.
- The cursor plugin delivers at most `maxMovers` cursors per topic per `topicThrottle` tick (default 64), so a tick's fan-out is bounded by `maxMovers` times the subscriber count however many sockets move. Movers past the limit are not dropped: they stay queued in arrival order with their latest position and go out on the following ticks, and `stats().moversDeferred` counts the mover-ticks held back. The bound is per tracker, so per process. A room with more than 64 simultaneous movers now updates each cursor less often instead of sending larger frames; pass `maxMovers: Infinity` for the previous behaviour. With `topicThrottle: 0` there is no tick and the bound does not apply; an explicit finite `maxMovers` there logs a one-time warning. Backpressure and viewport culling stay opt-in.
- The hosted suite runs on every supported Node major: the `22.x`, `24.x` and `26.x` lines on Linux, and the `.nvmrc` baseline on Windows, each building its own fixture. `test/ci-workflows.test.js` takes the supported majors from the `engines` floor up to the newest one the accepted uWebSockets.js tree ships a Linux binary for, and fails when a Linux leg is missing or stops tracking patch updates. The baseline is Node 22.23.4, and the doctor accepts supported non-baseline majors without a version warning.

### Fixed

- The browser client no longer carries code an application does not import. Bundled the way an application's production build sees it (esbuild 0.28.1, minified ESM for the browser, `svelte` external, brotli at Node's default quality) and compared with 0.6.0-next.96: `import { status }` 12,484 -> 6,115 bytes, `connect` 12,420 -> 9,640, `on` 12,497 -> 9,684, `crud` 12,989 -> 10,192, a namespace import reading `connect` and `status` 12,601 -> 9,798, and every export together 14,041 -> 11,272. A bare `import 'svelte-adapter-uws/client'` adds nothing. `test/client-bundles.test.js` bundles these entries and fails when one moves more than 100 bytes from its recorded size in either direction.

- `src/client.js` assigned the plugin connection accessor when the module loaded, so every bundle kept the whole connection whatever it imported, and the client's diagnostic lines went through the server formatter, which brought the observability manifest, about 17 KB minified, into every browser bundle. The connection and its accessor now live in `src/client-connection.js` with nothing running at load, and `src/client-diagnostic.js` writes the client's fixed diagnostic lines; `test/client-diagnostic.test.js` holds them byte-identical to the server formatter for every call site. The client's runtime seam keeps only the clock, random and timer helpers the browser modules use; UUID and random-byte generation stay on the server.

- The per-topic stores, subscriptions, reconnect recovery, flow-control window and binary frame decoding live in `src/client-topics.js`, linked only by the exports that use them: `connect`, `on`, `onDerived`, `crud`, `lookup`, `latest`, `count`, `once` and `registerWireCodec`. `status`, `ready`, `failure`, `denials`, `overloads`, `revoked`, `onRequest` and `bindIngress` work without it, send the same `hello` and drop data frames they have no store for. When it is linked it attaches as each connection is created. A connection that exists before the plane's module loads keeps what its frames establish - the binary topic-ids, the flow-control window, each topic's offset and epoch, and the latest event - so a plane that attaches to it later starts from the same state; `test/client-late-plane.test.js` runs both load orders and requires the same result.

- `package.json` declares `sideEffects`, listing every module except the five browser client modules. The bundle test checks that each module left out has no top-level code a bundler would keep, and that a plugin client that registers its codec on import stays in a bundle importing it only for that.

- A request refused before or while its body arrives gets its answer once the client has sent the rest, which is read and discarded, and keeps its connection, so a client that writes its whole body before reading, or Node's fetch, reads the 413 instead of a connection reset. This covers a declared length or chunked body over its budget and every refusal made before a body reader exists (request target, method, mount, repeated header, Host, canonical host, the auth endpoint's origin, rate-limit and method checks, the admin lane's checks), in production and on the Vite auth endpoint. The server reads at most 8 MiB past the budget for a 413, and 8 MiB of a body refused for anything else: a declared length beyond that gets the refusal at once and a chunked body as soon as it runs past it, both closing the connection. A refusal that closes mid-body is written once the read in progress is over, so a request pipelined behind the body is never served. The rest has to keep up with the receive timeout uWebSockets arms for any body, or the connection closes without the refusal.

- An answer to a body the application never reads, cancels or stops reading waits for the rest, read and discarded, up to 8 MiB past what had arrived by then, and keeps the connection. A rest declared longer closes the connection behind the answer once the read in progress is over, and one of undeclared length as soon as it runs past that. A held answer whose rest stops coming goes out with Connection: close, or with the connection when it cannot carry the close.

- A refusal made before the header set is read checks the framing first: a Content-Length or Transfer-Encoding sent twice or sent empty answers 400 and closes the connection, so the refusal leaves no body two readers would end in different places behind as a request. This covers a WebSocket handshake refused as malformed or for capacity, and the 400, 426 and 503 a GET to the WebSocket path is refused with, for a handshake whose key is not 24 characters long or, under an admission ceiling, for a navigation. The answers that are not refusals and read no header set leave framing to the HTTP parser: the built-asset and prerendered answers to GET and HEAD unless `CANONICAL_HOST_ALIASES` is set, the health and readiness probes, and the waiting room's holding page and admission poll, on the WebSocket path too. A proxy in front that can forward conflicting or empty framing headers should normalize or reject them.

- Recover-on-subscribe hook failures use the operational event sink on production, development and test servers, with bounded error details and no raw exception logging.

- Diagnostic error fields are read once and bounded before publication, so changing getters and failed conversions cannot interrupt error reporting or retain arbitrary objects.

- Static response headers retain own keys such as `__proto__` and literal comment delimiters through build serialization.

- Certificate directory watches observe their parent entry and retain a stable directory identity, so rapid removal, replacement, and movement close the old watch reliably.

- Development imports recover when a shared dependency changes during its first transform, and file notifications from a replaced Vite server reload through the current SSR graph. HTTP and WebSocket hooks keep the same current module instance.

- Development handler saves and deletions during Vite watcher startup are reconciled before stale cached hooks can remain active. A matching later watcher notification reaches each listener once, including listeners registered by later plugins; later saves still reload, and HTTP and WebSocket hooks retain the same SSR module graph.

- createTestServer preserves a publish's jitterMs window in the delivered envelope, matching production and Vite so clients can stagger their reactions during tests and simulations.

- Windows worker startup no longer generates an unsupported file-descriptor limit report, since concurrent report generation from worker threads could abort the process when metrics were enabled.

- Throttle/debounce, dedup, lock, queue, session, smooth, CRDT and webhook-control factories now report unknown option keys and treat null configuration as absent. Invalid values and overflowing scheduled delays fail at construction instead of silently falling back. Smooth null initial state, channel null validators, lazy expiry durations and the CRDT infinite flush opt-out keep their meanings.

- Suppress a queued relay codec failure summary after its server is disposed, even when timer cancellation cannot remove the callback.

- A slow reader of a large single-chunk SSR body no longer holds a native copy of the unsent part. A body over 64 KiB whose answer keeps the connection is written by `tryEnd` from the application's buffer as the socket drains, so an endpoint that streams one cached buffer to many paused clients keeps one copy, and the request counts as in flight until its body is out. An answer that closes the connection still copies, and a request pipelined behind such a body while it is still going out closes the connection and truncates the body, as for large static files. The unsent part is read from the application's buffer as the socket drains, so a producer must not reuse or change a buffer it enqueued; one it detaches before then fails the response.
- A relayed publish whose topic, event or codec capability is longer than 65535 UTF-8 bytes is refused at the sending worker and reported as cluster-relay.frame-refused, on both relay lanes. A relay-ring frame carries those names behind 16-bit lengths, so the receiving ring decoder failed on the frame and dropped it silently, while the postMessage lane (CLUSTER_RELAY_RING_KB=0) delivered it. The refusal sink is now wired on every clustered worker, with or without a frame ceiling.

- A lease window the server answers while the connection is backed up past maxBackpressure is no longer lost. uWS refused the grant frame and nothing asked again, so a client holding a single queued flow-controlled send (a final typing-stopped, a presence leave) kept it until it queued enough more to replenish. The refused grant marks the connection and the socket's drain event sends a fresh window, on the production runtime and createTestServer.

- sendCoalesced no longer serializes and attempts a send on every call while the socket is backpressured. Once a coalesced send meets pressure (status 0 or 2), later calls only record the newest value per key until the drain event, or the delivery policy's idle handler, flushes the queue, so 1000 overwrites behind backpressure cost one serialization and the socket receives the latest value once instead of every enqueued intermediate frame. createTestServer queues the same way outside a chaos scenario.

- A sendCoalesced value whose toJSON queues its own key again on every serialization is dropped after eight consecutive replacements and reported as ws.send-coalesced.unserializable (ADAPTER-ERR-COALESCED-UNSERIALIZABLE) with a RangeError on the production platform, createTestServer and vite dev; the event message now reads that the value could not be sent, which covers both causes. It was previously serialized on every continuation pass for as long as the connection stayed open, without a frame or a report.

- A worker re-encoding a relayed publishWire for its own binary-capable subscribers contains a codec that throws or returns something other than a Uint8Array, null or undefined. The frame goes out as the JSON envelope to the connections the codec failed for, and a relay.codec.failed event (ADAPTER-ERR-RELAY-CODEC-FAILED) names the codec, the failure kind and the number of connections, without the codec's error text. It is emitted once per codec and failure kind per minute; failures inside that minute are counted and reported in one summary event (repeated) when it ends, so a codec failing on every frame of a high-rate topic does not flood the log. A stateless or baseline codec is tried again on the next frame; only a connection whose own stateful codec state the failed encode may have advanced stays on JSON for that capability until it reconnects. The error no longer escapes into the relay dispatch, so the worker and both relay transports keep running. createTestServer's relay receive behaves the same. Direct calls still throw to the caller.

- The `authenticate` hook's `event.request.signal` aborts when the client disconnects before the answer is written, whether or not it sent a body (the client's own preflight is a bodyless POST), in production and under Vite, and in production when shutdown stops waiting. A disconnect also cancels the read of a `Response` body the hook returned, which used to run until the body ended, and a `Response` returned after the client left, or with a status no answer can carry, has its body cancelled instead of left open on its source. The admin lane, in production and in `createTestServer`, cancels its handler's `Response` body the same way.

- When the last request of a pipelined read has its streamed SSR response fail after the headers went out, the complete answers to the requests before it in that read are no longer lost. uWS corks every answer of one read together, and the failure's inline `close()` discarded the cork. The writer now closes at the next check phase, once the cork went to the socket, so the earlier answers and the failed answer's prefix go out first; the missing terminating chunk still marks that answer as truncated. A request parsed behind the failing one in the same read makes uWS close the connection inside that read, which still drops the earlier answers, as for any request parsed behind a pending response.

- A request pipelined behind a refusal for ambiguous framing (a repeated `Content-Length`, an empty or non-chunked `Transfer-Encoding`) is no longer parsed and served. uWS cleared the refusal's close flag when it dispatched the next request from the same read, so the connection stayed open behind the 400. The refusal now waits for the check phase, and a further request in that read closes the connection before it is dispatched. A refused request with nothing behind it still answers 400 and closes. When a further request is in that read, the connection closes without the 400, and complete answers to requests earlier in the same read go with it: uWS closes inside the read, which discards everything that read wrote. This covers the SSR, authenticate, admin, canonical-host, handshake and built-asset doors, and `createTestServer`.

- A client that disconnects while a streamed SSR response waits for its socket to drain cancels the response body at once. The wait used to hold the body reader and its source until the 30-second drain deadline.
- platform.publish, publishWire, publishWireBatch and publishGame serialize the value before they stamp a seq, on the production platform and createTestServer, and the vite dev game lane does the same for its room counter. A value with no JSON form (a BigInt, a cycle, a function, a symbol, or a toJSON that throws or returns undefined) throws TypeError without advancing the topic counter, the max-seen recovery watermark or the publish-rate window, so the next publish delivers the next seq and an explicit seq can be republished once the value is fixed. publishBatched and both publishWireBatch lanes serialize every entry, and the stateless lane encodes each codec payload it will send, before stamping or sending any, so a batch with one refused value or one failing encode delivers and stamps none of its entries, on the production platform, createTestServer and vite dev. The stateless lane previously delivered the entries ahead of the refused one. A single publishWire on a stateless codec likewise encodes before it stamps, records the seq or holds a frame for a client whose resume cutover is in flight, so a codec that throws there leaves no seq gap and hands a resuming client nothing.

- In Vite dev, subscribing or reading the buffered amount of a closing or closed socket throws, as it does on a closed native socket, so plugin code that probes a socket after an await sees it closed.
- The `pressure.topic-registry-high` warning names the five busiest topics of the open publish window in `topPublishers`; it reported an empty list.
- A wire subscribe to a presence tap channel `__presence:<topic>`, reachable when system topics are wire-subscribable and the grant gate is not armed, is refused with the observer check's reason (or `INVALID_TOPIC` for a name that cannot frame a snapshot topic) instead of standing after a refused check. The presence subscribe hook resolves to that decision; wrappers return its result.
- The test server exposes the shared clock, RNG, HLC and warmup predicate. Its handler types omit unavailable pressure subscriptions and worker-level request IDs.

- Development reloads the WebSocket handler from the server module graph HTTP routes use: on SvelteKit 3 after the SSR runner finishes a route or page reload, and on Vite 5 and 6+ once Vite has invalidated that graph. The old instance's shutdown completes before the replacement's init, each bounded to thirty seconds, while authentication and upgrades wait for the replacement; creating or deleting the handler file loads or retires it without a restart, and each instance gets its own platform with fresh built-in methods. On Windows the handler is matched under any spelling of its path and imported under the root SvelteKit uses.
- A development handler replacement lets the retiring sockets close with 1012 and runs their close hooks before the old instance's shutdown begins, so a close hook still sees that instance's resources. A client that does not finish the close handshake within five seconds is terminated and its close hook runs once with code 1006.
- Development reads per-call WebSocket hooks from the live module namespace, as production does, so a hook an `export let` reassigns after the module evaluates, for example in `init`, takes effect without another edit. Whether the authentication route exists and which `egressTenantOf` resolver applies are decided from the exports present when the module evaluates, as production decides them.
- A failure restoring the development reload hooks while the dev server closes is logged, and the handler still shuts down, instead of escaping the server's close listener as an uncaught exception.
- On SvelteKit 2 development, a WebSocket handler that failed to load because an import it names was missing loads once that file, or a file it in turn imports, is created, without another edit to the handler. Only an import failure is retried this way, so a throwing init does not run again for every created file, and a retry that fails the same way is not reported again.
- On Windows the build discovers the WebSocket handler under the root SvelteKit spells its routes from, as development does, so a handler found by discovery or named through `uws({ handler })` shares relative imports with the routes when Vite resolves its root to another letter case. A configured root that names another directory no longer replaces Vite's root for discovery in either.
- A WebSocket handler file written after the dev server started but before Vite's watcher finished its initial scan is discovered when the scan ends, instead of staying unloaded with subscription checks allowing until a restart.
- Development warns once per method when a handler instance retires without a platform wrapper its predecessor installed, the symptom of a wrapper guarded by a module or global flag, which only decorates the first instance's platform.
- `websocket.handler` and `websocket.metrics` written with a SvelteKit alias, such as `$lib/server/ws.js` or a plain or `key/*` `kit.alias` entry, resolve as SvelteKit resolves that alias, in development, in builds with the Vite plugin and in the esbuild fallback without it, instead of failing as a path under the project directory. An option naming a directory loads the module Vite's resolver picks for it, package entry or index file, and development follows edits to that file; the esbuild fallback resolves the directory as esbuild does, its index file or `main`, which can be another file than the one the routes import, so the build warns when that directory's package.json has `exports` or `module`.
- On Vite 6 and later, a hot update the replaced dev server started before a restart, and that another plugin held until after it, no longer settles the new server's own pending update. The WebSocket handler was reloaded before that update finished and kept a second instance of the edited module apart from the HTTP routes.
- On Vite 5, a WebSocket handler import waits for an unfinished import of another dev server in the same process while that import holds a module still evaluating under a root-relative URL this import loads, then imports its own modules, and an import that took such a module over anyway imports its own graph again once the other settles. Vite 5 shares modules still evaluating process-wide by that URL, so a second root with the same layout served the first root's module, or kept failing with its rejection. A root that shares no pending URL with it, including one sharing only modules the other import already finished, does not wait, also when that import never settles and its server has closed.
- Custom platform properties a development init writes, itself or from a timer, callback or promise it started, stay with that instance's platform instead of carrying over to the next one, so a registry an init starts and appends to, such as `(platform.handlers ??= []).push(fn)`, holds only the live instance's entries rather than one stale entry per reload. Properties route code, hooks, module scope or the shutdown hook wrote still carry over, also when written while an init is pending, and a carried Array, Set, Map or plain object that grows again before the next init finishes prints one warning naming the property. Init, the hooks' platforms and `globalThis.__uws_dev_platform` reach the same platform object of an instance.
- Without a configured WebSocket handler, development runs discovery again whenever a candidate file appears or goes away, with the build's precedence: renaming `src/hooks.ws.js` to `src/hooks.ws.ts`, or creating `src/hooks.ws.js` beside a discovered `.ts`, switches to that file instead of failing until a restart, and deleting the last one leaves the server as a fresh start without a handler, accepting upgrades and allowing subscription checks. A deleted configured handler still fails closed, and its diagnostic now asks for the file rather than a module fix. On SvelteKit 3 a discovered handler that is deleted and written again, or renamed back to a name it had, serves the new code rather than the module the runner first evaluated from that path.
- A development upgrade or authentication in flight across a reload that resolves to the handler module already loaded, as after an unrelated page save on SvelteKit 3, completes instead of answering 503; only a replaced handler refuses.
- On SvelteKit 3 development, a runner reload that outlasts its ten-second deadline, for example behind a slow top-level await, still fails the WebSocket handler closed meanwhile, and now loads the handler once the runner finishes instead of waiting for another edit.
- With `server.hmr` disabled on SvelteKit 3, the development WebSocket handler reloads when a module in its graph changes, as the routes already import such a module afresh, instead of keeping the old instance apart from HTTP.
- On Vite 6 and later, a plugin that assigns its own `server.hotUpdateEnvironments` after the adapter, replacing or wrapping it, no longer leaves the development WebSocket handler on stale modules: the assigned coordinator runs inside the adapter's, also when it wraps or filters the update function it hands on, one assigned before the adapter keeps running inside that, and a hot update that never reached the adapter's hook, because an earlier plugin's hook threw, does not settle one that did.
- On Vite 5, a handler dependency edit that a later plugin's `handleHotUpdate` filters to no modules reloads the development WebSocket handler, which kept the old module while routes already imported the edited one, and no longer waits for an unrelated later update to do so.
- Hashed client assets keep immutable cache headers when `kit.paths.base` is set; other client files retain revalidation.
- Vite enforces authentication body limits while a hook is still running, with a bounded unread queue and a ten-second pause limit matching production.
- Vite uses the adapter's WebSocket and authentication paths, applies body limits at the configured auth path, and rejects conflicting or unreadable configuration at startup.
- Same-origin checks refuse non-digit forwarded ports and preserve default-port prefixes inside longer ports and IPv6 addresses without allocating a regular expression per request.
- CRDT replica updates return `null` when a merge adds no state, avoiding duplicate fan-out and persistence scheduling for repeated edits or already-held resync replies.
- Consumer release summaries cover breaking changes, deprecations, removals and security fixes as well as additions, changes and bug fixes.
- Startup messages report the bound port when a single-process server or acceptor fleet uses `PORT=0`.
- Generated SvelteKit 3 server entries load after environment initialization in serving workers, retaining static sibling import ordering. Instrumentation initializes on every cluster worker, and standalone Kit 3 builds explain when a server module needs the Vite plugin.
- SvelteKit 3 development shares the HTTP module graph with WebSocket hooks when the adapter is wrapped or omitted from the development configuration.
- Development sends return `0` when queued and `2` when the existing socket queue exceeds the native default bound. Closed sends return `2` and increment `platform.closedWsAborts`; dropped frames are excluded from outbound traffic counts.
- Egress window eviction guidance names the registered `egress_window_evicted_total` metric, and the error-reference generator checks quoted metric names against the signal manifest.
- Coalesced queues evict an oldest `undefined` key at capacity, keeping the configured distinct-key bound and latest-value replacement semantics on production, Vite and test-server paths.
- Envelope topic and event names reject non-string values with `TypeError` before native calls, deferred publish admission or coalesced replacement on production, Vite and test-server paths. Warm prefix-cache entries cannot admit coerced names; invalid string characters retain their existing `Error` behavior.

- Smooth authority callback failures throw `SmoothDrainError` with the original `cause` and a committed `partial` drain result. Callers can deliver earlier updates, acknowledgements and events once before handling the failure, including owner commands committed before an injected command throws; failed batch events are discarded.
- Proxied and hook Response headers keep their original bytes and discard connection-specific fields, including fields named by Connection. Application cookie serializer output keeps its UTF-8 encoding.
- Clarified that oversized live WebTransport game events are lost without a gap signal; later resume offsets can advance past them.
- Waiting-room counts describe recent availability checks, including repeated polls, instead of claiming a number of people waiting. Admission behavior is unchanged.
- Request streams pause native input while their 64 KiB queue is full, for at most ten seconds per pause and never once a response is under way. A response is written only once its request body has arrived in full, or with Connection: close: the rest of a body nothing reads, or whose reader stops taking chunks, is discarded before the answer, and a held answer gives up the connection when the rest arrives below 16 KiB/s. A request with neither Content-Length nor Transfer-Encoding has no body, so a disconnect leaves its signal alone.
- Under `vite dev` the WebSocket auth endpoint settles its request body as production does. Its body cap is production's: 64 KiB, or less under `BODY_SIZE_LIMIT` or a `bodyLimits` rule for the path, and an invalid `BODY_SIZE_LIMIT` stops the dev server from starting. Bytes the hook does not read still count toward the cap, so an ignored body past it answers 413. An answer is written only once the body has arrived in full, or with Connection: close behind it; the answer to an ignored body, the implicit 204 included, waits for the rest, and a rest arriving below 16 KiB/s loses the connection. When the handler exports no `authenticate` function, a preflight to the auth path goes on to the application, as in production, instead of being answered 405.
- A response body whose only chunk is a value the transport cannot send, such as a number or `null`, now answers a complete 500 instead of leaving a partial header block on an open connection.
- A smooth authority `apply` that throws during `drain()` no longer advances the entity's last acknowledged id or last command past the state it kept, and events emitted by the failed command are discarded instead of being sent again with the retry.
- `createTestServer` and `vite dev` contain an internal connection setup failure after an accepted WebSocket handshake as production does: the connection closes with 1011, `runtime.websocket-open.failed` (ADAPTER-ERR-CONNECTION-SETUP) is emitted, its live entry and admission permit are released, and neither application hook runs for it. Previously the test server reported it as an upgrade-hook failure and threw, and the dev server closed with 1006 and kept counting the dead connection.
- Under `envPrefix`, startup refusals and warnings name the prefixed variable the runtime actually reads: the missing-origin boot warning, the same-origin host-pin refusal, invalid TLS pair, `XFF_DEPTH`, `BODY_SIZE_LIMIT`, `ORIGIN`, `TRUSTED_PROXIES`, `CANONICAL_HOST_ALIASES` and integer settings, the cluster refusals and boot-deadline messages, the unbounded-shutdown notice, the SNI host-override error and the `vite dev` `ORIGIN` and `BODY_SIZE_LIMIT` refusals. Registered refusal lines keep their searchable prefix and append the prefixed variable.
- A WebSocket upgrade hook that settles from inside another connection's callback, such as a shared lookup another request resolves, no longer terminates the process with "Cork buffer must not be held across event loop iterations". An answer arriving after the upgrade's own callback turn completes on the next check phase; production and `createTestServer` behave the same.
- Acceptor-mode io workers run the boot warmup before registering with the primary, so the first request each one serves after `/readyz` reports ready is no longer a cold SSR render. Compute workers still skip it.
- In acceptor cluster mode the primary no longer crashes (`0xC0000005` or `0xC0000409` on Windows) when a worker exits while connections keep arriving. A leaving acceptor worker asks the primary to stop handing it connections, closes once the primary confirms (waiting at most half the five-second exit grace), and exits only when no socket is left, closing again each turn for TLS handshakes the first close missed; a worker the primary asks to exit, or that starts leaving before its boot finishes, is never registered, and with no worker left the acceptor pauses until the replacement registers.
- PROTOCOL.md section 7 and appendix A describe the default epoch as what it is, an opaque random 32-bit token latched once per process, instead of a wall-clock stamp. The wire is unchanged.
- The rate limit plugin places and expires bans, from `blockDuration` and from `ban()`, on the exact wall clock, so a ban refuses for exactly its duration. Bans used the cached clock that steps about once a second and could end up to a second early or late. Window refills stay on the cached clock. A call that meets a ban reads the exact clock only in the ban's last two seconds, so `resetMs` is exact there and may be overstated by up to the cached lag before that, and a client flooding while banned costs one compare per message. After an event-loop stall longer than two seconds a ban can outlive its end until the cached clock refreshes.

### Security

- Installing the adapter no longer installs `deepmerge`, which has an advisory (GHSA-gcqx-w48m-w2h4) with no patched release. The production build resolves the modules it bundles with its own resolver instead of `@rollup/plugin-node-resolve`. Export and import maps, the `module` and `main` fields, `sideEffects` declarations and real-path module ids resolve as before, and the bundled server output is unchanged. A SvelteKit application still installs `deepmerge` through `@sveltejs/vite-plugin-svelte`, a development dependency of the application.

## [0.6.0-next.96] - 2026-10-13

<!-- consumer-release-summary:start -->
### Consumer summary

- **Added: authoritative platform member inventory.** The platform-contract entry exports a generated immutable list of public platform members, allowing extension wrappers and tests to compare their supported surface against the adapter declarations without maintaining a separate list that can silently omit new methods or inherited context members.
  - **Affects:** Extension authors and platform wrappers.
  - **Action:** Import PLATFORM_MEMBERS from svelte-adapter-uws/platform-contract when checking the public member inventory.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive inventory; it does not establish which optional capabilities another runtime implements.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: SvelteKit 3 build and development support.** Current SvelteKit projects can install the adapter without peer overrides and use direct Vite configuration, with the generated server instance and shared server module graph preserving HTTP, WebSocket and metrics behavior across both supported framework majors.
  - **Affects:** Applications on SvelteKit 3 and existing SvelteKit 2 projects.
  - **Action:** Use the configuration shown in the quick start; existing two-file SvelteKit 2 configuration remains supported.
  - **Requires:** The declared Node and native-addon requirements still apply.
  - **Compatibility:** SvelteKit 2 remains supported; user WebSocket, metrics and waiting-room modules evaluate after server initialization.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: release failed admissions without cancelling pending authorization.** The subscriptions entry now exposes `releaseSubscription`, which removes a socket's current topic membership and derived access immediately while preserving independent pending attempts, allowing a refused loader to clean up its admission without cancelling another loader that is still authorizing.
  - **Affects:** Frameworks and applications that roll back a granted topic membership after a later loader or policy step refuses it.
  - **Action:** Import `releaseSubscription` from `svelte-adapter-uws/subscriptions` and call `releaseSubscription(ws, topic)` for the failed admission, coordinating other completed admissions before releasing their shared physical membership.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive physical membership operation, with no reference count per loader or application unsubscribe hook. Independently pending attempts can still succeed; explicit unsubscribe continues to cancel them.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: opt-in canonical site hosts.** `CANONICAL_HOST_ALIASES` redirects explicitly listed aliases to `ORIGIN` before cached assets, prerendered pages and SSR requests, so a www alias can no longer bypass an application hook's canonical-host policy while configured liveness and readiness probes remain reachable.
  - **Affects:** Deployments serving the same site through multiple hostnames.
  - **Action:** Set `ORIGIN` and a comma-separated `CANONICAL_HOST_ALIASES` list when canonical redirects are desired.
  - **Requires:** No new dependency; both runtime settings are required to enable the feature.
  - **Compatibility:** Disabled by default; redirects preserve the method with 308, and mounted adapter probes remain available.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: smooth authorities can limit command work per entity per tick.** `maxCommandsPerTick` limits how many client commands each entity applies in one caller-driven tick, preserving the remaining commands in order and acknowledging only the applied prefix so applications can bound burst work without discarding honest input that arrived together after a network stall.
  - **Affects:** Applications using the smooth authority directly or through a consumer that forwards the setting.
  - **Action:** Optionally set a positive integer limit and keep the caller-owned tick cadence bounded.
  - **Requires:** No new dependency. Higher-level consumers must forward the setting on the authoritative owner.
  - **Compatibility:** Omitted preserves full draining; queue overflow still drops oldest and trusted server injections remain unpaced.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: reversible offline simulation on the client connection.** `simulateOffline()` pauses the socket and reconnect attempts while preserving subscriptions and queued messages; `resumeOnline()` reconnects with a fresh auth preflight when enabled, so an application can exercise its normal offline queue and recovery behavior.
  - **Affects:** Applications and demos that exercise their offline state and recovery flow.
  - **Action:** Use the two connection methods for temporary offline simulation.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Both methods are idempotent; permanent close, server refusal and retry exhaustion cannot be resumed.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: accounted topic membership for plugins in other packages.** A plugin that called `ws.subscribe` and wrote the subscription registry by hand left the worker's accounting behind, which the consistency auditor reports as `subs.total-mismatch`; the new `svelte-adapter-uws/subscriptions` entry exposes the runtime's own `trackedSubscribe` and `trackedUnsubscribe`.
  - **Affects:** Plugin and extension authors who manage a connection's topics from server code, such as presence, cursor or group lanes.
  - **Action:** Replace `ws.subscribe(topic)` plus a registry write with `trackedSubscribe(ws, topic)`, and the leave with `trackedUnsubscribe(ws, topic)`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive. These are the helpers the bundled plugins already use: native membership, the registry, the per-connection cap, the shared-codec cohort and the accounting move together. They reach the running app's connection state from any module instance.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: the request signal aborts when the client disconnects and when shutdown stops waiting.** The Request handed to SvelteKit carried no signal, so `event.request.signal` never fired; it now aborts when the client goes away before its request body has arrived in full, as under SvelteKit's Node adapter, and when the shutdown budget runs out.
  - **Affects:** Endpoints, load functions and hooks that pass `event.request.signal` to a `fetch`, a query or a stream, and admin handlers that read `request.signal`.
  - **Action:** None. To stop slow work early, pass `event.request.signal` on, as with SvelteKit's Node adapter.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A request whose response completes never sees the signal abort, and neither does one whose client leaves after its body arrived, so a form action that has its data finishes what it started, as with the Node adapter. A response the server itself cuts off mid-stream aborts it like a disconnect. On disconnect the reason is an `AbortError`; at shutdown it is an `AbortError` whose message names the shutdown, admin requests included. Code that ignores the signal runs exactly as before. Each rendered request allocates one `AbortController`, about 2 microseconds on its `Request`; built assets and prerendered pages are served without one.
  - **Detail:** [Added engineering detail](#added-2).

- **Added: send already serialized JSON without retaining it for reconnect.** `connect().sendSerialized(text): boolean` passes a complete JSON text message directly to an open WebSocket, so callers can validate and serialize once before allocating request state, with a false result whenever a connecting or closed socket cannot accept the message immediately.
  - **Affects:** Client libraries and apps that construct serialized messages and manage their own request lifetime.
  - **Action:** Call `sendSerialized(text)` with a primitive string containing valid JSON. A `false` result means no open socket accepted it; the method never queues it for reconnect.
  - **Requires:** `svelte-adapter-uws` 0.6.0-next.96 or later on the 0.6 line.
  - **Compatibility:** Additive. `send` and `sendQueued` keep JSON-quoting strings and passing binary values through. `true` means local transport acceptance, not server acknowledgement. Non-string input throws `TypeError`; transport errors propagate.
  - **Detail:** [Added engineering detail](#added-2).

- **Changed: closing a socket refuses a code it cannot send and never splits a character in the reason.** On uWS, `ws.end()` sent an unsendable code as an empty close the client read as 1005 and cut a long reason mid-character, so the client failed the connection; one rule now applies everywhere.
  - **Affects:** Apps that close sockets with a computed code or a long or non-ASCII reason, suites passing a code to `platform.__chaos({ scenario: 'worker-flap' })`, and `svelte-adapter-uws/sim` scenarios that close with an explicit code.
  - **Action:** Close with a code from 1000-1003, 1007-1014 or 3000-4999 (4000-4999 is the range for application codes), and give a reason only together with a code.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Every sendable code, and every well-formed reason of 123 bytes or fewer, goes out exactly as before. A code outside those ranges, a non-integer or a non-number, a reason without a code, and reason bytes that are not UTF-8 now throw a `TypeError` and leave the connection open; under `vite dev` the `ws` library threw for a bad code too, but only after it had started closing. A longer reason is shortened at a character boundary and a lone surrogate is sent as U+FFFD instead of invalid bytes. The rule is installed on each of the adapter's own sockets, so a uWS server the application runs beside it is untouched. Under `vite dev` a long reason no longer throws, a binary reason is sent as its bytes, and `ws.close()` now drops the connection without a close frame as uWS does, so the client reads 1006 rather than 1005. In the simulator a close with no code now reports 0 to the server and 1005 to the peer, as uWS does, where it reported 1000 to both.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: a malformed WebSocket handshake is refused with 400, and an unsupported version with 426.** uWS accepted a handshake on its key's length alone and sent a keyless one on to the application, so a request without `Connection: upgrade`, with a non-base64 key or with version 8 still opened a socket; every surface now refuses it.
  - **Affects:** Clients that send a nonstandard handshake: a hand-rolled client, a proxy that rewrites `Connection` or `Upgrade`, or a client asking for WebSocket version 8, which `vite dev` accepted. Browsers and the `ws` library send conforming handshakes.
  - **Action:** None for browser and `ws` clients. A client refused here needs one `Upgrade: websocket` line, a `Connection` that lists `upgrade`, one base64 key of 16 bytes and `Sec-WebSocket-Version: 13`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The refusal comes before the capacity, origin, rate-limit and application checks, so a malformed handshake is never answered or counted as load; it is counted as `upgrade_rejected_total{reason="malformed_handshake"}`, and a 426 carries `Sec-WebSocket-Version: 13`. Letter case is ignored, and only spaces and tabs are trimmed. A GET to the WebSocket path that is not a handshake, or an upgrade to another protocol, is answered as before. `createTestServer` and `vite dev` refuse the same handshakes with the same statuses, except that `vite dev` refuses an upgrade to another protocol on that path with 400, as its WebSocket library already did. Simulator clients send a conforming handshake, so an `upgrade` hook under `svelte-adapter-uws/sim` now sees `upgrade`, `connection`, `sec-websocket-key` and `sec-websocket-version`, and a scenario's own `connect` headers replace them.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: the flow-control window narrows along a ramp as memory fills, not in one step.** Past a `heap_used_ratio` of 0.7 a flow-controlled connection's window fell from the full 256 requests to under a third at once; it now ramps down, reaching half at the default 0.85 MEMORY threshold and a twentieth near the wall.
  - **Affects:** Clients that opt into internal flow control, on workers whose memory reading passes 0.7.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** No window is smaller than it was. The memory adjustment leaves the base unchanged at or below 0.7; the subscriber adjustment still applies. The window is a function of `heap_used_ratio` and of subscriptions per connection, both exported, so a worker that grants smaller windows while `pressure_reason` still reads none can be read from them.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: a request target carrying a byte outside visible ASCII, or a fragment, is refused with 400.** uWS decoded raw non-ASCII bytes in the request line and served the page behind them, and routed on a path that kept its `#`; every route and the WebSocket handshake now refuse such a target, as RFC 9112 asks.
  - **Affects:** Clients that send raw UTF-8, control characters or a `#` in the request line instead of percent-encoding them. Browsers and HTTP libraries encode these, and leave the fragment out.
  - **Action:** None for browser traffic. A client refused here percent-encodes the target: `/caf%C3%A9`, not the raw bytes.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Percent-encoded targets are served as before, non-ASCII page names included, and a static file with a non-ASCII name is now served for its encoded spelling. Built assets pay one read of the query and a scan of the target, which measured within run-to-run noise (bench/40). A handshake refused for its query counts as `upgrade_rejected_total{reason="malformed_handshake"}`; one whose path carries such a byte misses the WebSocket route and is refused like any other request. node's HTTP parser refuses the raw bytes itself and passes a `#` on, so under `vite dev` the WebSocket handshake and the auth path refuse a fragment and pages are served as Vite serves them. `createTestServer` refuses on the routes it mirrors.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: the WebTransport reliable stream carries empty messages and close codes, and truncates a recovery it cannot carry whole.** Section 15 of PROTOCOL.md carries an empty message as a zero-length record and a close as a close record (`kind` `0x02`), and places a recovery's truncation where a client can re-snapshot at once.
  - **Affects:** Authors of a runtime or client that implements the section 15 reliable-stream binding, and of a client that reads section 8.1's replay events. The JavaScript adapter and its client do not implement the binding and behave exactly as before.
  - **Action:** Accept a zero-length record; wherever a WebSocket would send a close frame, other than for an error in the frames themselves, write a close record with the same payload and then FIN, and refuse any byte after one; reset with `RECORD_TOO_LARGE` instead of sending a message larger than you may emit, except for a `msg` on `__replay:{topic}`, a sequenced frame for a topic with an open recovery window, and a live relayed `game` event outside such a window for its room, which is not delivered; never form a `batch` record over that bound; on `__replay:{topic}`, write neither the over-bound `msg` nor any later one of that recovery and end it with `end` carrying `truncated:true`, except that a resume's own gap-fill there that has written no `end` by its own request's answer gets the standalone `truncated` just before that answer and no `end` after it; while a recovery window for a topic is open, withhold every sequenced frame for it from the first over-bound one, live frames included, until no window for it remains open, admitting the complete run of standalone `truncated` events and its answer to the send queue and closing the answered windows as one step with respect to frame handling, before transport transmission, and resetting instead if the hold exceeds its bound; open such a window for every request that asks to recover a topic and that you answer with `subscribed`, `subscribe-denied` or `resumed`, whether or not you can recover the topic, while a malformed `recover` or a `resume` frame you do not act on opens none; as a stream client, drop the topic's offset and surface the truncation on a standalone `truncated` or an `end` carrying `truncated:true`, and after a `RECORD_TOO_LARGE` reset, whichever side reset the lane, drop the offset of every topic whose `recover` subscribe or `resume` frame you had not seen answered and surface a truncation for each, and never take a topic's offset from `__replay:{topic}` events; any client that reads section 8.1's events should accept a standalone `truncated` with no `end` after it, including one after a terminal `end`, `denied` or `rehydrate` but before the core answer, and treat an `end` that carries `truncated:true`, a `replay` request's own included, as it treats that event; open the stream only after the CONNECT response; re-pin `test-vectors/webtransport-stream.json`, which now has eight records, names the check behind every refusal, flags the entries that hold only at its assumed receiver limit or only for a receiver that reads on after a close, and lists recovery transcripts in `recoveryTruncation`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Section 15 stays provisional until its wire-status line reads frozen, so the change lands inside revision 1. A zero-length record that used to be a `PROTOCOL_ERROR` is now an empty message, `kind` `0x02` is now a close record, a well-formed record whose inner message is malformed no longer resets the lane and is dropped, denied or passed through as on WebSocket, and bytes the stack holds unsent now count against the pending bound. An endpoint may also cap its pending records at no fewer than 65,536, a server must bound bytes sent but not yet acknowledged at no less than 1 MiB, a receiver limit is never below 125 bytes, a server may refuse a stream that arrived before it sent its successful response, and `NO_ERROR` (`0x00`) joins the stream errors. A withheld `0x03` record counts as dropped for sections 6.4 and 6.7, so a stateful capability degrades to JSON and a `game.fanout:1` topic falls back to its JSON envelope. Section 8.1 now also says a standalone `truncated` can arrive with no `end` after it, ahead of a topic's resume answer, as the reference server already sends it when a resume cannot deliver everything a topic is owed.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: the package no longer carries its roadmap, claim register or decision records.** `ROADMAP.md`, `docs/claim-register.md`, `docs/decisions/`, `docs/desync-coverage.md` and the release pages of earlier prereleases leave the repository and the npm package, so a link that follows the newest version or the dev branch to one of them ends at a missing file.
  - **Affects:** Readers, sites and tools that link to those files in the package or the repository.
  - **Action:** Link the exit contract in `docs/releasing.md`, the boundaries and memory-pressure rules in `docs/architecture.md`, `PROTOCOL.md` for wire compatibility, a release's `CHANGELOG.md` heading for its notes, or the claim's own README section; version-pinned links keep working.
  - **Requires:** No new dependency or option.
  - **Compatibility:** No code, type, export or option changes; only documentation files leave the package.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: WebSocket upgrade hooks cannot duplicate the Date header.** Upgrade response helpers and manually returned upgrade metadata reject Date case-insensitively because the native handshake writer already appends it, so successful WebSocket handshakes carry a single server date and an application cannot accidentally add a conflicting second value through either response path.
  - **Affects:** Applications adding custom headers to successful WebSocket upgrades.
  - **Action:** Remove Date from custom upgrade headers.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Custom upgrade headers containing Date now fail with a hook-error HTTP 500 instead of accepting a connection with duplicate dates. Remove that header to retain successful upgrades.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: waiting-room renderers cannot override Date.** A custom waiting-room renderer supplying Date now falls back to the built-in page, preserving one transport-owned response date instead of sending a duplicate field, following the existing fallback behavior for invalid renderer results and keeping the holding page available when custom headers are rejected.
  - **Affects:** Applications adding Date in custom waiting-room renderer headers.
  - **Action:** Remove Date from renderer headers.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The fallback remains a valid waiting-room response; permitted custom headers retain their behavior.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: heap_used_ratio is absent when no memory wall is known.** Workers omit the sample when neither an engine limit nor a container limit is available, and remove an earlier cgroup-only sample when that limit disappears, instead of reporting an unknown memory ceiling as a measured zero or keeping a stale value.
  - **Affects:** Memory dashboards, alerts on heap_used_ratio and custom metric registries.
  - **Action:** Treat an absent heap_used_ratio as unknown rather than healthy; an alert on its absence now fires on hosts with no memory wall. Implement optional gauge.remove() in custom registries to clear samples that become unavailable.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Registries without removal receive this gauge only when a permanent engine ceiling is available.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: a second stop signal ends the process at once.** A repeated SIGTERM or SIGINT during graceful shutdown, or while initialization is still running, now aborts in-flight requests and exits with status 1, and a cluster primary terminates its workers the same way, so an operator can stop a server whose shutdown hook is stuck.
  - **Affects:** Operators and supervisors that send stop signals more than once.
  - **Action:** Send one signal to allow graceful cleanup; send a second only to force termination.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Repeated signals now end the process with status 1 rather than being ignored.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Changed: tracing providers receive a null parent for a root operation.** Inside platform.trace.withContext(null, fn), which clears inherited trace context for background work, startSpan receives a null parent, so a custom TraceProvider must start a root span for null rather than read the ambient context, as the README OpenTelemetry example does with ROOT_CONTEXT.
  - **Affects:** Custom tracing providers.
  - **Action:** Treat a null parent passed to startSpan as a root.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Valid carried parents and ambient context outside the boundary are unchanged.
  - **Detail:** [Changed engineering detail](#changed-2).

- **Fixed: module request listeners follow explicit reconnects.** Module-level onRequest handlers and pending once listeners now follow a later explicit connect(), so replacing a connection ended with close() preserves listeners that are still active, while cleanup remains effective during replacement, including removal triggered by a callback, and removed listeners cannot reappear on the new connection.
  - **Affects:** Applications using module-level request handlers or one-shot listeners.
  - **Action:** No API change is required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Permanent close still prevents implicit reconnection.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: managed topic ownership applies to queued subscriptions.** Server-managed topic ownership now applies even when an ordinary listener attached first, and queued, retry, and reconnect subscription frames respect the current owner, so a frame prepared before the server claimed ownership no longer sends a redundant client subscription or bypasses the topic authorization model.
  - **Affects:** Applications attaching server-managed and ordinary holders to the same topic.
  - **Action:** Use setTopicManaged for topics authorized by the server.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Managed ownership remains in force until the final holder releases the topic or explicit unsubscribe clears it.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: ready response bodies retain their microtask timing.** Ready response reads resume within the current microtask checkpoint, preserving already-available body data when another request follows on the same connection, while one shared check-phase deadline still bounds deferred prefixes, and released deadlines are cancelled, so ready streams avoid unnecessary scheduling while deferred bodies retain their memory bound.
  - **Affects:** Applications returning ready byte or TransformStream response bodies.
  - **Action:** No configuration change is required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Deferred bodies retain bounded independent streaming; custom runtime schedulers may optionally provide clearImmediate.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: throttling preserves finite retry budgets.** A throttling response now advances only the reconnect delay while the finite retry budget counts actual attempts, so a client with a small maxReconnectAttempts value can retry after a temporary rate limit instead of immediately exhausting attempts that it never made.
  - **Affects:** Clients with a finite reconnect budget.
  - **Action:** No option changes are required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Authentication and socket-opening attempts each remain bounded at fifteen seconds; there is no overall reconnect deadline.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: reused upgrade data cannot retain connection internals.** An upgrade hook can reuse its application data object across connections without carrying adapter-owned slots into a later socket, because each accepted upgrade copies enumerable application properties while omitting internal connection symbols before reading their values and initializing fresh connection state.
  - **Affects:** Hooks returning shared user-data objects.
  - **Action:** Continue returning application data; do not use internal connection symbols as application fields.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Own enumerable string and application-symbol properties are preserved without mutating the source object.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: connection setup failures release admitted capacity.** An allocation or registration failure after an accepted WebSocket handshake in production now closes that socket with a server-error code, emits a structured setup-failure event and releases its admission capacity, allowing another connection to enter without invoking an application close hook for an open hook that never ran.
  - **Affects:** Deployments observing connection setup failures after HTTP 101.
  - **Action:** Monitor the runtime.websocket-open.failed event; docs/errors.md describes it under ADAPTER-ERR-CONNECTION-SETUP.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Application hook failures keep their existing handling; structural invariant failures remain fatal.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: serialization failures leave publish sequence state unchanged.** Data that JSON cannot represent now fails before a topic sequence is assigned or replay bookkeeping changes, for publish and for the failing publishBatched entry, so the next successful publish receives the next valid sequence and clients do not observe a fabricated delivery gap.
  - **Affects:** Applications calling publish or publishBatched with custom serialization or unsupported values.
  - **Action:** Pass JSON-representable data and handle serialization errors at the caller.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Valid publish payloads and explicit sequence handling retain their existing wire format.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: plugin input failures are isolated at their entry point.** Presence and cursor reject a topic the wire encoder cannot carry before changing their state, and a failing topic in a scheduled presence or cursor callback no longer prevents the remaining topics from being processed, so one bad topic cannot stop heartbeats, diffs or cursor ticks for the others.
  - **Affects:** Applications using the presence and cursor plugins.
  - **Action:** Use topic strings without double quotes, backslashes or control characters, and handle errors from direct presence.join and cursor.update calls.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Valid inputs retain their behavior; invalid inputs fail before side effects.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: recovery authorization agrees across development and testing.** Development and test transports now refuse a recovery subscribe batch without a reference just as production does, and development rechecks subscription eligibility after an awaited recovery hook, preventing a revoked subscription from being admitted merely because it was allowed before the asynchronous work began.
  - **Affects:** Applications testing recovery authorization and revocation.
  - **Action:** Keep a numeric or string reference on recovery requests.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Reference zero remains valid; ordinary non-recovery subscription behavior is unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: cursor mount failures release lifecycle ownership.** A canvas worker mount that fails during initialization now releases its status subscription, motion listeners and mount references before surfacing the error, so another mount can proceed when the canvas permits it and an old teardown cannot accidentally stop the replacement mount.
  - **Affects:** Applications rendering cursors through a canvas worker.
  - **Action:** Use a fresh canvas if its drawing surface was already transferred.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Normal shared mounts and idempotent cleanup remain supported; asynchronous failures are reported after cleanup.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: local smooth motion settles on its final frame.** The smooth client now paints the frame that ends a local correction or sweep, so a locally driven entity comes to rest exactly on its settled position instead of staying where the last frame before the motion ended left it.
  - **Affects:** Applications rendering local smooth corrections or sweeps.
  - **Action:** No change is required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Idle animation frames after the final frame still emit nothing.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: memory sampling follows changing container limits.** Each pressure sample reads the current cgroup limits, so changing a container limit takes effect without restarting the worker, while periodic membership discovery and an immediate retry when a remembered group disappears keep subsequent samples attached to the current hierarchy.
  - **Affects:** Linux deployments using cgroup v1 or v2 memory limits.
  - **Action:** No configuration change is required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Transient read failures retain the last successful limit; removing a limit clears it after a successful unlimited reading. The additional file reads run on the sampling tick, outside the frame path.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: presence identity ignores inherited properties.** A configured identity field now groups connections only when the data object owns that field, so prototype properties no longer collapse unrelated connections into one presence member and a missing identity continues to fall back to the individual connection.
  - **Affects:** Presence plugins using custom identity field names or inherited connection data.
  - **Action:** Put the identity field directly on each connection data object.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Own fields retain their grouping behavior; a missing, null or inherited field uses the connection identity.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: long CRDT reconciliation intervals remain long.** Finite reconciliation delays above the JavaScript timer limit are capped at 2147483647 milliseconds instead of overflowing into a rapid background loop, preventing unexpectedly frequent synchronization requests while preserving ordinary intervals, the default cadence, and the explicit zero setting that disables reconciliation.
  - **Affects:** Applications setting reconcileIntervalMs above approximately 24.8 days.
  - **Action:** No change is required; zero still disables reconciliation.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Normal delays and invalid-value defaults are unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: simulations report swallowed framework assertions.** Framework assertion counters contribute deterministic invariant violations from initialization through teardown, even when application hooks catch the thrown assertion, so a simulation can no longer report a clean run merely because a hook swallowed a failure before the scenario observed it.
  - **Affects:** Applications using runSim or replaySim to check runtime invariants.
  - **Action:** Resolve newly reported assertion categories in the scenario or its handlers.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Only assertions raised during the current run count; existing violations and replay behavior are retained.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: invalid admin responses produce a valid server error.** Returning Response.error() from an admin hook now sends a valid HTTP 500 response rather than passing its zero status to the native response writer, preserving valid HTTP framing and allowing the server to answer the next request after the failed hook.
  - **Affects:** Applications with custom admin handlers.
  - **Action:** Return an ordinary Response for intended HTTP statuses.
  - **Requires:** No new dependency or option.
  - **Compatibility:** HEAD errors omit the response body; valid admin responses keep their existing behavior.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: TLS error reporters cannot interrupt recovery cleanup.** A throwing error callback no longer escapes when a certificate watch is lost or interrupts the reload broadcast after a certificate read fails, allowing watcher cleanup to finish and every worker to receive its reload request while the prior certificate identity remains available.
  - **Affects:** Applications configuring TLS reload error reporting.
  - **Action:** No configuration change is required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Lost watchers close once, workers still receive reload requests, and the last known certificate identity is retained on read failure.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: slow static downloads retain bounded response memory.** Large static bodies now resume from the shared cache as socket capacity becomes available, avoiding a separate full-body native copy for every slow reader and keeping paused downloads from multiplying retained file memory across connections.
  - **Affects:** Deployments serving large static files, particularly with many slow clients or custom HTTP/1.1 pipelining clients.
  - **Action:** Use one outstanding request per connection; pipelining clients must detect truncated bodies and retry eligible idempotent requests on a new connection.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Non-pipelined downloads, ranges and encoded representations retain complete delivery. If another request is parsed while a large response awaits socket capacity, uWS closes the connection; the first body can be truncated and the later request left unanswered. Bounded memory takes precedence over pipelining.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: static date validators omit future and unrepresentable modification times.** Static assets whose file time is before 1900 or newer than the indexing clock no longer publish that time as `Last-Modified` or use it for date conditions, keeping date-based revalidation tied to a representable HTTP timestamp.
  - **Affects:** Deployments containing future-dated, very old or newly written static assets.
  - **Action:** None. Use the representation ETag for revalidation when `Last-Modified` is absent.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The indexing clock refreshes once per second; a recent file newer than that held value also omits `Last-Modified` for the cache entry's lifetime. The raw-mtime ETag and its conditional requests remain available.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: static text explicitly declares UTF-8.** Plain text, HTML, CSS, JavaScript and other indexed text assets now advertise UTF-8 in their HTTP Content-Type, so browsers decode non-ASCII bytes consistently and applications can identify legacy files that need conversion before deploying this header behavior.
  - **Affects:** Static and prerendered text assets, including legacy Windows-1252 HTML, CSS or JavaScript files.
  - **Action:** Re-encode non-UTF-8 text assets as UTF-8 before deploying.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The HTTP charset overrides HTML charset metadata and CSS @charset declarations. Files with another encoding are now interpreted as UTF-8; staticHeaders cannot override Content-Type per file.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: streamed response chunks keep their exact bytes.** Anonymous shared responses now handle UTF-8 strings, ArrayBuffers and offset views like direct responses, avoiding zero-filled or truncated content; strings count toward the sharing limit and use the same compression rules as equivalent bytes, while invalid chunks cancel their producer and fail the response.
  - **Affects:** Endpoints that return custom ReadableStream response bodies.
  - **Action:** None for valid string or binary chunks.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Unsupported chunk values now fail; credentialed compression protection remains enabled by default.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: cancelling request bodies no longer terminates the server.** Native upload callbacks stop touching a cancelled stream, while auth hooks that throw uninspectable objects receive an ordinary 500 response, keeping the server available for later requests and preserving normal body size limits across known-length and chunked uploads.
  - **Affects:** Applications that cancel SSR or authentication request bodies, or throw arbitrary values from authentication hooks.
  - **Action:** No application change is required.
  - **Requires:** No new dependency.
  - **Compatibility:** Body limits still return 413 and normal body reads retain their existing buffering behavior.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: deferred coalesced send failures reach application telemetry.** A value that cannot be serialized after backpressure now emits a structured operational event, allowing the application sink to react while the connection and remaining queue keep serving without turning a delayed application mistake into an uncaught transport callback failure.
  - **Affects:** Applications using server sendCoalesced with values that fail delayed serialization.
  - **Action:** Optionally register setOperationalEventSink and handle ws.send-coalesced.unserializable.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Immediate serialization failures still throw to the caller; the default sink prints the event, and identifier fields use private references and bounded error text remains application-provided.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: local smooth respawns snap to authority.** Ordinary-cadence corrections that imply movement far beyond recent commanded speed now snap the local sprite to its reconciled state, clearing the old render sweep while preserving unacknowledged input replay, with ordinary corrections still easing and the existing speed-snap setting controlling both local and remote placement handling.
  - **Affects:** Applications using smooth local prediction for teleports, respawns or server placements.
  - **Action:** Keep the automatic default, supply a known movement ceiling, or use zero to disable speed checks.
  - **Requires:** No new dependency or wire change.
  - **Compatibility:** Automatic local detection needs two tick-like command intervals; an explicit numeric ceiling also works before that baseline exists.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: client disconnects are reported before the closing handshake completes.** Browser offline events, suspend detection and silent-server closes now emit `disconnected` immediately; `send()` returns whether it handed a frame to the current open socket, allowing callers to react without waiting for a missing response.
  - **Affects:** Applications that react to disconnects or send application messages through the client connection.
  - **Action:** Optionally use the boolean return to handle a disconnected send immediately.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Existing callers can ignore the return value; serialization and transport exceptions still propagate, and `true` confirms local admission only.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: the client auth preflight sends the origin guard's accepted header value.** `connect({ auth: true })` previously sent a header value that the server's origin guard did not recognize; it now sends `x-requested-with: XMLHttpRequest`, allowing authentication to proceed on that header alone when a browser or embedded client sends neither `Origin` nor `Sec-Fetch-Site`.
  - **Affects:** Browser and embedded clients using the bundled auth preflight with origin checking enabled.
  - **Action:** None. Update the adapter client with the server package.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The server's origin policy is unchanged. The client header value changes from `svelte-adapter-uws` to `XMLHttpRequest`; custom middleware that inspects that value must accept the new value.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: fractional auth rate-limit windows produce a valid Retry-After.** A fractional `websocket.authPathRateLimitWindow` previously produced a fractional `Retry-After` on auth preflight refusals; a `1.5`-second window now yields an integer delay of `2` or `3` seconds instead of `1.5` or `2.5`, allowing strict HTTP clients to honor the 429 response's delay.
  - **Affects:** Deployments that configure a fractional `websocket.authPathRateLimitWindow`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The limiter keeps the configured fractional window. Only the response's delay rounds up before jitter; whole-second windows retain their existing values, including `10` through `14` seconds at the default.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: extra entries load through symlinked project paths.** A project reached through a symlink or Windows junction could import a nonexistent startup file after Rollup sanitized an extra entry name; the adapter now matches entry chunks by their real paths.
  - **Affects:** Builds that discover extra `__*.js` server entries through a linked directory.
  - **Action:** Rebuild the application.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Direct paths, startup order and generated import quoting are unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: Windows serves indexed assets with encoded Unicode and tilde names.** An encoded request for a real file such as `Übersicht~v2.pdf` was refused as a possible Windows short name; it now serves the exact indexed file from the startup cache.
  - **Affects:** Windows deployments with static filenames containing both a tilde and characters browsers percent-encode.
  - **Action:** Rebuild the application.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Unindexed short names and alternate streams remain refused, as do encoded entries into reserved adapter paths.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: decomposed prerendered names keep their composed clean URLs.** Prerendered filenames written with decomposed Unicode now receive composed clean-path aliases and the matching trailing-slash policy, so their browser URLs serve the indexed page through either file-style or directory-style prerendered output.
  - **Affects:** Deployments whose prerendered output uses decomposed Unicode filenames or directory names.
  - **Action:** Rebuild the application.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Raw names remain available; a real name wins over a generated alias, and normalization to plain ASCII adds no alias.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: relayed responses keep valid framing and HEAD skips body reads.** Returning an upstream chunked Response through SSR, authentication or admin handlers no longer produces conflicting length and transfer headers, while anonymous HEAD requests cancel the response body immediately instead of waiting for its content before sending headers.
  - **Affects:** Applications relaying Responses or serving expensive or deferred bodies to HEAD requests.
  - **Action:** No application change is required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The adapter owns transfer framing; HEAD preserves a declared identity length without reading, compressing or sharing the response body.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: deferred responses send their first bytes promptly.** Streamed SvelteKit pages, endpoints and SSE deliver their ready prefix while later body work is pending, and socket disconnects cancel the active response producer even after receiving a complete POST request body.
  - **Affects:** Applications returning streamed or deferred response bodies.
  - **Action:** No configuration change is needed.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Ready finite bodies keep length framing and compression; bodies still pending after one event-loop check-phase allowance for their buffered prefix stream chunked without adapter compression or cross-request sharing. Concurrent anonymous requests whose bodies are still pending after their first chunk render independently, even when their final body fits the sharing cap.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: malformed upgrades and disconnects cannot end the Vite dev server.** Invalid WebSocket request targets receive 400, and a peer reset while the handler loads or its asynchronous upgrade hook runs closes only that connection, leaving the same server available for subsequent clients to connect without restarting the development process or losing other live connections.
  - **Affects:** Applications using the Vite WebSocket plugin, including `server.https`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Valid upgrades retain their existing origin, authentication and handshake checks.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: Vite authentication hooks can answer before reading a request body.** Like production, dev runs `authenticate` immediately with a bounded request stream, so an ignored chunked body or an unfinished permitted Content-Length no longer delays or replaces the hook's answer, while hooks that consume the stream retain production's body limit and rejection behavior.
  - **Affects:** Vite applications whose `authenticate` hook does not consume every request body.
  - **Action:** Read `event.request` when authentication depends on the body.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Declared lengths over 64 KiB still receive 413 before the hook; a hook read past that cap still rejects and receives 413.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: send and publish documentation distinguishes local status from delivery.** The send reference reversed the numeric success and backpressure results, while the publish reference called local fan-out delivery, so the corrected descriptions now explain the existing values and their limits without changing any runtime return.
  - **Affects:** Applications interpreting `platform.send()` or `platform.publish()` results.
  - **Action:** Compare send results explicitly: `0` is backpressure, `1` is success, and `2` is dropped. Use an application acknowledgement when processing confirmation is required.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Documentation only. Return types, values, and truthiness stay unchanged; no asynchronous receipt API is introduced.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a failed logger no longer lets a WebSocket hook failure escape.** When an app or APM replaced `console.error` with a throwing function, the hook boundary could stop before closing the failing connection or completing close cleanup, so logging failures are now contained while normal hook failure handling continues.
  - **Affects:** Applications with custom logging around failing WebSocket message, open, drain or close hooks.
  - **Action:** None; repair the custom logger to restore error output.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Hook failures keep their existing 1011 close codes and reasons. A failed close hook still allows connection cleanup, even when logging also fails. Healthy hooks are unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a throwing open, drain or close hook no longer takes the worker down.** The three lifecycle hooks ran outside the message hook's exception boundary, so one throw or rejection ended the worker and all its connections; a failing `open` or `drain` hook now closes only its own connection with 1011, and a failing `close` hook is logged.
  - **Affects:** Apps whose `open`, `drain` or `close` hook can throw or return a rejecting promise. `createTestServer` and `vite dev` contain `open` and `close` the same way.
  - **Action:** None, unless an error tracker relied on these failures reaching `process.on('uncaughtException' | 'unhandledRejection')`: they are now caught and printed, so report them from inside the hook. Catch there too to close the connection deliberately rather than with 1011.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A hook that does not fail is called as before, on the same object, and still not awaited; a returned thenable now gets a rejection handler attached. An app with its own process-level handler used to keep the connection open after a failing `open` or `drain` hook and see the error there; the connection is now closed with 1011 and the error goes to the console line. A hook export that is present but not a function is reported on each connection instead of throwing out of the callback. The close reasons are `Open handler error` and `Drain handler error`, beside the existing `Message handler error`, and the lines print as `ADAPTER-ERR-OPEN-HOOK`, `ADAPTER-ERR-DRAIN-HOOK` and `ADAPTER-ERR-CLOSE-HOOK`. Under `vite dev` a failing close hook no longer skips the dev server's own cleanup for that connection.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: the documented way to stop a client retrying now sends its close code.** The README closed an unauthenticated socket with `ws.close(4401, 'Unauthorized')`, but `close()` takes no arguments and sends no close frame, so the client read 1006 and kept reconnecting; the example now uses `ws.end(4401, 'Unauthorized')`.
  - **Affects:** Apps that copied the example to end a client's retry loop.
  - **Action:** Replace `ws.close(code, reason)` with `ws.end(code, reason)` wherever the client is meant to read the code.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Documentation only; `ws.close()` behaves as it always did on uWS.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a sendCoalesced value JSON cannot carry no longer takes the worker down.** Queued behind backpressure, such a value was first serialized in the drain callback, where the throw ended the worker; it is now dropped and reported while the rest of the queue goes out, and on an idle socket the call still throws as `send` does.
  - **Affects:** Apps that pass a BigInt, a cyclic object or a function through `platform.sendCoalesced` to a slow client.
  - **Action:** None; convert such values before sending, and watch for `ADAPTER-ERR-COALESCED-UNSERIALIZABLE`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Serializable values are queued, coalesced and sent exactly as before. An older queued entry that fails no longer throws out of a later, unrelated `sendCoalesced` call.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: createTestServer now has sendCoalesced and runs the drain hook.** The test server had neither, so a call to `platform.sendCoalesced` failed there and a `drain` hook never ran; it now queues and drains on real backpressure the way production does, while `vite dev` still sends each value at once.
  - **Affects:** Suites that exercise `sendCoalesced` or a `drain` hook through `createTestServer`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive for the test server. `vite dev` has no outbound queue model, so it sends each coalesced value immediately and never calls `drain`.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a long diagnostic message now parses back.** A message longer than 512 characters was cut after normalizing, so a cut landing just past a space left a trailing one, and `parseDiagnostic` refused the line `formatDiagnostic` had just written because its message no longer matched its own normalized form.
  - **Affects:** Log pipelines and tools that read adapter diagnostic lines back with `parseDiagnostic` from `svelte-adapter-uws/observability`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A message is still at most 512 characters; one that was cut right after a space loses that trailing space. Nothing else about the line changes.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: the invariant-violation counter is declared for TypeScript.** `platform.assertions`, the per-category counter, existed on every surface's platform and was documented in the README, but the published `Platform` type did not declare it, so TypeScript apps reading it failed to compile; it is now declared as a read-only `Map`.
  - **Affects:** TypeScript apps that read `platform.assertions`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Types only. `introspect().assertions` keeps its plain-object type.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: sendWireBatch rejects invalid codec payloads before binary admission.** A codec returning an object, Promise or other non-byte value could announce a wire id before frame construction failed, or have its value coerced into unexpected bytes; the call now throws `TypeError` before announcing or constructing that frame.
  - **Affects:** Custom stateful codec authors using `platform.sendWireBatch`, on the production runtime and under `createTestServer`.
  - **Action:** Return `Uint8Array` bytes, or `null` to decline an encoding. Keep asynchronous work outside `encode`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Valid payloads, including `Buffer` and byte-array views from another JavaScript realm, retain their bytes. Nullish results keep their fallback behavior and codec exceptions propagate unchanged. A failure on a later entry leaves earlier entries sent.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: sendWireBatch reports a dropped last frame.** When the codec declined the batch and the frame for the final entry was dropped, the call returned 1, as if everything had gone out; it now returns 2, on the production runtime and under `createTestServer`.
  - **Affects:** Plugins and apps that read the return value of `platform.sendWireBatch` to decide whether to resend.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Only that one outcome changes. A dropped frame followed by entries that fall back to JSON still reports the status of the last send.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a rate-limited auth preflight no longer closes the client for good.** The bundled client read every 4xx from the preflight as a verdict on the user, so a 429 - which clients behind one address earn together - marked them all permanently closed until a reload; a 429 now backs off like a throttling close, no sooner than its new Retry-After.
  - **Affects:** Apps using `connect({ auth: true })` whose users share an address (offices, schools, carrier NAT), and anything reading `failure` for the preflight.
  - **Action:** None. A UI keyed on `$failure.class === 'AUTH'` for a 429 now sees `'THROTTLE'` with `kind: 'auth-preflight'`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Every other 4xx is still terminal and 5xx still retries. The server's preflight 429 now carries `Retry-After` of about one `authPathRateLimitWindow`, jittered; the client caps any `Retry-After` it honours at five minutes.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a connection attempt the network never answers is abandoned and retried.** A WebSocket handshake or an auth preflight that got no response at all - no open, no error, no close - left the client in 'connecting' indefinitely; each attempt is now bounded at 15 seconds and then handed to the ordinary backoff.
  - **Affects:** Clients on networks that silently drop traffic (captive portals, broken proxies, mobile handovers).
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** An attempt that answers within 15 seconds behaves exactly as before. The bound is internal, not an option, and does not change the backoff or the failure classes.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: the close-hook traffic stats say what bytesOut counts.** `bytesOut` was documented as bytes but adds the `length` of each frame, so a non-ASCII text frame counted fewer bytes than it put on the wire; the declaration now states the unit - bytes for binary frames, UTF-16 code units for text ones - and why it is kept.
  - **Affects:** Apps that read `bytesOut` in a `close` hook, especially for non-ASCII text traffic.
  - **Action:** None; treat text `bytesOut` as a lower bound on UTF-8 bytes.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Documentation only. An exact UTF-8 count measured about 28 ns for a 90-character envelope and 140 ns for 400 on every send, which this per-send stat does not pay; `topicPublishBytesPerSec` uses the same unit.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a server entry with an apostrophe, `#` or `%` in its name loads.** The build imported each `__` entry a Vite plugin writes by a path built from its entry name, so an apostrophe broke the generated index and a `#` or `%` - which Rollup rewrites in file names - pointed at a file that did not exist.
  - **Affects:** Vite plugins that emit `__`-prefixed server entries with such characters in the name.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Entries are now imported by the file Rollup wrote, with JSON-quoted specifiers, and in file-name order on every filesystem. An ordinary name imports exactly as before.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: data JSON has no form for is refused instead of sent broken.** A function or a symbol as message data went out as `"data":undefined`, a frame no client can parse; every send and publish lane now throws a TypeError to the caller, as it already did for a BigInt.
  - **Affects:** Apps that pass a function or a symbol as message data, usually by accident.
  - **Action:** None; fix the call the TypeError points at.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Every value JSON can carry is sent exactly as before; measured on the envelope builder, the added check is within run noise.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a plugin's tracked join of an already shared topic gets binary frames under createTestServer.** The test server never connected `trackedSubscribe` to its shared fan-out, so a capable socket a plugin subscribed to an already shared topic received no frame from its publishes; it now joins the binary cohort, as in production.
  - **Affects:** Plugin and extension suites that call `trackedSubscribe` or `trackedUnsubscribe` from `svelte-adapter-uws/subscriptions` under `createTestServer` or `svelte-adapter-uws/sim`, on topics published with a `shared: true` codec.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Production behaviour for a single server is unchanged. A capable socket joined this way receives one wire-id announce and then the binary frame, a second join of a topic it holds announces nothing, and a tracked leave, including the one a revoked subscribe runs, takes it out of the cohort. A socket that joined before the topic's first shared publish was already moved into the cohort by that publish. Each server now keeps its own join and leave, so a process that runs several servers no longer joins one server's sockets to another's cohort.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a request whose client disconnects mid-body no longer hangs forever.** The body stream waited for a last chunk that never came, so a handler reading the body never returned and the request stayed counted as in flight, which also made every graceful shutdown wait out its whole budget; the disconnect now ends the read with an error.
  - **Affects:** Endpoints, form actions and admin handlers that read a request body, on servers whose clients can drop mid-upload.
  - **Action:** None. A handler that reads the body sees the read reject with `Request aborted`, as it already did for a client gone before the read began.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Requests whose body arrives in full are unaffected.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a request id, trace context or connection permit can no longer go missing between upgrade and open.** uWS copies upgrade userData by assignment, so an accessor on Object.prototype for one of the adapter's string keys took the value: the connection ran without its request id, and with `maxConnections` set the first connection stopped the worker.
  - **Affects:** Apps, or libraries they load, that define an accessor on `Object.prototype` for `__adapter_uws_request_id__`, `__uwsTraceContext` or `__adapter_uws_connection_permit__`, and test code that imports `WS_REQUEST_ID_KEY` from `svelte-adapter-uws/testing`.
  - **Action:** None. Test code that read the request id through `WS_REQUEST_ID_KEY` reads `userData[WS_PLATFORM].requestId`, as it already had to once `open` had run.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The three values now cross the upgrade on keys no other code can name. `WS_REQUEST_ID_KEY` is still exported with the same value and marked deprecated; no slot uses it. A request id that fails to arrive is minted rather than left undefined. An application's own `__adapter_uws_request_id__` or `__uwsTraceContext` property in its upgrade userData now reaches its hooks unchanged, where the adapter used to overwrite it at upgrade and delete it at open; a non-enumerable property at `__adapter_uws_connection_permit__` is dropped by the upgrade copy like any other non-enumerable property, where the adapter used to recreate it.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a target that resolves onto one of the adapter's own paths is refused instead of reaching the app.** `/x/../healthz` skipped the health answer and reached the app's router as `/healthz`, as the same spelling did for the readiness and auth paths and waiting-room pages; it now gets 400, as a target entering the admin prefix already did.
  - **Affects:** Clients that spell a request to one of these paths with dot segments, a backslash or percent-encoding, or ask for its SvelteKit data, as `/healthz/__data.json` does.
  - **Action:** None. Request the path as it is spelled.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Direct requests to these paths are answered as before. A refused spelling is refused whatever the method, a method the path itself does not answer included, since it is routed as one path and read as another either way. The WebSocket path counts as one of them only while an admission ceiling answers its GETs; without one its pages, their data and such spellings stay the app's, and `vite dev` refuses such a spelling on the handshake. A page one trailing slash further on, `/healthz/`, is a path of its own that the adapter never answered, so it and its data stay the app's. An escaped spelling of the admin prefix that ends in an escape no decoder reads is refused too, where a request other than GET or HEAD used to reach the app's `handle` hook.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a static file whose name a browser percent-encodes is served for that spelling.** Assets were looked up by their raw file name, so `static/maß.txt` requested as `/ma%C3%9F.txt`, or `My Report.pdf` as `/My%20Report.pdf`, got the app's 404; the encoded spelling now finds the file, as under SvelteKit's Node adapter.
  - **Affects:** Apps whose `static/` directory or build output holds a file whose name carries a space, a non-ASCII letter or another character a browser encodes, such as `Übersicht.pdf`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The raw bytes of a non-ASCII name, the only spelling that reached such a file before, are refused as a request target. An escaped spelling that decodes to a file's name is served, escapes in either letter case, except where it escapes a character `decodeURI` keeps encoded, `/`, `#`, `?` and `&` among them, as under the Node adapter; a name written decomposed is also found for its composed spelling. A target that matches a file as sent is served exactly as before, on the same single map lookup.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a Host header carrying a path no longer picks the page the app renders.** With no `ORIGIN` set, the request URL was built from the Host value, so `Host: a/__realtime/x?` routed the app to `/__realtime/x` whatever the request line named, past the reserved admin prefix and a proxy's path rules; it is now refused with 400.
  - **Affects:** Deployments without `ORIGIN` whose pages, `admin()` handler or `authenticate` hook a client can reach with a Host header of its own choosing. Browsers cannot send one; any scripted client can.
  - **Action:** None. If every request is now answered 400 and a warning names `HOST_HEADER`, `PORT_HEADER` or `PROTOCOL_HEADER`, fix what the proxy writes into that header.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Every Host a browser or mainstream HTTP library sends is served as before: an ASCII host name, IPv4 address or bracketed IPv6 address with an optional port. A host name sent as raw UTF-8 rather than its `xn--` spelling, which the URL parser used to convert, is now refused as RFC 9110 has it. The configured proxy headers are held to the same rule, and a port header to digits. An empty or malformed value used to answer 500 on a page and log `runtime.ssr.failed`; it now answers 400 without the event. `createTestServer`'s admin route and the `vite dev` authentication endpoint refuse the same values, and under `vite dev` with `ORIGIN` set the `authenticate` hook's request is now built on that origin, as in production, rather than on the Host header.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: under `vite dev` over HTTPS the WebSocket, the auth endpoint and the dashboard accept a browser's requests.** Under `server.https` the plugin refused the browser's WebSocket, and over HTTP/2, which Vite 7.2 and later always speak there, its auth and dashboard requests; the auth hook also got `/` as its `url` and ran for `/__WS/AUTH` too.
  - **Affects:** Apps that run `vite dev` with `server.https`, and `authenticate` hooks that read `event.url` or `event.request.url`, or return a Response, under `vite dev`.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Dev only; production is unchanged. Under `server.https` a same-origin `Origin` on the WebSocket upgrade and the auth endpoint is the `https://` one, as under production's `SSL_CERT`, and the `http://` one for the same host is refused. The hook gets the request's own path and query in `event.url` and `request.url`, as in production, instead of `/` with the query. Another spelling of the auth path goes on to the app, as in production, and so does any dashboard spelling but its path and the paths under it; trailing slashes on `dashboard.path` are dropped. Over HTTP/2 the hook's `headers` carry no pseudo-headers and `host` is the `:authority`, and a Response the hook returns is written without the connection headers HTTP/2 does not carry, such as `transfer-encoding`. A hook Response whose body fails to read answers a 500 without the hook's headers and cookies, as in production. A status that is no final status node can write, such as the 0 of `Response.error()`, answers the same 500, and over HTTP/1.1 so does a header value or cookie that node's HTTP/1.1 writer refuses; production rejects invalid final statuses too but writes these header values as given. Header values and cookies with text past ASCII go out as their UTF-8 bytes, as production writes them. A client that leaves partway through an auth POST no longer ends the dev server. Over HTTP/1.1 a Response node refuses only as it writes it, such as a 204 announcing a `trailer`, closes the connection. A hook 304 keeps the `content-length` it declares when that reads as a length.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: malformed bodyless response lengths no longer produce enormous headers.** An authenticate hook or endpoint that declares `abc`, a negative length or an unsafe integer now omits `Content-Length` on HEAD and 304 responses, while a network-error Response now produces a valid 500 before hook cookies or headers are written.
  - **Affects:** Applications returning their own Responses from `authenticate`, endpoints or server hooks.
  - **Action:** Declare the actual GET representation length when supplying a length on HEAD or 304; omit it when unknown.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Decimal-prefix parsing is retained: `42abc` still reports `42`, and zero and safe positive integers remain accepted. Responses with status 0, including `Response.error()`, now receive a clean 500. Valid statuses, 204 framing and ordinary bodyless responses are unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: immutable assets honor wildcard cache conditions.** A GET or HEAD with `If-None-Match: *` now receives 304 when a versioned asset exists, including brotli and gzip variants, where these requests previously returned 200 because assets without an ETag skipped conditional handling despite the wildcard checking existence.
  - **Affects:** Clients revalidating built assets under `/_app/immutable/`.
  - **Action:** None. Existing wildcard requests receive the conditional response they requested.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Normal immutable requests still return 200 with the selected representation. Wildcard If-Match succeeds; a specific If-Match tag fails with 412 because no entity-tag exists. Missing date validators still cause date conditions to be ignored, and immutable range behavior is unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: interrupted authentication body reads now reject and release request state.** When a client disconnected while an authentication hook awaited `request.text()`, `request.json()` or `request.formData()`, the body read could stay pending indefinitely and keep its request state out of the pool, so disconnects now reject that read and let the existing cleanup run.
  - **Affects:** Applications whose WebSocket `authenticate` hook reads the request body.
  - **Action:** No configuration change is needed; handle a rejected body read if the hook performs its own cleanup.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Complete body reads and hook responses are unchanged. An interrupted read rejects with the existing request-aborted error, and no response is written to the departed client.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: the Vite origin pin uses the adapter's environment prefix.** With `envPrefix` configured, dev read bare `ORIGIN`, so its authentication request URL and same-origin checks disagreed with production; it now reads the prefixed variable from the same adapter configuration and ignores bare `ORIGIN`.
  - **Affects:** Apps that configure `envPrefix` and use the Vite WebSocket plugin.
  - **Action:** Set the prefixed origin variable, such as `MY_APP_ORIGIN` for `envPrefix: 'MY_APP_'`; remove any dev-only bare `ORIGIN` workaround.
  - **Requires:** No new dependency or plugin option.
  - **Compatibility:** With an empty prefix, bare `ORIGIN` works as before. With a prefix and no prefixed origin pin, dev uses the request Host as production does; a bare `ORIGIN` no longer overrides it.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: wire sends and publishes reject invalid codec payloads before binary admission.** A codec returning an object announced a wire id before frame construction failed; an array or string could instead be coerced into unintended bytes, so these invalid results now fail before reaching a binary subscriber.
  - **Affects:** Custom codec authors using `sendWire`, `publishWire` or `publishWireBatch` in production or `createTestServer`.
  - **Action:** Return a `Uint8Array` payload or decline with `null`/`undefined`; move asynchronous work outside `encode`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Invalid non-nullish results now throw `TypeError`. Valid bytes, `Buffer`, views from another realm, nullish fallback and original codec exceptions retain their behavior. Earlier deliveries and publish bookkeeping are not rolled back.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: a Unicode-only presence identity key no longer blocks unrelated fields.** With a key such as `用户`, trusted server updates dropped every other name without ASCII letters or digits; the identity rule now reserves only the configured spelling when its folded name is empty.
  - **Affects:** Apps using a Unicode-only or punctuation-only presence `key` and updating fields from server code.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Identity keys with a nonempty lowercase ASCII letter/digit fold keep their existing alias matching, including non-ASCII letters that lowercase to ASCII; the configured key itself and other reserved names remain protected, and wire updates still require `clientUpdateFields`.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: nginx examples set the upstream protocol for page requests.** The catch-all location now sets HTTP/1.1 explicitly, as the WebSocket location already did, avoiding a 505 response on older nginx versions whose upstream default was HTTP/1.0.
  - **Affects:** Deployments copying the README nginx example, especially nginx before 1.29.7.
  - **Action:** Add `proxy_http_version 1.1;` to the app location as well as the WebSocket location.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Documentation only; the uWS server continues to answer HTTP/1.0 requests with 505.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: cookie-refresh guidance describes the handshake dependency without blaming a proxy vendor.** The README recommends the existing HTTP authenticate hook and explains that cookies on a WebSocket handshake depend on the deployed client and intermediary path, while preserving the existing build-time warning.
  - **Affects:** Apps refreshing session cookies when a WebSocket connects.
  - **Action:** Keep using `authenticate` for cookie refresh before the upgrade; verify handshake header delivery if using `upgradeResponse()` for cookies.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Documentation only; the authenticate hook and build-time cookie warning are unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: control-frame amplification examples account for echoed references.** Real runtime measurements distinguish short-topic batches, empty-entry overflow and longer echoed references, so operators can size inbound limits from the actual request shape without treating one amplification ratio as a universal upper bound or changing the existing per-connection control budget.
  - **Affects:** Operators sizing control traffic and readers comparing request and response bytes.
  - **Action:** Treat the ratios as measured examples, not upper bounds.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Documentation and comments only; the per-connection 4 MiB control-frame budget per 10-second window and close code 4429 are unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: cookie attribute integrity.** Authentication hooks now reject malformed Unicode and invalid expiry objects before writing cookie headers, while valid dates use their native UTC representation so applications can keep existing cookie scopes and encoded values without risking silently changed identifiers or injected response headers.
  - **Affects:** Production and Vite authentication hooks that set or delete cookies.
  - **Action:** Supply well-formed strings and finite Date expiry values; repair invalid inputs instead of relying on coercion.
  - **Requires:** No configuration changes for valid cookies.
  - **Compatibility:** Malformed strings and invalid expiry objects now fail authentication before a cookie is written; Date instance formatting overrides are ignored.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: native HTTP responses have one Date header.** Static files and application Responses now use the Date written by uWebSockets, including testing admin endpoints, so clients no longer receive duplicate dates; an application-supplied Date is omitted on native response paths while Vite retains the application's value.
  - **Affects:** Applications that set Date on SSR, authentication, or admin Responses, including createTestServer admin handlers.
  - **Action:** Let the native server supply the response Date.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Other application headers are preserved. Vite continues to use an application-supplied Date because its HTTP server does not add a second one.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: pending subscription installs no longer authorize access.** Revoked subscribe attempts can no longer use membership installed by their own hooks to bypass authorization or receive recovery history, while server-side calls reauthorize unconfirmed held topics, so transient membership alone no longer proves a completed server grant.
  - **Affects:** Applications whose subscription hooks install membership before asynchronous authorization finishes, including plugin joins and recovery flows.
  - **Action:** Await and check every `platform.subscribe` result; a call over unconfirmed held membership can rerun the hook and return a denial.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Confirmed grants remain idempotent, and a legitimate re-grant still permits recovery. Strict gates, and armed gates without a deciding hook, reject unconfirmed ordinary membership; a revoked recover attempt is denied before its history hook runs unless authority has been restored.
  - **Detail:** [Fixed engineering detail](#fixed-3).

- **Fixed: close-hook traffic counters track accepted directed sends.** Native sends dropped by backpressure no longer increase `messagesOut` or `bytesOut`, while accepted queued frames remain counted and testing topic broadcasts stay excluded even under fault injection, keeping close-hook diagnostics consistent with the directed traffic each transport accepts.
  - **Affects:** Applications and tests that use close-hook `messagesOut` or `bytesOut` to diagnose traffic and slow consumers.
  - **Action:** Expect lower totals when native backpressure drops directed frames or testing fault injection delivers topic broadcasts.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Native send result 0 still counts as accepted queued traffic; result 2 does not. Counters do not prove peer receipt. Send return values, egress admission, and broadcast delivery behavior are unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-3).

<!-- consumer-release-summary:end -->

### Added

- **Authoritative platform member inventory.** The platform-contract entry exports a generated immutable list of public platform members, allowing extension wrappers and tests to compare their supported surface against the adapter declarations without maintaining a separate list that can silently omit new methods or inherited context members. Additive inventory; it does not establish which optional capabilities another runtime implements.

- SvelteKit 3 uses the builder-generated server instance and the Vite SSR environment runner; SvelteKit 2 retains its existing builder and dev APIs. A locked application tests production and development HTTP, WebSocket delivery, shared module state, and module-level environment reads. Native ESM tests also pin sorted plugin entry discovery and the documented interleaving of static sibling entries at top-level await.

- `releaseSubscription` in the subscriptions subpath removes failed framework admissions, including derived and publish access, while independently pending authorizations can still complete. Explicit unsubscribe continues to cancel pending attempts.

- Opt-in `CANONICAL_HOST_ALIASES` redirects listed site hosts to `ORIGIN` with 308 before static, prerendered and SSR deduplication, preserving methods and raw targets while keeping mounted health probes available.

- Smooth authorities accept an optional positive integer `maxCommandsPerTick`, retaining each client-command tail in order and acknowledging only the commands applied in that tick. Default full draining and trusted server injection behavior remain unchanged.

- **Pre-serialized client text sends.** `WSConnection.sendSerialized(text): boolean`
  validates the primitive-string input and calls `WebSocket.send` only when the
  actual socket is open. It neither parses nor serializes the text and never
  enters the reconnect queue. The caller owns JSON validation and retries.
  Real WebSocket tests cover byte-preserving text delivery, sends during
  connection transitions, reconnect non-retention, existing string and binary
  sends, SSR, and transport errors; a TypeScript consumer pins the string input
  and boolean return.

- Client connections expose `simulateOffline()` and `resumeOnline()`. Pause
  cancels socket and auth attempts, suppresses reconnect triggers and preserves
  the retry budget, topics, listeners and queued messages. Resume authenticates
  and reconnects without reviving a terminal connection. Delayed callback and
  actual built-runtime client tests cover lifecycle ownership and restoration.

- **A signal for every rendered and admin request.** The SSR lane opens an
  `AbortController` per request (`openRequestSignal`, handler/state-pool.js)
  and passes its signal into the `Request`. `onAborted` aborts it until
  `readBody` has seen the last chunk of the body, which is where SvelteKit's
  Node adapter stops aborting (measured on a real `node:http` server: a GET
  and a partial body abort, a fully read body does not). The request's settle
  releases it. In-flight controllers sit in `requestSignals`
  (handler/state.js); `abortInFlightRequests` (handler/lifecycle.js) aborts
  them after the shutdown drain, whatever it waited for, and again ahead of a
  worker's exit, so the named reason arrives before closing sockets would
  send a bare disconnect. The admin lane opens its controller after its early
  refusals, and `createTestServer`'s admin lane mirrors it. Priced at +1.9 us
  on `new Request` alone; an A/B on the built rendered page (autocannon, 10
  connections, rotated arms with an identical control) put the arm at +0.52%
  and -1.12% against control drifts of +1.60% and +4.60%, too noisy to resolve
  a cost that size. `test/request-signal-real.test.js` pins disconnect, a
  completed response, a fully received and a partial body, and shutdown on
  the SSR lane, and disconnect on both admin lanes;
  `test/lifecycle-readiness.test.js` pins the shutdown wiring in a real
  process.

- **`svelte-adapter-uws/subscriptions` re-exports `trackedSubscribe` and
  `trackedUnsubscribe`** from `runtime/utils/ws-symbols.js`, with its own
  declaration file and a row in the public entry-point catalog. Every slot the
  helpers touch is a registered symbol or a global hook, so a copy loaded by
  another package charges the same counter as the runtime. `test/subscriptions-entry-real.test.js`
  drives the built fixture, which imports the entry the way a plugin package
  does, and compares the runtime's subscription counter with the summed
  registries after a tracked join and leave, against a hand-written join as the
  control.

### Changed

- Inside `platform.trace.withContext(null, fn)`, a tracing provider's `startSpan` receives a null parent and must start a root span rather than read the ambient context; the README OpenTelemetry example passes `ROOT_CONTEXT`.

- **Unavailable memory walls do not report a fabricated ratio.** Workers omit the heap_used_ratio sample when neither an engine limit nor a container limit is available, and remove an earlier cgroup-only sample when that limit disappears, keeping telemetry from presenting an unknown memory ceiling as a measured zero or a stale value. Registries without removal receive this gauge only when a permanent engine ceiling is available.

- A second stop signal forces shutdown, aborts open requests, and exits with status 1 instead of waiting for unfinished teardown. Cluster workers close their native handles before exiting.
  - **Affects:** Operators sending repeated SIGTERM or SIGINT signals, including with SHUTDOWN_TIMEOUT=0.
  - **Action:** Send one signal to allow graceful cleanup; repeat only to force termination.
  - **Compatibility:** Repeated signals now end the process rather than being ignored.

- Upgrade hooks returning Date now fail with a hook-error HTTP 500; remove custom Date headers to keep upgrades successful. Upgrade metadata validates reserved headers together, while ordinary native HTTP Responses omit their redundant Date header. A waiting-room renderer returning Date falls back to the built-in page; native responses retain one transport Date.

- **Source comment accuracy and unused projection cleanup.** Redirect encoding
  now cites Location's URI-reference grammar; request-body comments describe
  eager registration and chunk copying; socket-policy JSDoc attaches to its
  function. Projection comments describe current matching rules and no longer
  promise drop warnings, and the unused warning helper and state are removed.
  A real runtime regression pins full POST bodies when the route delays reading.
  Runtime matching and request-body behavior are unchanged.
- **Section 15 carries empty messages and WebSocket closes.** PROTOCOL.md
  15.1, 15.3, 15.4 and 15.6, appendices C.6, D and E,
  `protocol.schema.json#x-webtransport`, and
  `test-vectors/webtransport-stream.json` move together:
  - A zero length is a legal prefix; the `kind` byte still follows, and the
    record is an empty message of that kind (`minimumMessageBytes` 0).
  - `kind` `0x02` is a close record holding the WebSocket close payload:
    empty, or a big-endian code from 1000-1003, 1007-1014 or 3000-4999 and a
    UTF-8 reason of at most 123 bytes. Wherever an endpoint would send a
    WebSocket close frame (4429, 1001 after a `reconnect` advisory, 4401,
    1008, an application's own code, or none) it writes one with the same
    payload as the last record on its direction and FINs; record-layer
    errors still reset. A server that closes a lane before admitting it sends
    the close record in place of `welcome`.
  - A malformed close payload is `PROTOCOL_ERROR`, and so is any byte after a
    close record on its direction, decided before any prefix verdict, for a
    receiver that reads on; one may instead stop reading with `NO_ERROR`.
    Either way a close already read stands. As RFC 6455 reports the first
    close frame received, an endpoint reports the first well-formed close
    record it read (1005 for an empty one) and 1006 when it read none. A
    receiver's stream limit is never below 125 bytes, the largest close
    record.

- **The section 15 vectors name the check behind every refusal.**
  `test-vectors/webtransport-stream.json`:
  - The transcript gains an empty record, a `reconnect` advisory and a close
    record, `validRecords` adds single-record edges (each close-code range
    edge among them), the unknown-kind example moves to `0x03`, the
    zero-length invalid prefix is gone (`8000`, a non-canonical zero, is
    new), and every invalid entry names the `check` that refuses it, defined
    in `checks`.
  - Entries carry `reportsCode` where a close is involved, and
    `dependsOnReceiverLimit` (five entries across two lists) or
    `assumesReceiverReadsOn` where they hold only for some receivers.
  - `test/protocol-schema.test.js` binds the close codes and the 123-byte
    reason to the runtime's own close rule (`isSendableCloseCode`,
    `MAX_CLOSE_REASON_BYTES`), so the two carriages agree on which close
    codes may be sent.

- **Section 15 closes a lane in order, and says which frame carries an
  error.** PROTOCOL.md 15.4, 15.6 and appendix C.6:
  - An endpoint that reads the peer's close record answers with its own,
    normally echoing the code, as RFC 6455 answers a close frame; one that
    reads the peer's FIN or reset ends its own direction too. Each does so
    within a bounded time, may first finish complete queued records unless it
    received the peer's STOP_SENDING, and never FINs inside a record. The
    closer keeps reading for that answer and keeps the session open until
    then, because a session close discards data in flight; a session close's
    own code carries no meaning in this binding.
  - No text or binary record read after an endpoint's own close or FIN, or
    after the peer's close, FIN or reset, is acted on, and nothing past a
    record refused with a lane error or on an ended direction is read, so a
    close there does not change what the endpoint reports.
  - An endpoint that finds a lane error sends its code on both RESET_STREAM
    and STOP_SENDING, never resetting a direction it finished with FIN unless
    the peer asks with STOP_SENDING; an answer to STOP_SENDING should copy the
    code, as QUIC recommends. The new `NO_ERROR` (`0x00`) closes a direction of
    a lane that is already closing and is what the W3C API sends when no code
    is given. A reset carries no close code.
  - Of the checks on received bytes, only the record layer's reset the lane:
    a malformed inner message is handled as on WebSocket. Crossing a pending
    bound always resets, and section 6.4's drop under backpressure does not
    apply on this carriage.

- **Section 15 says what a sender does with an oversized message, and what
  the pending bounds count.** PROTOCOL.md 15.1, 15.2, 15.3, 15.5, 15.6 and
  appendices C.6 and D:
  - A sender holding a message larger than it may emit resets the lane with
    `RECORD_TOO_LARGE` (`senderOverBoundError`) instead of emitting,
    dropping or splitting it. Recovery never replays such a message and never
    gap-fills past it: it answers with section 8.1's truncation, placed as
    "Section 15 places a recovery's truncation" and "Section 15 truncates a
    gap-fill of ordinary frames by its recovery window" describe, so the
    client re-snapshots. Outside a recovery window for its room, a relayed
    `game` event whose fan-out is too large for the lane is not delivered to
    that subscriber, as the datagram carriage already treats an over-size
    event, and the room `seq` shows the gap.
  - A byte stays pending until the transport has sent it, acknowledged or
    not; an endpoint whose stack does not show that counts until the write
    settles, and one whose stack reports only acknowledgement keeps one
    combined bound of at least 2 MiB. An endpoint may also bound pending
    records per session, at no fewer than 65,536 (`minimumPendingRecords`, the
    byte floor over 16); a close record counts against neither bound. A
    server must bound bytes sent but not yet acknowledged, at no less than 1 MiB
    (`minimumServerUnacknowledgedBytes`), and a client should. An empty text
    or binary record is a message to every per-message limit; a close record
    is not.
  - The lane is the first client-initiated bidirectional stream the server's
    stack hands it and the server does not refuse, and the client opens it
    only after the successful response. A server that can tell a stream
    arrived earlier may refuse it with `STREAM_LIMIT`, and the session then
    has no lane.

- **Section 15 places a recovery's truncation.** PROTOCOL.md 15.1, 15.6 and
  C.6, `protocol.schema.json`, `test-vectors/webtransport-stream.json`:
  - On `__replay:{topic}` neither the over-bound `msg` nor any later `msg` of
    that recovery is written, and its `end` carries `truncated:true`; a cut
    `replay` request always ends that way. If a resume's own gap-fill there,
    with or without a `reqId`, has written no `end` by its request's answer,
    the standalone `truncated` goes just before that answer and no `end`
    follows.
  - A server never forms a `batch` record over the bound (an event larger than
    the sender may emit goes out as a bare data-event in its place), and an
    undelivered `game.fanout:1` record is dropped for 6.7. 15.6 now says the
    binding leaves out a message only where 15.1 withholds it, cuts it from a
    `__replay:` recovery, drops the `end` of a cut gap-fill whose standalone
    `truncated` came first, or does not deliver it.

- **Section 15 truncates a gap-fill of ordinary frames by its recovery
  window.** PROTOCOL.md 15.1, 15.3 and 15.5: a window belongs to one request
  that asks to recover the topic. It opens when the server takes the request
  up, before it awaits any authorization or resume hook, for every such
  request it answers with `subscribed`, `subscribe-denied` or `resumed`,
  whether or not it can recover the topic. A refused or silent request, a
  malformed `recover`, or a `resume` frame the server does not act on opens
  none. It closes only with that request's answer, which the server must
  give unless the lane ends first. From the first over-bound sequenced
  frame while a window is open, live and relayed `game` frames included,
  every sequenced frame for the topic is withheld until no window remains:
  `batch` records go out without them, a withheld `0x03` record counts as
  dropped for 6.4 and 6.7, and `wire-id` frames are never withheld. Every
  answer that closes a window during the hold gets one standalone
  `truncated` for each held topic whose window it closes, in an unbroken
  run immediately before it (any order for several topics, after any
  `wire-id` queued before the run).
  Each answer's gap-fill still precedes it, as section 11 promises. The
  server admits the complete event run and answer to its send queue and
  closes the answered windows as one step with respect to frame handling,
  before transport transmission; no frame is handled between the run and
  closure. A window still open a bounded time after the later of the hold's
  start and its own opening resets the lane; the bound should be no shorter
  than a request's hooks may take together. The hold never covers an
  unsequenced frame (an over-bound one resets the lane), and a gap-fill
  frame with no window open resets on an over-bound message.

- **Section 15 says what a stream client does with a truncation.** PROTOCOL.md
  15.7, 8 and 8.1: a client that recovers topics drops a topic's offset and
  surfaces the truncation on a standalone `truncated` or on an `end`
  carrying `truncated:true`, even without a section 8 plugin. After a
  `RECORD_TOO_LARGE` reset, whichever side reset the lane, it drops the
  offset of every topic whose `recover` subscribe or `resume` frame it had
  not seen answered and surfaces a truncation for each, so the next session
  re-snapshots those topics rather than replaying that recovery. A lower
  client receiver limit can first reset live delivery, then reset recovery
  on the next session; the second reset drops the unanswered recovery
  offset. A topic counts as answered only once the client has read an
  answer for every time a subscribe carrying a `ref`
  named it, since a `ref` can be reused; a `replay` request does not count,
  and a refused request stays unanswered. It takes a topic's offset only
  from frames a reliable lane or a WebSocket carries, never from `__replay:`
  events or datagrams. 8.1's client action names both forms of `truncated`,
  a `replay` request's own `end` included, says a standalone `truncated` can
  arrive with no `end`, and shows that a reqId-less `end` can be `null`.
  A terminal `end`, `denied` or `rehydrate` ends only that recovery's
  `msg` stream; a client still processes a later standalone `truncated`
  before the core answer. Section 8 says a client that recovers sees
  `__replay:` events whether or not it uses a plugin.

- **The section 15 vectors carry recovery transcripts.**
  `recoveryTruncation` in `test-vectors/webtransport-stream.json` holds 46
  transcripts. Each pairs the client's requests, with the topics each opens a
  recovery window for, with what the server would write and what it does
  write; each answer names the request it answers, a `__replay:` event of a
  resume's own gap-fill names that request, with or without a `reqId` (the
  standalone events the rule adds name none), and a `0x03` record of a
  degrading capability carries, unless over-bound, the data-event it stands
  for. They cover every kind of window, an epoch that does not match,
  overlapping and successive windows, answers to other requests and resume
  frames answered out of order, refused and non-recovering requests, `batch`
  and `0x03` records, stateful and per-room `game.fanout:1` degradation, a
  `wire-id` inside a hold, unsequenced frames, resume gap-fills on `__replay:`
  cut with and without an `end` and with and without a `reqId`, two of them
  cut at once, a cut answered during a hold, one answer closing windows for
  two topics, a replay cut inside another request's window, a replay running
  beside a hold, relayed `game` events inside and outside a window, a hold
  that outlasts its bound, a bound that runs out with no hold on, a message
  exactly at the bound, and the lane resets for over-bound frames neither
  exception covers.

- **The section 15 recovery transcripts are checked against a model of the
  rule.** `test/protocol-schema.test.js` checks them against its own model,
  with one coverage check per case and a check that each transcript is one
  consistent history: no seq missing for a topic, each topic's seq rising, and
  each recovery's first frame continuing from its offset. It also pins every
  sentence of the two 15.1 bullets the rule lives in.
  `test/client-real.test.js` feeds two cases' written frames to the bundled
  client. The first case makes it stop presenting the offset from before
  the hole; leaving the event out keeps that offset. The case with an epoch
  mismatch makes it resume from live frames under the epoch the ack reports.

- **The request target is checked on every route.** `invalidRequestTarget`
  (utils/request-target.js) refuses a path or query carrying a byte outside
  0x21-0x7E or a `#`. The catch-all asks it where it reads the path, before
  the built-asset lookup; the route wrapper asks it for every other route; the
  WebSocket upgrade asks it first in its handshake verdict, counted as
  `malformed_handshake`. `createTestServer` mirrors the route wrapper and the
  upgrade; the dev plugin's upgrade asks it of `req.url` and refuses a raw
  path other than the WebSocket path's own spelling, and its auth mount asks
  it too. `bench/40-request-target-guard-ab.mjs` puts the query read and the
  scan inside the noise band of a built-asset answer on quiet runs: -0.12%
  against a control drift of -2.49%, and +1.28% against +2.07%.
  `test/request-target-real.test.js` pins the prerendered, built-asset and
  exact-route lanes and the test server, `test/ws-handshake-real.test.js` the
  handshake on all three surfaces, and the raw-byte case in
  `test/http-request-lanes.test.js` now expects 400.

- **The send-gate window ramps from its knee.** `leaseGrantSize` scales the
  heap arm by `(1 - ratio) / (1 - 0.7)` above the 0.7 knee, where it
  multiplied by `1 - ratio` and so jumped from 1 to 0.3 at the knee. The knee
  stays below the MEMORY threshold on purpose, as backpressure before the
  alarm, and the sizer's documentation says so. `test/lease-flow.test.js`
  pins the ramp (never a step, full at the knee) and
  `test/pressure-sampler-isolation.test.js` pins half the base at the shipped
  MEMORY threshold.

- **One handshake rule on every surface.** `webSocketHandshakeRefusal`
  (utils/ws-handshake.js) reads how many Upgrade, key and version lines
  arrived, whether any Connection line lists `upgrade`, and the first value of
  each. It answers 400 unless there is one Upgrade line and it is `websocket`,
  a Connection lists `upgrade`, there is one key and it is the canonical
  base64 of 16 octets, and there is at most one version line; it answers 426
  with `Sec-WebSocket-Version: 13` for any version but 13. Case folding and
  trimming are ASCII-only. The production and test-server upgrade handlers
  read the lines in one walk ahead of every capacity answer, since a repeated
  line is what a lookup cannot see. The GET route on the WebSocket path is now
  always registered: it refuses an attempted upgrade uWS yields past `ws()` (a
  key that is not 24 characters, or a websocket Upgrade with none) and yields a
  plain GET on with `req.setYield`, which the request metrics still count
  once. `vite dev` reads `rawHeaders` in its upgrade listener and refuses an
  attempted upgrade that arrives as a plain request in a middleware. The rule
  costs 38 ns, and 133 ns with the read of nine header lines under Node.
  `test/ws-handshake-real.test.js` drives the native runtime's raw-socket
  cases against all three surfaces and pins the order against capacity under
  siege. The simulator runs the test server's upgrade route, so its clients
  now send a conforming handshake (the RFC 6455 sample key, fixed so a run
  stays a function of its seed), and headers a scenario passes to `connect`
  replace any of it; the golden corpus reproduces unchanged.

- **`ws.end()` follows one close rule on every surface.** `closeFrameReason`
  (utils/close-frame.js) takes the code only from 1000-1003, 1007-1014 and
  3000-4999 as an integer number, and the reason as a string or UTF-8 bytes,
  shortened past 123 bytes back to a character boundary; a string of 41
  well-formed units or fewer passes through untouched. `guardCloseFrames`
  installs it at the start of `open`, in the production handler and in
  `createTestServer`, as a non-enumerable `end` on the socket itself - uWS
  hands the application that object as its user data - so every `end()`, the
  application's and the runtime's own, goes through it, and the transport's
  shared prototype and any other uWS server in the process are left alone. The `vite dev` socket wrapper and the simulator's socket
  double apply the same rule; the dev wrapper's `close()` now terminates, and
  the double reports 0 to the server's close handler and 1005 to the peer for
  a close with no code, as uWS does. The test server's `worker-flap` chaos
  scenario checks its code and reason once, before it closes anything.
  `test/close-frame.test.js` pins the rule; `test/close-frame-real.test.js`
  drives each shape through a real client on all three surfaces and fails on
  each of them with its half of the change removed.

- **The roadmap, claim register, decision records, desync coverage matrix and
  the release pages of earlier prereleases leave the repository and the npm
  package.** `ROADMAP.md`, `docs/claim-register.md`, `docs/decisions/`,
  `docs/desync-coverage.md` and `docs/releases/0.6.0-next.91.md` to `.95.md`
  are gone. The stable-promotion exit contract now sits in `docs/releasing.md`
  in front of the steps that depend on it, the persistence, release-coupling
  and family memory-pressure rules are stated in `docs/architecture.md`, and
  each README Measured or Guarantee block names the suite or bench behind it;
  every Measured block states the date, runtime and host it ran on, or the
  table it shares them with. Nothing else the removed files held is carried
  over. `docs/releases/` keeps only the current release page:
  `node scripts/check-release-notes.js --write` removes the pages of earlier
  releases, the check refuses anything else there except `.DS_Store`, and
  every summary stays in this file. Pinned by `test/readme-claims.test.js`,
  `test/release-pages-cli.test.js` and the memory-pressure case of
  `test/architecture-docs.test.js`.

### Fixed

- Vite development rejects authentication endpoint preflights before app-wide CORS can approve them. Exact custom auth paths retain the production `405` response without changing CORS on other routes.

- `createTestServer` and Vite development subscription registries no longer charge or release a production worker's subscription total when both are loaded in one process; their memberships settle with the connection on close.

- Every `426` from production, `createTestServer` and Vite development, including the plain-navigation `426` on the WebSocket path, carries `Upgrade: websocket` and `Connection: Upgrade`.

- Non-string `envPrefix` values fail adapter configuration instead of producing different environment lookups in development and production. The development config-file fallback is covered through handler, metrics and origin behavior.

- Subscription-pressure documentation defines the per-connection mean, concentrated membership costs, and the separate controls for pressure signals and subscription admission.

- Retire wire topic IDs when their announcement is refused, so another codec on the same connection announces a fresh ID before sending binary. The testing server follows the same rule.

- `platform.trace.withContext(null, fn)` clears inherited trace context across async work and suppresses the connection fallback. Development and testing expose the same context boundary.

- File-descriptor verification boots the generated server and checks low-limit warnings, exported gauges, and platform-specific metric availability.

- Metric-label checks cover resource-growth probe names and detect instrument emitters in previously untested modules.

- Runtime proxy warnings name the configured environment prefix in their explanations and suggested address, hop-depth, and trusted-proxy settings.

- Module-level onRequest handlers and pending once listeners now follow a later explicit connect(), so replacing a connection ended with close() preserves listeners that are still active, while cleanup remains effective during replacement, including removal triggered by a callback, and removed listeners cannot reappear on the new connection.

- Server-managed topic ownership now applies even when an ordinary listener attached first, and queued, retry, and reconnect subscription frames respect the current owner, so a frame prepared before the server claimed ownership no longer sends a redundant client subscription or bypasses the topic authorization model.

- Ready response reads resume within the current microtask checkpoint, preserving already-available body data when another request follows on the same connection, while one shared check-phase deadline still bounds deferred prefixes, and released deadlines are cancelled, so ready streams avoid unnecessary scheduling while deferred bodies retain their memory bound.

- The nginx WebSocket location matches its configured path exactly. Protocol conformance assertions retain an independent complete-paragraph oracle for unanswered recovery offsets. README growth requires an explicit old/new-limit record and full-history validation; publication records bind all immutable identity fields to pins recorded from npm metadata.

- Release validation preserves every shell command boundary, and release preparation rejects invalid event context before querying Git; regressions cover split publish flags and missing Git. JSDoc is attached to the declaration it describes, and shared projection comments state current matching rules.

- Legacy diagnostic parsing attributes `svelte-adapter-bunserve`, `adapter-bunserve`, and valid `svelte-adapter-bunserve/<component>` prefixes to the Bun adapter. Tenancy documentation distinguishes tenant identity and metadata from separately configured admission budgets.

- The smooth client paints the frame that ends a local correction or sweep, so a locally driven entity comes to rest on its settled position instead of where the last frame before the motion ended left it.

- Presence and cursor client stores that use the shared connection stay offline after `close()` until an explicit `connect()` starts a replacement session.

- The replay plugin client resumes an unanswered replay request after reconnection, including an explicit `connect()` that replaces a closed connection, from the last delivered replay sequence.

- Vite development `platform.requestTopic` sends to the adapter's socket wrappers and skips members that are no longer open, as production and `createTestServer` do, and development `publishBatched` no longer counts topic broadcasts in a connection's direct-send counters.

- Harness checks cover real CLI rejection, equals-form flags, deterministic module isolation and cached documentation analysis while retaining integration controls.

- Native handshake tests require an actual 101. Native response closing and same-buffer pipelining limitations are documented in the architecture guide; setting Connection: close does not prove later buffered requests were never dispatched.

- The architecture guide defines how an adapter that exposes native OS memory notifications uses them: as sampling hints that the next normally scheduled pressure tick consumes, refreshing cgroup membership discovery before it reads the memory walls, never as an extra sample or a saturation reading.

- Subscription pressure is the mean of landed subscriptions per live connection, compared with the configured `subscriberRatio` threshold and not clipped per connection; per-connection admission limits bound individual consumers separately.

- **Cursor mount failures release lifecycle ownership.** A canvas worker mount that fails during initialization now releases its status subscription, motion listeners and mount references before surfacing the error, so another mount can proceed when the canvas permits it and an old teardown cannot accidentally stop the replacement mount. Normal shared mounts and idempotent cleanup remain supported; asynchronous failures are reported after cleanup.

- **Recovery authorization agrees across development and testing.** Development and test transports now refuse a recovery subscribe batch without a reference just as production does, and development rechecks subscription eligibility after an awaited recovery hook, preventing a revoked subscription from being admitted merely because it was allowed before the asynchronous work began. Reference zero remains valid; ordinary non-recovery subscription behavior is unchanged.

- **Plugin input failures are isolated at their entry point.** Presence and cursor reject a topic the wire encoder cannot carry before changing their state, and a failing topic in a scheduled presence or cursor callback no longer prevents the remaining topics from being processed, so one bad topic cannot stop heartbeats, diffs or cursor ticks for the others. Valid inputs retain their behavior; invalid inputs fail before side effects.

- **Serialization failures leave publish sequence state unchanged.** publish with data that JSON cannot represent, and the failing entry of publishBatched, now fail before assigning a topic sequence or mutating replay bookkeeping, so the next successful publish receives the next valid sequence and connected clients do not observe a fabricated delivery gap caused by a rejected application value. Valid publish payloads and explicit sequence handling retain their existing wire format.

- **Connection setup failures release admitted capacity.** An allocation or registration failure after an accepted WebSocket handshake in production now closes that socket with a server-error code, emits a structured setup-failure event and releases its admission capacity, allowing another connection to enter without invoking an application close hook for an open hook that never ran. Application hook failures keep their existing handling; structural invariant failures remain fatal.

- **Reused upgrade data cannot retain connection internals.** An upgrade hook can reuse its application data object across connections without carrying adapter-owned slots into a later socket, because each accepted upgrade copies enumerable application properties while omitting internal connection symbols before reading their values and initializing fresh connection state. Own enumerable string and application-symbol properties are preserved without mutating the source object.

- **Throttling preserves finite retry budgets.** A throttling response now advances only the reconnect delay while the finite retry budget counts actual attempts, so a client with a small maxReconnectAttempts value can retry after a temporary rate limit instead of immediately exhausting attempts that it never made. Authentication and socket-opening attempts each remain bounded at fifteen seconds; there is no overall reconnect deadline.

- **Documentation and contract checks match the shipped runtime.** Client reconnect defaults and authentication retry outcomes match the implementation; cache descriptions identify insertion-order eviction; sequence tests explain the current arity contract; strict TypeScript consumers pin readonly numeric assertion maps; metric-label checks drive actual instrumented terminal paths; release instructions separate the frozen source from subsequent ledger bookkeeping and merge stable hotfixes before tagging.

- **Memory sampling follows changing container limits.** Each pressure sample reads the current cgroup limits, so changing a container limit takes effect without restarting the worker, while periodic membership discovery and an immediate retry when a remembered group disappears keep subsequent samples attached to the current hierarchy. Transient read failures retain the last successful limit; removing a limit clears it after a successful unlimited reading. The additional file reads run on the sampling tick, outside the frame path.

- **Presence identity ignores inherited properties.** A configured identity field now groups connections only when the data object owns that field, so prototype properties no longer collapse unrelated connections into one presence member and a missing identity continues to fall back to the individual connection. Own fields retain their grouping behavior; a missing, null or inherited field uses the connection identity.

- **Long CRDT reconciliation intervals remain long.** Finite reconciliation delays above the JavaScript timer limit are capped at 2147483647 milliseconds instead of overflowing into a rapid background loop, preventing unexpectedly frequent synchronization requests while preserving ordinary intervals, the default cadence, and the explicit zero setting that disables reconciliation. Normal delays and invalid-value defaults are unchanged.

- **Simulations report swallowed framework assertions.** Framework assertion counters contribute deterministic invariant violations from initialization through teardown, even when application hooks catch the thrown assertion, so a simulation can no longer report a clean run merely because a hook swallowed a failure before the scenario observed it. Only assertions raised during the current run count; existing violations and replay behavior are retained.

- **Invalid admin responses produce a valid server error.** Returning Response.error() from an admin hook now sends a valid HTTP 500 response rather than passing its zero status to the native response writer, preserving valid HTTP framing and allowing the server to answer the next request after the failed hook. HEAD errors omit the response body; valid admin responses keep their existing behavior.

- **TLS error reporters cannot interrupt recovery cleanup.** A throwing error callback no longer escapes when a certificate watch is lost or interrupts the reload broadcast after a certificate read fails, allowing watcher cleanup to finish and every worker to receive its reload request while the prior certificate identity remains available. Lost watchers close once, workers still receive reload requests, and the last known certificate identity is retained on read failure.

- Document bounded-memory static delivery and pin its Linux HTTP pipelining behavior, including a complete single-request control and a truncated pipelined response.

- Test static date eligibility independently of filesystem timestamp ranges and compare native responses with the actual stored file time.

- Static text release guidance now explains HTTP charset precedence and the required conversion of legacy-encoded assets, since staticHeaders cannot override Content-Type.

- The release-note CLI now rejects consumer summaries whose categories are not grouped in Added, Changed, Fixed order, so the standard repository checks enforce the same ordering as the copy regression suite.

- Cookie serialization rejects unpaired UTF-16 surrogates in names, raw values, domains and paths before relative URL normalization. Expires accepts only finite native Date values and formats them through the native Date method, preventing duck-typed or overridden formatters from supplying header bytes. Valid paired Unicode and normal cookie defaults remain unchanged.

- Deferred coalesced serialization failures now reach the operational event sink with a stable error ID, connection request ID, private identifier references and bounded error details; throwing or rejecting observers cannot interrupt draining.

- Request body cancellation stops both preallocated and streaming native upload callbacks before they copy or enqueue later chunks. Payload-limit errors use a private identity brand so hostile application rejection objects cannot throw during auth or SSR failure classification.

- Static `If-None-Match` uses weak comparison against the selected representation, so its quoted tag revalidates with or without `W/`, including lists. `If-Match` retains exact issued-tag matching across codings; real GET and HEAD regressions cover the independent policies and precedence.

- Local smooth reconciliation applies the existing speed-snap policy to authoritative placements. A detected jump clears correction and tick-sweep offsets while retaining the unacknowledged replay tail; full sync resets the recent command-speed baseline.

- Global client stores and binary ingress handles follow an explicitly reopened connection, preserving accumulated helpers across logout/login. Store access and plugin construction after permanent close stay offline until connect() is called.

- Reconnecting clients keep the requested recovery offset until the matching topic acknowledgement completes the gap-fill. Live frames still reach listeners, but an interrupted recovery cannot move its next request past history it never received.

- Recovery markers clear stale topic offsets without losing their sequence-space identity. Both truncation forms and denials retain the epoch, relay gaps keep the old generation for a safe mismatch, and rehydrate records its announced generation.

- Replay stores report a standalone truncation marker while their request is outstanding, once per replay, including when the end marker repeats the signal. Request IDs still isolate concurrent replay responses.

- SSR, authentication, admin and testing admin response relays strip upstream Transfer-Encoding because their writers choose the framing. Anonymous HEAD bypasses SSR body deduplication and cancels without pulling content; real HTTP parser and gated-body controls cover both paths.

- Response readers retain ready finite bodies but hand a pending read into streaming after one event-loop check-phase allowance per buffered prefix, keeping deferred first bytes independent of later body work. Active response cancellation belongs to the socket lifetime, including fully received POST requests.

- SSR response streams preserve string, ArrayBuffer and offset-view bytes on both shared and direct requests. Strings count toward the dedup cap and qualify for normal compression; invalid chunks cancel their source and fail instead of returning corrupt or empty bodies.

- Static filename regression coverage now exercises browser-encoded spaces, hyphens and parentheses over real GET and HEAD requests, including traversal and double-decoding controls.

- Large static responses resume from the shared cache under socket backpressure, avoiding a full unsent-body copy for every slow reader while preserving complete ranges and encoded bytes.

- Static plain text, CSV, Markdown, HTML, CSS, JavaScript, calendar, WebVTT, and YAML responses declare UTF-8 so non-ASCII text decodes correctly. XML and RTF retain their own encoding declarations.

- HTTP responses use the native Date field once, including static conditional and range responses and app-supplied SSR, auth, and admin Responses. The redundant date-header timer is removed.
- Testing admin Responses also omit application-supplied Date, matching the native production writer; GET and HEAD carry one native Date while preserving other headers.

- Static date preconditions accept only valid HTTP dates, including obsolete date forms and their rolling two-digit year boundary. ISO and free-form dates are ignored.

- Static files with future or pre-1900 modification times omit Last-Modified and use ETags for revalidation, so a skewed build cannot supply an invalid date validator.

- `sendCoalesced` contains reentrant sends from `toJSON`, discards superseded frames before sending, and retains newer queued values when a send encounters backpressure.

- `sendCoalesced` rejects invalid topic and event names before queueing, even on a backpressured socket, and preserves an existing value for the same key. Envelope construction failures are contained when the queue drains.

- `sendCoalesced` drops and reports every thrown serialization value, including strings and null, instead of embedding thrown strings as malformed JSON. Values flushed immediately still throw to their caller.

- Directed sends refused by native backpressure no longer increase close-hook message or byte counters. Queued frames remain counted across production and testing, including wire batches, filtered sends, reconnect advice, game delivery and requests.

- Test-server wire broadcasts no longer inflate close-hook traffic counters; directed sends and wire-id announcements remain counted, including with outbound fault injection.
- Test-server topic broadcasts and packed batches also remain outside close-hook traffic counters when outbound fault injection walks individual subscribers; delivery, filtering, drops, and delays retain their existing behavior.

- Consumer release guidance now distinguishes accepted directed sends, dropped native frames, and uncounted topic broadcasts, including testing fault injection.

- Document and verify that trusted server subscription APIs accept system topics through the app hook; client wire subscriptions keep their existing guard. Real-I/O tests cover allowed and denied subscriptions and authorization-only checks on production and testing servers.

- Close hooks receive an empty subscription Set when a connection's subscription registry is corrupt, preserving safe teardown on production, testing and Vite.

- The raw subscription-accounting control removes its deliberately uncharged membership before closing, so it leaves the worker counters balanced.

- Synthetic subscription-registry tests isolate their accounting callback, preserving real server counters when the suites run together.

- Vite subscriber iteration passes the adapter socket and its user data to callbacks, so matching subscribers can be inspected and sent messages without throwing.

- Pending hook-installed subscriptions no longer count as completed server grants. Server re-grants authorize the membership before acknowledging it, and wire, observer and resume gates reject unconfirmed membership.
- Subscription API documentation distinguishes confirmed idempotent grants from held membership installed by an awaiting hook, which requires another authorization decision.

- A revoked subscribe cannot disclose recover history through membership installed by its own hook. Single and batch recover paths retain legitimate server re-grants.
- Consumer release notes document the revoked-recovery history boundary and the continued recovery behavior after a legitimate server re-grant.

- The test server checks the final subscribe gate before recording a grant, matching production and development when authorization changes during an async hook.

- The export type gate rejects JavaScript subpaths without declarations and
  follows runtime and declaration star re-exports, including cycles and
  ambiguous names, instead of silently skipping those public surfaces.

- Self-initiated client socket closes report `disconnected` immediately, even
  while the browser's close event is pending. `send()` returns true for local
  admission and false for a disconnected or paused socket; serialization and
  transport exceptions propagate. Late callbacks cannot overwrite a replacement
  connection's state or subscription retries.

- **Vite upgrade lifetime.** The real HTTP upgrade listener routes by the raw
  target, refuses malformed targets and path aliases with 400, and owns socket
  errors before awaiting handler loading or the application hook. Disconnects
  stop admission after either await; the event callback contains other failures
  to that socket. Raw TCP and TLS tests verify refusals followed by successful
  upgrades, and TCP resets during both asynchronous waits leave the server serving.
- **Vite authentication request bodies.** The hook receives a bounded request
  stream without waiting for body completion. Declared lengths over 64 KiB are
  rejected before invocation; consumed bytes past the cap raise the same
  `PayloadTooLargeError` as production. Ignored remainders are drained after the
  answer so HTTP/2 streams can complete. Real built-runtime and Vite tests pin
  ignored chunked and stalled bodies, exact-cap reads, over-cap reads, HTTP/2
  completion, and disconnects before and during a body read.
- Documentation-map checks analyze self-contained appended HTML fixtures
  without repeating the unchanged README ownership walk. Full-document checks
  retain coverage of parser context while root attributes, executable markup
  and navigation cases use the ordinary test deadline.

- **Authentication body reads settle when the client disconnects.** The auth
  route invokes the body's failure callback from its abort handler, matching
  the SSR and admin routes. Real TCP resets cover declared-length and chunked
  text, JSON and form reads, hook rejection, and return of pooled request state.

- The bundled client's auth POST sends `x-requested-with: XMLHttpRequest`,
  matching the existing origin guard. A real client and built runtime pin
  successful preflight and WebSocket connection without `Origin` or
  `Sec-Fetch-Site`; the server still refuses a missing or unrecognized header
  when no other configured origin signal accepts the request.
- Auth rate-limit refusals round the configured window up before adding
  `Retry-After` jitter. Built-runtime HTTP tests cover fractional windows and
  retain the default whole-second range; rate accounting itself is unchanged.

- The Vite plugin resolves `envPrefix` from the adapter metadata before
  reading its `ORIGIN` pin, including direct `sveltekit(config)` setups and
  the older config-file fallback. Real dev HTTP and WebSocket requests cover
  the prefixed pin and a conflicting bare variable, including the
  authentication hook's request URL and both same-origin gates.
- A prefixed built fixture now exercises the proxy warning and SSR
  `ADDRESS_HEADER` / `XFF_DEPTH` diagnostics. The real-runtime test helper
  applies, scrubs, compares and restores that variant's prefixed environment
  while callers keep unprefixed names; real requests verify inherited body
  limits are scrubbed and unrelated bare variables remain unchanged.

- **The handshake case-folding regression reaches the character comparison.**
  Its Kelvin-sign input has the same length as `websocket` and is explicitly
  shown to lowercase to that token, so a Unicode-folding implementation fails.

- **sendWireBatch validates encoded payloads before allocating a wire id.**
  `src/runtime/handler/platform.js` and `src/testing.js` reject non-nullish
  results other than `Uint8Array` on the batch and per-entry paths. The check
  accepts byte-array views across realms and `Buffer` without copying them.
  Invalid results throw `TypeError`; codec exceptions, nullish fallback and
  valid delivery keep their existing behavior. The isolated real-socket cases
  in `test/send-wire-batch-payload.test.js` exercise both runtimes and check
  the delivered binding, payload bytes, partial delivery and refusal boundary.

- **Wire send and publish paths validate codec results before binary admission.**
  `sendWire`, both stateful `publishWire` branches, the shared stateless encode
  helper and stateful batch/per-entry delivery reject non-nullish results that
  are not `Uint8Array` values before allocating a wire id or building a frame.
  The production and testing paths use native brand checks without copying
  payloads. Real-socket tests cover all eight send/publish branches, original
  exceptions, nullish fallback and deliveries completed before a later failure.

- **Presence updates with an empty folded identity name:** the default guard
  compares the exact configured key when lowercasing and retaining only ASCII
  letters and digits leaves an empty name. A key such as `用户` no longer
  reserves unrelated Unicode-only or punctuation-only fields. Nonempty folds
  retain their existing aliases, including Unicode letters that lowercase to
  ASCII, and the fold is computed once per tracker. Reserved-field warnings
  distinguish the exact empty-fold key from unrelated names. Other sensitive
  and structural guards and the explicit client allowlist remain unchanged.
  Real WebSocket tests cover delivered diffs and fresh snapshots, Unicode case
  distinctions, punctuation-only keys, non-ASCII aliases with a nonempty fold,
  warning eligibility, and default and explicit client update permissions.

- **HTTP/1.1 on nginx page routes:** the catch-all example explicitly sets
  `proxy_http_version 1.1` and clears the upstream `Connection` header. The
  text states that uWS answers HTTP/1.0 with 505 and links nginx's documented
  change from an HTTP/1.0 default before 1.29.7. A real production fixture
  answered raw HTTP/1.0 with 505 and HTTP/1.1 with 200.
- **Cookie-refresh attribution:** both handshake-cookie explanations now
  describe the deployed client and intermediary dependency without naming a
  vendor as the cause of a failed handshake. The HTTP `authenticate` path
  remains recommended, and its implementation and build-time warning are
  unchanged. The protocol reference permits cookies on the handshake.
- **Measured control-egress examples:** README and control-budget comments no
  longer call a numeric-reference overflow batch the worst case. On the production
  runtime, an 8,191-byte frame with ref 1 delivered 2,496 replies totaling
  177,042 payload bytes (21.6x); a 128-character ASCII ref delivered 2,453
  replies totaling 490,383 bytes (59.9x). Longer refs can amplify further.
  Counts exclude welcome and transport framing; the 4 MiB per 10-second
  ceiling and close code 4429 do not change.

- **Publish and send return contracts describe local outcomes.** Corrected
  `platform.send`'s reversed 0/1 status names and `platform.publish`'s delivery
  wording in the declarations. `docs/architecture.md` records the decision
  against a separate asynchronous receipt API and distinguishes native local
  status, worker relay scheduling, and application acknowledgements. Runtime
  behavior and signatures are unchanged.

- **Bodyless HTTP lengths are validated before reaching uWS.** `endBodyless`
  accepts only non-negative safe integers from its existing decimal-prefix
  parser, preserving `42abc` as 42. Invalid lengths are omitted on 304 and
  HEAD. The auth and SSR writers reject invalid final Response statuses before
  writing application headers or cookies. Raw HTTP tests cover both writers,
  HEAD with and without an application body, boundary lengths, and status 0.

- **Immutable static assets evaluate request preconditions.** Existence
  wildcards work without an emitted ETag, in the same precedence order as
  mutable assets; empty list elements cannot match an absent validator. Real
  GET and HEAD requests cover identity, brotli and gzip, conditional metadata,
  unchanged normal responses, precedence and missing date validators.

- **Hook containment survives a throwing console logger.** The message and
  lifecycle failure paths guard their diagnostic calls independently of closing
  the connection. Real built-runtime, test-server and dev-server regressions
  exercise synchronous throws and rejected hooks with a failing logger; the
  built drain case uses actual socket backpressure. A real control flood also
  verifies the existing protected diagnostic path still closes with 4429 when
  both warning and error logging throw.

- Request-lane readiness tests use an isolated fixture lifecycle so serial suites cannot inherit a previously closed runtime.

- Extra-entry chunk matching resolves real paths on both sides, with an
  absolute-path fallback for virtual or unreadable IDs. A real Rollup build
  through a directory junction proves sanitized, colliding names all execute
  in startup order.
- On Windows, an encoded GET or HEAD containing a reserved filesystem
  character may serve an exact in-memory static index entry. The exception
  follows reserved mount checks and precedes prerendered routing; unindexed
  short names and alternate streams still receive 400. Real HTTP checks cover
  Unicode tilde names, encoded tildes, HEAD, methods and reserved admin paths.
- Prerendered clean paths receive collision-safe composed aliases together
  with directory-style redirect metadata. A later real name removes any
  generated alias and its slash policy. Real disk indexing and HTTP requests
  cover file and directory output, base roots, both collision orders and
  normalization to plain ASCII.
- **`vite dev` accepts `server.https` requests as production does.** The
  auth and upgrade origin checks pass `isTls` from `req.socket.encrypted`;
  they passed `false`, so under `server.https`, where Vite terminates TLS as
  production does under SSL_CERT, the same-origin rule expected an `http://`
  Origin and refused the browser's. `http1Headers` (src/vite.js) drops the
  pseudo-headers node's http2 compatibility layer leaves in `req.headers` and
  takes `host` from `:authority`, as SvelteKit's `getRequest` does; the auth
  and dashboard middlewares read their headers through it. Answering over
  HTTP/2, the auth lane leaves out of the hook's Response the
  connection-specific headers HTTP/2 does not carry
  (`connectionSpecificHeader`), on most of which node's http2 layer throws
  when the response is written; over HTTP/1.1 they are written. Header
  values and cookies with text past ASCII go to node as their UTF-8 bytes
  (`wireValue`), which is what uWS writes; node takes one byte per
  character, refusing one past U+00FF over HTTP/1.1 and keeping only its low
  byte over HTTP/2.

- **`vite dev`'s auth lane writes a hook Response as production does, or
  answers 500 with nothing of the hook's on it.** Before it sets anything,
  the lane refuses a status that is not an integer from 200 to 999
  (`Response.error()` has 0, and a 1xx is no final status), reads the hook
  Response's body and, over HTTP/1.1, checks every header and Set-Cookie
  value with node's own validator, so a body that fails or a value node
  refuses answers the catch's 500 with nothing of the hook's on it; over
  HTTP/2 a status from 600 up is refused as it is set, with the same 500.
  What node's HTTP/1.1 writer refuses only as it writes the response, such
  as a `trailer` on a response it does not chunk, closes the connection,
  because `res` then holds the hook's answer. A 304 keeps the
  `content-length` the hook declares when production's `parseInt` reads it
  as a non-negative safe integer; every other length is the body's own. A
  client that goes away during the auth POST's body ended the dev server
  through an unhandled rejection; the read's error is now caught and the
  hook does not run for that request (production runs it and drops its
  answer). A declared length past 64 KiB is answered 413 before the body
  arrives, as production answers it, and a body without one is answered 413
  the moment it crosses 64 KiB, before the hook runs; the rest of the body is
  read and dropped, so an HTTP/2 stream completes.

- **`vite dev`'s auth and dashboard mounts answer only their own paths.**
  Both read the target from `req.originalUrl`, because connect strips the
  mount from `req.url` and matches it without regard to case and with a `/`
  or `.` after it: the auth lane routes the exact path only and hands the
  hook that target, dropping the `?` of an empty query as uWS does, and the
  dashboard answers its path and the paths under it, before its loopback
  gate and method check run. `dashboard.path` loses its trailing slashes, as
  `adminPath` does, and its collision check with the WebSocket and auth
  paths ignores them on either side. `test/helpers/vite-dev.js` boots a real
  Vite dev server, on `server.https` or with a cleartext HTTP/2 listener over
  its middleware stack; `test/vite-origin-parity.test.js` and
  `test/dev-dashboard.test.js` now run on it, and
  `test/vite-dev-request-shape.test.js` holds the dev auth lane to the built
  runtime by running the fixture's own hook on both.
  `test/helpers/openssl.js` takes the openssl lookup out of
  `test/tls-reload.test.js` for both suites.

- **The Host value is held to the authority grammar where a URL is built from
  it.** `get_origin` (handler/config.js) now returns `originFromHeaders`
  (utils/origin.js), which refuses a host that is not `host [":" port]` per
  RFC 3986 (`invalidHost`, utils/request-target.js), a port header that is not
  digits and a scheme that is not `http` or `https`, throwing an
  `OriginHeaderError` that names the header and never its value. The SSR lane
  answers that 400 before the body is read, where the render catch answered
  500 and logged `runtime.ssr.failed`, and answers 400 when the URL parser
  refuses what passed (a port past 65535, a malformed `xn--` label); uWS reads
  past the unread body to the next request. The admin and auth lanes already
  answered the throw 400. `get_origin` warns once when the refused header is
  a configured one, naming it and the setting that configured it
  (`refusedHeaderSetting`), and never for the Host header itself. Built
  assets, the probes and a render under `ORIGIN` build no URL from the value
  and do not read it. `bench/43-origin-host-check-cost.mjs` puts the check at
  about 17 ns per rendered request, 43 ns behind a proxy, against about 2 us
  for the Request construction alone. `test/host-header-real.test.js` and
  `test/host-header-proxy-real.test.js` pin the SSR, admin and auth lanes and
  the configured headers on the built runtime, the latter on a variant of its
  own, and the `get_origin` unit tests now drive the shipped function instead
  of a copy of it.

- **The Origin check, the test server and `vite dev` read the Host the same
  way.** `isOriginAllowed` merges `PORT_HEADER` into the host through the
  helper `originFromHeaders` uses, and a same-origin comparison refuses a Host
  that is not an authority rather than let the merge tidy it (`a:80:`) into
  one; bench/43 puts that at about 50 ns on the roughly 420 ns check an
  upgrade or auth POST makes once. The `createTestServer` admin mirror and the
  `vite dev` auth lane apply `invalidHost`, the latter before reading the body
  and with its Request construction guarded, and under `ORIGIN` the dev auth
  lane now builds its request on that origin and reads no Host, as production
  does. It also refuses an absolute-form target, which uWS answers before any
  route: connect keeps such a target's scheme and host in front of the path
  it strips, and the scheme would land in the request URL's host.

- **Exact mounts are refused on a resolved spelling.** `registerRoute` records
  every exact path it registers except a WebSocket route's, and a route that
  yields to the application takes its path back out (`yieldsToApp`, the
  WebSocket path's GET route without an admission ceiling).
  `entersExactMount` (handler/route-registry.js) asks whether a reading of the
  target, with SvelteKit's `/__data.json`, `.html__data.json` and
  `/__route.js` suffixes stripped and a data request's
  `x-sveltekit-trailing-slash` parameter applied as its router does, is one of
  them without being the raw spelling; the parameter is parsed only when a
  mount is at stake.
  The catch-all asks it of the raw, resolved and decoded path, now for every
  app rather than only beside a mounted admin route. It parses only a path
  that can drop a segment (a dot segment, `%2e`, a backslash), not every path
  with a dot or an escape, and decodes only ASCII escapes, which cannot throw,
  so an encoded prefix spelling ending in a bad escape is judged too.
  `bench/42-resolution-gate-cost.mjs` finds the gate adding, without an admin
  route, 10-28 ns to a plain or dotted path, about 60 ns to a data request,
  about 78 ns to an escaped non-ASCII path and about 365 ns to a dot segment;
  with the admin route mounted a data request drops from 331 to 65 ns and an
  escaped path from 584 to 92 ns. `test/route-registry.test.js` pins the
  predicate, `test/request-target-real.test.js` dot segments, an encoded dot
  segment, an encoded letter and the data and route suffixes onto the probes,
  an app page and its data still served, the page one trailing slash further
  on and its data left to the app, and the WebSocket path left to the app
  without a ceiling; `test/admin-prefix-entry-real.test.js` pins resolved
  and encoded prefix spellings ending in an undecodable escape, and a raw byte
  or a fragment on the admin lane.

- **An encoded spelling of a static file's name finds it.** After the
  prerendered lookup misses, a GET or HEAD whose target carries a `%` looks
  it up decoded with `decodeURI`, as sirv decodes before its file lookup
  (`encodedStaticEntry`, handler/static-assets.js), and serves a hit through
  `serveStatic` under an `adapter.http.static` span. `cacheDir` also keys a
  name's NFC form, as sirv does, where it differs, is still not ASCII, and no
  file holds that key; a file's own name replaces such an alias.
  `test/request-target-real.test.js` serves `test/fixture/static/maß.txt` for
  `/ma%C3%9F.txt` and its lowercase escapes, refuses its raw bytes, does not
  serve `/.well-known%2Fprobe.txt` as the file behind the separator, and,
  through the built index, finds a name with a space and a name written
  decomposed, keeps an alias from shadowing a file in either walk order, and
  registers no alias that composes to ASCII.

- **The upgrade carry rides private Symbols.** The request id and trace
  context cross `res.upgrade()` on `CARRY_REQUEST_ID` and
  `CARRY_TRACE_CONTEXT` (utils/request-id.js), and the admission permit on a
  Symbol each `createConnectionPermitCarrier()` makes; all three rode string
  keys an accessor on `Object.prototype` could intercept. uWS copies every
  enumerable own property of the upgrade userData, Symbol keys included, by
  assignment, and the testing typings now say so. The permit carrier no
  longer needs its collision fallback keys. `open` records a
  `ws.request-id-carry` assertion and mints an id if one ever fails to
  arrive, on every surface.
  `test/upgrade-carry-real.test.js` boots the built server with accessors
  installed for every old key and requires the connection to open with its
  request id; `test/connection-permit-carrier.test.js` pins the carrier
  against an assignment copy.

- **A read in progress ends when the client goes.** `readBody` hands the abort
  a way to error its stream (`state.failBody`), and both lanes' `onAborted`
  call it, so a read waiting on a chunk the client will never send rejects
  instead of pending forever. `test/request-signal-real.test.js` pins it
  through a partial body whose request is released.

- **Tracked membership joins the shared cohort of the connection's own server.**
  `trackedSubscribe` and `trackedUnsubscribe` read the cohort join and leave
  from `Symbol.for` slots each surface sets on its base platform, where they
  used to call a process-wide hook the production handler installed at
  import. `createTestServer` sets its own, and the close path empties the
  connection's cohort set once it has released it, so a late leave in the
  simulator cannot release a reference twice. `test/shared-fanout.test.js`
  pins the join, a second join, the leave, two servers in one process and the
  simulator's late leave; `test/subscriptions-entry-real.test.js` pins the
  production join and leave through the public entry.

- **Every envelope builder refuses data JSON has no form for.**
  `envelopeData` (utils/epoch.js) is the `JSON.stringify` the builders already
  made plus a check that it returned a string; `completeEnvelope`,
  `completeGameEnvelope`, the production send lanes and the `vite dev`
  builders call it. Benchmarked before/after on `completeEnvelope` across three
  shapes: within run noise. `test/envelope-data.test.js` pins the helper, both
  builders and a `createTestServer` publish.

- **Extra `__` entries are imported by the file Rollup wrote.**
  `writeAndCloseRollupBundle` returns the write result, and the new
  `extraEntryImports` maps each entry to its output chunk by its source module,
  so a name Rollup sanitised still resolves; specifiers are JSON-quoted. The
  directory listing is sorted, so entries load in the same order on NTFS and
  ext4, and `docs/architecture.md` states the entry contract.
  `test/extra-entry-imports.test.js` runs a real Rollup build of `__a#b`,
  `__it's` and `__plain` and imports the generated index.

- **`CloseContext.bytesOut` documents its unit.** Binary frames count bytes and
  text frames count UTF-16 code units, the unit `topicPublishBytesPerSec`
  already documents. Exact UTF-8 was measured with `Buffer.byteLength` against
  `length` on real envelope shapes (+28 ns at 90 characters, +140 ns at 400,
  per send) and declined for a stat every send updates.

- **Each connection attempt is bounded.** `openSocket` arms a 15-second timer
  that closes a socket still `CONNECTING`, so its close event takes the
  existing reconnect path, and the auth preflight's `fetch` carries an
  `AbortSignal` on the same bound, so an abandoned preflight is a transient
  failure like a network error. Both timers are cleared when the attempt
  settles. `test/client-real.test.js` holds a handshake and a preflight open
  under fake timers and requires the retry after the bound, and fails with the
  bound removed.

- **A 429 from the auth preflight is throttling, not refusal.** The client's
  preflight classified `status >= 400 && < 500` as unauthorized and set the
  permanently-closed flag. A 429 now takes its own `throttled` outcome: the
  failure store reads `class: 'THROTTLE'`, the backoff jumps ahead as for a
  4429 close, and `scheduleReconnect` takes the parsed `Retry-After` (seconds
  or an HTTP date, capped at five minutes) as a floor under the backoff delay.
  The production preflight's 429 now writes that header. `test/client-real.test.js`
  pins the client with fake timers, and `test/auth-throttle-real.test.js` drives
  the built runtime past the budget and reads the header.

- **`sendWireBatch` returns the status of its last send in every branch.** The
  JSON fallback started its result at 1, so when the dropped binary frame was
  the final entry there was nothing left to send and the 1 was returned. The
  fallback now takes the status it continues from. `test/send-wire-batch-shed.test.js`
  drives both surfaces with a scripted socket and fails on each without it.

- **Every production platform member is declared on `Platform`.**
  `platform.assertions` was the one missing. `test/platform-type-surface.test.js`
  now reads the platform object literal with a parser and requires each of its
  members on the interface, so the next undeclared one fails a test.

- **A cut diagnostic message is trimmed again after the cut.**
  `normalizeDiagnosticMessage` (diagnostic-format.js) collapsed whitespace and
  trimmed before cutting to 512 characters, so the cut could end on a space;
  the parser compares the message with its normalized form and with the
  physical line, and refused both. `test/diagnostic-format.test.js` places a
  space at every position from 505 to 515 and requires each formatted line to
  parse as canonical, and fails at 511 without the second trim.

- **A failing `open`, `drain` or `close` hook costs one connection, not the
  worker.** The hosts call these hooks from a transport callback and never
  await them. A synchronous throw out of a uWS callback is an
  uncaughtException - the runtime's handler exits the worker, and in
  single-process mode Node exits the process - and a rejection is an
  unhandled rejection. `runOpenHook`, `runDrainHook` and `runCloseHook`
  (utils/hook-boundary.js) catch both wherever the surface calls the hook:
  open and drain close their connection with 1011, while close only logs,
  because its connection is already gone and the host's teardown after it
  must still run. The `then` read sits inside the same try as the call, so a
  returned value whose `then` getter throws is contained too. Under
  `vite dev` a throwing close hook also skipped removing the connection from
  the dev server's live maps. `test/error-registry-hook-crash.test.js` drives
  each lane against the built runtime and requires a bystander and a new
  connection to be served afterwards; `test/lifecycle-hook-boundary.test.js`
  drives open and close on `createTestServer` and `vite dev` and requires the
  next connection to be served. Both fail with the boundary removed.

- **An unserializable `sendCoalesced` value is contained at the flush.**
  Serialization is deferred to the flush on purpose, so a key overwritten a
  thousand times pays one `JSON.stringify`. A value queued behind
  backpressure was therefore first serialized from the uWS drain callback,
  and a throw there is an uncaughtException. `flushCoalescedFor`
  (handler/subscribe-hooks.js) now catches the serializer, and also refuses
  a result that is not a string (a function or a symbol), drops that entry
  and keeps draining. When the failing entry is the one the calling
  `sendCoalesced` just set, the flush is inside that call and the error is
  rethrown to it; otherwise it is reported as
  `ADAPTER-ERR-COALESCED-UNSERIALIZABLE`. `test/coalesced-drain-real.test.js`
  backs a real socket up past `maxBackpressure` with a client that stops
  reading, queues a good and a BigInt value, and requires the good one
  delivered, the bad one reported and the connection still serving, on the
  built runtime and on `createTestServer`; with the containment removed the
  built runtime's case fails with the escaped throw.

- **`createTestServer` queues coalesced sends and drains them.** Its platform
  had no `sendCoalesced` and its socket behaviour no `drain`, so a suite using
  either met a missing method or a hook that never ran. It now keeps the same
  per-connection pending map as production, flushes it through the outbound
  chokepoint (so chaos scenarios apply), and on each drain flushes and then
  runs the app hook inside the lifecycle boundary.

- **The README's retry-stopping example sends the code it names.** It called
  `ws.close(4401, 'Unauthorized')`; uWS's `close()` ignores arguments and
  sends no close frame, so the bundled client read 1006, classed it as
  retryable and reconnected. The example uses `ws.end()`, and the README's
  list of socket methods now says what each of the two sends.

## [0.6.0-next.95] - 2026-09-22

<!-- consumer-release-summary:start -->
### Consumer summary

- **Added: an app-driven topic epoch mint.** Changing a topic's seq authority - counter to external allocator, partition to partition, a reset store - left client offsets pointing into a seq space that no longer continues them, with nothing repudiating them; `bumpTopicEpoch(topic)` now mints that topic a fresh generation so those offsets cold-rehydrate at their next resume.
  - **Affects:** Apps whose topics change seq authority at runtime; every other topic keeps the process generation exactly as before.
  - **Action:** None unless you change an authority - then call it on each worker where the change lands, since app code runs on every worker and the equality-only epoch repudiates old offsets everywhere identically.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The subscribe ack and resume compares pick the minted value up through the same read authority `topicEpoch` wraps; the override rides the bounded per-topic map the relay-loss mint already uses. `createTestServer` and `vite dev` now answer per-topic epochs through the same shared module.
  - **Detail:** [Added engineering detail](#added-3).
- **Added: the send lanes take an explicit gap-fill `seq`.** A resume hook replaying history had no way to put per-frame sequence numbers on what it sent; `options.seq` on `send` and `sendWire` now stamps the envelope and the binary frame's seq slot identically, side-effect-free - no counter advances, nothing recorded or captured.
  - **Affects:** Resume hooks and replay backends doing gap-fill through the send lanes; every existing call is byte-identical without the option.
  - **Action:** None to keep current behavior. Gap-fill replay passes each frame's stored seq: `platform.send(ws, topic, event, data, { seq })`.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Number and bigint take the publish lanes' validation and safe-integer range; `false`/`null`/absent mean no seq; `true` throws, since the send lanes have no counter to draw. `sendWireBatch` deliberately takes no seq option - one value cannot be one-seq-per-entry; replay discrete frames through `sendWire`.
  - **Detail:** [Added engineering detail](#added-3).
- **Added: the static lane answers the full RFC 9110 precondition set.** Mutable assets now serve `Last-Modified` beside the `ETag` and honor `If-Match` and `If-Unmodified-Since` with 412, `If-Modified-Since` with 304, and the list and `*` forms of both entity headers, evaluated in the RFC's order so a failed `If-Match` is never converted into a 304.
  - **Affects:** Caches and clients revalidating static and prerendered responses; a cache that lost the ETag can now revalidate by date instead of re-downloading every full body.
  - **Action:** None. Versioned immutable assets are unchanged - their filename is the validator and they carry neither header.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Every request that answered 304 before still does; the new answers only add 304s and 412s where the RFC requires them. `If-Match` compares by opaque equality against any validator the lane issued, because every validator is weak by construction and strict strong comparison would refuse the exact tag the server handed out. `last-modified` joins the reserved `staticHeaders` keys, since the date preconditions answer from the file's real time.
  - **Detail:** [Added engineering detail](#added-3).
- **Added: a displaced subscription-accounting sink now says so.** The counter lives in one `globalThis` slot, so a second copy of the runtime in one worker silently takes every delta - freezing one total while the other is charged releases it never matched; installing over a different sink is now `ADAPTER-ERR-SUBSCRIPTION-SINK-DISPLACED`.
  - **Affects:** Deployments or suites where two copies of the adapter runtime load in one worker - a duplicated dependency instance, or two built fixtures imported by one test process. A single copy never reaches it.
  - **Action:** None unless it fires; then deduplicate the runtime instance rather than the counter, which is a symptom.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Clearing the slot to `null` and reinstalling the same function are not displacements, so releasing the slot stays ordinary. This names the topology; it does not change how subscriptions are counted.
  - **Detail:** [Added engineering detail](#added-3).
- **Added: the cluster simulator can fail a worker's relay attach.** `attachFailWorker(id)` on the multi-worker scenario API models a worker that reports ready and never reports its relay reader live, and `metrics.attachFailures` counts it; the simulator now judges workers through the primary's own sweep and slot fields, so the attach regime is reachable from a scenario.
  - **Affects:** Anyone running `svelte-adapter-uws/sim` multi-worker scenarios; the production primary's behaviour is unchanged.
  - **Action:** None. Existing scenarios and seeds reproduce as before; the new fault is opt-in per scenario.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive. The simulator's restart budget now resets on the attach rather than on ready, the edge the primary stamps it on; no existing scenario goes ready without attaching, so no recorded run changes. The fault models the detection only: the simulated bus still delivers relay frames to a worker in that state.
  - **Detail:** [Added engineering detail](#added-3).
- **Added: the control/ack channel is bounded per connection.** It amplifies - a client names a topic in a few bytes and is answered with a whole frame - so a connection may now be sent 4 MiB of protocol frames per 10-second window, and one that exceeds it is closed with 4429 rather than served.
  - **Affects:** Every deployment. Measured at the worst legal shape, one 8 KB `subscribe-batch` is answered with about 97 KB across 1,345 frames, and nothing rate-limited the repetition: every `messageAdmission` ceiling is disabled unless configured.
  - **Action:** None. A reconnecting client restoring 256 topics spends about 15 KB of the window and a 5,000-topic restore about 300 KB, so a healthy burst is orders of magnitude clear of it.
  - **Requires:** No new dependency or option. The ceiling is fixed rather than configurable.
  - **Compatibility:** Only frames the adapter emits in answer to a client are charged - acks, denials on both the JSON and the binary game lane, `wire-id` announces, protocol errors, `welcome`, `lease-ok`, window grants - measured in UTF-8 bytes on the wire. Application `send` and `publish` are never charged here and the tenant egress budgets are unchanged. The close is 4429, which the bundled client already classes as throttling and reconnects on; nothing new goes on the wire, because the protocol is frozen at revision 1, and the operator is told through `ADAPTER-ERR-CONTROL-EGRESS-EXHAUSTED`, carrying the connection's request id, instead. A `registerIngress` route now receives the surface's budgeted sender as its sixth argument, so a consumer route can charge a denial of its own; a route written against the five-argument shape keeps working.
  - **Detail:** [Added engineering detail](#added-3).
- **Changed: a subscription-drift report now says how many connections it summed and how many a close had already settled.** A membership counted twice and a closed connection still in the live set produce the same sum, so the two quantities that separate them now ride on the report instead of being reconstructed by whoever reads it.
  - **Affects:** Anyone reading `subs.total-mismatch` diagnostics; the two existing fields are unchanged and two more are added beside them.
  - **Action:** None. A reader keying on `totalSubscriptions` and `summed` keeps working.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive. `connections` is always present on a mismatch; `settled` appears only when the snapshot could answer, so an absent field means unmeasured rather than zero.
  - **Detail:** [Changed engineering detail](#changed-3).
- **Changed: the `seq` publish option speaks one table, and refuses what it cannot carry.** A value outside the contract - a numeric string, an object - now throws naming the legal forms instead of silently drawing the local counter, and an integer past the wire's safe-integer range throws instead of rounding; `{ seq: null }` means no seq, and `bigint` joins `number`.
  - **Affects:** Callers passing seq values outside `boolean | number` - a numeric string from a JSON column was the typical accident - and, separately, callers passing an integer above `Number.MAX_SAFE_INTEGER`, such as a snowflake or a large Kafka offset, which previously published as a rounded value. Also `publishWireBatch` entries, where `true`, `false`, and `null` now act per entry as overrides of the shared options instead of falling through silently.
  - **Action:** Pass a number or bigint for an explicit authority's value, `false` or `null` for no seq, `true` or nothing for the counter. A caller that relied on a non-contract value drawing the counter should say `true`. An authority whose ids run above the safe-integer range needs the wide id moved into the event data, or offset by a per-topic base, since `seq` now refuses it rather than rounding it.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Absent, `true`, `false`, and in-range numbers behave exactly as before, on every lane and every surface (production, `createTestServer`, `vite dev`). `null` moves from counter to no-seq; non-contract values move from counter to `TypeError`. Two breaks to know about: an integer above `Number.MAX_SAFE_INTEGER` moves from a silently rounded publish to a `TypeError`, because the double seq space stops having a neighbour at distance one there and adjacent ids collapse onto one value, which stalls a client watermark that only advances on a strict greater-than.
  - **Detail:** [Changed engineering detail](#changed-3).
- **Changed: four metric help strings describe what is counted rather than which layer counted it.** `# HELP` named a native C++ fan-out and a native backpressure limit; those are implementation details, and a help string an operator reads to interpret a number should not require knowing which runtime produced it.
  - **Affects:** Anyone reading `# HELP` on the metrics endpoint for `ws_publishes_total`, `ws_publish_outcomes_total`, `ws_dropped_frames_total` or `ws_dropped_bytes_total`. No metric name, type, label or value changes.
  - **Action:** None. A dashboard or alert keying on names and labels is unaffected; only the description text differs.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Text only, and the meanings are unchanged - "never per-recipient deliveries" and "dropped under backpressure" say the same thing without naming the runtime. The declaration in `src/index.d.ts` keeps this adapter's specifics, and now states one an operator would otherwise meet on a dashboard: a publish that excludes a socket is delivered by a per-socket walk rather than one native call, so it is counted by `ws_publishes_total` and absent from the outcome breakdown - the two do not sum.
  - **Detail:** [Changed engineering detail](#changed-3).

- **Changed: one connection may hold 65,536 subscriptions, down from 1,000,000.** A landed subscription is a native topic-tree entry, measured at about 700 bytes resident each, so one admitted connection could hold about 700 MB that the connection ceiling cannot see; the 65,537th subscribe is denied with `RATE_LIMITED` and everything held stays.
  - **Affects:** Only a client subscribed to more than 65,536 distinct topics at once on one connection; the pending-attempt cap, the request cap and every other retained-state cap are unchanged.
  - **Action:** None for any client under the cap. A client that legitimately needs more topics than that on one connection should fan out per entity group rather than per entity, which the wire lanes are built for.
  - **Requires:** No new dependency or option; the cap is not exposed.
  - **Compatibility:** The denial is the same `subscribe-denied` with reason `RATE_LIMITED` the old cap answered, on the production runtime, `createTestServer` and `vite dev` alike; nothing already subscribed is touched.
  - **Detail:** [Changed engineering detail](#changed-3).
- **Fixed: a `staticHeaders` value carrying a newline is refused at build time.** A CR, LF or NUL in a configured value reached `res.writeHeader` verbatim, where it ends the header field and starts whatever follows - header injection, or a second response; names are now held to the RFC 9110 token grammar too.
  - **Affects:** Builds configuring `staticHeaders`. A value or name that could split a response now fails the build instead of shipping.
  - **Action:** None for a valid configuration. A build that starts failing was emitting a header a client could not have read correctly - remove the control character from the value, or correct a name that is not a bare HTTP token.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Refused at build rather than sanitised at request time, so an operator is told rather than quietly served something other than what they configured. Every name the token grammar allows still passes, including the punctuation set, and names are lowercased as before.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a respawning worker is no longer quarantined for the relay backlog its boot could not drain.** A crashed worker's replacement filled its ring while booting and the age ceiling read that as a stall, respawning it until the restart limit killed the process; the primary now skips a worker in the fan-out until it reports its reader live.
  - **Affects:** Multi-worker deployments with the relay ring enabled, under enough relay traffic to fill a booting worker's ring inside its boot time.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Both ceilings and the `bytes`/`age` quarantine reasons are unchanged; what changed is that a booting worker is no longer handed frames to be judged on. A worker publishing into the relay before its siblings have attached reaches fewer of them, which the receiving worker already treated as a stream joined mid-flight rather than a lost frame.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a recover subscribe without a `ref` is refused loudly instead of dying silently.** A subscribe asking for history could hit the saturated gate and get nothing back, leaving the client believing itself subscribed and resuming into a silent gap; it now gets `{"type":"error","code":"RECOVER_REQUIRES_REF"}` up front, on all three server surfaces.
  - **Affects:** Hand-rolled clients only; the bundled client stamps a `ref` on every path, including the reconnect resubscribe batch.
  - **Action:** Include a `ref` on any subscribe that carries `recover`. A `subscribe-batch` naming history in its recover map needs its one `ref` for the same reason.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Plain ref-less subscribes keep their documented silence, and `recover` against a server with no resume hook stays ignored - there is no history to miss. The refusal engages only where the recover lane would.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the cursor plugin stops decoding and parsing frames the runtime already parsed.** Its message hook now reads the pre-parsed envelope the adapter hands every hook, which also removes a per-message decoder allocation and a crash on a frame whose whole body is null.
  - **Affects:** Every connection on a server with the cursor plugin installed, since that hook inspects each frame before the application's own handler sees it.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** No wire or API change. Binary frames, frames over 8 KiB and anything the adapter did not pre-parse still take the decode path, which now shares one process-wide decoder.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the consistency auditor no longer reports a subscription drift that never happened.** A connection whose native handle was freed while the auditor walked it was skipped from the window but still counted by the cap accountant, so the cross-check compared a complete counter against a short sum and reported a mismatch no membership explained.
  - **Affects:** Deployments running the per-worker consistency auditor (`CONSISTENCY_AUDIT_INTERVAL_MS`) on a worker small enough for its whole population to fit one audit window; the rate tracked connection churn, so a busy worker reported more of them.
  - **Action:** None. Re-read any `subs.total-mismatch` history against this fix before treating it as evidence.
  - **Requires:** No new dependency or option.
  - **Compatibility:** No wire, option, or metric name moved. A window that omits any connection now withholds the cap accountant instead of cross-checking against a partial sum, which is what a partial slice already did; a complete window still runs every check.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a batch call's `excludeWs` now excludes on both lanes.** `publishWireBatch` honoured a call-level exclusion only for stateless codecs, so opting a codec into batch framing silently dropped it and the author heard its own updates back; the call-level socket now defaults every entry, and a per-entry `excludeWs` overrides it, on either lane.
  - **Affects:** Callers passing `excludeWs` on `publishWireBatch`'s options with a stateful codec - previously ignored there without an error.
  - **Action:** None. Per-entry exclusions behave exactly as before.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The batch-level form is now documented on both surfaces; it was honoured undocumented on the stateless lane and ignored on the stateful one. An entry-level `null` exclusion now means absent (inherit the call-level default) on both lanes, where the stateless lane previously read it as an override to nothing.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the cluster relay's frame ceiling now measures encoded bytes.** It compared UTF-16 string length, so a multibyte-heavy frame up to three times the configured size passed the sender and could land over every sibling worker's byte-measured backlog ceiling at once - the mass quarantine the ceiling exists to prevent.
  - **Affects:** Multi-worker deployments that set `CLUSTER_RELAY_MAX_FRAME_KB` and relay non-ASCII payloads; ASCII payloads measured identically before and after.
  - **Action:** None. A deployment relying on the old undercount to sneak larger multibyte frames through should raise the ceiling to the size it actually intends.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Strictly tighter: encoded bytes are never fewer than code units, so nothing previously refused is now admitted. Refusal reports carry the exact encoded size.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a `seq` the wire cannot carry is refused even while an egress ceiling is shedding.** The publish lanes validated the value as a side effect of stamping, which happens after the ceiling decides, so a bad `seq` came back as an ordinary-looking `false` under load and threw only once traffic dropped.
  - **Affects:** Callers passing a `seq` outside the contract while an egress budget is armed. With no budget configured the refusal already arrived immediately and nothing changes.
  - **Action:** None. The `TypeError` that now arrives on the offending call was always the correct answer; it was previously deferred to the first quiet window, pointing at a deploy that could be weeks old.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The refusals, their messages and their classes are unchanged - only their timing is. A refused value charges no egress and advances no counter. `publishWireBatch` now takes the same decision at its call gate, so an empty batch refuses what a full one refuses, on production, `createTestServer` and `vite dev` alike.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a batch that refuses one message's `seq` no longer publishes the ones before it.** The atomic pre-pass asked only whether the deployment was clustered, and that question answers accepted without reading the value on a single worker - so `batch()` delivered a prefix and `publishBatched()` spent sequence numbers on frames it never sent.
  - **Affects:** Single-worker deployments - the default - calling `batch()` or `publishBatched()` with a `seq` outside the contract on any message but the first. Multi-worker runtimes already refused these at the pre-pass.
  - **Action:** None. The same `TypeError` is thrown; what changes is that it arrives before anything has been published or stamped.
  - **Requires:** No new dependency or option.
  - **Compatibility:** No accepted call behaves differently. A refused `publishBatched` no longer advances the per-topic counter, so a topic's sequence no longer skips values that never reached a client - which is what made this hard to see, since nothing on the wire marks such a gap. `createTestServer` takes the same order on both surfaces.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the admin route refuses a target that normalizes out of its own prefix.** The route matched the raw request target while the `Request` handed to `admin()` had its dot segments resolved, so `GET /__realtime/../reflect` reached the handler describing itself as `/reflect` - a path outside the namespace that handler dispatches and authorizes on.
  - **Affects:** Apps exporting an `admin(request)` handler, on the auto-mounted route. Every ordinary target is unaffected, including one that resolves back inside the prefix.
  - **Action:** None. An admin handler that assumed `request.url` lay inside its prefix was right to; it now always does.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Such a target now answers 400 before any body is read, instead of reaching the handler. A percent-encoded `..%2f` is a single opaque segment rather than a dot segment, so it keeps the prefix and is still served. `createTestServer` takes the same decision.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: `protection: 'auto'` was documented as inert without an admission ceiling, and is not.** Escalation to `'elevated'` reads the pressure sampler alone, and that sampler runs unconditionally - so an app setting only `protection: 'auto'` does reach elevated, where every refusal widens its `Retry-After` jitter.
  - **Affects:** Anyone who read the declaration and concluded `'auto'` did nothing without `upgradeAdmission`. No behaviour changed; the description did.
  - **Action:** None, unless the wording drove a configuration choice - `'auto'` without a ceiling is a working configuration that stops at elevated.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Documentation only. What genuinely needs a ceiling is the auto step INTO `'siege'`, which compares over-capacity rejects against that ceiling's admit rate; a pinned `'elevated'` or `'siege'` needs no ceiling either.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a worker's uncaught exception costs one worker, not the process.** A worker thread holds uWS socket handles Node does not track, so tearing the thread down after an uncaught exception closed the libuv loop with a poll handle still active and aborted the process - the supervisor never got to replace anything.
  - **Affects:** Clustered deployments (`workers`), where an uncaught exception in a worker could end the whole process instead of one thread. Single-process deployments are unaffected.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The `cluster.worker-error` event still fires with the same shape, so dashboards and alerts are unchanged; the worker now exits cleanly and is replaced. An application that installs its own `uncaughtException` handler keeps today's behaviour exactly - Node leaves such a worker alive, and the runtime defers whenever it is not the only listener.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the posture export describes the whole deployment under `workers`.** One socket path cannot have several owners, so every worker unlinked the previous one's socket and bound its own: a consumer read one bind-order-chosen thread's posture and believed it was the server's, and any worker's shutdown removed the live socket.
  - **Affects:** Deployments setting both `postureExport` and `workers`. Single-process deployments are untouched.
  - **Action:** None. The documented path is the same path.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The primary owns the socket and serves the highest posture any worker is in, carrying that worker's own reason and pressure numbers. The line gains an additive `workers` count of the threads it summarizes; single-process lines do not carry it. The 1 Hz cadence is unchanged; under `workers` its liveness meaning is the PRIMARY's, and a worker that stops reporting keeps its last posture on the line until the heartbeat watchdog terminates it and its exit drops it, about 30 seconds.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: `publishWire` no longer treats an application's options as a relayed frame.** The cross-worker relay marked its re-entry with two ordinary option keys, so an app that set them was handled as a sibling worker's relay: it named the topic's seq itself, uncounted, past an armed egress ceiling, and out over the relay.
  - **Affects:** Apps calling `platform.publishWire` directly, including through a plugin codec. No documented option changes and no ordinary call behaves differently.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Those two keys are now inert - a call carrying them publishes as any other origin publish would, drawing the topic counter. In a multi-worker runtime such a call meets the same sequence-authority refusal every other publish meets, which is a `TypeError` where it previously published silently. The batch-admission marker is hardened the same way: an options object that answers for every key no longer gets a publish past a crossed egress ceiling. `createTestServer` and the dev plugin take the same decisions.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the reserved admin prefix now holds against a target that arrives inside it.** The mount matches the raw target while the lanes behind it resolve and percent-decode, so `/foo/../__realtime/introspect` and `/%5f%5frealtime/introspect` both skipped the admin lane and reached the app's own routing inside the reserved namespace.
  - **Affects:** Apps exporting an `admin(request)` handler, where the mount is what reserves the prefix. Without one there is no mount, no reservation, and nothing changes.
  - **Action:** None. An app that read `/__realtime/*` as a prefix its own routes never see was right to; that now holds for the resolved and the encoded spellings alike.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Such a target now answers 400 instead of reaching the app, which is the same answer the opposite direction already gives. A dot segment or an escape that lands somewhere ordinary is unaffected - the check is about where a path ends up, so those still resolve and are served normally. The bare prefix stays on the catch-all, exactly as when it is spelled directly. Worth knowing where the reservation is part of a security boundary: a fronting proxy's ACL on the literal prefix sees none of these spellings, so the adapter is what refuses them.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a socket leaves the live set before the rest of its close teardown.** The close released the permit, the subscription accounting, the capability counts and the wire states before removing the connection, and none of those is individually guarded - so one throw stranded a socket whose handle was gone in every publish walk and in the auditor's sum, permanently.
  - **Affects:** Every deployment, on the connection close path. Nothing about a close that completes changes.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The removal owes nothing to the releases that followed it, so moving it first changes only what survives a throw among them. A stranded entry read as a ledger mismatch no double charge explained and never cleared, which is the shape that no longer occurs.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a relay frame length with its top bit set no longer wedges the reader.** The ring decoded the four-byte prefix with `|`, which yields a signed result, so such a prefix read negative - under the oversized ceiling, under the bytes on hand, and into a parse offset that emitted empty frames until it climbed back to zero.
  - **Affects:** Multi-worker deployments with the cluster relay enabled, on a corrupt or hostile length prefix - the input class the ceiling exists for.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Read unsigned, those same bytes are an enormous frame, which is what they claim to be and what the ceiling already refuses. Every length the ring accepted before is unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: `If-Range` is evaluated with the strong comparison RFC 9110 requires.** Every validator this lane issues is weak by construction, and the range gate took one as a match - so a client could splice a slice onto bytes from a representation that merely shared a validator, and read a corrupt body under a 206 saying it was fine.
  - **Affects:** Clients sending `If-Range` with an entity tag against a static or prerendered asset. A plain `Range` is untouched, which is what a resuming download manager sends.
  - **Action:** None. A client wanting the range without the consistency claim sends `Range` alone.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A weak `If-Range` now falls through to the full 200 representation - the fallback a malformed or multi-range header already takes - where it previously answered 206. Since every validator this lane issues is weak, that is every entity-tag `If-Range` it sees; a date `If-Range` is unchanged.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a resume frame's epoch map takes the same grant gate as its sequence numbers.** `lastSeenSeqs` had its ungranted topics dropped and `lastSeenEpochs` reached the hook exactly as parsed, so the gate dropped a client-named topic from one hand and returned it with the other - carrying its generation as well as its name.
  - **Affects:** Deployments with a resume hook and the wire-subscribe grant gate armed. Both maps arrive on one frame and the hook reads them together, so an ungranted topic was visible through the epoch half.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Both maps now take one filter, written once so they cannot drift. A granted topic's epoch reaches the hook exactly as before.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: an ephemeral port under reuseport is refused instead of booting a fleet nothing routes to.** Every reuseport worker calls `listen()` for itself, so `PORT=0` hands each of them a different port and the single shared port the mode exists to provide never happens - while the balancer, the health check and the startup log all name port 0.
  - **Affects:** Linux deployments setting `PORT=0` with reuseport cluster mode. Acceptor mode is untouched and must be: the primary binds once and hands descriptors down, so one ephemeral port is still one port.
  - **Action:** Name a real port. Off Linux nothing changes - reuseport is already refused there by its own id, which fires first.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Refused as `ADAPTER-ERR-CLUSTER-CONFIG-PORT` with the other capacity misconfigurations, before any worker spawns, so the failure is at boot rather than in the routing layer.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a certificate watch that dies after starting no longer takes the process down.** Nothing listened for the watcher's `error` event, and an unhandled one is rethrown, so a watch the platform reported as failed after start raised an uncaught exception on a healthy serving process, and on a cluster primary that ends the whole fleet.
  - **Affects:** TLS deployments with the certificate watch on, which is the default. A watch that fails to START was always caught; this is the one that fails later, which arrives as an event rather than a throw.
  - **Action:** None. If the new line appears, find what stopped the watch - a permission change on the certificate directory, or the platform's watch resources running out - and restart.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The process now stays up and reports `ADAPTER-ERR-TLS-WATCH-LOST`, or `ADAPTER-ERR-TLS-PRIMARY-WATCH-LOST` on a cluster primary, and enters the same degraded TLS state a watch that never started produces - sticky, so no later success clears it. Its own id rather than the existing watch ids, because the operator's next move differs.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: removing or replacing the certificate directory no longer spins or silently kills the watcher.** No platform reports that as an error - Windows narrates the deletion at about a hundred thousand events a second, Linux says one word and goes quiet - so the watcher now checks the directory's identity whenever an event names the directory itself, and ends the watch.
  - **Affects:** TLS deployments with the certificate watch on. On Windows a removed directory was a permanent CPU burn, a log line every debounce window and, on a cluster primary, a reload broadcast to every worker on the same cadence; on Linux it was a watch that looked healthy and would never see another renewal.
  - **Action:** None. If the line appears, restart the process once the directory is back where the configuration points.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The watch ends with `ADAPTER-ERR-TLS-WATCH-LOST` (or the primary id) and the same sticky degraded state as any other dead watch; a directory replaced by a new one at the same path is read once more first, so a certificate that arrived with the replacement is served, and on the primary that reload is broadcast. Windows delivers no event for a directory moved aside, so that case stays as before: silent until restart.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the request-dedup leader decides sharing before it holds the body.** It read the whole response and only then compared it with the 512 KB cap, so every anonymous GET of a big file sat in memory in full; a declared length past the cap now streams at once and an undeclared body is read only up to the cap.
  - **Affects:** Deployments serving large bodies (media, downloads, generated exports) from a route to clients without a `Cookie` or `Authorization` header. Measured on the field report's shape, two anonymous viewers of a 128 MB file exceeded a 1 GiB container.
  - **Action:** None. Bodies within the cap are shared exactly as before.
  - **Requires:** No new dependency or option.
  - **Compatibility:** A body past the cap is never shared, so concurrent anonymous requests for it each render, as they already did; what changes is that the leader streams it from the first chunk instead of after the last. A body that passes the cap mid-read streams on from where the read stopped, without re-rendering or losing a byte. A multi-chunk compressible body past the cap used to be collapsed into one chunk by the buffering and compressed; it now streams uncompressed, as the credentialed path already did, while a single-chunk body is compressed as before.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a streamed body reaches the client whole; the older addon pin cut it.** The 0.5 line's native build (`uWebSockets.js` v20.67.0) loses the writable wakeup at the first backpressure event, which any body past the socket buffer produces at any client speed; this line pins v20.69.0, which carries the upstream fix.
  - **Affects:** On the 0.5.x line, any streamed response larger than the socket's send buffer, a few hundred kilobytes on a real link at any client speed, gigabit included: every returning visitor or authenticated user downloading media or exports (a cookie skips the buffering dedup path and takes the streaming write). Reproduced on Linux with v20.67.0 at 180 to 260 KB of a 1 MiB body; the same loop completes under v20.69.0.
  - **Action:** On 0.6.0-next, none. On 0.5.x, install `uWebSockets.js` v20.69.0 or newer alongside the adapter until a 0.5.x patch moves the pin.
  - **Requires:** No new dependency or option on this line.
  - **Compatibility:** No adapter code on the write path changes; the writer's drain contract is unchanged and proven under backpressure on the pinned build.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a custom 101 header named `Connection`, `Upgrade` or `Sec-WebSocket-Accept` is refused instead of written beside the server's own.** The upgrade-header check refused unsafe bytes and non-token names but not the names the handshake writes itself, so an application value went out as a second line and a conforming client refused the handshake silently.
  - **Affects:** Applications returning `upgradeResponse()` headers named `Connection`, `Upgrade`, `Sec-WebSocket-Accept`, `Sec-WebSocket-Extensions` or `Sec-WebSocket-Protocol`, in any letter case, on the production runtime, `createTestServer` or `vite dev`.
  - **Action:** Remove the header; the server writes the first three on every handshake and negotiates the last two from the client's offer. A subprotocol is selected by the client's offer, not by a response header set from the hook.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Refused the way an unsafe byte is: `upgradeResponse()` throws a `TypeError` naming the header, and a duck-typed result carrying one takes the hook-error path (500, no 101, nothing written). Every other header name is unchanged. Values in the 0x80-0xFF range stay legal and leave as UTF-8 on every surface, which the suites now pin as the one spelling.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: the test server's admin lane answers `TRACE`, `TRACK` and `CONNECT` with 405 and an `Allow` header.** The production edge has refused the three fetch-forbidden methods since next.91; the `createTestServer` admin lane still let them throw out of `Request` construction and answered 400, so a test written against it could not see the production answer.
  - **Affects:** Test suites that drive the admin lane of `svelte-adapter-uws/testing` with those methods; the production runtime is unchanged.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The harness now answers the same status, `Allow` header and body as production, through the same helper, and the `admin` handler is not called for those methods; every other method reaches it exactly as before.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a HEAD request carries no payload bytes.** uWS writes whatever `end()` is handed and SvelteKit renders HEAD as the GET, so a HEAD to a page, an endpoint, the authenticate path's 405, a refused request or the admin lane put bytes after the header block, where a keep-alive client parsed them as the start of the next response.
  - **Affects:** Clients that keep a connection open across a HEAD; the GET to the same target is byte-identical.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Status codes are unchanged. A generated error and an admin body still name their size in `Content-Length`, and a page names the length SvelteKit declares. An endpoint that declared none sends no framing header where it used to name the body it wrote, and a HEAD is answered in identity form: the adapter negotiates no encoding for it and adds no `Content-Encoding` or `Vary` of its own, whatever the client offered, while headers the app set ride along as before. `createTestServer` answers its admin lane the same way.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a 204 carries no Content-Length, and a 304 only the one the app declared.** RFC 9110 forbids the header on a 204 and permits it on a 304 only when it names the 200's content length, so the bodyless responses that ended with a zero (or with `end()`, which writes one) now report none there.
  - **Affects:** Anyone comparing the header set byte for byte, and strict HTTP/1.1 intermediaries; browsers and `fetch` tolerated the zero.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** uWS emits neither `Content-Length` nor `Transfer-Encoding` when no length is reported, and the exchange still completes, so a request pipelined behind the response is answered as before. `vite dev` already sent none, since Node's HTTP server adds no length to a 204 or 304 of its own.
  - **Detail:** [Fixed engineering detail](#fixed-4).
- **Fixed: a request that frames its body two ways is refused and its connection closed.** The vendored parser reads the presence of `Transfer-Encoding`, not its value, so `xchunked`, `gzip` and `chunked, chunked` were all decoded as chunked while an intermediary in front read them as something else, which is the disagreement a smuggled request is made of.
  - **Affects:** Deployments behind a proxy or CDN, where the two readings can be made to disagree. A conformant `Transfer-Encoding: chunked` request is served exactly as before, in any capitalisation.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The refusal is 400 and the connection ends, since the bytes the sender left behind are the ones the two readings disagree about. Every lane refuses a `Transfer-Encoding` naming anything but chunked, the WebSocket handshake included, where `upgrade_rejected_total` gains the reason `ambiguous_framing`. A framing header sent EMPTY or sent TWICE is refused only where the whole header set is read AND acted on, which is the SSR, authenticate, admin and handshake doors; every answer written before such a read serves it, a built asset and a prerendered page among them. That is a measured price rather than an oversight. A refusal that is not about framing, a repeated `Authorization` among them, keeps its connection open as before.
  - **Detail:** [Fixed engineering detail](#fixed-4).
<!-- consumer-release-summary:end -->

### Added

- **The app-driven topic epoch mint.** The explicit seq lane is
  single-authority per topic, and an app that changes a topic's authority
  had no way to say so: offsets recorded under the old allocator would
  gap-fill from a seq space that no longer continues them, silently
  skipping or duplicating state - the exact failure the epoch machinery
  exists to catch, reachable by a deliberate migration as surely as by a
  relay loss. `platform.bumpTopicEpoch(topic)` mints and installs a fresh
  per-topic generation through the same shared module the confirmed-loss
  drain uses (`mintTopicEpoch`), with a re-roll guard so the mint can never
  equal the value it replaces - a deliberate bump has the current value in
  hand, unlike the loss drain's unknowable client-held one. Worker-local by
  the same design: app code runs on every worker, each mints independently,
  and the equality-only epoch repudiates old offsets everywhere. The
  harness and dev surfaces answer per-topic epochs through the same module
  now, where they previously answered only the process generation.
  `test/topic-epoch-bump.test.js` pins the read-authority change, the u32
  wire domain, and the ack a real client receives after a bump.

- **The send lanes' explicit gap-fill seq.** The resume hook's contract asks
  it to return the highest seq it delivered per topic, but the only primitive
  it had for delivering - `platform.send` - emitted envelopes with no seq
  field, and `sendWire` hardwired the binary frame's seq slot to zero. The
  client's watermark therefore leaned entirely on the returned ceiling; the
  frames themselves said nothing. `options.seq` on both lanes now carries an
  explicit value into the envelope and the seq slot identically, resolved by
  one shared validator (`resolveSendSeq`) on production, `createTestServer`,
  and the Vite dev plugin: number and bigint validate exactly as
  the publish lanes' explicit authority, `false`/`null`/absent leave the
  frame byte-identical to every prior release, and `true` throws its own
  message - the send lanes have no counter to draw, and gap-fill replays
  history that is already accounted, which is why an explicitly-seq'd send
  stays side-effect-free: no counter advance, no max-seen record, no resume
  capture. `sendWireBatch` takes no seq option - one options value cannot be
  one-seq-per-entry, the batch lanes' standing category error - so a seq'd
  replay sends its discrete frames through `sendWire`.
  `test/send-seq.test.js` pins the stamped forms, the refusals, the
  side-effect absence, the binary/JSON parity, and the harness mirror.

- **The static lane's RFC 9110 preconditions.** Mutable entries record their
  file's modification time at index time - the same stat the ETag already
  reads, floored to the whole-second precision HTTP dates carry - and serve
  `Last-Modified` beside the validator; immutable assets keep serving neither,
  their versioned filename being the validator. A pure planner evaluates in
  the RFC's order: `If-Match` first (412 on a miss), `If-Unmodified-Since`
  only in its absence, then `If-None-Match` (now list-form and `*` aware),
  then `If-Modified-Since` only when no entity validator was sent - so a
  failed `If-Match` is never converted into a 304 by a later header.
  `If-Match` matches by opaque equality against any validator the lane issued
  for the asset (identity, brotli, gzip): every validator is weak by
  construction, strict strong comparison would answer 412 to a client echoing
  the exact tag the server handed it, and which representation today's
  request selects says nothing about which one the client holds.
  `If-None-Match` keeps validating the selected representation, as the 304
  always did. An unparseable date is an ignored header, never a refusal. The
  304 carries `Last-Modified` beside the validator set it already named;
  the 412 is minimal. `last-modified` is reserved from `staticHeaders` so a
  configured value cannot displace the real file time.
  `test/static-preconditions.test.js` carries the case table: precedence
  pins, boundary dates at the exact second, list and `*` forms, the
  representation distinction, and the immutable exemption.

- **A subscription-accounting sink that displaces another one now reports
  it.** The sink is one `Symbol.for` slot on `globalThis`, so every copy of
  the module in a worker addresses the same counter, and an install replaced
  whatever was there without a word. Two runtime copies each register at
  module scope; the second takes every delta, and afterwards one counter is
  frozen while the other is charged releases for memberships it never added.
  Those are the two shapes such a deployment reports from the outside: a
  total stuck under its own summed bookkeeping on the displaced side, and a
  total driven negative by unmatched releases on the other. The negative
  always reads exactly `-1`, because `adjustTotalSubscriptions` clamps to
  zero after reporting, so every unmatched release starts from zero again.
  The install now returns whether it displaced a different sink, and the
  handler reports that through the operational channel at `warn`, as
  `ADAPTER-ERR-SUBSCRIPTION-SINK-DISPLACED`. Reported rather than asserted:
  a soft assertion throws under `NODE_ENV=test`, and holding two
  independently built runtimes in one test process is an ordinary thing for
  this suite to do - the condition describes a deployment that carries two
  copies, not a harness that deliberately holds two.
  Clearing the slot to `null` and reinstalling the same function are not
  displacements - a suite releasing the slot is ordinary. This does not
  change how subscriptions are counted; it names which of the two candidate
  causes is in play the first time it happens, instead of leaving two
  symptoms that point nowhere. `test/subscription-accounting.test.js` installs
  a second sink and reads the displacement back, and holds the half that
  matters downstream: after a takeover the displaced counter stops moving at
  all, which is what strands a total.

- **The simulator reaches the attach regime, through the primary's own
  stamping and sweep.** `classifyWorkerHealth` judges a ready worker on its
  ready-to-attach gap only when the meta carries `readyAt` and
  `relayAttached` explicitly, and the simulator built its meta without them,
  so that branch was unreachable from any scenario. The two liveness steps the
  primary kept inline now live beside the classifier in `worker-watchdog.js`:
  `recordWorkerMessage` applies one inbound worker message to the slot record
  (the heartbeat clock every message advances, the ready edge under each
  cluster mode with its `readyAt`, the one-time `relay-attached` flip) and
  names the transition, and `sweepWorkerHealth` runs one heartbeat sweep over
  a cohort. index.js calls both; the simulator calls the sweep over metas that
  carry the same fields, and `attachFailWorker(id)` puts a worker into the
  ready-but-unattached state. Its ready edge does not reset the simulated
  budget - the primary stamps the budget on the attach - so a worker that
  fails to attach on every boot exhausts in the simulator as it does in
  production. Deliberately not modelled: the consequence of the state (the
  unattached worker's subscribers missing every cross-worker publish), which
  is evidence about the failure rather than the watchdog and would need the
  relay bus to gate on the flag; the real cluster tests cover that path.

- **How the attach regime is held on both sides.** The unit suite drives the
  primary's composition end to end: slot records shaped as `spawn_worker`
  builds them, messages posted in the order a worker posts them with the
  attach withheld, the shared sweep, and the real restart supervisor charging
  the exit - the unattached slot's attempts climb across two lives while the
  attached sibling resets, and a deterministic attach failure walks to
  exhaustion. The attach-gate pins hold the flip to the shared function and
  the primary to routing every message through it. The simulator cases cover
  the escalation and recovery, the inside-the-window boundary, a disabled
  boot deadline (the regime is not tied to it) and a worker whose every
  respawn fails to attach, each replaying reproducibly. The golden corpus is
  re-blessed: a run's fingerprint folds its metrics object, so the added
  `attachFailures` key moves every fingerprint, and the corpus verified
  against a build with only that key removed matched 40 of 40 - the behaviour
  under every recorded seed is unchanged.

- **The control/ack channel is bounded per connection.** Everything on it
  shares a property ordinary fan-out does not: the client asked for it. A
  subscribe buys an ack, a bad frame buys a refusal, an oversized batch buys a
  denial for every topic past the cap. So the channel amplifies, and measured
  at the worst legal shape it amplifies twelvefold - one 8,121-byte
  `subscribe-batch` of 1,344 shortest-legal topics is answered with 97,484
  bytes across 1,345 frames.
  Nothing covered it. The control-frame limit bounds one frame, which bounds
  the frame count per inbound frame but not the rate; every `messageAdmission`
  ceiling normalizes to zero when the option is absent, so out of the box there
  is no inbound rate at all; the publish-egress ceilings meter application
  publishes and never see an ack; and `maxBackpressure` bounds the queue in
  MEMORY, which is why this was a CPU and bandwidth problem rather than an
  out-of-memory one.
  Each connection now carries a 4 MiB budget over a 10-second window, and one
  that exceeds it is closed rather than served. Every control frame the runtime
  emits goes through one `sendControl`, so there is no longer a raw `ws.send`
  on that path to forget to charge - the binary game lane's `game-denied` and
  the `wire-id` announces included, which live in modules shared across the
  surfaces and therefore take the calling surface's sender as an argument
  rather than reaching for a socket. Frames are charged at their UTF-8 size,
  which is what leaves on the wire, and the exhaustion event carries the
  connection's request id so the client can be found in the access log.

- **What that ceiling is worth, and why it closes.** The number is derived
  rather than picked: a reconnecting client restores in batches of at most 256
  topics and is answered with about 15 KB, a 5,000-topic restore costs about
  300 KB, and the budget sits roughly 270 times above the first - while the
  amplifier reaches it from about 34 KB/s of sustained inbound, a rate no real
  client produces on a channel that is bursty at reconnect and quiet after.
  Closed rather than shed, because an ack the client never receives is a
  subscription it believes did not take - the exact failure the loud per-topic
  denial exists to prevent, so shedding would trade an amplifier for a
  correctness bug.
  NOTHING NEW GOES ON THE WIRE. The close is 4429, already this client's
  THROTTLE class, so it reconnects on the accelerated curve; an explanatory
  `error` frame would have meant a new `code` value and a field the documented
  error shape does not carry, which is a wire change and the protocol is frozen
  at revision 1. The operator is told through
  `ADAPTER-ERR-CONTROL-EGRESS-EXHAUSTED` instead, and
  `test/control-egress.test.js` pins the silence so a later helpful frame is
  caught as the wire change it would be. It drives the real runtime from both
  ends: the amplifier is cut, and a twenty-batch resubscribe is not.

### Changed

- **One connection holds at most 65,536 subscriptions.**
  `MAX_SUBSCRIPTIONS_PER_CONNECTION` was a million like the other retained-state
  caps, on the position that per-connection caps are bug tripwires and the
  connection ceiling bounds the aggregate. That position holds only while one
  connection is cheap, and a landed subscription is not: it is a native uWS
  topic-tree entry as well as a Set entry and a string, measured on the test
  server at about 706 bytes of resident memory each (20,000 landed
  subscriptions on one connection, 13.4 MB RSS delta, 94 bytes of it heap). At
  the old cap one admitted connection could hold about 700 MB, which
  `maxConnections` cannot see, and the control-egress budget throttles the
  fill only to roughly 80,000 acks per ten seconds, so a hostile client reached
  it in minutes. The new cap is about 46 MB at worst per connection and
  sixty-four times a thousand-topic client. The refusal path, the reason code
  and the surfaces are unchanged; only the constant moves, and the caps table
  in the README says why this one row is not a million.
- **Four metric help strings name what is counted, not the layer that counted
  it.** `ws_publishes_total` said "fan-out happens in C++",
  `ws_publish_outcomes_total` said "Native publish calls", and the two dropped
  counters said "dropped by the native backpressure limit". A `# HELP` line is
  what an operator reads to interpret a number, and naming the runtime in it
  makes the sentence require knowledge of the implementation to parse - and
  makes it untrue anywhere the same manifest is served by a backend that fans
  out and sheds in JavaScript. The meanings are unchanged: "never
  per-recipient deliveries" and "dropped under backpressure" say the same
  thing without the layer.
  The declaration in `src/index.d.ts` is where this adapter's specifics
  belong, and it now carries one that is easy to meet on a dashboard first: a
  publish that EXCLUDES a socket is delivered by a per-socket walk rather than
  one native `app.publish`, so it is counted by `ws_publishes_total` and does
  not appear in the outcome breakdown. The two counters therefore do not sum,
  by construction rather than by accident - the breakdown counts native
  fan-out calls, and an excluding publish is not one.

- **A `subs.total-mismatch` violation carries the two counts that say which
  defect produced it.** The context gained `connections`, the number of
  connections the sum came from, and `settled`, how many of those carried a
  registry the close path had already released. A membership charged twice and
  a closed connection still enumerated in the live set raise `summed` against
  an unchanged total identically, so the sum alone could not tell them apart -
  `settled` above zero means topics the counter has given up are still being
  summed, and zero rules that out and points at the memberships instead.
  `isSettledSubscriptionRegistry` (utils/ws-symbols.js) reads the WeakSet the
  close path already marks; `buildConnectionAuditSnapshot` takes it as an
  injected predicate rather than importing it, so the builder still reads
  nothing but its arguments and a caller that cannot answer omits the count
  instead of reporting a zero it did not measure.
  `test/invariants.test.js` and `test/auditor-snapshot.test.js` hold both
  arms, including that an absent predicate leaves the field off.

- **The `seq` option resolves through one table on every lane and surface.**
  `stampSeq` used to key on two types and let everything else fall through to
  the counter - including `null` from a nullable column and `'1234'` from a
  JSON round trip, both of which silently marked the topic non-authoritative.
  The table is now total: number and bigint are the explicit authority
  (validated by one shared `explicitSeqValue`, which holds both spellings to
  the safe-integer range the IEEE-double seq space carries unchanged, and
  refuses anything past it rather than rounding two ids onto one seq),
  `true` and absent draw the counter, `false` and `null` omit the seq, and
  anything else throws the legal forms. `publishWireBatch` entries resolve through the same table via
  a shared `resolveEntrySeq`, which also ends two silent entry-lane quirks:
  an entry could not opt OUT of a batch-level counter (`seq: false` fell
  through to the shared options), and a non-number entry seq published the
  entry under whatever the options said. The resolver is one function used
  by production, `createTestServer`, and the Vite dev plugin, so the three
  surfaces cannot drift, and its refusals name the offending entry position -
  one bad value refuses the whole batch, so a caller passing hundreds needs
  more than the value back; `test/batch-sequence-mirror-parity.test.js` holds
  the acceptance and refusal table against the mirrors, and
  `test/seq-stamp.test.js` the resolver itself.

### Fixed

- **A request may say where its body ends only once, and only in a way this
  server and the one in front of it read alike.** Measured against the
  pinned uWebSockets.js: the parser refuses `Content-Length: 0x6`, `+6` and
  `6abc`, and refuses a request carrying both `Transfer-Encoding` and
  `Content-Length`, but it reads the PRESENCE of `Transfer-Encoding` rather
  than its value - `xchunked`, `chunkedX`, `gzip`, `chunked, chunked`,
  `gzip, chunked` and `chunked, gzip` are all decoded as chunked - and it
  accepts an empty `Content-Length`. A conformant intermediary reads an
  unknown coding as one it cannot frame a body with, so it forwards the
  request as bodyless and treats what follows as the next request, while
  this server consumes those same bytes as a chunked body. That disagreement
  is what a smuggled request is made of, so the adapter answers these shapes
  itself: `Transfer-Encoding` must be exactly `chunked` (RFC 9112 6.1 allows
  the coding at most once and only as the final one, and this server decodes
  no other), `Content-Length` must be a bare decimal count, and neither may
  arrive twice. `framingRefusal` in `src/runtime/utils/request-headers.js`
  holds the rule, and it is asked twice over. One lookup,
  `transfer-encoding`, runs in front of EVERY route - wrapped around the
  registrations rather than written into a handler, so the lanes that answer
  before acting on any header set (a built asset, a prerendered page, the
  health and readiness probes, the waiting room's own pages) are covered by
  the same line as the rest. The doors that read the whole header set and
  act on it then ask the whole rule, so SSR, authenticate, admin and the
  handshake also see a framing header sent empty or sent twice.
- **The handshake asks it for itself.** A WebSocket route takes an options
  object rather than a handler, so the wrapper never sees it, and the siege,
  over-capacity and connection-capacity answers in front of the upgrade all
  keep their connections. An ambiguously framed handshake arriving at a full
  gate would have been answered 503 on a connection whose remaining bytes
  are the ones in dispute, so the upgrade callback asks the same one lookup
  before any of them. A repeat of any other single-valued header no longer
  masks a framing one either: the framing answer is returned first, because
  only it says the connection can no longer be read.
- **What that one lookup does not reach, and why the line is there.** A
  header lookup answers the empty string for an absent header and for one
  sent empty alike, and returns the first of a repeated one, so it cannot
  see those two shapes; a lane that never builds a header set still serves
  them. The alternatives were measured against the built static lane in
  `bench/39-request-framing-guard-ab.mjs`. A walk of the header list - the
  only form that sees an empty or repeated framing header - costs about 8%
  of that answer, and an integer compare on the key length ahead of the
  string compare buys none of it back. A lookup form costs at most a few
  percent, and on the quietest host measured it sat inside the control arm's
  own drift. Closing those two shapes in front of every route would be paid
  by every asset request forever, so they are closed where the header set is
  read and acted on anyway, and left open where the answer comes first. A
  case in `test/request-framing-real.test.js` pins the served answer, so the
  line cannot move without a run saying so.
- **A framing refusal closes the connection.** RFC 9112 6.3: a 400 that
  keeps reading leaves the ambiguous bytes in place for the next parse, so
  the refusal ends the connection, and uWS writes the `Connection: close`
  that says so (the adapter writes none of its own, which would put the
  field on the wire twice). Scoped to the two headers that frame a body, so
  a repeated `Authorization` is still answered on a connection that stays
  open, which `test/request-framing-real.test.js` pins beside the refusals. The handshake door separates the two in its own counter as well:
  `ambiguous_framing` where the body boundary is in question,
  `duplicate_header` where it is not.
- **A HEAD request takes the headers and no payload.** uWS writes whatever
  `end()` is handed, and a client stops reading a HEAD response at the
  header terminator (RFC 9112 6.3), so bytes written after it stayed in the
  connection buffer and were parsed as the start of the next response on a
  keep-alive connection. `curl -I` closes the connection and never showed
  it. Two lanes wrote such bytes. The generated errors: a 405 on the
  authenticate path, a 400 from the request edge, a 500 from the SSR failure
  path and the admin lane's JSON errors and handler bodies all went through
  `end(text)`. And SvelteKit itself: its endpoint lane routes HEAD to the
  GET handler and hands that Response back unchanged, pages render in full,
  and dropping the body is left to the server, which node:http does for
  adapter-node and uWS does not. The helpers in `http-helpers.js` take a
  HEAD flag and finish through `endWithoutBody(text.length)`, so
  `Content-Length` still names the entity size; the admin writers do the
  same for a handler body; the SSR writer never reads a HEAD body, reports a
  declared `Content-Length` and otherwise sends no framing header,
  cancelling the stream. A 413 takes no flag: it answers a request body,
  which a HEAD never carries. `createTestServer`'s admin mirror follows.
  `test/head-and-204-framing-real.test.js` pins it over raw sockets: a
  second request pipelined behind the HEAD must begin exactly at the header
  terminator, and for the endpoint a lone HEAD read through EOF must end at
  it.
- **A 204 reports no Content-Length; a 304 only a declared one.** Bodyless
  responses finished through `endWithoutBody(0)` - the implicit authenticate
  success, the SSR writer (SvelteKit's OPTIONS answer and its ETag 304 among
  them) and the admin writers - or through `end()`, which writes the same
  zero: a 204 `Response` an authenticate hook returns, and the static lane's
  304. RFC 9110 8.6 forbids the header on a 204, and permits it on a 304
  only when it names the length of the 200's content, which a zero for a
  rendered page never does.
  `endBodyless(res, status, declaredLength, headOnly)` in `http-helpers.js`
  holds the rule: a 204 reports nothing, a
  304 and a HEAD only the length the Response declared (the header may name
  only the GET's content length, which the Response carries when SvelteKit
  declared it for a rendered page or an app answering HEAD itself set it),
  every other bodyless response zero - a declared length with no bytes
  behind it would leave the client waiting for them, which the SSR writer
  used to allow. Reported without a length, uWS emits neither
  `Content-Length` nor `Transfer-Encoding` and still completes the exchange,
  which the same suite proves by pipelining a request behind each 204 and
  304, the built runtime's admin lane 204 included.
- **The error reference links the extensions repository's errors document
  where it ships.** `svelte-adapter-uws-extensions` carries it at
  `docs/errors.md`, the path `svelte-realtime` uses too, and `docs/errors.md`
  here links that path.
- **`vite dev` no longer withholds an echo that production delivers.** The dev
  plugin read `options.excludeWs` on `platform.publish`, and through it on
  `batch` and on the per-event fall-back `publishBatched` takes for a disjoint
  batch, while production reads no exclusion on any of those: that lane is one
  native fan-out, and skipping a single socket means falling back to a
  per-connection walk. An app developed against the dev server saw the sender
  suppressed and got the echo under `npm start`, with nothing to notice in
  between - and dev was not even consistent with itself, since the batched
  fast path never excluded. Exclusion
  stays declared and implemented where the walk already lives - `publishWire`
  and `publishWireBatch` - and those honour it in dev exactly as before. In
  production the same option also covers the envelope a codec falls back to
  when it declines a frame, which is the supported way to skip the sender
  without a binary payload.
- **`vite dev` refuses the seq values production refuses.** The dev plugin
  stamps no `seq` and read none on `platform.publish`, so `{ seq: 'x' }`, a
  zero, a negative or a fraction delivered under `vite dev` and threw a
  `TypeError` under `npm start`. Every dev lane now runs the value check
  production runs before it admits - `publish` and the wire lanes through the
  delivery seam, `batch` and `publishBatched` over every message before the
  first goes out - so a bad value throws the same error on both servers, with
  nothing of a batch delivered. The publish lanes in dev still stamp no seq on
  the values they accept; the send lanes carry an explicit one as before.
- **A JSON array no longer reaches the app hook as a pre-parsed envelope.**
  `MessageContext.msg` is declared to carry a plain object envelope and to be
  absent for null, an array and a primitive, but the runtime tested
  `parsed === null || typeof parsed !== 'object'` and `typeof [] === 'object'`:
  a frame such as `[{"y":1}]` parsed, matched no control type, and arrived at
  the app hook as `msg`. `createTestServer` and `vite dev` already excluded
  arrays by name, so an app saw one envelope shape in development and another
  in production. The runtime now excludes it the same way; the frame still
  reaches the hook, as raw `data` with no envelope beside it.
- **A shared cohort join holds one reference and leaves the connection in one
  cohort.** `joinSharedCohort` acquired a shared wire-id reference on every
  call while membership is a Set, so a plugin's `trackedSubscribe` of a socket
  the client already held over the wire took a reference the single leave
  released once: the id outlived its last member, the egress split
  over-counted the binary cohort, and every later publish built a binary frame
  for nobody. A join of a topic the connection already holds now acquires
  nothing and announces nothing. The same call could also leave a connection
  on BOTH cohorts - its own first announce refused past the backpressure limit
  put it on the JSON cohort, and a later successful join added the binary one
  without removing that - so it received every shared publish twice, as the
  frame and as the envelope; the successful join now moves the connection
  rather than adding to it, and a join that finds the capability gone - a
  re-sent `hello` replaces the set, a refused per-connection announce poisons
  the wire state - moves it the other way, out of the binary cohort and off
  its reference. Both in the runtime and in `createTestServer`.
  `ws_publish_outcomes_total` is unchanged and stays per native call: a publish
  that splits its topic into cohorts makes one native call per cohort it
  publishes to and reports one outcome for each, so a `no_subscribers` there
  answers for one cohort and not for the publish. That is now stated where the
  metric is documented rather than left to be discovered.
- **A failing `unsubscribe` hook no longer takes the worker or the message
  handler with it.** The hook is fire-and-forget and was invoked bare at
  thirty sites across the runtime, the test server and the dev plugin, so an
  async hook's rejection was an unhandled rejection - fatal under Node's
  default policy - and a synchronous throw propagated into the message
  handler. One helper now invokes it everywhere: a throw is caught, a
  returned thenable gets a rejection handler, and either failure is reported
  once as `ADAPTER-ERR-UNSUBSCRIBE-HOOK` with the topic and the connection's
  request id. The contract is unchanged - the promise is still not awaited, so
  no in-flight set and no bound appear - and the connection keeps its other
  subscriptions. Pinned on the helper, the test server and the built runtime
  over a real socket, throw and rejection both; the fixture's hook selects
  the failure by topic name.
- **`bytes=-0` is answered 416, not with the whole body.** The range parser
  read a zero-length suffix as malformed, and a malformed Range is ignored, so
  a request for the last zero bytes got a 200 with everything. RFC 9110 14.2
  makes a suffix range satisfiable only with a non-zero length; the parser
  (`utils/byte-range.js`, moved out of the static handler so the suite drives
  the served line rather than a transcription of it) now reports it
  unsatisfiable, and the static lane answers `416` with
  `Content-Range: bytes */N` against the negotiated representation's length.
- **A 304 carries the app's configured headers.** The revalidation response
  was assembled from four named fields (`ETag`, `Vary`, `Cache-Control`,
  `Last-Modified`), so every `staticHeaders` entry - HSTS, CSP, frame and
  referrer policy - was absent on every revalidation, and a client that
  revalidates on each navigation saw its security policy once. The 304 now
  writes the representation's 200 header tuples - validators, caching
  directives and every configured entry; `Content-Type` is written only beside
  a body - less the fields that describe the body it does not carry
  (`Content-Encoding`, `Content-Disposition`; RFC 9110 15.4.5), baked per
  representation at index time so the revalidation path stays one loop.
- **Accept-Encoding is negotiated by its weights, not by substring.** Both the
  static lane and the single-chunk SSR lane chose a coding with
  `includes('br')` then `includes('gzip')`, so `br;q=0` - a refusal - was
  served brotli, `gzip;q=1, br;q=0.5` got brotli, and a bare `*` got
  identity. `utils/content-coding.js` reads the list as RFC 9110 12.5.3 does:
  an unlisted coding is acceptable only through `*`, `q=0` refuses, the
  highest weight wins and brotli breaks a tie; identity stays the fallback
  even under `identity;q=0`. The browser shape (brotli listed weightless) is
  decided by one substring search; measured on the static and SSR lanes under
  autocannon, the change sits inside the control arm's spread
  (`bench/38-content-coding-lanes-ab.mjs`).
- **A prerendered trailing-slash redirect is percent-encoded.** The lookup
  matches the DECODED path and wrote it verbatim into `Location`, so a
  prerendered route with a non-ASCII name redirected with the name's raw UTF-8
  bytes in the header - and a client sending the bytes raw in its request line
  got them back the same way. The target is now spelled as a request target
  (`utils/location-target.js`), path segments and query alike, so the redirect
  lands on the lookup that issued it. Pinned against the built runtime over a
  raw socket, encoded and raw-byte spellings both.
- **On Windows, the reserved-character refusal reads the decoded path too.**
  The gate that answers 400 to a path naming an NTFS alternate data stream
  (`:`) or an 8.3 short name (`~`) read the raw request target only, so
  `/x%3Ay` passed a gate that refused `/x:y` and reached the prerendered
  lookup, SvelteKit's router and `read()`, all of which decode before they
  open anything. The predicate (`utils/windows-path.js`) now decodes once
  when the path carries a `%` and refuses on either spelling; a path that does
  not decode is left to the lanes that refuse it themselves. Pure and pinned
  on every platform, and driven against the built runtime on Windows.
- **The liveness and readiness probes answer HEAD.** `healthCheckPath` and
  `readinessCheckPath` were registered for GET only, so a HEAD probe - the
  default for HAProxy's `httpchk` and for most uptime monitors - fell through
  to the catch-all and was answered by the app's own 404, which a balancer
  reads as an unhealthy instance. Both routes now register HEAD beside GET and
  answer it with the GET status, the body's length and no body;
  `createTestServer` registers the same pair. Pinned over a raw socket against
  the built runtime and through `fetch` against the test server.
- **The test server's admin lane refuses the fetch-forbidden methods the way
  production does.** `createTestServer` builds a `Request` for its admin route
  exactly as `handler/admin.js` does, and the same `TypeError` for `TRACE`,
  `TRACK` and `CONNECT` was caught by its construction guard and answered as a
  400 with a JSON body. The lane now checks `FORBIDDEN_METHODS` before anything
  else and answers through the shared `send405`, so the status, the `Allow`
  header and the body are the production ones and the `admin` handler is never
  called. Pinned over a raw socket against the published test server, beside
  the built-runtime case, since a fetch client refuses to send those methods.
- **A worker's uncaught exception no longer takes the whole process with it.**
  A worker thread holds uWS socket handles that libuv knows about and Node does
  not, so when Node tore the thread down after an uncaught exception the loop
  was closed with a poll handle still active and the process aborted:
  `uv_loop_close() while having open handles`. The restart supervisor never got
  to replace the worker, because the process it runs in was gone. The two other
  ways out of a worker - a graceful shutdown and a hard-tier assertion - already
  closed the App first for exactly this reason; the crash path did not.
  It does now, through the same clean exit: report the error to the primary,
  close the App so uWS releases its handles, let one loop turn run, then exit
  the worker. The primary emits the same `cluster.worker-error` event it emitted
  before, so an operator's timeline does not change - only the outcome does,
  from one aborted deployment to one replaced worker.
  An application that installs its own `uncaughtException` handler is untouched.
  Node keeps a worker alive when anything is listening, and an application that
  listens has taken responsibility for the exception, so the runtime defers
  whenever it is not the only listener rather than exiting underneath it.

- **The posture export describes the deployment when `workers` is set.** It is
  one socket path and the option is a build-time constant, so every worker
  evaluated the same install: each unlinked the previous owner's socket and
  bound its own, leaving only the last to bind reachable while the rest
  listened on orphaned inodes, and the first worker to shut down removed
  whichever socket was live at that moment. A consumer read one
  bind-order-chosen thread's posture and believed it was the server's - worse
  than reading none, since the export exists so an edge-defense daemon can act
  on it, and it would have acted on a quiet worker while a sibling was under
  siege.
  The primary owns the socket now. Each worker reports its posture inward on
  the same two occasions it used to push locally - every transition and every
  1 Hz sample - and the primary serves the aggregate: the highest posture any
  worker is in, carrying THAT worker's own `reason` and pressure numbers so
  the line stays internally consistent, plus a `workers` count of the threads
  it summarizes. The kernel readings are host-wide, so which worker they come
  from does not change them. A worker that exits is dropped rather than
  remembered - the aggregate is the worst worker, and a thread that died in
  siege would otherwise pin the deployment there for as long as the primary
  ran. The 1 Hz cadence is driven by the primary at a fixed rate rather than
  by the workers' samples, which would have made it a function of the worker
  count; when no worker has reported, the cadence stops, which is what the
  contract already means by silence. Single-process deployments are untouched:
  the worker still binds its own socket and its line carries no `workers`
  field. The path travels to the primary with the first report rather than
  through the environment, so the option stays the one place it is configured.

- **A publish can no longer claim to be a relayed frame.** `publishWire` has an
  origin side and a relay receive side, and one boolean picks between them: the
  relay side skips the clustered sequence-authority rule, skips the seq value
  check, skips the egress decision, skips the publish counter and the max-seen
  record, stamps the number it was handed instead of drawing the topic counter,
  and does not relay onward. All of that is correct for a frame a sibling
  worker already published and fanned out.
  That boolean was read from `_isRelay` and `_relaySeq` on the caller's options
  object - the same object every documented publish option arrives on - so an
  application could set them and be handled as the relay. It could then put an
  arbitrary number on a topic's sequence, off the publish ledger, past an armed
  egress ceiling, and out through the multi-origin relay the authority rule
  exists to keep unallocated numbers out of. Nothing refused it, and the
  hardening the same entry point already does against adversarial options
  objects sat one line above two keys anyone could type.
  The marker is not a key on that object any more. It is an argument compared
  by identity against a token the runtime never hands out, so no property
  lookup on caller-supplied data is left to satisfy. The relay decision reads
  the same token instead of a `relay: false` the internal caller had to pass
  beside it, so the two settings can no longer disagree. The batch surfaces
  needed nothing: their options copy is field reads rather than a spread, so
  the keys never reached the entries. `test/relay-marker-real.test.js` drives
  the built runtime and asserts the seq the client receives, which is the
  observable projection of that one boolean.

- **A marker on a caller's options object is compared by identity, not
  truthiness.** Naming an internal marker with a `Symbol` keeps a caller from
  spelling it, which is not the same as keeping them from answering it: a
  caller never has to name a key, only to pass an object that answers for every
  key. `new Proxy({}, { get: () => true })`, or an ordinary getter inherited
  from a prototype, satisfies any property-shaped marker without knowing what
  it is called. That let `platform.publish(topic, event, data, forged)` skip the
  admission decision and publish straight past a crossed egress ceiling.
  The batch-admission marker still rides the options object, because the batch
  lanes copy those objects per entry, but neither its key nor its VALUE leaves
  the module that owns them and every lane writes and reads it through one
  pair of helpers. The value is a second symbol that is never used as a key,
  which is what a `get` trap cannot answer: such a trap is handed the key it is
  asked for, so a marker whose value is its own key is echoed straight back.
  The write defines the property rather than assigning it, because a plain
  assignment walks the prototype chain: an accessor installed for that key on
  `Object.prototype` both receives the token and stops the own property being
  created. That second half needed no attacker - any application with an
  accessor on that key made every batch entry re-decide, so a batch delivered a
  prefix and dropped its tail.
  `createTestServer` and the dev plugin take the same decision. The forgery
  case that already existed listed five spellings of the key; it now also
  carries the shapes that name nothing, including the echo.

- **A worker that reports ready and never attaches its relay reader is now
  detected.** The primary hands a worker no relay frames until it reports its
  reader live, which is what keeps a slow boot out of the spill ceiling's reach
  - the ceiling is a stall detector, and a booting worker's unread ring looks
  exactly like a stall. The cost of that gate was the detection that used to
  come with it: a worker that reported ready and then never attached received
  no frames, so no spill accumulated, nothing crossed the age ceiling, and it
  kept acking heartbeats while missing every cross-worker publish its own
  subscribers were owed. The boot deadline could not catch it either, because
  that deadline only applies while a worker is not yet ready.
  The primary now stamps when a worker reported ready and escalates one that
  has not attached within the steady heartbeat timeout, through the same
  request-exit and respawn path as an unresponsive worker. A healthy worker
  attaches in the same tick it goes ready - the two are posted synchronously
  one after the other - so the bound is enormously generous and needs no
  configuration. It is deliberately not tied to `WORKER_BOOT_TIMEOUT_MS`:
  setting that to `0` says an init may take arbitrarily long, which is a
  different statement from allowing a serving worker to miss relay traffic
  forever.

- **The restart budget is stamped on the attach, not on ready.** The attach
  regime above kills only after the steady window, and
  the supervisor's stable window is the same length, so a worker stamped at
  `ready` would read as stably up at every such kill, reset its attempts, and
  a deterministic attach failure would restart once per window for as long as
  the process lived. Stamped on the attach, each kill is one more attempt
  against the slot and the failure walks to `ADAPTER-ERR-WORKER-RESTART-LIMIT`
  like any other crash loop. A healthy worker attaches in the tick after it
  goes ready, so the stamp moves by one tick and nothing else changes for it.

- **`vite dev` applies custom 101 response headers instead of warning that it
  cannot.** `upgradeResponse(userData, headers)` put application headers on the
  handshake in production and dropped them in development, with a warning
  saying the `ws` library does not support custom 101 headers. That reason was
  wrong: `ws` assembles the handshake response itself and emits the assembled
  header lines for inspection before writing them, which is all this needs. An
  app that set a header on connect could not see it work until it deployed.
  Dev now appends the validated headers to that response, so the same handshake
  goes out in both places. The array form stays several headers of one name
  rather than a comma-joined value, which is what multiple `Set-Cookie`
  requires. Validation is unchanged and still runs first, so a malformed name
  or value is refused in development exactly as production refuses it - the
  point of validating in dev at all is that a broken upgrade cannot pass there
  and fail only in production. The `Set-Cookie` advisory now comes from the
  same shared helper production uses, so the two cannot drift.

- **A connection's own state can no longer be silenced from the prototype
  chain.** The runtime keeps per-connection state on the socket's `userData`
  object under `Symbol.for` keys, written with plain assignments. A plain
  assignment is a `[[Set]]`: it walks the prototype chain, and the object uWS
  hands to `open` inherits from `uWS.WebSocket`, whose chain reaches
  `Object.prototype`. An accessor installed there for one of those keys
  received the value and left no own property behind, so the write did nothing
  at all. The keys are reachable by design - `Symbol.for` is what lets a
  bundled copy of a module and a runtime-loaded one resolve the same slot - so
  this needed no hostile code, only an application with an accessor on the key.
  Losing the value was the smaller half. Every one of those sites is a lazy
  initialization or a transition behind a falsy guard, so a swallowed write
  left the guard open and its lane re-ran the initialization on every pass: the
  subscription set rebuilt empty, the coalesce buffer reallocated per message
  and coalescing nothing, the wire-id space restarting.
  `open` now declares every slot as an own property before anything writes one,
  so each later assignment finds an own property and never consults the chain
  again. A slot that is already populated is left untouched, because that is
  the evidence `ws.platform-double-init` reads to refuse a re-entrant open. The
  declaration cannot ride the upgrade object instead: uWS copies that object
  into its own with `[[Set]]`, so a slot declared there is intercepted on the
  way across and arrives absent. Slot presence is no longer a signal that a
  lane has allocated anything; the value is.

- **The process-wide slots are defined the same way.** The slots that have no
  connection to hang a declaration on live on `globalThis` under `Symbol.for`
  keys, so one accessor on `Object.prototype` takes the publication for every
  copy of the module at once, and each is written once per process - exactly
  the write an accessor meets. The operational event sink and its registry, the
  ingress kind registry, the derived and plugin-owned topic prefixes, the
  side-effect hook marker, the shared-cohort hooks, the subscription accounting
  sink, the settled-registry set, the dev dashboard's contributor map and the
  dropped-field warning set are all defined rather than assigned.
  `test/connection-slot-declaration.test.js` installs the accessor first and
  then uses each process-wide slot through its public entry point, so a write
  that reached the accessor fails the case.

- **The admin route's matched path and its reported path are now the same
  path.** The route is registered on the raw prefix and uWS matches the raw
  request target, but constructing a Web `Request` resolves dot segments. So
  `GET /__realtime/../reflect` matched `/__realtime/*`, reached
  `handleAdminRequest`, and handed the app's `admin(request)` a request whose
  pathname was `/reflect`; two segments up reached it as `/escape`. Every
  dispatch and authorization decision such a handler makes reads that pathname,
  so it was deciding about a path the router had never matched.
  The URL is now parsed once, before any body is read, and a request whose
  resolved pathname has left the prefix is answered 400 - not rewritten, since
  a target whose route and whose self-description disagree is ambiguous, and
  silently picking either reading would let a caller aim the admin lane at a
  path of their choosing. Normalization itself is not the fault:
  `/__realtime/a/../introspect` resolves back inside and is served, with the
  resolved path reported. A percent-encoded `..%2f` is one opaque segment
  rather than a dot segment, so it keeps the prefix and is served too. The
  parsed URL is reused to build the `Request`, so the check costs no extra
  allocation on a route that is cold by construction.
  The prefix now has ONE derivation, exported from `handler/config.js` beside
  the other options-derived constants and read by both the route registration
  and the check - two derivations of one prefix is one edit away from a check
  that describes a different route than the one that matched. `createTestServer`
  takes the same decision. `test/admin-path-confusion-real.test.js` drives the
  built runtime over RAW SOCKETS, because every HTTP client resolves the target
  before sending it: `fetch('/__realtime/../reflect')` puts `/reflect` on the
  wire, never reaches the route, and would pass against the defect.

- **`protection: 'auto'` is not inert without an admission ceiling.** The
  declaration said it was. Escalation from `'normal'` to `'elevated'` counts
  consecutive active pressure samples and reads nothing from the admission
  gate, and `startPressureSampling` runs unconditionally wherever the WebSocket
  endpoint is registered - so an app that sets `protection: 'auto'` and no
  ceiling does reach elevated, where every refusal widens its `Retry-After`
  jitter. What actually needs a ceiling is the step INTO `'siege'`: its
  threshold is the ceiling's admit rate doubled, and with no ceiling the gate
  emits no capacity reject and the threshold is `Infinity`. A pinned level is
  not a resolution at all and needs nothing from the gate.
  No behaviour changed here - the declaration did. The configuration the
  sentence described was the one configuration nothing in the suite drove:
  every posture case handed the machine a gate, which is how the claim
  survived. `test/protection-posture-unit.test.js` now drives it with no
  admission at all, in both directions - elevated is reached, siege stays
  unreachable however long the pressure lasts.

- **The batch pre-passes vet seq VALUES, not just the deployment shape.**
  `batch()` and `publishBatched()` both open with an atomic pre-pass whose
  stated purpose is to refuse the whole call before any part of it is
  published. Both asked `assertClusterSequenceAuthority`, which is a TOPOLOGY
  question - and `clusterSequenceValuesAccepted` returns accepted immediately
  when the runtime is not multi-worker, without reading the value. So on the
  default single-worker deployment the pre-pass vetted nothing a caller had
  written, and message k's bad `seq` surfaced later, differently on each
  surface. `batch()` threw from inside `platform.publish` with messages 0..k-1
  already fanned out - the published prefix its own comment says must not
  happen. `publishBatched()` threw from its stamping loop, which delivers
  nothing (the send is at the end) but has already ADVANCED THE TOPIC COUNTER
  and written the max-seen map for every earlier entry: the counter then skips
  numbers no client ever saw, so a watermark can sit above a value that was
  never sent and a republish of it after the payload is fixed reads as
  already-seen, with nothing on the wire to notice by.

- **Both batch pre-passes now ask the value question themselves.** Each calls
  `assertStampableSeq` on the value it has already snapshotted, independent of
  topology, before the first publish and before the first stamp.
  `publishWireBatch` was already right - it validates every entry in its
  snapshot pass - and `vite dev` needs nothing, because it stamps no seq and so
  has no mid-batch throw to hoist. `src/testing.js` takes the same order on
  both surfaces, since an application certifying against `createTestServer` has
  to see the atomicity it will get in production.
  `test/batch-seq-atomic-real.test.js` drives the built runtime. Its
  `publishBatched` case advertises the `batch` capability deliberately: without
  it the call degrades to the per-event loop and the stamping loop under test
  never runs. That case asserts the COUNTER rather than delivery, because that
  lane delivers nothing either way - the counter is the only thing that can
  carry the claim, and the two topics it uses are kept separate so the expected
  first value stays exactly 1.

- **A seq refusal no longer waits for the egress ceiling to relax.** The
  publish lanes validated a `seq` as a side effect of stamping it, and the
  stamp is the last step they take: the ceiling decides first. So with a
  budget armed and its window crossed, `publish(topic, event, data, { seq:
  '5' })` returned `false` - which is also the ordinary answer under load,
  carries no signal that anything is wrong, and is what a caller's retry logic
  is written around. The `TypeError` arrived only once traffic dropped,
  pointing at a deploy that could be weeks old. `assertStampableSeq` now asks
  the value question ahead of the admission decision in `publish` and
  `publishWire`, and inside the batch call gate for `publishWireBatch` - which
  also moves that surface's refusal ahead of the empty-batch early return, so
  an empty call refuses what a full one refuses rather than answering `false`
  for a value it would throw on the moment one entry is added. The harness's
  `publish` takes the same order, so an application certifying against
  `createTestServer` meets the error it will meet in production.
  The check delegates to `stampSeqValue` rather than restating its table, and
  returns early for the two counter spellings - the only arms that read a
  counter map - so it can be handed none at all: a delegation that ever fell
  through to the counter dereferences the absent map and its verdict stops
  matching the stamp's, which `test/seq-stamp.test.js` compares value by
  value, message included. `test/publish-seq-refusal-order-real.test.js`
  drives the built runtime with the ceiling proven to be shedding first, so a
  run where the budget never armed cannot report the claim as verified.

- **`staticHeaders` refuses a name or value that could split a response.**
  `normalizeStaticHeaders` validated the value's TYPE and nothing else, so a
  configured string carrying CR, LF or NUL passed the build and reached
  `res.writeHeader` verbatim. Those bytes terminate a header field on the
  wire, so the remainder of the value is written as further headers - or,
  after a blank line, as a second response body. The value is now scanned for
  all three, and the NAME is held to the RFC 9110 token grammar rather than
  scanned for the same bytes: anything outside `1*tchar` cannot appear in a
  legal field name anyway, and an allowlist cannot be outflanked the way a
  denylist can. Both predicates are the handshake lane's, imported rather than
  restated: a narrower class was tried there once and reverted for letting VT,
  FF and DEL onto the wire, and a fifth private copy of the same rule is the
  drift that module exists to end. Validation runs BEFORE the reserved-key
  drop, so a reserved name is reported rather than silently discarded, and the
  name is checked before lowercasing - some non-ASCII letters fold INTO the
  token alphabet.
  Refused at build rather than sanitised per request, because rewriting a
  configured value at send time leaves an operator believing the header they
  wrote is the header being served. `test/static-headers.test.js` drives the
  splitting payloads, the illegal names, the legal punctuation set, and the
  ordering against the reserved drop.

- **The cursor plugin reads the envelope the runtime already parsed.** The
  adapter decodes and parses a small JSON object frame once and hands it to
  every hook as `MessageContext.msg`, which the type documents as the way to
  avoid "re-running `TextDecoder + JSON.parse` on every frame". The cursor
  hook ignored it and re-did both, allocating a `TextDecoder` per message, on
  a hook that inspects every frame rather than only cursor frames. It now
  takes `msg` when present and falls back to a process-wide decoder for the
  shapes the type documents as absent - binary, over 8 KiB, not a plain
  object. The fallback also stops reading `.type` off a value that parsed to
  `null`: `JSON.parse('null')` succeeds and those reads sit outside the catch,
  so the frame `null` raised `TypeError` out of the hook. Measured against an
  identical control arm at a 1.5% noise floor: 422 ns/frame before, 2.8 ns
  after, with the decoder allocation 99 ns of the difference.
  `test/cursor.test.js` makes the pre-parsed envelope and the raw bytes name
  different topics, so which one the hook acted on is observable.

- **A ref-less recover subscribe answers with an uncorrelatable error.** The
  family ack policy is deliberate silence for a subscribe without a `ref` -
  the client said it would not listen - but the recover lane is the one
  request whose reply the client must correlate: a caller replaying an offset
  that the saturated pending-subscribe gate (or any silent denial) swallowed
  believed itself subscribed and resumed into a silent gap. A subscribe
  carrying `recover` where a resume hook exists is now refused up front, when
  no `ref` rides it, with `{"type":"error","code":"RECOVER_REQUIRES_REF",
  "topic":...}` - the established shape for frames that answer for no
  correlatable request - and a `subscribe-batch` whose recover map names any
  history refuses whole with `topic: null`, before any entry is inspected.
  One shared predicate and frame builder serve production, `createTestServer`
  and the Vite dev plugin, so the surfaces cannot drift; plain ref-less
  subscribes keep their silence, and `recover` with no resume hook stays
  ignored. The code is registered in PROTOCOL.md, in section 3.7 beside
  `CONTROL_FRAME_TOO_LARGE` and in the C.4 registry, and section 3.2's
  silent-mode rule carries the carve-out: an unregistered code is one a
  conforming client is required to IGNORE, so the refusal would have been
  dropped by exactly the hand-rolled clients it exists for.
  `test/recover-ref-contract.test.js` holds the refusal, the with-ref control,
  and both preserved silences on all three surfaces;
  `test/protocol-schema.test.js` pins every emitted error code against the
  registry in both directions.

- **A batch call-level `excludeWs` is the default exclusion for every entry.**
  `publishWireBatch` forwarded its options to the per-entry path on the
  stateless lane - where `excludeWs` rode along as an undocumented side
  effect - and derived exclusions from the entries alone on the stateful
  lane. Which lane runs is a property of the codec (`state` opts into batch
  framing), so the documented way to adopt batch framing silently dropped a
  working call's exclusion: the author-echo bug. The call-level socket now
  defaults every entry on both lanes, and an entry's own `excludeWs`
  overrides it - the same override shape the entry `seq` takes; an entry
  `null` means absent (inherit) on both lanes, where the stateless lane
  previously read it as an override to nothing. Egress delivery deductions
  ride the same per-entry resolution, so the ledger counts what actually
  fanned out. `test/publish-batch-exclude-real.test.js` reads the contract
  off frames two real clients receive, on both lanes.

- **The relay fan-out skips a worker until its reader is live.** The primary
  forwarded relay frames into a worker's ring from the moment of spawn, but
  the worker drains only after module evaluation, its init hook and warmup -
  so the age ceiling, measured from the spill's birth, judged a booting
  worker by the steady-state stall detector: under sustained relay traffic
  the fresh ring filled, the 5s ceiling quarantined the still-booting
  worker, and its respawn landed in the same window, converting one crash at
  relay peak into restart-limit exhaustion and a whole-process exit (the
  stable-uptime budget reset never applied because the slot never stayed
  ready). A worker now reports its relay reader live and the fan-out skips
  it until then, so the ring of a booting worker stays empty and there is no
  backlog to misjudge - for a boot of any duration, which no second deadline
  inside the writer could have covered, since the writer cannot tell a slow
  boot from a dead one. Nothing is owed to that worker yet either: it
  already treats everything from before that moment as a stream it joined
  mid-flight. The three sites that consult the age ceiling now share one
  decision rather than repeating the comparison - the flush wake, which the
  consumer's own drain triggers, was the one that had drifted.
  `test/relay-ring.test.js` pins the shared decision, the re-dating on drain
  progress, and the unchanged quarantine for a drained-then-stalled
  consumer; `test/cluster-relay-attach-gate.test.js` pins the gate.

- **The relay frame ceiling measures the unit its neighbors measure.** The
  sender-side admission compared `String.prototype.length` - UTF-16 code
  units - while the per-peer spill ceilings and the reader's reassembly cap
  count encoded bytes. A ceiling-sized multibyte envelope (up to three bytes
  per code unit) passed admission, fit the reader's headroom, and landed over
  `CLUSTER_RELAY_MAX_PENDING_KB` in every receiver's backlog at once when the
  ring was behind - one publish quarantining every healthy sibling, which is
  the exact failure the ceiling split was built to prevent. Admission now
  decides on `Buffer.byteLength`, with the free length read kept as the fast
  path: UTF-8 never encodes below one byte or above three per code unit, so
  only an envelope inside that band walks the string, once. The batched lane
  sums the same way and still refuses wholesale. Refusals report the exact
  encoded size. `test/relay-frame-ceiling.test.js` holds the three-byte and
  astral refusals on both lanes, the band admit, the summed batch refusal,
  and admission at exactly the ceiling.

- **The consistency auditor stops fabricating `subs.total-mismatch` from its
  own skipped reads.** `buildConnectionAuditSnapshot` attached the cap
  accountant whenever the caller asked for the whole range (`offset === 0 &&
  total <= limit`), but a connection whose `getUserData` throws is skipped
  inside that walk, and its close has not run, so the counter still holds its
  memberships. The window came back one connection short while the counter was
  complete, and `checkTotalSubscriptions` reported the difference as drift. The
  condition is now `out.length === total` - what the cross-check actually
  needs, and one test in place of the two cases anyone thought to name: an
  offset, a limit below the population, and a skipped handle all fail it
  together. A complete window is unchanged and still runs every predicate, and
  a real drift still reports. `test/auditor-snapshot.test.js` drives the freed
  handle through the builder and asserts the predicate stays silent, then holds
  the other side so the guard cannot degrade into disabling the accountant.

- **The reserved admin prefix now holds against a target that arrives inside
  it.** uWS matches the mount against the raw request target, while every lane
  behind it reads a different spelling of that target: the SSR `Request`
  resolves the path, and both the prerendered lookup and SvelteKit's router
  percent-decode before matching. So two shapes missed the mount and reached
  the app's own routing inside the namespace the adapter documents as reserved
  and mounts ahead of page routing - `/foo/../__realtime/introspect`, where
  resolution drops a segment, and `/%5f%5frealtime/introspect`, where decoding
  spells the prefix and no dot segment is involved at all. Which happened was
  the caller's spelling to choose.
  The mirror of the escape the admin lane already refuses, and refused the same
  way: the main request edge answers 400 when a target arrives in the prefix its
  raw form was outside of. Not rerouted into the admin lane - that picks one of
  the two readings on the caller's behalf, and would let a caller reach that
  lane through a spelling a fronting proxy's ACL does not read as admin.

- **What bounds that check.** It runs only while the route is mounted, since the
  mount is what reserves the prefix; with no `admin` export both spellings reach
  the app anyway and refusing one would take away a path the app serves. The
  namespace test is the mount's own - `/__realtime/` and below, leaving the bare
  prefix on the catch-all where uWS leaves it. It sits AHEAD of the prerendered
  lookup, which decodes too, so a prerendered page inside the prefix cannot
  answer the encoded spelling first; the static fast path needs no such care,
  matching raw pathnames against built asset keys that no encoded spelling hits.
  The decode is `decodeURIComponent`, stronger than the router's, because the
  two lanes below disagree about `%2F` and the stronger reading covers both.
  A one-pass character scan decides the rest for free: a path can arrive in the
  prefix only by DROPPING a segment - a dot segment (`.` or `%2e`), a backslash,
  or the whitespace the URL parser strips - or by SPELLING one of the prefix's
  own characters encoded (`%`), so a path carrying none of the five never
  reaches the resolution. That scan measures 7.8 ns per request and the resolve
  408 ns on the paths that take it.
  `test/admin-prefix-entry-real.test.js` drives the resolved and encoded
  spellings over raw sockets, because every HTTP client resolves the target
  before sending it, and the fixture app carries a real route inside the prefix
  so a failure is the app answering a reserved path rather than a status code
  standing in for one. It also prerenders a page there, which is what makes the
  ordering testable rather than assumed.
  `test/admin-prefix-unmounted-real.test.js` holds the other side: with no admin
  handler the same targets are served by that route and that page - which is
  also what proves the prerendered entry exists, since the mount shadows every
  spelling that reaches it.

- **A closing socket leaves the live set first.** The close finally released
  the permit, the subscription accounting, the capability counts, the wire
  states, the shared wire-id refs and the send-gate slot, and the removal
  from `wsConnections` sat last. None of those releases is individually
  guarded, so one throw skipped everything after it - including the removal.
  A stranded entry does not sit still: every publish walk keeps visiting a
  socket whose handle is gone, and its registry keeps counting toward the
  auditor's summed bookkeeping while the accountant has already released
  those memberships, which reads as a ledger mismatch no double charge
  explains and which never clears. The removal owes nothing to the releases
  below it, so it goes first. `test/close-path-ordering.test.js` pins the
  order in the close handler itself - the removal is its own statement, it
  precedes every release that can throw, and it appears exactly once - because
  what has to hold is the position, and a runtime case can only reach the
  arrangement through whichever release it chose to break.

- **The relay ring reads a frame length as unsigned.** `|` yields a signed
  32-bit result, so a prefix with bit 31 set decoded negative - and a
  negative length walks past every guard: it is not greater than the ceiling,
  so the oversized refusal is skipped; it is not greater than the bytes on
  hand, so the wait-for-more break never fires; and `offset += 4 + len`
  drives the parse offset deeply negative, after which the loop emits empty
  frames four bytes at a time until it climbs back to zero. So a corrupt or
  hostile prefix wedged the reader thread that the ceiling exists to protect,
  from exactly the input class its own comment claims to handle. Read
  unsigned, the same bytes are an enormous frame, which is what they claim to
  be and what the ceiling already refuses. The case in
  `test/relay-ring.test.js` closes the reader from its frame callback, so the
  pre-fix arithmetic fails it in milliseconds rather than spinning half a
  billion iterations inside the suite.

- **`If-Range` is evaluated with the strong comparison.** Every validator this
  lane issues is weak by construction - mtime and size, spelled `W/"..."` -
  and the range gate accepted one as an `If-Range` match. RFC 9110 s13.1.5
  requires the strong comparison there, and a weak validator never
  strong-matches. It is not pedantry: `If-Range` exists so a client can splice
  a slice onto bytes it already holds, and a weak validator does not promise
  those bytes are the same octets - two representations that differ may share
  one. Splicing across that yields a corrupt body under a 206 saying it is
  fine. A weak `If-Range` now falls through to the full representation, which
  is the fallback a malformed or multi-range header already takes. A plain
  `Range` is untouched: it claims no consistency, and it is what a resuming
  download manager sends, which is why this costs almost nothing in practice.
  Two cases in `test/static-assets-negotiate.test.js` changed with it - both
  asserted that a matching tag resumes, which is the behaviour being removed -
  and they now pin the refusal and the plain-`Range` resume separately, so
  selecting a representation and being allowed to splice it are tested as the
  different questions they are.

- **A resume frame's epoch map takes the observer gate.** The frame carries two
  client-named maps: `lastSeenSeqs` went through the gate and had its
  ungranted topics dropped, while `lastSeenEpochs` was handed to the hook
  exactly as parsed. They arrive on one frame, keyed the same way, and the
  hook reads them together - checking for an epoch mismatch means iterating
  the epoch map. So the gate dropped a topic from one hand and returned it
  with the other, carrying its generation as well as its name. Both maps now
  take one filter, written once so they cannot drift. The fixture echoes the
  epoch keys the hook received, which is what makes the drop observable;
  asserting on absent replay traffic would pass against a server with no
  resume hook at all. Removing the epoch filter fails the case in
  `test/resume-grant-gate-real.test.js` with the ungranted topic in the list.

- **`PORT=0` is refused under reuseport.** Under reuseport every I/O worker
  calls `listen()` for itself, so an ephemeral port hands each of them a
  different one and the single shared port reuseport exists to provide never
  happens. The fleet boots green and serves where nothing routes: the
  balancer, the health check and the startup log all name port 0. Acceptor
  mode is untouched and must be - the primary binds once and hands
  descriptors to the workers, so one ephemeral port is still one port; that
  is the control case. Refused as `ADAPTER-ERR-CLUSTER-CONFIG-PORT` with the
  other capacity misconfigurations, before any worker spawns. The cases in
  `test/error-registry-cluster-config.test.js` are Linux-only, and not
  because the refusal is: off Linux reuseport is already refused by its own
  id, which fires first, so the condition cannot be reached there and a case
  that ran would assert the wrong refusal.

- **The certificate watcher listens for its own error event.** A watch fails
  two ways. Failing to START throws, and both callers already wrap `start()`
  to degrade instead of crashing. Failing AFTER it started - a permission
  change, the platform's watch resources exhausted - arrives as an `error`
  EVENT when the platform reports it at all, and no one was listening; an
  `error` event with no listener is rethrown by EventEmitter, so a certificate
  watcher could raise an uncaught exception on a process that was serving
  fine, and on a cluster primary that ends the whole fleet.
  The listener is attached whether or not the caller passes `onError`, because
  not crashing is the point and being told is the option. A watch that has died
  is not re-armed by anything, so it is closed rather than left to fire again,
  a pending debounce is dropped rather than fired into a directory the watch
  just lost, and a late error from a watcher `stop()` already replaced is
  ignored. Reported as `ADAPTER-ERR-TLS-WATCH-LOST`, or
  `ADAPTER-ERR-TLS-PRIMARY-WATCH-LOST` on the primary - their own ids rather
  than the existing watch ids, whose text promises a failure at start and an
  arm-time catch-up read that this case does not get.
  `test/tls-reload.test.js` drives the event through the injected `watchFs`
  seam, and pins the EventEmitter contract the whole thing rests on against a
  BARE emitter, so that assertion cannot pass because of the code it justifies.

- **A watched certificate directory that is removed or replaced ends the
  watch, and a moved one where the platform says so.** No platform reports
  that through `error`. Measured: on Windows
  a removed directory makes the watcher narrate its own deletion at about a
  hundred thousand `rename` events a second for as long as the process runs
  and never raises `error`, and the events keep coming after a new directory
  is created at the same path - the handle is on the deleted one. So a removed
  certificate directory was a permanent timer churn, a failing read and a log
  line every debounce window and, on a cluster primary, a reload broadcast to
  every worker on the same cadence. On Linux the same removal delivers one
  `rename` for the directory itself and then nothing, the recreated directory
  is a new inode inotify never watched, and `watching` stayed `true` for a
  watch that would never see another renewal.

- **How the watcher now tells a dead directory from a live one.**
  What both platforms DO deliver is an event that names the watched directory
  rather than an entry inside it - inotify spells it as the directory's
  basename, Windows as its full path - and that spelling is what the watcher
  now acts on: it stats the directory and compares the inode identity recorded
  at start. Gone, or a different inode at the same path, is a dead watch,
  closed and reported through the same lost-watch ids and the same sticky
  degraded state as a platform-reported death. A replaced directory gets one
  final debounced read first, because what replaced it is very often the
  renewal, and on the primary that reload is broadcast. An event that names an
  entry never stats, so a renewal burst costs nothing new, and the same
  spelling on a live directory - a `chmod`, a subdirectory appearing - keeps
  its inode and reloads as before. Nothing detects a directory moved aside on
  Windows: that produces no event at all.
  `test/tls-reload.test.js` drives every branch through the injected `watchFs`
  and `statFs` seams, and two cases remove and rebuild a real directory under
  a real `fs.watch` so the spelling the seams assume is the one the platform
  sends; both are mutation-checked.

- **The cluster primary reads its TLS degraded-state policy from the ledger.**
  Which degradations a success can clear is policy, and the primary carried a
  second copy of it inline: a clear that ended the degradation on any successful
  read, with no equivalent of the sticky watch reason the worker half keeps. Now
  both halves answer through `createTlsDegradedLedger`, so a dead watch stays
  degraded through any later success on either side.
  On the primary that success is reachable: a certificate directory replaced
  by a new one at the same path ends the watch and is then read once more,
  and when the replacement reads cleanly that read is a success following a
  watch death. The inline clear would have ended the degradation there, on a
  process that will never see the next renewal. The case drives the real
  watcher and the real ledger composed the way the primary composes them and
  holds the degradation through the final read; the primary also keeps its
  watcher reference after the report, because the final read's timer is the
  watcher's and only `stop()` at shutdown clears it.

- **The dedup leader decides sharing before it holds the body.** The leader
  path did `await response.arrayBuffer()` and compared the result with
  `MAX_SSR_DEDUP_BODY` afterwards, so the cap bounded what was SHARED and
  nothing bounded what was HELD: every uncredentialed GET or HEAD that reached
  the branch materialised its whole body per request before a byte was
  written, which is exactly what a public media route serves to a first-time
  visitor. Two pieces replace it in `ssr-dedup.js`: `declaresBodyPastCap`
  sends a response whose `Content-Length` is past the cap straight to the
  streaming write, and `readBodyUpTo` reads an undeclared body only until it
  ends or its bytes pass the cap, handing back either the whole body (shared
  as before) or a stream that replays the chunks already read and then
  continues from the source, released as they replay. A leader that passes
  the cap therefore streams the body it will not share, and a waiter that
  attached to it falls through to its own render as it always did. Held by a
  fixture route that emits its first chunk at once and the rest after a
  pause: the first bytes of a body past the cap arrive during the pause
  (buffering would deliver nothing until after it), two concurrent anonymous
  requests for it both complete and both render, and two for a body within
  the cap still render once.

- **The streamed write holds under backpressure on the pinned build.** The
  chunk writer parks on a drain promise when `res.write` reports backpressure
  and the socket's writable event wakes it. Measured in a Linux container with
  the TCP buffers shrunk so a pausing client drives real backpressure: under
  the addon build the 0.5.x line pins (v20.67.0, native uWS v20.77.0) the
  writable wakeup is lost after the first or second backpressure event, the
  writer waits out its 30 s deadline and closes the socket on a body cut at
  180 to 260 KB of 1 MiB; under the pinned v20.69.0 (native v20.79.0) the
  same loop delivers 2 MiB and 4 MiB bodies through thirty to sixty
  backpressure events, over plain HTTP and TLS. Draining the socket from
  inside the handler does not rescue the older build either, so the fix is
  the pin and nothing on the write path changes. Backpressure is a
  socket-buffer event, not a client-speed one: on a real link a body a few
  hundred kilobytes long produces it at gigabit speeds, and the field report
  saw the cut with a fast client; loopback needs a pausing reader only
  because its buffers hold megabytes. The suite therefore streams 16 MiB to a
  client that pauses after every read, over plain HTTP and TLS, and requires
  the terminating chunk: a build that loses the wakeup fails it on the byte
  count after the deadline instead of hanging.

- **The handshake's own header names are not the application's to write.**
  `findUnsafeUpgradeHeader` said which BYTES a 101 header may carry and
  which names are tokens, and nothing said which names the handshake owns.
  uWS appends its own `Connection`, `Upgrade` and `Sec-WebSocket-Accept`
  after the application's headers, and `ws` assembles its own first, so an
  application value for one of those went out as a second line of the same
  name; a forged `Sec-WebSocket-Accept` produced a 101 carrying two, which a
  conforming client refuses. Low severity - the bag is application-authored
  and the client fails closed - but a shared gap the shared predicate was
  built to close. It now refuses those three plus `Sec-WebSocket-Extensions`
  and `Sec-WebSocket-Protocol`, which the server negotiates from the client's
  offer, compared case-insensitively, with the same consequence as an unsafe
  byte: the helper throws, a duck-typed result takes the hook-error path, no
  partial 101. Six named shape vectors join the shared table, so all three
  surfaces are held to the refusal by the same cases, each reading the raw
  response for the marker the refused value carried.
  Measured while there: a value with a code unit in 0x80-0xFF leaves as the
  same two UTF-8 octets on every surface (uWS and `ws` both encode a JS
  string as UTF-8), so the range stays legal and the dev suite now pins the
  spelling the other two already did.

## [0.6.0-next.94] - 2026-08-26

<!-- consumer-release-summary:start -->
### Consumer summary

- **Changed: the topic epoch reports a per-topic generation after a confirmed relay loss.** Every topic previously shared the one per-process generation; a topic whose relayed history a worker proved it lost now carries a freshly minted value on that worker, so its subscribe acks and resume compares repudiate offsets taken before the loss.
  - **Affects:** Resume hooks and replay backends comparing `platform.topicEpoch(topic)`; the value is unchanged for every topic without a confirmed relay loss.
  - **Action:** None; hooks that compare for equality, as documented, inherit the behavior.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The epoch stays an opaque equality-only integer of the same shape; only when it can change moved. Overrides are bounded (4096 topics, oldest-undisturbed evicted) and reset with the process.
  - **Detail:** [Changed engineering detail](#changed-4).
- **Fixed: a relay-gap resync now reaches subscribers that disconnected before the loss was confirmed.** The gap marker walks live connections, so a client that took the stepping sequences and dropped inside the confirmation grace kept a poisoned resume offset; a confirmed loss now mints the topic a new epoch, so that offset cold-rehydrates at its next resume.
  - **Affects:** Multi-worker deployments running the cross-worker state reporter, and clients that never negotiated `relay.resync:1` as well; a reconnect onto a sibling worker already mismatched that worker's own generation, so the mint closes the losing worker's one remaining lane.
  - **Action:** None; the epoch compare is machinery every client already implements, and the bundled client always presents its recorded epochs.
  - **Requires:** No new dependency or option.
  - **Compatibility:** No wire change. The mint is local to the losing worker, whose other resuming subscribers of the topic pay one cold re-snapshot; an offset presented without an epoch matches by the protocol's own rule and stays unrepaired.
  - **Detail:** [Fixed engineering detail](#fixed-5).

- **Fixed: one unreadable cgroup file could pin memory pressure to a looser wall.** A failed read of the nearest group's limit file, while a looser ancestor answered, latched that ancestor for the process life; the signal then measured against a far larger wall than the kernel kills on and stayed low into an out-of-memory death.
  - **Affects:** Containerized deployments whose cgroup hierarchy nests a tighter limit under a looser parent, where a limit file read can fail transiently.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Discovery latches only after a clean probe; an incomplete sample reports the best wall it saw and retries next tick, so a healthy container behaves exactly as before and no threshold, option, or metric name moved.
  - **Detail:** [Fixed engineering detail](#fixed-5).

<!-- consumer-release-summary:end -->

### Changed

- **`platform.topicEpoch` consults a per-topic override map before the
  process generation.** `topicEpochValue` (utils/epoch.js) is the single read
  authority - the platform method, the subscribe ack (including its defensive
  fallback), and every resume compare route through it - so a minted value
  reaches each site at once. Overrides install through `overrideTopicEpoch`,
  bounded at 4096 entries with the longest-undisturbed entry evicted at the
  cap (an evicted topic falls back to the process generation, the honest
  degradation for a loss window old enough to outlive the cap).
  `test/topic-epoch.test.js` pins the fallback identity, the in-place
  replace, the recency eviction, and the harness reset.

### Fixed

- **A client's permit-starved backlog reaches the server while it is
  growing.** The bundled client asks for a replenish once per window, and the
  window empties before the queue fills - so the one frame the window allowed
  left with an empty queue, the once-per-window latch closed behind it, and
  every send that piled up afterwards was invisible. The `queued` field the
  server folds into its saturation reading therefore reported zero through
  exactly the episode it exists to measure, and only an undersized re-grant
  could produce a non-zero depth. The client now also reports on each
  DOUBLING of the backlog, independently of the prefetch latch: the server
  learns a starving connection is starving, while the control frames stay
  logarithmic in the queue bound - at most nine for a window that fills the
  whole 256-deep queue, and none at all for a connection that never starves.
  `test/lease-client.test.js` drives the default 256 window to exhaustion
  with no contrived re-grant and fails when the growth report is removed.

- **A respawned simulator worker presents a new topic generation.** The
  multi-worker simulator derived each worker's generation from its id, so a
  respawn handed the worker back the exact token it carried before - a
  restarted worker claiming continuity with a sequence space it had just
  reset. Production cannot do this: every worker latches its own random token
  and a restart re-latches, which is what makes a client's held offset die
  against the restarted worker and forces the cold re-read. The sim now
  counts worker incarnations in creation order, so every worker and every
  respawn of one presents a distinct token that still reproduces across runs.
  The initial cohort's tokens are unchanged by construction - the count and
  the id coincide there - so a run without a respawn produces the same
  transcript as before and no recorded corpus moved.
  `test/sim-multiworker.test.js` drives a flap and fails on the id-derived
  form.

- **One unreadable cgroup file no longer pins the memory signal to a looser
  wall.** Limit discovery walks the process's own group and its ancestors and
  keeps the tightest limit, but it latched any finite result outright - so a
  transient read failure on the NEARER group's file (an EACCES tick, a
  remount) while a looser ancestor answered pinned that ancestor for the life
  of the process. The reader then measured the resident set against a wall
  several times larger than the one the kernel would actually kill on, and the
  MEMORY signal sat low while the worker walked into an out-of-memory death it
  was supposed to predict - a container with a 1 GiB limit under an 8 GiB
  parent reported a quarter while sitting at twice its own ceiling. Latching
  now requires a CLEAN probe: a sample that could not read one candidate
  reports the best wall it did see and leaves discovery armed, so the next
  sample finds the nearer file. A confirmed absence still stops the reads for
  good. A latched file that stops reading now re-probes on the spot rather
  than reporting no wall for that sample - a read is most likely to fail
  during the memory event the signal exists to report - and that probe may
  re-latch but never concludes absence, since a wall already observed was
  reconfigured rather than proven never to have existed.
  `test/memory-wall.test.js` drives both sequences and fails on the previous
  rules.

- **The relay-gap resync signal heals subscribers the marker cannot reach.**
  The marker walks the live connection set at the confirmation drain, so a
  subscriber that received the sequences stepping over the hole and
  disconnected inside the confirmation grace escaped it - and, holding a
  watermark already past the hole, could resume into a gap-fill that
  silently skips the lost frames forever. That gap-fill was only ever
  possible on the losing worker itself: each worker's generation is its own
  random latch, so a resume landing on a sibling already fails the epoch
  compare. `signalRelayGaps` therefore mints each in-scope gapped topic a
  new epoch (one `randomU32` draw through the deterministic seam) and
  installs it worker-locally before the walk; the pre-loss offset,
  presented with its recorded epoch, then fails the compare there too and
  the topic cold-rehydrates. An offset presented without an epoch matches
  by the protocol's own rule and stays unrepaired; sequence-less topics
  stay outside both halves of the signal. The raced-disconnect heal is held
  in `test/relay-receive-real.test.js` against the compare authority (the
  racer's recorded ack epoch versus the minted value and the
  fresh-subscriber ack that carries it), with the hook-side
  mismatch-to-rehydrate contract held by the resume suites, and the
  seq-less lane pinned unchanged.

## [0.6.0-next.93] - 2026-08-25

<!-- consumer-release-summary:start -->
### Consumer summary

- **Added: every refused upgrade lane answers a backoff header.** A cursor-lane shed, every refusal with the waiting room opted out, and the WS-path navigation route sent no `Retry-After` while the room lane did; all of them now answer the same posture-widened jittered header, with the refusal bodies unchanged.
  - **Affects:** Deployments running `upgradeAdmission` ceilings, and clients or proxies that honor `Retry-After` on a `503` refusal.
  - **Action:** None; the refusal bodies and content negotiation are unchanged, and a client that ignored the missing header keeps working with the present one.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Additive header on lanes that answered none; the bare `503` body stays byte-identical on every lane.
  - **Detail:** [Added engineering detail](#added-4).

- **Added: the dev server ships a built-in diagnostics dashboard.** `vite dev` now serves a self-contained dashboard at `/__uws/dashboard` - live connections, topics with subscriber counts, presence and cursor channels, pressure and egress readings, and versions, kept current over Server-Sent Events - with a downloadable static diagnostic report at `/__uws/dashboard/report` for bug reports.
  - **Affects:** Development only; the production runtime, the build output, and every deployed artifact are unchanged.
  - **Action:** None; open `/__uws/dashboard` during `vite dev`. Pass `dashboard: false` to the `uws()` plugin to disable, or `dashboard: { path }` to move it.
  - **Requires:** No new dependency; the page is one server-rendered HTML string with inline CSS and vanilla JS.
  - **Compatibility:** Loopback-only on socket, `Host`, and `Origin` (the `Host` check defeats DNS rebinding, so `vite dev --host` does not expose it). An extensions package can add sections through the `Symbol.for('svelte-adapter-uws.dashboard-contributors')` registry without the adapter importing it.
  - **Detail:** [Added engineering detail](#added-4).

- **Added: readiness-gated boot warmup.** A cold SvelteKit render costs about 20x a warm one, and that penalty lands on the first real request after every deploy; the adapter now renders the configured paths once during boot, before the readiness probe reports ready, so the first routed client gets a warm response.
  - **Affects:** Every deployment behind a readiness-gated load balancer; the measured first-request latency drops from ~20ms to ~2ms.
  - **Action:** None by default; `/` is warmed. Set `warmup: { paths: ['/', '/dashboard'] }` to warm more routes, or `warmup: false` to disable.
  - **Requires:** No new dependency or option to opt in. A warmup render runs the app's server hooks, so a `hooks.server.js` that records visits can skip warmups via `platform.isWarmupRequest(request)`.
  - **Compatibility:** Adds one SSR render to boot (~20ms) before readiness turns green; a `listen: false` compute worker never warms. The `warmup` option is declared surface both family adapters carry.
  - **Detail:** [Added engineering detail](#added-4).

- **Added: a confirmed relay loss now tells the affected clients, not just the operator.** A worker that proves it lost relayed frames used to tell only the operator, while every affected subscriber kept a resume watermark already past the hole, a desync no reconnect heals; those subscribers now get a `gap` marker that drops the offset and prompts a re-snapshot.
  - **Affects:** Multi-worker deployments running the cross-worker state reporter (`stateHashIntervalMs`); single-process deployments have no relay to lose frames on.
  - **Action:** None; the bundled client negotiates the new `relay.resync:1` capability automatically and handles the marker. An application (or `svelte-realtime`) that re-snapshots on the marker heals immediately; one that ignores it still stops presenting the poisoned offset on reconnect.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The marker reaches only connections that advertised `relay.resync:1`, so every pre-existing or third-party client keeps the exact previous wire behavior; the addition is a new capability token, the evolution path protocol revision 1 explicitly reserves. The marker carries a de-herd window scaled to the room so re-snapshots stagger.
  - **Detail:** [Added engineering detail](#added-4).

- **Changed: the refusal Retry-After jitter is real at the default base.** The band arithmetic collapsed to a constant at the default base of two, so a refused fleet returned together into the same full gate; a two-value band floor now guarantees at least two distinct answers at every base and posture.
  - **Affects:** Deployments at the default `retryAfterSeconds` of two (or a configured base of one); every other configured base keeps its exact bands.
  - **Action:** None; clients that parse the header already handle the range a wider posture produced.
  - **Requires:** No new dependency or option.
  - **Compatibility:** At the default base the normal-posture band moves from a constant `2` to `2..3` and a base of one gains the same two-value band below siege; every other band is unchanged, with only within-band probabilities shifting where `base * spread` is not an integer.
  - **Detail:** [Changed engineering detail](#changed-5).

- **Changed: the subscribe/resume epoch is a random token, not the process start time.** The per-process epoch a subscribe ack carries was the boot wall-clock in milliseconds, leaking uptime, deploy timing, and a cross-socket correlation fingerprint to every client; it is now a random 32-bit integer, an opaque token whose only meaning is equality across a reconnect.
  - **Affects:** Clients that (incorrectly) interpreted the epoch as a timestamp; a client that compared it only for equality, as the protocol always specified, is unaffected.
  - **Action:** None for a correct client. If any client code renders the epoch as a date or stores it in a time-typed column, stop - it was never a time; compare it only for equality.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The field stays a wire-legal integer, so no schema type changes. After a deploy a client that had a live epoch sees it change once and performs one full re-read per topic, exactly as it does across any restart; nothing is lost.
  - **Detail:** [Changed engineering detail](#changed-5).

- **Changed: an idle worker no longer reports memory pressure.** The MEMORY signal measured V8 arena fullness (`heapUsed/heapTotal`), which reads 60-90% on a sleeping process because V8 keeps the arena sized to usage, so the headline pressure value sat near 0.65 while nothing was happening; the basis is now distance to the nearest memory wall.
  - **Affects:** Deployments reading `platform.pressure` (the `value` scalar, the `MEMORY` reason) or the `heap_used_ratio` gauge; idle readings drop to a few percent and rise only toward a real out-of-memory wall.
  - **Action:** None at the default threshold. A deployment that raised `memoryHeapUsedRatio` (for example to `0.97`) to silence idle noise should return to the `0.85` default.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The option name, its `0.85` default, the reason precedence, and the gauge name are unchanged; only the measured quantity moved. In a container the resident set is measured against the cgroup memory limit (worst-of with the V8 heap wall), so the signal fires before the kernel's OOM kill rather than never.
  - **Detail:** [Changed engineering detail](#changed-5).

- **Fixed: remote smooth entities move between packets, not only on them.** The render loop's motion gate read the interpolator's motion flag one line after `beginFrame` had reset it, so the flag was always false, playback frames never rendered, and remote motion was quantized to the packet rate; the gate now captures the flag before the reset.
  - **Affects:** Apps rendering remote entities through a smooth channel's `onFrame` loop; motion between wire frames now interpolates at display rate instead of freezing until the next packet.
  - **Action:** None.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Idle behavior is unchanged - once every entity's ring settles, the loop goes quiet exactly as before; only frames during live playback are added.
  - **Detail:** [Fixed engineering detail](#fixed-6).

- **Fixed: a saturated flow-controlled client now lifts the worker pressure value.** The fold of send-gate saturation into `platform.pressure.value` could never fire - the server read its own mirror of the gate, which never consumes a permit and always reads zero - so the client reports its waiting-send backlog in the replenish frame and the server folds that report.
  - **Affects:** Deployments reading `platform.pressure.value` (or `onPressure` snapshots) with flow-controlled clients; the value now rises while such a client reports a starved backlog, and decays as before.
  - **Action:** None; a client that never sends the field keeps today's behavior exactly.
  - **Requires:** No new dependency or option.
  - **Compatibility:** The `request-n` frame gains an optional additive `queued` field (protocol revision unchanged); a client with no backlog emits the historical byte shape, and the server clamps the untrusted report to at most 1.
  - **Detail:** [Fixed engineering detail](#fixed-6).

- **Fixed: a crafted duplicate command id is dropped at decode.** The smooth command codec enforced strictly increasing ids only at encode, so a hand-built ingress frame carrying a zero id delta decoded cleanly and could double-apply a command id; decode now drops the duplicate and keeps the entries behind it intact.
  - **Affects:** Deployments accepting binary smooth-command ingress from untrusted clients; the JSON command path and every well-formed client are unchanged.
  - **Action:** None; the encoder never produced such frames, so only crafted or corrupt input behaves differently.
  - **Requires:** No new dependency or option.
  - **Compatibility:** Well-formed frames decode byte-identically; a frame carrying a duplicate id now loses exactly that entry while the entries behind it still arrive, where the duplicate previously decoded as a real command.
  - **Detail:** [Fixed engineering detail](#fixed-6).
<!-- consumer-release-summary:end -->

### Added

- **Every refused upgrade lane carries the jittered Retry-After.** The header
  previously rode only the waiting-room lane's non-HTML refusal: a cursor-lane
  shed, every refusal with `waitingRoom: false`, and the WS-path navigation
  route's two refusal shapes all answered a bare `503` with no backoff signal,
  so one full gate told some clients to wait and others nothing. All of them
  now answer the same posture-widened `Retry-After`, from the room's
  configured base where a room exists and a shared default base of 2 where
  none does; the refusal bodies and content negotiation are byte-identical.
  Pinned by header assertions on every refusal lane across the production
  handler and the packaged test server, including the cursor lane under a
  pinned siege.

- **Readiness-gated boot warmup for the SSR render path.** The lifecycle
  already holds an instance in `starting` (readiness `503`) from the socket
  bind until the `init` hook commits; warmup extends that window by one step,
  rendering each configured path through the real `server.respond` engine
  before the flip to `ready`. Because a load balancer will not route until
  readiness is green, the warm render is guaranteed to precede the first real
  client - a guarantee a boot-time request burst cannot make, since it races
  the balancer. Scope follows measurement: only the SSR lane is warmed, since
  a cold static or health route already answers at warm latency; the cold
  penalty is entirely the render path (engine, the app's lazy server modules,
  and the JIT). The `warmup` option is `true` (warms `/`), `false`, or
  `{ paths }`; the value is baked to a path list and read in the lifecycle
  boot. Only a serving worker warms - a `listen: false` compute worker owns no
  socket and never renders. Warmup never blocks readiness on failure: a render
  that throws is reported and boot proceeds. The synthetic warmup request is
  tagged by object identity in a WeakSet, never a header, and surfaced through
  `platform.isWarmupRequest(request)` so an app hook can skip per-visit side
  effects. Driven by a real cold-boot test asserting the warm render logs
  before the ready line, plus an in-process render against the built server.

- **The relay-gap resync marker, on the same drain that reports the gap.**
  The contiguity detector already proved per-topic frame loss to the operator;
  the affected clients now hear too. `signalRelayGaps` (handler/lifecycle.js)
  walks the live connections once per confirmed-gap drain and sends each
  subscriber of a gapped sequence-lane topic that negotiated `relay.resync:1`
  an unsolicited `{"topic":"__replay:<topic>","event":"gap","data":{"lost":n}}`
  marker, with a `j` de-herd window sized at 1ms per local subscriber (capped
  at 2s) so one gap does not synchronize a room's re-snapshots. The bundled
  client advertises the token and, on the marker, drops the topic's tracked
  offset and epoch - the offset has already stepped past the hole, so
  presenting it on a reconnect would gap-fill from beyond frames the client
  never received - and dispatches the marker through the event stores for the
  application's re-snapshot. Scope is exactly the loss: only the gapped
  topic's subscribers, only on the worker that lost the frames, never
  `{seq: false}` or reserved plugin topics (no offset to poison; those lanes
  own their reconvergence). A socket past its backpressure ceiling that drops
  even the marker is closed `1013`, the resume flush's own escalation. The
  drain's diagnostic reports `signalledClients`/`closedClients`, and
  PROTOCOL.md registers the token (5.1) and the marker (8.1). The suites
  hold the marker with its count and window, the non-opted silence, and the
  reconnect that no longer presents an offset as observed client behaviour,
  and drive the refused-marker close against the runtime's live-connection
  walk.

- **The dev dashboard endpoint, rendered by one path for both documents.**
  `renderAppShell(snapshot, { live })` returns a complete self-contained HTML
  document - inline CSS, inline vanilla JS, the snapshot embedded as an
  `application/json` script tag with `<`, U+2028, and U+2029 escaped so data
  can never terminate the block - and the same function renders the live
  SSE-driven page and the static report attachment. The page builds its DOM
  through `textContent` exclusively, so snapshot data never becomes markup.
  Every snapshot carries one strictly increasing sequence number shared by
  the embedded copy, the SSE frames, and the reconnect fetch; the client
  discards anything not newer, so a slow fetch cannot race the stream
  backwards, and the discard guard embedded in the page is the exported
  function the unit suite pins. The loopback gate checks the socket address,
  the `Host` header (brackets and the IPv4-mapped spelling handled, a
  loopback host matched by a complete-IPv4-in-127.0.0.0/8 parse so a
  `127.`-prefixed hostname an attacker registered is refused - the
  DNS-rebinding defense), and the `Origin` header when present, and drains an
  unread request body before refusing so the client actually receives the
  403. The snapshot composes existing readings only:
  `platform.introspect()`, the plugin's subscription map (derived
  `__presence:`/`__cursor:` channels presented as their own tables), and the
  runtime version info. Contributors registered under the
  `Symbol.for('svelte-adapter-uws.dashboard-contributors')` registry add
  sections cross-package with no import edge; a throwing contributor loses
  its section, never the page. Driven by real HTTP requests through the
  plugin's own middleware, including a real WebSocket client whose
  subscription appears in the streamed frames.

- **Browser-rendered coverage for the waiting room and cursor-canvas
  geometry, across a viewport ladder.** The waiting-room surfaces were
  tested only at string and HTTP level; nothing ever rendered them. The
  Playwright lane now owns two at-capacity servers (fixture variants with a
  two-connection `maxConnections` gate, saturated over real held sockets)
  and drives the built-in holding page in a real browser: the rest state,
  the persistent status region rewriting from the live poll, a poll that
  cannot reach the server as a visible announced state, and the announced
  recovery - plus the opted-out accessible 503 with its manual form and
  `Retry-After` - each asserted at four viewport rungs from 360x640 to
  1920x1080 with the panel on screen and no horizontal overflow, and the
  refused WS-path navigation serving the holding page. The cursor suite
  gains geometry: a mover held at known coordinates must paint inside the
  mapped canvas region and must not paint a far region, per rung and per
  bundler path, where a cursor painted at the wrong coordinates previously
  passed the changed-pixels check. Fixture variants only the browser lane
  consumes are excluded from the vitest pre-build; the lane builds its own.

- **`request-n` carries the sender's permit-starved backlog.** The
  flow-control replenish frame gains an optional additive `queued` field
  (PROTOCOL.md section 3.6, revision unchanged): the count of sends waiting
  because the current window is spent or expired, reported at request time.
  The reference client sends it from the replenish latch - a healthy
  low-water replenish has no backlog and emits the historical byte shape -
  and the server folds the report, clamped against the reference queue bound,
  into the per-connection saturation peak the pressure sampler consumes. The
  field is advisory and untrusted: everything non-numeric, non-integer, or
  non-positive collapses to zero, a hostile claim caps at 1, and a peer that
  predates the field is byte-identical in both directions. Because the report
  is client-asserted, it can lift only `value` - `reason`, `active`, and the
  admission postures derive from server-side counters alone, and the typings
  say so where `value` is documented. Schema and
  test-vector entries ride along. Driven over the real runtime: a reported
  backlog raises the fold input by its reported fraction, a plain replenish
  leaves it at zero, and the grant path answers every shape.

### Changed

- **The refusal Retry-After jitter gains a two-value band floor.** The
  arithmetic had a degenerate case: `base + floor(random() * base * 0.5)` is
  a constant at the default base of 2, because `floor(random() * 1)` is 0 on
  every draw - an anti-herd shape that spread nothing, so a refused fleet
  returned together into the same full gate one second later. The band is now
  `max(2, ceil(base * spread))`, guaranteeing at least two distinct answers
  at every base and posture: what it costs is one extra second for at most
  half the refused clients on a path that is already shedding, and what it
  buys is that a refused fleet is no longer guaranteed to return together.
  The band never narrows and its floor is always the base; the only bands
  that move are the constants - the default base 2 at normal posture, and a
  configured base 1 at normal and elevated - while base 3 and every base
  from 4 up keep their exact bands at every spread (a non-integer
  `base * spread` shifts probability inside an unchanged band). Pinned by
  deterministic injected-RNG cases on the shared arithmetic and by the
  existing posture-band cases, which pass unchanged.

- **The per-process epoch latches a random 32-bit integer instead of the
  wall clock.** The subscribe/resume epoch is the per-worker generation token
  a reconnecting client compares to detect a reset seq space - opaque by
  contract, only ever tested for equality. Latching it from the boot
  wall-clock made it a working timestamp: a boot-time epoch leaks the process
  start time to every unauthenticated client, which is uptime, deploy timing,
  and a cross-socket correlation fingerprint behind a load balancer. It now
  latches `randomU32()` from the runtime RNG seam - the one latch every emit
  site (production, dev, and testing all reach `processEpoch()`) draws from,
  so the domain moves everywhere at once. Reproducible under a seeded RNG, so
  the deterministic simulator still replays. The value stays an integer, so
  the wire type is unchanged; `protocol.schema.json` now documents both epoch
  fields as opaque equality-only tokens, and the client's existing
  equality-only handling is unchanged. Pinned by domain tests (the latch
  reads the RNG not the clock, changes across a restart, stays in
  `[0, 2^32)`) and the schema-description assertion; the resume suite's epoch
  cases pass unchanged. The random-token choice is the family contract the
  Bun sibling mirrors.

- **ROADMAP.md drops the outcome map, keeping the line's purpose, non-goals,
  and promotion exit contract.** The outcome map enumerated each outcome, the
  actor it served, and the delivering work; it read as a plan of the shipped
  release rather than a contract for a consumer, and the same information is
  already the release's own gates and suites. The file now states what the
  line is for, what it deliberately will not do, and the independently
  checkable evidence that gates promotion to `latest` - the parts a consumer
  or a maintainer acts on. The exit contract is unchanged.

- **The MEMORY pressure basis is distance to the nearest wall, not arena
  fullness.** The memory sample fed to the reason comparison, the `value`
  fold, the `heap_used_ratio` gauge, and the send-gate window sizing was
  `heapUsed/heapTotal` - a per-isolate arena-fullness reading that sits at
  60-90% on an idle process and saws with GC. The sample is now the
  worst of two walls, each measured with the quantity it kills on:
  `heapUsed` against `v8.getHeapStatistics().heap_size_limit` (latched
  once and treated as fixed for the process life), and the resident set
  against the cgroup memory limit - rss and not heap, because the kernel's
  OOM killer charges the whole resident set, so a heap-based reading
  against the container wall would sit below any threshold at the moment
  of the kill on a stack carrying native memory. The cgroup limit is
  discovered once: at the cgroup root (the container default - a private
  cgroup namespace presents the pod limit there) and, where
  `/proc/self/cgroup` names a deeper visible path (a host cgroup
  namespace), at the process's own group and its ancestors, latching the
  file with the tightest limit; v2 `memory.max` and v1
  `memory.limit_in_bytes` are both understood, `max` and the v1 sentinel
  mean no wall, a confirmed absence stops the reads for good, and a
  transient failure keeps discovery armed. Purely-native growth on an
  uncontained host stays the job of PSI memory pressure and
  `resident_memory_bytes`. The `memoryHeapUsedRatio` name and `0.85`
  default are unchanged - idle now reads a few percent, and 0.85 is
  OOM-adjacent on both walls because each arm measures the quantity its
  wall kills on. Pinned by pure availability-shape tests and by
  recomputing the sampled reading from the raw isolate and cgroup
  primitives on the built modules.

- **The microbench runners surface error evidence and refuse to average
  failure.** The autocannon runners read only requests, latency, and
  throughput from each result, so a saturated or erroring run printed a
  clean-looking rate, and a failed server start recorded a zero row that
  averaged in beside healthy ones. Every runner now reads the errors,
  timeouts, and non-2xx counters (shared helper,
  `bench/autocannon-evidence.mjs`), prints them beside each row, and marks
  any row with a nonzero count - or a failed start - as not comparable:
  excluded from ratios, multipliers, and the overhead breakdown rather than
  silently shaping them. The A/B runner drops a round in which either arm
  saw failures and reports its clean-round count beside the medians,
  refusing a verdict below two clean rounds; the dedup runner records a
  failure instead of fabricating a worst-case render count. The bench
  README's environment record now requires citing those counts beside any
  published number. Capacity and knee claims remain the capacity kit's job;
  this stops the microbench rows from hiding failure.

- **The family memory-pressure contract is an accepted decision.**
  `docs/decisions/memory-pressure-signal.md` defines the engine-portable
  basis both family adapters implement: the nearest-wall worst-of, its
  degradation rules (an engine without a reported allocation ceiling
  contributes no engine arm; no discoverable wall on either arm reads 0,
  never a false alarm - arena fullness is not part of the contract on any
  engine), and the shared `memoryHeapUsedRatio` name with its 0.85 default.
  The sibling adapter adopts the contract on its own runtime primitives.

- **The per-topic byte-rate stat documents its unit.** `topicPublishBytesPerSec`
  and the `bytesPerSec` field it gates always measured UTF-16 code units of
  the JSON envelope - equal to bytes for ASCII envelopes, up to 3x under the
  UTF-8 wire size for heavily non-ASCII payloads - while the README and
  typings said bytes. They now state the unit and the reason it stays: the
  runaway-publisher stat is advisory detection, an exact byte count would add
  an O(length) encode to every publish, and the egress ceilings - which
  refuse rather than warn - already charge real wire bytes. The README also
  records the control-frame posture as a design position: `welcome`, acks,
  and flow-control grants are counted in per-connection stats but charged
  against no egress budget, because refusing the grant frames that pace a
  client down would wedge flow control exactly when it is needed.

### Fixed

- **The smooth render loop paints interpolation playback between wire
  frames.** The loop's early-out gate read `smoother.motionPending` one line
  after `smoother.beginFrame(mono)` had reset the per-frame motion
  accumulator, destroying the previous frame's verdict before the one
  consumer of it ran. The gate therefore degenerated to
  `(!dirty && !localMotion)`: `sampleInto` - the only producer of the flag -
  ran only on dirty (packet-arrival) frames, so a remote entity snapped to a
  fresh sample whenever a packet landed and held frozen until the next one,
  and every entity moved in unison at the wire rate regardless of the
  display's. The verdict is now captured before `beginFrame` runs.
  Idle behavior is preserved: the flag only bridges playback, so a settled
  ring reads no motion and the loop still goes quiet. Pinned by a playback
  test that feeds two stamped samples and counts position advances across
  the wire-silent frames after them - the pre-capture gate fails it - plus a
  quiet-after-settle case so the flag cannot pin the loop awake.

- **A saturated flow-controlled client lifts the worker pressure value.** The
  pressure sampler folds the worst per-connection send-gate reading into
  `platform.pressure.value` (worst-of, halved each sample) - and that input
  was structurally zero: the replenish path read the server's own mirror of
  the gate after re-granting it, and the server's mirror never consumes a
  permit, so a freshly granted window always reads idle. No ordering of that
  read can help - the mirror reads 0 while unexpired and 1 exactly when an
  idle client resumes after its TTL, the opposite of saturation - so the
  reading now comes from the client's reported backlog on the `request-n`
  frame, normalized and clamped, with all three surfaces (production
  handler, dev bridge, test harness) aligned on the same helper. Driven over
  the real runtime by reading the fold input off the booted module while a
  real client replenishes.

- **Replenish grant sizing reads the cached heap ratio, not a live syscall.**
  `grantSizeFor` called `process.memoryUsage()` on every lease hello and
  inbound `request-n` frame - a syscall on the replenish path, and the one
  input that reached the
  deterministic simulator unvirtualized, so lease grant sizes depended on the
  host heap at test time. It now reads the ratio the 1 Hz sampler already
  caches; before the first sample the cache reads 0 and the full base window
  is handed out. Pinned with a spy asserting the replenish path never touches
  `process.memoryUsage` while the cached ratio still narrows the window.

- **Listener sweeps iterate a snapshot of the listener set.** A pressure or
  publish-rate listener that registered another listener from inside its
  callback extended the very sweep it was running in, so the newcomer ran
  against a transition it never saw begin - and a listener registering
  listeners could extend the sweep unboundedly. Each sweep now iterates a
  snapshot; a newcomer joins the next sweep, and a listener removed
  mid-sweep still fires once in the sweep already underway - standard
  emitter semantics on both edges. Allocation lands only on transitions and
  over-threshold windows, which are rare. Pinned for both sweeps on the
  built modules.

- **The smooth command decode drops a duplicate id instead of applying it.**
  The codec's strictly-increasing-id rule was enforced only at encode; decode
  computed each id as the previous id plus a varint delta and accepted a zero
  delta, so a hand-built `0x03` ingress frame could deliver the same command
  id twice to the routed batch. Decode now drops any entry whose id fails to
  increase past the first - a zero delta, and the delta so large that float
  addition collapses onto the previous id, both spell a duplicate - and keeps
  the entries behind it intact
  by consuming the dropped entry's value before skipping it, so a crafted
  frame can neither double-apply a command nor shift the commands behind it.
  Pinned as a unit round-trip on a spliced frame with a positive control, and
  as the routed batch a real connection's crafted frame produces.

- **The metrics cluster-containment entries state reachable causes.** The
  errors reference told an operator to read `metrics.primary-unreachable` as a
  dead worker port, but posting to a closed `MessagePort` is a silent no-op on
  current Node: a dead channel produces no line at all, and the collection
  deadline answers degraded without one. The entry now names what does produce
  the throw - an instrumented port whose piggybacked context structured clone
  refuses - and sends the operator to the attached error instead of a port
  hunt. The `metrics.merge-failed` entry now documents that no deliverable
  report reaches the combine step malformed, so the line means the merge
  itself threw, and the catch exists to keep the worker's shared in-flight
  collection promise settling. The merge backs that statement mechanically:
  label sets are bounded in key count and value length, label keys outside
  the exposition grammar are refused (the format has no key escaping, so a
  bad key cannot be rendered safely), non-record label shapes are refused
  rather than aliased onto the unlabelled series, the registration inventory
  a report may carry is trimmed to a bounded length,
  and the document seats a bounded number of distinct series, so a delivered
  collection is dropped, trimmed, or collapsed sample by sample but can never
  push the merge into a string or a set the engine refuses. Both entries are
  driven against the built runtime in a
  real worker thread - the first through a prototype-level port wrapper whose
  real `postMessage` raises a real `DataCloneError`, the second through the
  dispatch's own resolve call - with each emitted event bound to the error
  that crossed the catch.

- **The relay-gap emission derives from the error registry instead of
  repeating it.** The emitter stated the event's component, event name,
  severity, and problem sentence as inline literals that happened to agree
  with the `ADAPTER-ERR-RELAY-GAP` registry entry; they now come from the
  entry itself, so the registry and the wire cannot state different facts.
  The emitted values are unchanged, and the real-subscriber relay suite
  observes them as before. The desync coverage matrix now cites, for every
  delivery path, the test that holds its row as behaviour a real client
  observes - including new real-wire cases for cursor frame corruption with
  convergence, a mid-stream JSON fallback leaving the smooth delta chain
  intact, and explicit per-entry batch sequences arriving verbatim.

[Continue with next.92](./early-prereleases.md)
