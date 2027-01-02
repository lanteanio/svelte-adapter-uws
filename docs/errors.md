# Error reference

Search this page with the exact stable ID, code, event, or beginning of the message you saw.
Each failure has a stable ID, a searchable message prefix and guidance on recovery.
Console messages carry the ID even when they bypass the diagnostic event pipeline.
After a failed hook `vite dev` and `createTestServer` also print the error with its
stack, unless an event sink is set. Production does not, see [how to get it there](./hooks.md#handle-hook-failures).
[Event coverage](#emitted-diagnostic-event-coverage) also lists informational events
that need no recovery action.

This is the adapter-owned part of the ecosystem index. The sibling packages
generate and ship their own runtime-owned references on the same release channel:

- [svelte-realtime errors](https://github.com/lanteanio/svelte-realtime/blob/main/docs/errors.md)
- [svelte-adapter-uws-extensions errors](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/main/docs/errors.md)

| Stable ID | Code or event | Searchable message prefix |
|---|---|---|
| [ADAPTER-ERR-LISTEN](#adapter-err-listen) | `LISTEN_FAILED` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.listener event=runtime.listen.failed severity=fatal] runtime.listen.failed: Could not bind the server listener on` |
| [ADAPTER-ERR-VITE-LOAD](#adapter-err-vite-load) | `vite.handler.load-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=vite.websocket event=vite.handler.load-failed severity=error] vite.handler.load-failed: Initial loading of the WebSocket handler` |
| [ADAPTER-ERR-VITE-RELOAD](#adapter-err-vite-reload) | `vite.handler.reload-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=vite.websocket event=vite.handler.reload-failed severity=error] vite.handler.reload-failed: Hot reloading of the WebSocket handler` |
| [ADAPTER-ERR-NATIVE-LOAD](#adapter-err-native-load) | `install.native-load.failed` | `Could not load uWebSockets.js.` |
| [ADAPTER-ERR-REQUEST-TIMEOUT](#adapter-err-request-timeout) | `websocket.request.timeout` | `request timed out` |
| [ADAPTER-ERR-REQUEST-CLOSED](#adapter-err-request-closed) | `websocket.request.connection-closed` | `connection closed` |
| [ADAPTER-ERR-ADMIN-HANDLER](#adapter-err-admin-handler) | `admin.handler-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.admin event=admin.handler-failed severity=error] The admin handler failed; the request was answered 500.` |
| [ADAPTER-ERR-RELAY-FRAME-OVERSIZED](#adapter-err-relay-frame-oversized) | `cluster-relay.frame-oversized` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster-relay event=cluster-relay.frame-oversized severity=error] A worker sent a relay frame larger than this process will reassemble; its relay stream was stopped.` |
| [ADAPTER-ERR-RELAY-FRAME-REFUSED](#adapter-err-relay-frame-refused) | `cluster-relay.frame-refused` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster-relay event=cluster-relay.frame-refused severity=warn] A publish was too large for the cluster relay and was not sent to other workers.` |
| [ADAPTER-ERR-RELAY-SPILL-OVERFLOW](#adapter-err-relay-spill-overflow) | `cluster-relay.up-spill-overflow` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster-relay event=cluster-relay.up-spill-overflow severity=error] This worker could not hand its relay backlog to the primary within its spill ceiling and is exiting to be replaced.` |
| [ADAPTER-ERR-RELAY-CODEC-FAILED](#adapter-err-relay-codec-failed) | `relay.codec.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay event=relay.codec.failed severity=error] A wire codec failed to encode for connections on this worker; they received that frame as JSON.` |
| [ADAPTER-ERR-RELAY-WATCH-FAILED](#adapter-err-relay-watch-failed) | `relay.watch.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay event=relay.watch.failed severity=error] Server code that watches relayed events threw. The event reached the sockets of this worker.` |
| [ADAPTER-ERR-CLUSTER-WORKER-ERROR](#adapter-err-cluster-worker-error) | `cluster.worker-error` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster event=cluster.worker-error severity=error] A worker thread reported an error.` |
| [ADAPTER-ERR-DIVERGENCE](#adapter-err-divergence) | `divergence.detected` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.divergence event=divergence.detected severity=error] Cross-worker state divergence was detected; evidence is retained behind the authenticated diagnostic lookup.` |
| [ADAPTER-ERR-DIVERGENCE-QUIET](#adapter-err-divergence-quiet) | `divergence.quiet-state` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.divergence event=divergence.quiet-state severity=warn] Workers disagree about quiet-topic history; this is expected after a worker restart and never triggers a restart.` |
| [ADAPTER-ERR-INVARIANT](#adapter-err-invariant) | `invariant.violated` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.assertion event=invariant.violated severity=` |
| [ADAPTER-ERR-METRICS-MERGE](#adapter-err-metrics-merge) | `metrics.merge-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.metrics event=metrics.merge-failed severity=error] The cluster metrics merge failed; this scrape answers with the local worker only.` |
| [ADAPTER-ERR-METRICS-MIRROR-READ](#adapter-err-metrics-mirror-read) | `metrics.mirror-read-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.metrics event=metrics.mirror-read-failed severity=error] The metrics mirror read failed during cluster collection; this worker reports as a gap between expected and reporting.` |
| [ADAPTER-ERR-WARMUP-RENDER](#adapter-err-warmup-render) | `runtime.warmup.render-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.warmup event=runtime.warmup.render-failed severity=warn] A boot warmup render failed; readiness proceeds without it.` |
| [ADAPTER-ERR-METRICS-PRIMARY-UNREACHABLE](#adapter-err-metrics-primary-unreachable) | `metrics.primary-unreachable` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.metrics event=metrics.primary-unreachable severity=error] The metrics snapshot request could not reach the primary; this scrape answers degraded with the local worker only.` |
| [ADAPTER-ERR-SINK-FAILED](#adapter-err-sink-failed) | `operational.sink.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.observability event=operational.sink.failed severity=error] The configured operational event sink failed; console fallback was restored for this event.` |
| [ADAPTER-ERR-PRESSURE-LISTENER](#adapter-err-pressure-listener) | `pressure.listener-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.listener-failed severity=error] A pressure listener failed.` |
| [ADAPTER-ERR-CALLBACK-REJECTED](#adapter-err-callback-rejected) | `runtime.callback.rejected` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.callback event=runtime.callback.rejected severity=error] An async callback of the application rejected. Nothing waits for it, so nothing else changed.` |
| [ADAPTER-ERR-PRESSURE-RATE-LISTENER](#adapter-err-pressure-rate-listener) | `pressure.publish-rate-listener-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.publish-rate-listener-failed severity=error] A publish-rate listener failed.` |
| [ADAPTER-ERR-PRESSURE-RUNAWAY-PUBLISHER](#adapter-err-pressure-runaway-publisher) | `pressure.runaway-publisher` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.runaway-publisher severity=warn] A publisher crossed a configured per-topic pressure threshold.` |
| [ADAPTER-ERR-PRESSURE-TOPIC-REGISTRY](#adapter-err-pressure-topic-registry) | `pressure.topic-registry-high` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.topic-registry-high severity=warn] The topic registry crossed its cardinality warning threshold.` |
| [ADAPTER-ERR-PRESSURE-SAMPLE](#adapter-err-pressure-sample) | `pressure.sample-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.sample-failed severity=warn] The pressure sampler encountered a sampling error; the worker continues with fallback or prior readings.` |
| [ADAPTER-ERR-EGRESS-REFUSED](#adapter-err-egress-refused) | `egress.publish-refused` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.egress event=egress.publish-refused severity=warn] A publish crossed a configured egress ceiling and was refused.` |
| [ADAPTER-ERR-EGRESS-EVICTED](#adapter-err-egress-evicted) | `egress.window-evicted` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.egress event=egress.window-evicted severity=warn] The egress ledger dropped a usage window that was still counting, so that key is unmetered for the rest of it.` |
| [ADAPTER-ERR-EGRESS-TENANT-RESOLVER](#adapter-err-egress-tenant-resolver) | `egress.tenant-resolver-invalid` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.egress event=egress.tenant-resolver-invalid severity=error] The egress tenant resolver returned an unusable id; publishes are charged unattributed.` |
| [ADAPTER-ERR-RESUME-HOOK](#adapter-err-resume-hook) | `resume.hook-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.resume event=resume.hook-failed severity=error] The resume hook threw; the client falls back to a fresh subscribe.` |
| [ADAPTER-ERR-RESUME-HOOK-READ](#adapter-err-resume-hook-read) | `resume.hook-read-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.resume event=resume.hook-read-failed severity=error] Reading the resume hook result threw for a topic; that topic is treated as covering nothing.` |
| [ADAPTER-ERR-AUTHENTICATE](#adapter-err-authenticate) | `runtime.authenticate.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.authenticate event=runtime.authenticate.failed severity=error] The WebSocket authentication endpoint failed.` |
| [ADAPTER-ERR-RELAY-GAP](#adapter-err-relay-gap) | `runtime.relay-gap.detected` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay-gap event=runtime.relay-gap.detected severity=error] This worker is missing relayed state that sibling workers received.` |
| [ADAPTER-ERR-SSR](#adapter-err-ssr) | `runtime.ssr.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.ssr event=runtime.ssr.failed severity=error] SvelteKit request handling failed.` |
| [ADAPTER-ERR-SSR-LENGTH](#adapter-err-ssr-length) | `runtime.ssr.length-mismatch` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.ssr event=runtime.ssr.length-mismatch severity=warn] A response body did not match its declared Content-Length.` |
| [ADAPTER-ERR-STATIC-FILE-CHANGED](#adapter-err-static-file-changed) | `runtime.static.file-changed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.static event=runtime.static.file-changed severity=error] A static file changed on disk since the start; restart the server to serve it.` |
| [ADAPTER-ERR-UPGRADE-HOOK](#adapter-err-upgrade-hook) | `runtime.websocket-upgrade.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-upgrade event=runtime.websocket-upgrade.failed severity=error] The WebSocket upgrade hook failed.` |
| [ADAPTER-ERR-CONNECTION-SETUP](#adapter-err-connection-setup) | `runtime.websocket-open.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-open event=runtime.websocket-open.failed severity=error] Connection setup failed after the upgrade completed.` |
| [ADAPTER-ERR-SUBSCRIPTION-SINK-DISPLACED](#adapter-err-subscription-sink-displaced) | `runtime.subscription-accounting.sink-displaced` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription-accounting event=runtime.subscription-accounting.sink-displaced severity=warn] A second adapter runtime in this worker took over the subscription accounting sink. One subscription total is now frozen and the other is charged releases it never matched.` |
| [ADAPTER-ERR-CONTROL-EGRESS-EXHAUSTED](#adapter-err-control-egress-exhausted) | `control-egress.exhausted` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.control-egress event=control-egress.exhausted severity=warn] A connection exhausted its control-frame egress budget and was closed.` |
| [ADAPTER-ERR-LOOP-HELD](#adapter-err-loop-held) | `ws.loop-held` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.loop-held severity=warn] A connection sent faster than its frames could be handled, kept everything else waiting and was closed.` |
| [ADAPTER-ERR-HTTP-LOOP-HELD](#adapter-err-http-loop-held) | `http.loop-held` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.http event=http.loop-held severity=warn] A connection sent HTTP requests faster than they could be handled, kept everything else waiting and was closed.` |
| [ADAPTER-ERR-DESCRIPTORS-LOW](#adapter-err-descriptors-low) | `runtime.connection.descriptors-low` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.connection event=runtime.connection.descriptors-low severity=warn] New connections are closed because the process has nearly no file descriptors left.` |
| [ADAPTER-ERR-UPGRADE-CAPACITY](#adapter-err-upgrade-capacity) | `runtime.websocket-upgrade.capacity` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-upgrade event=runtime.websocket-upgrade.capacity severity=warn] New WebSocket connections are refused with 503.` |
| [ADAPTER-ERR-SUBSCRIBE-OPEN](#adapter-err-subscribe-open) | `runtime.subscription.open` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.open severity=warn] Any client can subscribe to any topic. Check access in subscribeBatch if present, or in subscribe. To require a server grant for each topic, set websocket.authorizeWireSubscribe to "strict". Set it to false to declare public access.` |
| [ADAPTER-ERR-SUBSCRIBE-UNGRANTED](#adapter-err-subscribe-ungranted) | `runtime.subscription.ungranted` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.ungranted severity=warn] A client subscription was refused because the handler exports upgrade and nothing granted the topic. Grant it with platform.subscribe(ws, topic), or check access in subscribeBatch if present or in subscribe. Only if every topic is public, set websocket.authorizeWireSubscribe to false.` |
| [ADAPTER-ERR-SNAPSHOT-UNHELD](#adapter-err-snapshot-unheld) | `runtime.subscription.snapshot-unheld` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.snapshot-unheld severity=warn] A client asked for the snapshot of a topic its connection does not hold, such as the people or the cursors of a room, and was refused. Its page stays empty. Read the topic on that page with on(topic), or grant it on the server with platform.subscribe(ws, topic).` |
| [ADAPTER-ERR-SUBSCRIBE-HOOK-LOOP](#adapter-err-subscribe-hook-loop) | `runtime.subscription.hook-loop` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.hook-loop severity=warn] A connection has 4096 subscribe checks waiting for their hook, or started 16384 without a pause, so further ones are refused with RATE_LIMITED until none waits. A subscribe or subscribeBatch hook that calls platform.subscribe or platform.checkSubscribe for the topic it is deciding runs itself again. Return the decision from the hook instead.` |
| [ADAPTER-ERR-CONNECTION-UNBOUNDED](#adapter-err-connection-unbounded) | `runtime.connection.unbounded` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.connection event=runtime.connection.unbounded severity=warn] WebSocket connections have no per-worker limit. Set websocket.upgradeAdmission.maxConnections to bound open sockets and pending upgrades.` |
| [ADAPTER-ERR-DELIVERY-AUTHORIZATION-DENIED](#adapter-err-delivery-authorization-denied) | `delivery-authorization.denied` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.delivery-authorization event=delivery-authorization.denied severity=warn] The delivery policy refused a frame and its connection is closed; closeCode is 1013, or null when it was already closed.` |
| [ADAPTER-ERR-DELIVERY-AUTHORIZATION-FAILED](#adapter-err-delivery-authorization-failed) | `delivery-authorization.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.delivery-authorization event=delivery-authorization.failed severity=error] The delivery policy could not decide a frame and its connection is closed; closeCode is 1011, or null when it was already closed.` |
| [ADAPTER-ERR-DELIVERY-OBSERVER-FAILED](#adapter-err-delivery-observer-failed) | `ws.delivery-observer.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.delivery-observer.failed severity=error] The platform.observeDelivery callback failed.` |
| [ADAPTER-ERR-ATTRIBUTION](#adapter-err-attribution) | `runtime.websocket-attribution.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-attribution event=runtime.websocket-attribution.failed severity=error] The WebSocket attribution hook failed; the connection was refused at open.` |
| [ADAPTER-ERR-SUBSCRIBE-BATCH-HOOK](#adapter-err-subscribe-batch-hook) | `subscribe.batch-hook-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=subscribe.batch-hook-failed severity=error] The subscribeBatch hook threw; every topic in the batch was denied INTERNAL_ERROR.` |
| [ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT](#adapter-err-subscribe-batch-result) | `subscribe.batch-result-read-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=subscribe.batch-result-read-failed severity=error] A subscribeBatch answer could not be read; every topic it decides was denied INTERNAL_ERROR.` |
| [ADAPTER-ERR-SUBSCRIBE-HOOK](#adapter-err-subscribe-hook) | `subscribe.hook-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=subscribe.hook-failed severity=error] The subscribe hook threw or gave an unreadable answer; the subscribe was denied INTERNAL_ERROR.` |
| [ADAPTER-ERR-UNSUBSCRIBE-HOOK](#adapter-err-unsubscribe-hook) | `unsubscribe.hook-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=unsubscribe.hook-failed severity=error] The unsubscribe hook threw or rejected; the connection and its remaining subscriptions are unaffected.` |
| [ADAPTER-ERR-TLS-RELOAD-SKIPPED](#adapter-err-tls-reload-skipped) | `tls.reload-skipped` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.reload-skipped severity=warn] A certificate reload was skipped and the previous certificate was kept; the renewal on disk is not being served.` |
| [ADAPTER-ERR-TLS-SWAP](#adapter-err-tls-swap) | `tls.swap-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.swap-failed severity=error] A certificate swap failed mid-apply; some SNI hosts may be unroutable until the retry succeeds.` |
| [ADAPTER-ERR-TLS-WATCH](#adapter-err-tls-watch) | `tls.watch-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.watch-failed severity=error] The certificate directory watch failed to start; a renewal is picked up by the check of the files every minute.` |
| [ADAPTER-ERR-TLS-WATCH-LOST](#adapter-err-tls-watch-lost) | `tls.watch-lost` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.watch-lost severity=error] The certificate directory watch stopped after running; a renewal is picked up by the check of the files every minute.` |
| [ADAPTER-ERR-CLUSTER-CONFIG-WORKERS](#adapter-err-cluster-config-workers) | `cluster.config.invalid-workers` | `[svelte-adapter-uws] Invalid CLUSTER_WORKERS value: '` |
| [ADAPTER-ERR-CLUSTER-CONFIG-COMPUTE](#adapter-err-cluster-config-compute) | `cluster.config.invalid-compute-count` | `[svelte-adapter-uws] websocket.workers.compute (` |
| [ADAPTER-ERR-CLUSTER-CONFIG-MODE](#adapter-err-cluster-config-mode) | `cluster.config.invalid-mode` | `[svelte-adapter-uws] Invalid CLUSTER_MODE: '` |
| [ADAPTER-ERR-CLUSTER-CONFIG-PORT](#adapter-err-cluster-config-port) | `cluster.config.ephemeral-port` | `[svelte-adapter-uws] PORT=0 cannot be combined with CLUSTER_MODE=reuseport (each worker would bind its own kernel-assigned port, so the workers do not share one: ` |
| [ADAPTER-ERR-CLUSTER-CONFIG-REUSEPORT](#adapter-err-cluster-config-reuseport) | `cluster.config.reuseport-unsupported` | `[svelte-adapter-uws] CLUSTER_MODE=reuseport requires Linux (SO_REUSEPORT is not reliable on ` |
| [ADAPTER-ERR-TLS-INCOMPLETE](#adapter-err-tls-incomplete) | `tls.config.incomplete` | `Incomplete TLS config: both ` |
| [ADAPTER-ERR-ORIGIN-HOST-PIN](#adapter-err-origin-host-pin) | `origin.host-pin.missing` | `WebSocket upgrade is configured with allowedOrigins: 'same-origin' but no host pin is in place: ` |
| [ADAPTER-ERR-PLATFORM-ARGUMENT](#adapter-err-platform-argument) | `platform.argument.invalid` | `[svelte-adapter-uws] Invalid platform argument. ` |
| [ADAPTER-ERR-TLS-FILES](#adapter-err-tls-files) | `tls.config.invalid-files` | `[svelte-adapter-uws] Invalid TLS files: ` |
| [ADAPTER-ERR-TLS-CIPHER-POLICY](#adapter-err-tls-cipher-policy) | `tls.config.invalid-cipher-policy` | `[svelte-adapter-uws] Invalid TLS cipher policy: ` |
| [ADAPTER-ERR-TLS-PRIMARY-BOOT-READ](#adapter-err-tls-primary-boot-read) | `tls.primary.boot-read-failed` | `[tls] boot certificate unreadable on the primary (hot-reload broadcast stays armed)` |
| [ADAPTER-ERR-TLS-PRIMARY-RELOAD-READ](#adapter-err-tls-primary-reload-read) | `tls.primary.reload-read-failed` | `[tls] renewed certificate unreadable on the primary (workers gate on their own reads)` |
| [ADAPTER-ERR-TLS-PRIMARY-WATCH](#adapter-err-tls-primary-watch) | `tls.primary.watch-failed` | `[tls] primary cert watch failed to start, renewals are picked up by the check of the files every minute` |
| [ADAPTER-ERR-TLS-PRIMARY-WATCH-LOST](#adapter-err-tls-primary-watch-lost) | `tls.primary.watch-lost` | `[tls] primary cert watch stopped after running, renewals are picked up by the check of the files every minute` |
| [ADAPTER-ERR-SHUTDOWN-LISTENER-REJECTED](#adapter-err-shutdown-listener-rejected) | `shutdown.listener-rejected` | `[svelte-adapter-uws] a sveltekit:shutdown listener rejected` |
| [ADAPTER-ERR-SHUTDOWN-LISTENER-THREW](#adapter-err-shutdown-listener-threw) | `shutdown.listener-threw` | `[svelte-adapter-uws] a sveltekit:shutdown listener threw` |
| [ADAPTER-ERR-SHUTDOWN-REQUESTS-DROPPED](#adapter-err-shutdown-requests-dropped) | `shutdown.requests-dropped` | `[svelte-adapter-uws] in-flight requests did not finish within the shutdown budget (` |
| [ADAPTER-ERR-SHUTDOWN-LISTENERS-UNSETTLED](#adapter-err-shutdown-listeners-unsettled) | `shutdown.listeners-unsettled` | `[svelte-adapter-uws] sveltekit:shutdown listeners did not settle within the shutdown budget (` |
| [ADAPTER-ERR-SHUTDOWN-FAILED](#adapter-err-shutdown-failed) | `shutdown.failed` | `[svelte-adapter-uws] graceful shutdown failed` |
| [ADAPTER-ERR-WORKER-RESTART-LIMIT](#adapter-err-worker-restart-limit) | `cluster.worker.restart-limit` | `[svelte-adapter-uws] Worker restart limit reached for ` |
| [ADAPTER-ERR-TLS-DEGRADED-EXPIRY](#adapter-err-tls-degraded-expiry) | `tls.degraded-expiry-alert` | `[svelte-adapter-uws] [tls] certificate hot-reload is DEGRADED (` |
| [ADAPTER-ERR-SENDTO-ASYNC-FILTER](#adapter-err-sendto-async-filter) | `ws.sendto.async-filter-refused` | `[ws] platform.sendTo filter returned a Promise; treating as fail-closed.` |
| [ADAPTER-ERR-WS-INIT-HOOK-THREW](#adapter-err-ws-init-hook-threw) | `ws.init-hook.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.init-hook.threw severity=error] The WebSocket init hook threw or rejected while the server was stopping.` |
| [ADAPTER-ERR-WS-SHUTDOWN-HOOK-THREW](#adapter-err-ws-shutdown-hook-threw) | `ws.shutdown-hook.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.shutdown-hook.threw severity=error] The WebSocket shutdown hook threw or rejected; teardown continues.` |
| [ADAPTER-ERR-WS-SHUTDOWN-HOOK-UNSETTLED](#adapter-err-ws-shutdown-hook-unsettled) | `ws.shutdown-hook.unsettled` | `[ws] the WebSocket shutdown hook has not settled after ` |
| [ADAPTER-ERR-MESSAGE-HOOK](#adapter-err-message-hook) | `ws.message-hook.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.message-hook.threw severity=error] The message hook threw or rejected; the connection is closing with code 1011.` |
| [ADAPTER-ERR-MESSAGE-WORK](#adapter-err-message-work) | `ws.message-work.failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.message-work.failed severity=error] Handling a client frame failed inside the adapter; the connection was closed.` |
| [ADAPTER-ERR-OPEN-HOOK](#adapter-err-open-hook) | `ws.open-hook.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.open-hook.threw severity=error] The open hook threw or rejected; the connection is closing with code 1011.` |
| [ADAPTER-ERR-DRAIN-HOOK](#adapter-err-drain-hook) | `ws.drain-hook.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.drain-hook.threw severity=error] The drain hook threw or rejected; the connection is closing with code 1011.` |
| [ADAPTER-ERR-CLOSE-HOOK](#adapter-err-close-hook) | `ws.close-hook.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.close-hook.threw severity=error] The close hook threw or rejected; connection cleanup continues.` |
| [ADAPTER-ERR-COALESCED-UNSERIALIZABLE](#adapter-err-coalesced-unserializable) | `ws.send-coalesced.unserializable` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.send-coalesced.unserializable severity=error] A queued sendCoalesced value could not be sent and was dropped.` |
| [ADAPTER-ERR-RECOVER-HOOK](#adapter-err-recover-hook) | `ws.recover-hook.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.resume event=ws.recover-hook.threw severity=error] The recover-on-subscribe hook threw; live subscription continues without replay.` |
| [ADAPTER-ERR-METRICS-MODULE-SHAPE](#adapter-err-metrics-module-shape) | `ws.metrics.module-shape` | ``[ws] the metrics module must export a registry object as `default`, `metrics` or `registry`; got `` |
| [ADAPTER-ERR-METRICS-INSTRUMENT](#adapter-err-metrics-instrument) | `ws.metrics.instrument-threw` | `[ws] a metrics instrument threw; further errors from it are suppressed` |
| [ADAPTER-ERR-POSTURE-EXPORT-DISABLED](#adapter-err-posture-export-disabled) | `ws.posture-export.disabled` | `[ws] posture export disabled: ` |
| [ADAPTER-ERR-POSTURE-OBSERVER](#adapter-err-posture-observer) | `ws.posture-observer.threw` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.posture-observer.threw severity=error] A posture transition observer threw after the posture changed.` |
| [ADAPTER-ERR-UPGRADE-DEFERRED](#adapter-err-upgrade-deferred) | `ws.upgrade.deferred-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.upgrade.deferred-failed severity=error] A deferred upgrade failed; the admission queue continues.` |
| [ADAPTER-ERR-WAITING-ROOM-FALLBACK](#adapter-err-waiting-room-fallback) | `ws.waiting-room.renderer-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.waiting-room.renderer-failed severity=error] The waiting-room renderer failed and the adapter served its built-in page.` |
| [ADAPTER-ERR-DIAGNOSTIC-RECORD-SHAPE](#adapter-err-diagnostic-record-shape) | `ws.diagnostic.record-shape` | `[ws] operational event dropped, invalid record shape` |
| [ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE](#adapter-err-diagnostic-render-collapse) | `ws.diagnostic.render-collapse` | `[ws] diagnostic render failed: ` |
| [ADAPTER-ERR-DIAGNOSTIC-CONSOLE-WRITE](#adapter-err-diagnostic-console-write) | `ws.diagnostic.console-write` | `[ws] diagnostic rendered but the console refused it: ` |
| [ADAPTER-ERR-DIAGNOSTIC-SINK-NOTICE](#adapter-err-diagnostic-sink-notice) | `ws.diagnostic.sink-notice` | `[ws] operational sink failed and its failure notice could not be built: ` |
| [ADAPTER-ERR-RESOURCE-GROWTH](#adapter-err-resource-growth) | `ws.resource-growth.trending` | `[ws] resource-growth auditor: ` |
| [ADAPTER-ERR-RELAY-SPILL-QUARANTINE](#adapter-err-relay-spill-quarantine) | `cluster-relay.spill-quarantine` | `[primary] relay spill quarantining ` |
| [ADAPTER-ERR-POSTURE-TRANSITION](#adapter-err-posture-transition) | `ws.protection-posture.transition` | `[ws] protection posture ` |
| [ADAPTER-ERR-WORKER-EXIT-SIGKILL](#adapter-err-worker-exit-sigkill) | `cluster.worker-exit-sigkill` | `[primary] worker ` |
| [ADAPTER-ERR-SHARED-TOPICS-FULL](#adapter-err-shared-topics-full) | `wire.shared-topics.full` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.wire event=wire.shared-topics.full severity=warn] Shared binary topic registry is full; additional subscribed shared topics fall back to JSON.` |
| [ADAPTER-ERR-WIRE-FALLBACK-UNSERIALIZABLE](#adapter-err-wire-fallback-unserializable) | `wire.json-fallback.unserializable` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.wire event=wire.json-fallback.unserializable severity=error] A wire publish value had no JSON form when a connection needed its JSON envelope; that connection did not receive the frame.` |
| [ADAPTER-ERR-WIRE-MESSAGE-OVERSIZED](#adapter-err-wire-message-oversized) | `wire.message.oversized` | `[lantean/diagnostic source=svelte-adapter-uws component=runtime.wire event=wire.message.oversized severity=warn] A message is larger than the browser client reads; it was sent, and that client drops it.` |
| [ADAPTER-ERR-GROUP-ASYNC-ON-JOIN](#adapter-err-group-async-on-join) | `group.async-on-join.rejected` | `[lantean/diagnostic source=svelte-adapter-uws component=plugins.groups event=group.async-on-join.rejected severity=error] An async group onJoin hook rejected after the join was refused.` |
| [ADAPTER-ERR-THROTTLE-PUBLISH](#adapter-err-throttle-publish) | `throttle.publish-failed` | `[lantean/diagnostic source=svelte-adapter-uws component=plugins.throttle event=throttle.publish-failed severity=error] A deferred publish failed.` |
| [ADAPTER-ERR-REPLAY-DROPPED-TOPICS-IN-USE](#adapter-err-replay-dropped-topics-in-use) | `replay.dropped-topics-in-use` | `[lantean/diagnostic source=svelte-adapter-uws component=plugins.replay event=replay.dropped-topics-in-use severity=warn] Topics that the replay buffer dropped past maxTopics keep getting events.` |

## Emitted diagnostic event coverage

Warnings and errors have stable IDs and operator guidance. An event appears in the
informational table only when every emitting site uses an informational severity.

Indexed events:

- `runtime.listen.failed` - [ADAPTER-ERR-LISTEN](#adapter-err-listen)
- `vite.handler.load-failed` - [ADAPTER-ERR-VITE-LOAD](#adapter-err-vite-load)
- `vite.handler.reload-failed` - [ADAPTER-ERR-VITE-RELOAD](#adapter-err-vite-reload)
- `install.native-load.failed` - [ADAPTER-ERR-NATIVE-LOAD](#adapter-err-native-load)
- `websocket.request.timeout` - [ADAPTER-ERR-REQUEST-TIMEOUT](#adapter-err-request-timeout)
- `websocket.request.connection-closed` - [ADAPTER-ERR-REQUEST-CLOSED](#adapter-err-request-closed)
- `admin.handler-failed` - [ADAPTER-ERR-ADMIN-HANDLER](#adapter-err-admin-handler)
- `cluster-relay.frame-oversized` - [ADAPTER-ERR-RELAY-FRAME-OVERSIZED](#adapter-err-relay-frame-oversized)
- `cluster-relay.frame-refused` - [ADAPTER-ERR-RELAY-FRAME-REFUSED](#adapter-err-relay-frame-refused)
- `cluster-relay.up-spill-overflow` - [ADAPTER-ERR-RELAY-SPILL-OVERFLOW](#adapter-err-relay-spill-overflow)
- `relay.codec.failed` - [ADAPTER-ERR-RELAY-CODEC-FAILED](#adapter-err-relay-codec-failed)
- `relay.watch.failed` - [ADAPTER-ERR-RELAY-WATCH-FAILED](#adapter-err-relay-watch-failed)
- `cluster.worker-error` - [ADAPTER-ERR-CLUSTER-WORKER-ERROR](#adapter-err-cluster-worker-error)
- `divergence.detected` - [ADAPTER-ERR-DIVERGENCE](#adapter-err-divergence)
- `divergence.quiet-state` - [ADAPTER-ERR-DIVERGENCE-QUIET](#adapter-err-divergence-quiet)
- `invariant.violated` - [ADAPTER-ERR-INVARIANT](#adapter-err-invariant)
- `metrics.merge-failed` - [ADAPTER-ERR-METRICS-MERGE](#adapter-err-metrics-merge)
- `metrics.mirror-read-failed` - [ADAPTER-ERR-METRICS-MIRROR-READ](#adapter-err-metrics-mirror-read)
- `runtime.warmup.render-failed` - [ADAPTER-ERR-WARMUP-RENDER](#adapter-err-warmup-render)
- `metrics.primary-unreachable` - [ADAPTER-ERR-METRICS-PRIMARY-UNREACHABLE](#adapter-err-metrics-primary-unreachable)
- `operational.sink.failed` - [ADAPTER-ERR-SINK-FAILED](#adapter-err-sink-failed)
- `pressure.listener-failed` - [ADAPTER-ERR-PRESSURE-LISTENER](#adapter-err-pressure-listener)
- `runtime.callback.rejected` - [ADAPTER-ERR-CALLBACK-REJECTED](#adapter-err-callback-rejected)
- `pressure.publish-rate-listener-failed` - [ADAPTER-ERR-PRESSURE-RATE-LISTENER](#adapter-err-pressure-rate-listener)
- `pressure.runaway-publisher` - [ADAPTER-ERR-PRESSURE-RUNAWAY-PUBLISHER](#adapter-err-pressure-runaway-publisher)
- `pressure.topic-registry-high` - [ADAPTER-ERR-PRESSURE-TOPIC-REGISTRY](#adapter-err-pressure-topic-registry)
- `pressure.sample-failed` - [ADAPTER-ERR-PRESSURE-SAMPLE](#adapter-err-pressure-sample)
- `egress.publish-refused` - [ADAPTER-ERR-EGRESS-REFUSED](#adapter-err-egress-refused)
- `egress.window-evicted` - [ADAPTER-ERR-EGRESS-EVICTED](#adapter-err-egress-evicted)
- `egress.tenant-resolver-invalid` - [ADAPTER-ERR-EGRESS-TENANT-RESOLVER](#adapter-err-egress-tenant-resolver)
- `resume.hook-failed` - [ADAPTER-ERR-RESUME-HOOK](#adapter-err-resume-hook)
- `resume.hook-read-failed` - [ADAPTER-ERR-RESUME-HOOK-READ](#adapter-err-resume-hook-read)
- `runtime.authenticate.failed` - [ADAPTER-ERR-AUTHENTICATE](#adapter-err-authenticate)
- `runtime.relay-gap.detected` - [ADAPTER-ERR-RELAY-GAP](#adapter-err-relay-gap)
- `runtime.ssr.failed` - [ADAPTER-ERR-SSR](#adapter-err-ssr)
- `runtime.ssr.length-mismatch` - [ADAPTER-ERR-SSR-LENGTH](#adapter-err-ssr-length)
- `runtime.static.file-changed` - [ADAPTER-ERR-STATIC-FILE-CHANGED](#adapter-err-static-file-changed)
- `runtime.websocket-upgrade.failed` - [ADAPTER-ERR-UPGRADE-HOOK](#adapter-err-upgrade-hook)
- `runtime.websocket-open.failed` - [ADAPTER-ERR-CONNECTION-SETUP](#adapter-err-connection-setup)
- `runtime.subscription-accounting.sink-displaced` - [ADAPTER-ERR-SUBSCRIPTION-SINK-DISPLACED](#adapter-err-subscription-sink-displaced)
- `control-egress.exhausted` - [ADAPTER-ERR-CONTROL-EGRESS-EXHAUSTED](#adapter-err-control-egress-exhausted)
- `ws.loop-held` - [ADAPTER-ERR-LOOP-HELD](#adapter-err-loop-held)
- `http.loop-held` - [ADAPTER-ERR-HTTP-LOOP-HELD](#adapter-err-http-loop-held)
- `runtime.connection.descriptors-low` - [ADAPTER-ERR-DESCRIPTORS-LOW](#adapter-err-descriptors-low)
- `runtime.websocket-upgrade.capacity` - [ADAPTER-ERR-UPGRADE-CAPACITY](#adapter-err-upgrade-capacity)
- `runtime.subscription.open` - [ADAPTER-ERR-SUBSCRIBE-OPEN](#adapter-err-subscribe-open)
- `runtime.subscription.ungranted` - [ADAPTER-ERR-SUBSCRIBE-UNGRANTED](#adapter-err-subscribe-ungranted)
- `runtime.subscription.snapshot-unheld` - [ADAPTER-ERR-SNAPSHOT-UNHELD](#adapter-err-snapshot-unheld)
- `runtime.subscription.hook-loop` - [ADAPTER-ERR-SUBSCRIBE-HOOK-LOOP](#adapter-err-subscribe-hook-loop)
- `runtime.connection.unbounded` - [ADAPTER-ERR-CONNECTION-UNBOUNDED](#adapter-err-connection-unbounded)
- `delivery-authorization.denied` - [ADAPTER-ERR-DELIVERY-AUTHORIZATION-DENIED](#adapter-err-delivery-authorization-denied)
- `delivery-authorization.failed` - [ADAPTER-ERR-DELIVERY-AUTHORIZATION-FAILED](#adapter-err-delivery-authorization-failed)
- `ws.delivery-observer.failed` - [ADAPTER-ERR-DELIVERY-OBSERVER-FAILED](#adapter-err-delivery-observer-failed)
- `runtime.websocket-attribution.failed` - [ADAPTER-ERR-ATTRIBUTION](#adapter-err-attribution)
- `subscribe.batch-hook-failed` - [ADAPTER-ERR-SUBSCRIBE-BATCH-HOOK](#adapter-err-subscribe-batch-hook)
- `subscribe.batch-result-read-failed` - [ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT](#adapter-err-subscribe-batch-result)
- `subscribe.hook-failed` - [ADAPTER-ERR-SUBSCRIBE-HOOK](#adapter-err-subscribe-hook)
- `unsubscribe.hook-failed` - [ADAPTER-ERR-UNSUBSCRIBE-HOOK](#adapter-err-unsubscribe-hook)
- `tls.reload-skipped` - [ADAPTER-ERR-TLS-RELOAD-SKIPPED](#adapter-err-tls-reload-skipped)
- `tls.swap-failed` - [ADAPTER-ERR-TLS-SWAP](#adapter-err-tls-swap)
- `tls.watch-failed` - [ADAPTER-ERR-TLS-WATCH](#adapter-err-tls-watch)
- `tls.watch-lost` - [ADAPTER-ERR-TLS-WATCH-LOST](#adapter-err-tls-watch-lost)
- `tls.config.incomplete` - [ADAPTER-ERR-TLS-INCOMPLETE](#adapter-err-tls-incomplete)
- `origin.host-pin.missing` - [ADAPTER-ERR-ORIGIN-HOST-PIN](#adapter-err-origin-host-pin)
- `ws.init-hook.threw` - [ADAPTER-ERR-WS-INIT-HOOK-THREW](#adapter-err-ws-init-hook-threw)
- `ws.shutdown-hook.threw` - [ADAPTER-ERR-WS-SHUTDOWN-HOOK-THREW](#adapter-err-ws-shutdown-hook-threw)
- `ws.message-hook.threw` - [ADAPTER-ERR-MESSAGE-HOOK](#adapter-err-message-hook)
- `ws.message-work.failed` - [ADAPTER-ERR-MESSAGE-WORK](#adapter-err-message-work)
- `ws.open-hook.threw` - [ADAPTER-ERR-OPEN-HOOK](#adapter-err-open-hook)
- `ws.drain-hook.threw` - [ADAPTER-ERR-DRAIN-HOOK](#adapter-err-drain-hook)
- `ws.close-hook.threw` - [ADAPTER-ERR-CLOSE-HOOK](#adapter-err-close-hook)
- `ws.send-coalesced.unserializable` - [ADAPTER-ERR-COALESCED-UNSERIALIZABLE](#adapter-err-coalesced-unserializable)
- `ws.recover-hook.threw` - [ADAPTER-ERR-RECOVER-HOOK](#adapter-err-recover-hook)
- `ws.posture-observer.threw` - [ADAPTER-ERR-POSTURE-OBSERVER](#adapter-err-posture-observer)
- `ws.upgrade.deferred-failed` - [ADAPTER-ERR-UPGRADE-DEFERRED](#adapter-err-upgrade-deferred)
- `ws.waiting-room.renderer-failed` - [ADAPTER-ERR-WAITING-ROOM-FALLBACK](#adapter-err-waiting-room-fallback)
- `wire.shared-topics.full` - [ADAPTER-ERR-SHARED-TOPICS-FULL](#adapter-err-shared-topics-full)
- `wire.json-fallback.unserializable` - [ADAPTER-ERR-WIRE-FALLBACK-UNSERIALIZABLE](#adapter-err-wire-fallback-unserializable)
- `wire.message.oversized` - [ADAPTER-ERR-WIRE-MESSAGE-OVERSIZED](#adapter-err-wire-message-oversized)
- `group.async-on-join.rejected` - [ADAPTER-ERR-GROUP-ASYNC-ON-JOIN](#adapter-err-group-async-on-join)
- `throttle.publish-failed` - [ADAPTER-ERR-THROTTLE-PUBLISH](#adapter-err-throttle-publish)
- `replay.dropped-topics-in-use` - [ADAPTER-ERR-REPLAY-DROPPED-TOPICS-IN-USE](#adapter-err-replay-dropped-topics-in-use)

Indexed console lines (no diagnostic event; the searchable key is the printed prefix and
the stable ID tag on the line):

- `[svelte-adapter-uws] Invalid CLUSTER_WORKERS value: '` - [ADAPTER-ERR-CLUSTER-CONFIG-WORKERS](#adapter-err-cluster-config-workers)
- `[svelte-adapter-uws] websocket.workers.compute (` - [ADAPTER-ERR-CLUSTER-CONFIG-COMPUTE](#adapter-err-cluster-config-compute)
- `[svelte-adapter-uws] Invalid CLUSTER_MODE: '` - [ADAPTER-ERR-CLUSTER-CONFIG-MODE](#adapter-err-cluster-config-mode)
- `[svelte-adapter-uws] PORT=0 cannot be combined with CLUSTER_MODE=reuseport (each worker would bind its own kernel-assigned port, so the workers do not share one: ` - [ADAPTER-ERR-CLUSTER-CONFIG-PORT](#adapter-err-cluster-config-port)
- `[svelte-adapter-uws] CLUSTER_MODE=reuseport requires Linux (SO_REUSEPORT is not reliable on ` - [ADAPTER-ERR-CLUSTER-CONFIG-REUSEPORT](#adapter-err-cluster-config-reuseport)
- `[svelte-adapter-uws] Invalid platform argument. ` - [ADAPTER-ERR-PLATFORM-ARGUMENT](#adapter-err-platform-argument)
- `[svelte-adapter-uws] Invalid TLS files: ` - [ADAPTER-ERR-TLS-FILES](#adapter-err-tls-files)
- `[svelte-adapter-uws] Invalid TLS cipher policy: ` - [ADAPTER-ERR-TLS-CIPHER-POLICY](#adapter-err-tls-cipher-policy)
- `[tls] boot certificate unreadable on the primary (hot-reload broadcast stays armed)` - [ADAPTER-ERR-TLS-PRIMARY-BOOT-READ](#adapter-err-tls-primary-boot-read)
- `[tls] renewed certificate unreadable on the primary (workers gate on their own reads)` - [ADAPTER-ERR-TLS-PRIMARY-RELOAD-READ](#adapter-err-tls-primary-reload-read)
- `[tls] primary cert watch failed to start, renewals are picked up by the check of the files every minute` - [ADAPTER-ERR-TLS-PRIMARY-WATCH](#adapter-err-tls-primary-watch)
- `[tls] primary cert watch stopped after running, renewals are picked up by the check of the files every minute` - [ADAPTER-ERR-TLS-PRIMARY-WATCH-LOST](#adapter-err-tls-primary-watch-lost)
- `[svelte-adapter-uws] a sveltekit:shutdown listener rejected` - [ADAPTER-ERR-SHUTDOWN-LISTENER-REJECTED](#adapter-err-shutdown-listener-rejected)
- `[svelte-adapter-uws] a sveltekit:shutdown listener threw` - [ADAPTER-ERR-SHUTDOWN-LISTENER-THREW](#adapter-err-shutdown-listener-threw)
- `[svelte-adapter-uws] in-flight requests did not finish within the shutdown budget (` - [ADAPTER-ERR-SHUTDOWN-REQUESTS-DROPPED](#adapter-err-shutdown-requests-dropped)
- `[svelte-adapter-uws] sveltekit:shutdown listeners did not settle within the shutdown budget (` - [ADAPTER-ERR-SHUTDOWN-LISTENERS-UNSETTLED](#adapter-err-shutdown-listeners-unsettled)
- `[svelte-adapter-uws] graceful shutdown failed` - [ADAPTER-ERR-SHUTDOWN-FAILED](#adapter-err-shutdown-failed)
- `[svelte-adapter-uws] Worker restart limit reached for ` - [ADAPTER-ERR-WORKER-RESTART-LIMIT](#adapter-err-worker-restart-limit)
- `[svelte-adapter-uws] [tls] certificate hot-reload is DEGRADED (` - [ADAPTER-ERR-TLS-DEGRADED-EXPIRY](#adapter-err-tls-degraded-expiry)
- `[ws] platform.sendTo filter returned a Promise; treating as fail-closed.` - [ADAPTER-ERR-SENDTO-ASYNC-FILTER](#adapter-err-sendto-async-filter)
- `[ws] the WebSocket shutdown hook has not settled after ` - [ADAPTER-ERR-WS-SHUTDOWN-HOOK-UNSETTLED](#adapter-err-ws-shutdown-hook-unsettled)
- ``[ws] the metrics module must export a registry object as `default`, `metrics` or `registry`; got `` - [ADAPTER-ERR-METRICS-MODULE-SHAPE](#adapter-err-metrics-module-shape)
- `[ws] a metrics instrument threw; further errors from it are suppressed` - [ADAPTER-ERR-METRICS-INSTRUMENT](#adapter-err-metrics-instrument)
- `[ws] posture export disabled: ` - [ADAPTER-ERR-POSTURE-EXPORT-DISABLED](#adapter-err-posture-export-disabled)
- `[ws] operational event dropped, invalid record shape` - [ADAPTER-ERR-DIAGNOSTIC-RECORD-SHAPE](#adapter-err-diagnostic-record-shape)
- `[ws] diagnostic render failed: ` - [ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE](#adapter-err-diagnostic-render-collapse)
- `[ws] diagnostic rendered but the console refused it: ` - [ADAPTER-ERR-DIAGNOSTIC-CONSOLE-WRITE](#adapter-err-diagnostic-console-write)
- `[ws] operational sink failed and its failure notice could not be built: ` - [ADAPTER-ERR-DIAGNOSTIC-SINK-NOTICE](#adapter-err-diagnostic-sink-notice)
- `[ws] resource-growth auditor: ` - [ADAPTER-ERR-RESOURCE-GROWTH](#adapter-err-resource-growth)
- `[primary] relay spill quarantining ` - [ADAPTER-ERR-RELAY-SPILL-QUARANTINE](#adapter-err-relay-spill-quarantine)
- `[ws] protection posture ` - [ADAPTER-ERR-POSTURE-TRANSITION](#adapter-err-posture-transition)
- `[primary] worker ` - [ADAPTER-ERR-WORKER-EXIT-SIGKILL](#adapter-err-worker-exit-sigkill)

### Informational events

These carry no stable ID and no recovery guidance because they report normal operation
rather than a failure. Each is emitted on the shared diagnostic line format, so its
searchable log prefix is:

`[lantean/diagnostic source=svelte-adapter-uws component=<component> event=<event> severity=<severity>] <message>`

| Event | Component | Severity | Emitting sources |
|---|---|---|---|
| `runtime.subscription.accepted` | `runtime.subscription` | debug | [src/runtime/handler.js](../src/runtime/handler.js) |
| `runtime.subscription.removed` | `runtime.subscription` | debug | [src/runtime/handler.js](../src/runtime/handler.js) |
| `runtime.websocket-upgrade.aborted` | `runtime.websocket-upgrade` | debug | [src/runtime/handler.js](../src/runtime/handler.js) |
| `runtime.websocket-upgrade.admitted` | `runtime.websocket-upgrade` | debug | [src/runtime/handler.js](../src/runtime/handler.js) |
| `runtime.websocket-upgrade.refused` | `runtime.websocket-upgrade` | debug | [src/runtime/handler.js](../src/runtime/handler.js) |
| `vite.handler.recovered` | `vite.websocket` | info | [src/runtime/utils/operational-diagnostic.js](../src/runtime/utils/operational-diagnostic.js) |

<a id="adapter-err-listen"></a>
## `ADAPTER-ERR-LISTEN`

- **Code/event:** `LISTEN_FAILED`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.listener event=runtime.listen.failed severity=fatal] runtime.listen.failed: Could not bind the server listener on`
- **Cause:** The configured address or port could not be bound, or the process lacks permission.
- **Consequence:** The process never becomes ready. Single-process, the bind failure exits with status 1. In acceptor mode the primary hard-exits with workers still alive, which is delivered as a self-SIGKILL rather than an exit status. In reuseport mode only the failing worker exits; the process stays up while the supervisor respawns it.
- **Automatic recovery:** None single-process or in acceptor mode. In reuseport mode the supervisor respawns the failed worker and the replacement retries the same bind - under a persistent conflict each attempt fails the same way until the slot exhausts its restart budget and the whole service goes down, the outcome ADAPTER-ERR-WORKER-RESTART-LIMIT documents from the other end.
- **Next action:** Check address availability, port conflicts, and bind permissions, then restart the process. In reuseport mode a repeating restart line for the same worker slot beside this one is the same conflict burning restart budget, not a second fault.
- **Operator shortlink:** `https://svti.me/listen-failed`
- **Runtime help:** `docs/errors.md#adapter-err-listen`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js), [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-vite-load"></a>
## `ADAPTER-ERR-VITE-LOAD`

- **Code/event:** `vite.handler.load-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=vite.websocket event=vite.handler.load-failed severity=error] vite.handler.load-failed: Initial loading of the WebSocket handler`
- **Cause:** The development WebSocket handler failed to load or initialize before its first successful start.
- **Consequence:** The Vite HTTP server stays active. WebSocket upgrades return HTTP 500 and authentication is unavailable until a handler initializes.
- **Automatic recovery:** Vite retries on module graph changes. After an init rejection and successful cleanup, an authentication POST or upgrade also retries after one second. Repeated failures double the delay up to 30 seconds.
- **Next action:** Check the handler and its dependencies. Fix the error and save the handler or a dependency. A dev-server restart is not required for a module error.
- **Operator shortlink:** `https://svti.me/ws-handler-load`
- **Runtime help:** `docs/errors.md#adapter-err-vite-load`
- **Runtime sources:** [src/vite.js](../src/vite.js)

<a id="adapter-err-vite-reload"></a>
## `ADAPTER-ERR-VITE-RELOAD`

- **Code/event:** `vite.handler.reload-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=vite.websocket event=vite.handler.reload-failed severity=error] vite.handler.reload-failed: Hot reloading of the WebSocket handler`
- **Cause:** A development handler hot reload failed after an earlier handler had loaded.
- **Consequence:** Existing WebSocket connections keep the previous handler after an import failure. They close before a replacement initializes. New upgrades and authentication return HTTP 500 until recovery.
- **Automatic recovery:** Vite retries on module graph changes. After an init rejection and successful cleanup, an authentication POST or upgrade also retries after one second. Repeated failures double the delay up to 30 seconds.
- **Next action:** Check the handler and its dependencies. Fix the error and save the handler or a dependency. A dev-server restart is not required for a module error.
- **Operator shortlink:** `https://svti.me/ws-handler-load`
- **Runtime help:** `docs/errors.md#adapter-err-vite-reload`
- **Runtime sources:** [src/vite.js](../src/vite.js)

<a id="adapter-err-native-load"></a>
## `ADAPTER-ERR-NATIVE-LOAD`

- **Code/event:** `install.native-load.failed`
- **Message prefix:** `Could not load uWebSockets.js.`
- **Cause:** The optional native addon is absent or has no binary for the active Node ABI, CPU, OS, or libc.
- **Consequence:** The adapter cannot build or start the native server. There is no JavaScript transport fallback.
- **Automatic recovery:** None. The adapter stops the build or server startup.
- **Next action:** Do what the error says. It shows the uWebSockets.js archive to install when an install can help. If GitHub is unavailable, use svelte-adapter-ws. Then verify the active OS, CPU, Node ABI, and documented Linux libc floor.
- **Operator shortlink:** `https://svti.me/native-load`
- **Runtime help:** `docs/errors.md#adapter-err-native-load`
- **Runtime sources:** [src/uws-load-hint.js](../src/uws-load-hint.js)

<a id="adapter-err-request-timeout"></a>
## `ADAPTER-ERR-REQUEST-TIMEOUT`

- **Code/event:** `websocket.request.timeout`
- **Message prefix:** `request timed out`
- **Cause:** A platform.request reply did not arrive within timeoutMs; the recipient may already have executed the request.
- **Consequence:** The caller promise rejects while the remote operation outcome remains unknown.
- **Automatic recovery:** None. The adapter does not retry requests because replay may duplicate an operation.
- **Next action:** Reconcile application state first, or retry only through an idempotent operation; then investigate the handler, connection, and measured timeout budget.
- **Operator shortlink:** `https://svti.me/request-timeout`
- **Runtime help:** `docs/errors.md#adapter-err-request-timeout`
- **Runtime sources:** [src/runtime/handler/platform.js](../src/runtime/handler/platform.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-request-closed"></a>
## `ADAPTER-ERR-REQUEST-CLOSED`

- **Code/event:** `websocket.request.connection-closed`
- **Message prefix:** `connection closed`
- **Cause:** The target WebSocket closed around a platform.request - before the request frame could be sent at all, or with the frame already handed to the transport and unanswered.
- **Consequence:** The caller promise rejects. The rejection detail names which side of transmission the close landed on: a frame that was never sent leaves the remote outcome known - nothing was requested - while a frame handed to the transport leaves it unknown.
- **Automatic recovery:** None. The adapter does not retry requests because replay may duplicate an operation.
- **Next action:** Read the rejection detail first. A request whose frame was never sent is safe to retry as-is once the connection recovers; a sent but unanswered request must be reconciled or retried only through an idempotent operation.
- **Operator shortlink:** `https://svti.me/request-closed`
- **Runtime help:** `docs/errors.md#adapter-err-request-closed`
- **Runtime sources:** [src/runtime/handler/platform.js](../src/runtime/handler/platform.js), [src/runtime/handler.js](../src/runtime/handler.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-admin-handler"></a>
## `ADAPTER-ERR-ADMIN-HANDLER`

- **Code/event:** `admin.handler-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.admin event=admin.handler-failed severity=error] The admin handler failed; the request was answered 500.`
- **Cause:** An admin route handler threw or returned a rejected promise.
- **Consequence:** That one admin request answered 500. Application traffic and WebSocket delivery are unaffected.
- **Automatic recovery:** None for the failed request; the next admin request runs the handler again.
- **Next action:** Read the attached error attribute and fix the admin handler. Admin routes are separately gated, so this does not indicate a fault in the serving path.
- **Runtime help:** `docs/errors.md#adapter-err-admin-handler`
- **Runtime sources:** [src/runtime/handler/admin.js](../src/runtime/handler/admin.js)

<a id="adapter-err-relay-frame-oversized"></a>
## `ADAPTER-ERR-RELAY-FRAME-OVERSIZED`

- **Code/event:** `cluster-relay.frame-oversized`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster-relay event=cluster-relay.frame-oversized severity=error] A worker sent a relay frame larger than this process will reassemble; its relay stream was stopped.`
- **Cause:** A worker declared a relay frame above the reassembly ceiling, which is four times the configured relay frame ceiling. Either the ceiling is set far below real payloads, or the stream is corrupt.
- **Consequence:** That worker relay stream is stopped, so its cross-worker publishes no longer reach this process. Local delivery on the sending worker continues, which is what makes the split silent.
- **Automatic recovery:** None for the stopped stream itself. The sending worker is expected to retire through its own spill overflow and be replaced, which is the path that actually restores its relay.
- **Next action:** Compare the declaredBytes and maxFrameBytes attributes. If the payload is legitimate, raise the relay frame ceiling; otherwise treat the stream as corrupt and replace the worker.
- **Runtime help:** `docs/errors.md#adapter-err-relay-frame-oversized`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-relay-frame-refused"></a>
## `ADAPTER-ERR-RELAY-FRAME-REFUSED`

- **Code/event:** `cluster-relay.frame-refused`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster-relay event=cluster-relay.frame-refused severity=warn] A publish was too large for the cluster relay and was not sent to other workers.`
- **Cause:** A publish exceeded the configured relay frame ceiling for cross-worker delivery, or named a topic, event or codec capability longer than 65535 UTF-8 bytes, which a relay frame cannot carry. The lane attribute is publish, batched or coalesced (platform.relayCoalesced).
- **Consequence:** On the publish and batched lanes, subscribers on this worker received the message and subscribers on every other worker did not. On the coalesced lane, platform.relayCoalesced performs no local subscriber delivery; only a separate local sendCoalesced pass by the caller can have done so, and other workers did not receive the refused value. Clients can therefore disagree about state depending on which worker they landed on.
- **Automatic recovery:** None. The refused publish is not retried or fragmented.
- **Next action:** If a topic, event or codec capability exceeds the fixed 65535-byte UTF-8 name limit, shorten the name; raising the relay frame ceiling cannot make it representable. For a payload or frame over the configured ceiling, reduce its size or raise the relay frame ceiling to cover it. Treat repeated occurrences as a correctness problem rather than a capacity warning, because the split is invisible to clients.
- **Runtime help:** `docs/errors.md#adapter-err-relay-frame-refused`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-relay-spill-overflow"></a>
## `ADAPTER-ERR-RELAY-SPILL-OVERFLOW`

- **Code/event:** `cluster-relay.up-spill-overflow`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster-relay event=cluster-relay.up-spill-overflow severity=error] This worker could not hand its relay backlog to the primary within its spill ceiling and is exiting to be replaced.`
- **Cause:** The worker queued more relay bytes, or held them longer, than its spill ceiling allows while waiting on the primary.
- **Consequence:** The worker exits deliberately rather than growing an unbounded queue. Connections on it drop and those clients reconnect to whichever workers are still up.
- **Automatic recovery:** Within the slot restart budget. The worker exits and the supervisor respawns it, but a slot that keeps exiting without reaching stable uptime exhausts that budget and the primary then exits the whole process (see ADAPTER-ERR-WORKER-RESTART-LIMIT). A blocked primary - the usual cause here - starves every worker at once, so repeated occurrences are the shape that reaches exhaustion rather than a series each worker recovers from.
- **Next action:** Read the reason, droppedBytes, and pendingAgeMs attributes. A blocked or slow primary is the usual cause; if the backlog is legitimate peak traffic, raise the relay ring pending ceilings. Check whether siblings are reporting this too - a process-wide cause will not resolve by replacing one worker.
- **Runtime help:** `docs/errors.md#adapter-err-relay-spill-overflow`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-relay-codec-failed"></a>
## `ADAPTER-ERR-RELAY-CODEC-FAILED`

- **Code/event:** `relay.codec.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay event=relay.codec.failed severity=error] A wire codec failed to encode for connections on this worker; they received that frame as JSON.`
- **Cause:** A codec threw, returned something other than a Uint8Array, null or undefined, or left a `schemaVersion` outside 0 through 127 while it encoded for binary-capable subscribers of this worker: either a publishWire relayed from another worker, which may never have called the codec for that value itself, or a stateful codec in a local publishWire or publishWireBatch.
- **Consequence:** The frame still reaches every subscriber on this worker: the connections the codec failed for receive its JSON envelope. A stateless or baseline codec keeps no per-connection state, so the next frame is encoded again; a stateful codec that failed against a connection's own state may have advanced it, so that connection stays on JSON for the capability until it reconnects. Later subscribers and the other workers are not affected, and nothing is thrown to the publisher or into the relay. A stateless codec that fails in a local publish still throws to its caller before anything is sent, and so do sendWire and sendWireBatch.
- **Automatic recovery:** Yes for a stateless or baseline codec, from the next frame. Partial for a stateful codec: delivery continues as JSON for the affected connection, and a fresh connection negotiates binary again.
- **Next action:** The event is emitted once per codec and failure kind per minute; a later event with a repeated count above zero summarizes the rest of that minute: repeated counts frames whose encode failed and were not reported on their own, one per frame however many connections it degraded, and its topic and connections are null. Read the failure attribute (encode-threw, invalid-payload or invalid-version) and the capability attribute, then make that codec total over every value the application publishes on the topic, or decline a value it cannot encode by returning null. The codec's error message is not reported because it can echo the payload; reproduce with the same value in a test.
- **Runtime help:** `docs/errors.md#adapter-err-relay-codec-failed`
- **Runtime sources:** [src/runtime/handler/platform.js](../src/runtime/handler/platform.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-relay-watch-failed"></a>
## `ADAPTER-ERR-RELAY-WATCH-FAILED`

- **Code/event:** `relay.watch.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay event=relay.watch.failed severity=error] Server code that watches relayed events threw. The event reached the sockets of this worker.`
- **Cause:** A library that keeps state on the server, such as svelte-realtime, watches a topic on this worker and its callback threw for an event another worker published.
- **Consequence:** The server-side state on this worker has not taken in the event and can differ from the other workers. The connected clients got the event, and other callbacks on the topic ran.
- **Automatic recovery:** No for this event. The next event on the topic is passed on as usual.
- **Next action:** Read the error attribute and fix the callback in the library or in the reducer it runs.
- **Runtime help:** `docs/errors.md#adapter-err-relay-watch-failed`
- **Runtime sources:** [src/runtime/utils/relay-watch.js](../src/runtime/utils/relay-watch.js)

<a id="adapter-err-cluster-worker-error"></a>
## `ADAPTER-ERR-CLUSTER-WORKER-ERROR`

- **Code/event:** `cluster.worker-error`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.cluster event=cluster.worker-error severity=error] A worker thread reported an error.`
- **Cause:** A worker thread failed: it threw outside a request and reported the exception to the primary before exiting, or the thread itself emitted an error event, which usually means it failed during startup.
- **Consequence:** That worker is unhealthy. Its connections are lost when it exits, and cluster capacity drops until it is replaced.
- **Automatic recovery:** The supervisor replaces an exiting worker; the error itself is reported, not retried. Under a startup or import fault every replacement hits the same error, each attempt is charged against the slot's restart budget, and an exhausted slot takes the whole service down - the outcome ADAPTER-ERR-WORKER-RESTART-LIMIT documents from the other end.
- **Next action:** Read the attached error attribute. A repeating worker error at startup usually means a configuration or import fault that every replacement will hit as well.
- **Runtime help:** `docs/errors.md#adapter-err-cluster-worker-error`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-divergence"></a>
## `ADAPTER-ERR-DIVERGENCE`

- **Code/event:** `divergence.detected`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.divergence event=divergence.detected severity=error] Cross-worker state divergence was detected; evidence is retained behind the authenticated diagnostic lookup.`
- **Cause:** Workers that should hold identical state reported different state hashes.
- **Consequence:** Clients on different workers can observe different state for the same topic. The log line carries only an opaque diagnostic id, because per-thread hashes and keyed sequence summaries are identifier-bearing.
- **Automatic recovery:** None by default: divergence is reported, never silently reconciled. With RESTART_ON_STATE_DIVERGENCE=1 the primary asks each minority worker to exit, and the exit handler respawns it under the same slot restart budget as any other worker exit, so the replacement reconnects and re-converges - automatic per incident, and only when that knob is explicitly on. The quiet lane never restarts anyone (see ADAPTER-ERR-DIVERGENCE-QUIET).
- **Next action:** Resolve the diagnosticId attribute to its retained per-worker evidence, then treat it as a correctness incident. In an adapter-only deployment that lookup is `platform.diagnostic(id)`; the authenticated admin HTTP route exists only where the realtime layer is configured to serve one.
- **Runtime help:** `docs/errors.md#adapter-err-divergence`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-divergence-quiet"></a>
## `ADAPTER-ERR-DIVERGENCE-QUIET`

- **Code/event:** `divergence.quiet-state`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.divergence event=divergence.quiet-state severity=warn] Workers disagree about quiet-topic history; this is expected after a worker restart and never triggers a restart.`
- **Cause:** The cross-worker comparison is split by activity: topics whose sequence moved recently carry the restart-authorized vote, while quiet topics ride this log-only lane. A worker that restarted holds none of its siblings' quiet-topic history, and with nobody publishing those topics it can never re-learn it, so the quiet hashes legitimately disagree. The report requires the same disagreement to persist across consecutive comparison epochs, so a one-round classification skew between report phases never logs.
- **Consequence:** No effect on current traffic: nothing is being delivered on a quiet topic by definition. The disagreement can also be the trace of a PAST loss - a final frame one worker missed on a topic that then went quiet surfaces here rather than in the restart lane - so it is visibility without kill authority, not proof of health. The record carries only counts and an epoch.
- **Automatic recovery:** The disagreement is reported once per distinct constellation (deduplicated), re-arms after agreement, and clears on its own when the quiet topics see traffic again or the cluster recycles together.
- **Next action:** Usually nothing: correlate with a recent worker restart. If no worker restarted and the constellation keeps changing, treat it as a lead for the active-lane divergence diagnostics instead.
- **Runtime help:** `docs/errors.md#adapter-err-divergence-quiet`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-invariant"></a>
## `ADAPTER-ERR-INVARIANT`

- **Code/event:** `invariant.violated`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.assertion event=invariant.violated severity=`
- **Cause:** A framework-internal assertion failed. The message is the assertion category and the severity is chosen by the call site, so both vary.
- **Consequence:** Depends on the tier. A recorded violation appears in the platform.assertions map; a development-only assertion is logged and thrown WITHOUT being recorded there, so an empty map does not mean none fired. At the fatal tier the worker is scheduled to exit with a dedicated status code and the supervisor replaces it.
- **Automatic recovery:** None for the condition itself. A fatal-tier violation exits the worker, which is replacement rather than recovery.
- **Next action:** Read the severity first, because it selects the tier and therefore the reach, then the category and context attributes. These are library-internal invariants, so a violation is an adapter defect rather than an application misconfiguration; report it with both attributes.
- **Runtime help:** `docs/errors.md#adapter-err-invariant`
- **Runtime sources:** [src/runtime/utils/assertions.js](../src/runtime/utils/assertions.js)

<a id="adapter-err-metrics-merge"></a>
## `ADAPTER-ERR-METRICS-MERGE`

- **Code/event:** `metrics.merge-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.metrics event=metrics.merge-failed severity=error] The cluster metrics merge failed; this scrape answers with the local worker only.`
- **Cause:** Combining the delivered per-worker snapshots into one cluster answer threw. Every report a primary can deliver is normalized before it is combined - non-object samples are dropped, names outside the manifest are dropped, histogram shapes are validated against their declared buckets, non-numeric values collapse to NaN, label sets are bounded in key count and value length with keys held to the exposition label grammar, the registration inventory is trimmed to a bounded length, and the document seats a bounded number of distinct series - so no message that survives the thread boundary reaches the combine step in a shape it does not handle. A throw here is a defect in the merge itself or a rewrapped runtime built-in underneath it, not bad input. The catch exists because every concurrent scrape on the worker shares one in-flight promise: a throw that escaped it would leave that promise unsettled and hang every later scrape on the worker.
- **Consequence:** That scrape reports one worker instead of the cluster, so counters appear to drop sharply for a single interval. A fault that also breaks the local-only fallback - a rewrapped built-in does not un-install itself after one throw - degrades one step further and answers an empty document, so that interval carries no samples at all. The endpoint stays up and the shared in-flight promise settles either way, which is what keeps a failure from hanging every concurrent scrape on the worker rather than degrading one.
- **Automatic recovery:** Yes. The next scrape attempts the merge again.
- **Next action:** Treat an isolated occurrence as a degraded scrape; alerting on absolute counter values across this interval will produce false alarms. An empty answer for the interval means the fallback failed too, so that interval IS lost data rather than a narrower view of it - a repeating one is an outage of the scrape, not a degradation. Because no deliverable report can reach this line, a repeat is an adapter defect - report it with the attached error rather than hunting for a misbehaving worker.
- **Runtime help:** `docs/errors.md#adapter-err-metrics-merge`
- **Runtime sources:** [src/runtime/handler/metrics-snapshot.js](../src/runtime/handler/metrics-snapshot.js)

<a id="adapter-err-metrics-mirror-read"></a>
## `ADAPTER-ERR-METRICS-MIRROR-READ`

- **Code/event:** `metrics.mirror-read-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.metrics event=metrics.mirror-read-failed severity=error] The metrics mirror read failed during cluster collection; this worker reports as a gap between expected and reporting.`
- **Cause:** Reading one worker metrics mirror threw during collection.
- **Consequence:** That worker contributes nothing to the scrape and appears as a difference between the expected and reporting worker counts, which is the intended signal rather than a silent omission.
- **Automatic recovery:** Yes. The next collection reads the mirror again.
- **Next action:** Compare expected against reporting worker counts over time. A persistent gap for the same worker points at that worker rather than at the metrics layer.
- **Runtime help:** `docs/errors.md#adapter-err-metrics-mirror-read`
- **Runtime sources:** [src/runtime/handler/metrics-snapshot.js](../src/runtime/handler/metrics-snapshot.js)

<a id="adapter-err-warmup-render"></a>
## `ADAPTER-ERR-WARMUP-RENDER`

- **Code/event:** `runtime.warmup.render-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.warmup event=runtime.warmup.render-failed severity=warn] A boot warmup render failed; readiness proceeds without it.`
- **Cause:** Rendering a configured warmup path through the SSR engine during boot threw. The warmup runs the app's own server hooks and load functions for that path, so the throw is almost always in application boot-path code (a load that assumes a real request header, a resource not ready at boot), not in the adapter.
- **Consequence:** That path is not pre-warmed, so the first real request to it after readiness pays the cold-render cost the warmup exists to remove. Nothing else is affected: readiness still commits and every other configured path still warms.
- **Automatic recovery:** Yes. The first real request renders the path normally and warms it from then on; the warmup does not retry.
- **Next action:** Read the attached error and the path it names. If the render depends on request context a warmup cannot supply, guard that code behind platform.isWarmupRequest, or drop the path from the warmup set. A warmup render that fails every boot means the path is not safely renderable without a real client.
- **Runtime help:** `docs/errors.md#adapter-err-warmup-render`
- **Runtime sources:** [src/runtime/handler/warmup.js](../src/runtime/handler/warmup.js)

<a id="adapter-err-metrics-primary-unreachable"></a>
## `ADAPTER-ERR-METRICS-PRIMARY-UNREACHABLE`

- **Code/event:** `metrics.primary-unreachable`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.metrics event=metrics.primary-unreachable severity=error] The metrics snapshot request could not reach the primary; this scrape answers degraded with the local worker only.`
- **Cause:** Posting the snapshot request to the primary threw. A dead channel does not do this: posting to a closed or torn-down MessagePort is a silent no-op on current Node, and the request itself is a small plain literal that always survives structured clone. The throw comes from whatever wrapped the worker's message port - process-wide instrumentation that rewraps postMessage can make the underlying call throw a DataCloneError the moment its piggybacked context carries a value structured clone refuses, or raise an error of its own.
- **Consequence:** The scrape is answered from the local worker and marked degraded rather than failing outright, so the endpoint stays up while the numbers describe one worker.
- **Automatic recovery:** Yes. The next scrape posts to the primary again.
- **Next action:** Read the attached error and look at whatever instruments the process; a DataCloneError names the wrapper's payload, not the adapter's. A primary that died or a port that closed does NOT emit this event - that posting is a silent no-op and the collection deadline answers degraded without a line - so the absence of this line is not evidence the primary is healthy. Compare the expected and reporting worker counts for that.
- **Runtime help:** `docs/errors.md#adapter-err-metrics-primary-unreachable`
- **Runtime sources:** [src/runtime/handler/metrics-snapshot.js](../src/runtime/handler/metrics-snapshot.js)

<a id="adapter-err-sink-failed"></a>
## `ADAPTER-ERR-SINK-FAILED`

- **Code/event:** `operational.sink.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.observability event=operational.sink.failed severity=error] The configured operational event sink failed; console fallback was restored for this event.`
- **Cause:** The application-supplied operational event sink threw while handling an event.
- **Consequence:** That event went to the console instead of the sink. If the sink is the only path into log aggregation, events are reaching the process output and nothing else.
- **Automatic recovery:** Per event. The sink is attempted again for the next event rather than being disabled.
- **Next action:** Fix the sink so it cannot throw; a sink that throws for a class of events loses exactly that class from aggregation while the console keeps them.
- **Runtime help:** `docs/errors.md#adapter-err-sink-failed`
- **Runtime sources:** [src/runtime/diagnostic.js](../src/runtime/diagnostic.js)

<a id="adapter-err-pressure-listener"></a>
## `ADAPTER-ERR-PRESSURE-LISTENER`

- **Code/event:** `pressure.listener-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.listener-failed severity=error] A pressure listener failed.`
- **Cause:** An application listener registered through platform.onPressure for pressure-state notifications threw or rejected.
- **Consequence:** That listener missed the notification. Pressure accounting itself is unaffected, so shedding and limits still apply.
- **Automatic recovery:** Yes. A throwing listener stays registered and is called again on the next notification.
- **Next action:** Fix the listener. Application code that reacts to pressure by shedding load is not running while it throws, so the process can stay under pressure longer than intended.
- **Runtime help:** `docs/errors.md#adapter-err-pressure-listener`
- **Runtime sources:** [src/runtime/handler/pressure-metrics.js](../src/runtime/handler/pressure-metrics.js)

<a id="adapter-err-callback-rejected"></a>
## `ADAPTER-ERR-CALLBACK-REJECTED`

- **Code/event:** `runtime.callback.rejected`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.callback event=runtime.callback.rejected severity=error] An async callback of the application rejected. Nothing waits for it, so nothing else changed.`
- **Cause:** A callback that is only told about something returned a promise that rejected. The callback attribute names it, such as publish onCommit or group onLeave. It is also reported when a function whose value is needed at once, such as presence select, is async and rejects.
- **Consequence:** The work of that callback is not finished. The publish, the membership change or the limit it was told about stands.
- **Automatic recovery:** None. The callback runs again the next time.
- **Next action:** Handle the failure inside the callback. Make a function synchronous when its value is needed at once.
- **Runtime help:** `docs/errors.md#adapter-err-callback-rejected`
- **Runtime sources:** [src/runtime/utils/callback-result.js](../src/runtime/utils/callback-result.js)

<a id="adapter-err-pressure-rate-listener"></a>
## `ADAPTER-ERR-PRESSURE-RATE-LISTENER`

- **Code/event:** `pressure.publish-rate-listener-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.publish-rate-listener-failed severity=error] A publish-rate listener failed.`
- **Cause:** An application listener registered for publish-rate notifications threw or rejected.
- **Consequence:** That listener missed the notification. Rate accounting is unaffected.
- **Automatic recovery:** Yes. The listener stays registered and is called again.
- **Next action:** Fix the listener, and check whether it was the component expected to throttle publishing.
- **Runtime help:** `docs/errors.md#adapter-err-pressure-rate-listener`
- **Runtime sources:** [src/runtime/handler/pressure-metrics.js](../src/runtime/handler/pressure-metrics.js)

<a id="adapter-err-pressure-runaway-publisher"></a>
## `ADAPTER-ERR-PRESSURE-RUNAWAY-PUBLISHER`

- **Code/event:** `pressure.runaway-publisher`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.runaway-publisher severity=warn] A publisher crossed a configured per-topic pressure threshold.`
- **Cause:** One topic exceeded its configured publish pressure threshold. The event is emitted only when no publish-rate listener is registered, and per topic it is throttled to once a minute through a bounded dedup table - with more simultaneously runaway topics than the table holds, a topic can re-report sooner - so it reports the condition rather than every crossing.
- **Consequence:** Nothing is dropped by this event alone. It is the early signal that one topic is consuming a disproportionate share of outbound capacity.
- **Automatic recovery:** None. Nothing throttles the publisher on the strength of this threshold.
- **Next action:** Identify the topic from the attributes and decide whether the rate is intended. Because the line is suppressed entirely while an onPublishRate listener is registered and otherwise throttled per topic, its absence is not evidence the condition ended - read the pressure metrics for that. Left alone, a runaway publisher is what later produces slow-consumer disconnects on unrelated topics.
- **Runtime help:** `docs/errors.md#adapter-err-pressure-runaway-publisher`
- **Runtime sources:** [src/runtime/handler/pressure-metrics.js](../src/runtime/handler/pressure-metrics.js)

<a id="adapter-err-pressure-topic-registry"></a>
## `ADAPTER-ERR-PRESSURE-TOPIC-REGISTRY`

- **Code/event:** `pressure.topic-registry-high`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.topic-registry-high severity=warn] The topic registry crossed its cardinality warning threshold.`
- **Cause:** The number of distinct live topics passed the configured warning threshold.
- **Consequence:** Nothing is refused at this threshold. Topic bookkeeping grows with cardinality, so this is the memory-growth signal.
- **Automatic recovery:** None. Cardinality is not reduced in response to the threshold.
- **Next action:** Check whether topic names embed unbounded identifiers - the `topPublishers` attribute names the busiest topics at the crossing and `topicCount` carries the count that tripped it. The line fires ONCE per process: it is latched after the first crossing and never repeats, and the runtime publishes no continuous topic-cardinality metric, so neither this line nor the metrics will tell you whether cardinality later fell or kept climbing. The naming scheme is what settles that. Unbounded cardinality is a slow leak rather than a spike, so act at the warning rather than at exhaustion.
- **Runtime help:** `docs/errors.md#adapter-err-pressure-topic-registry`
- **Runtime sources:** [src/runtime/handler/pressure-metrics.js](../src/runtime/handler/pressure-metrics.js)

<a id="adapter-err-pressure-sample"></a>
## `ADAPTER-ERR-PRESSURE-SAMPLE`

- **Code/event:** `pressure.sample-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.pressure event=pressure.sample-failed severity=warn] The pressure sampler encountered a sampling error; the worker continues with fallback or prior readings.`
- **Cause:** Reading process memory or folding a 1 Hz pressure sample threw. On Linux, process.memoryUsage() opens /proc/self/statm through libuv uv_resident_set_memory and throws EMFILE when the process exhausts its file-descriptor limit.
- **Consequence:** The worker stays alive instead of exiting on the 1 Hz timer. When process.memoryUsage() fails, the sampler uses in-process V8 heap statistics for heap usage and keeps the greater of the last known resident memory and the committed V8 heap plus external memory floor so memoryMB does not drop to zero and still tracks external-memory growth. Warnings are rate-limited to once per minute per phase.
- **Automatic recovery:** Yes. Once file descriptors or the failing source recover, the next 1 Hz sample resumes live process.memoryUsage() readings automatically.
- **Next action:** Read the attached phase and error attributes. An EMFILE code on phase memory indicates file-descriptor exhaustion: inspect open connections and raise RLIMIT_NOFILE (ulimit -n, LimitNOFILE, or container nofile limits) or bound concurrent connections.
- **Runtime help:** `docs/errors.md#adapter-err-pressure-sample`
- **Runtime sources:** [src/runtime/handler/pressure-metrics.js](../src/runtime/handler/pressure-metrics.js)

<a id="adapter-err-egress-refused"></a>
## `ADAPTER-ERR-EGRESS-REFUSED`

- **Code/event:** `egress.publish-refused`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.egress event=egress.publish-refused severity=warn] A publish crossed a configured egress ceiling and was refused.`
- **Cause:** A publish-family call would have taken one topic or one tenant past a `websocket.egress` ceiling for the current window, so it was refused before anything was stamped, serialized, or handed to the native layer. Per (scope, topic) the line is throttled to once a minute through a bounded dedup table, so it reports the condition rather than every refusal; the exact counts are `egress_refused_total{scope}` and the pressure snapshot egress figures.
- **Consequence:** No local subscriber received the refused publish, the worker relay did not fire, and no sequence number was consumed, so subscribers see no gap. A Redis bus can still relay it to other instances, where a retry then arrives twice. The caller received the refusal shape (`false`, a zero count, or `{ seq: null, delivered: 0 }` on the game lane) and owns any retry.
- **Automatic recovery:** Yes, by time: the window rotates (default 1000 ms) and publishing under the ceiling resumes on its own. Relayed frames from sibling workers are never refused.
- **Next action:** Decide whether the traffic or the ceiling is wrong. The attributes name the scope, the dimension (messages, bytes, or deliveries), and the configured limit; read the topic reference beside your `pressure.topPublishers` deliveries figures to see whether one publisher is spending the budget. Raise the ceiling in `websocket.egress` if the load is intended. On the dev plugin this event is the whole report: dev enforces the ceilings live but registers no metrics and reports its pressure egress figures as zeros, so the counts named above exist only in production and createTestServer.
- **Runtime help:** `docs/errors.md#adapter-err-egress-refused`
- **Runtime sources:** [src/runtime/handler/egress-budget.js](../src/runtime/handler/egress-budget.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-egress-evicted"></a>
## `ADAPTER-ERR-EGRESS-EVICTED`

- **Code/event:** `egress.window-evicted`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.egress event=egress.window-evicted severity=warn] The egress ledger dropped a usage window that was still counting, so that key is unmetered for the rest of it.`
- **Cause:** More distinct topics or tenants published inside one window than the ledger can hold, so seating a new key took a live window from another. The ledger reclaims lapsed windows first and only evicts a live one when none is left, which makes this a statement about topic or tenant CARDINALITY rather than about publish volume. Per scope the line is throttled to once a minute, so it reports the condition rather than every eviction - which would fire at the rate of the churn causing it.
- **Consequence:** The evicted key starts its next publish from an empty window, so its ceiling cannot refuse anything it already spent: enforcement is not wrong for other keys, it is ABSENT for that one until the window it lost would have rotated. A deployment that evicts steadily is one where the busiest topics are metered and the tail is not.
- **Automatic recovery:** Partly, and only by the traffic changing: the ledger holds its bound and keeps serving, and cardinality falling back under the bound restores full enforcement on its own. Nothing raises the bound.
- **Next action:** Treat it as a cardinality problem, not a capacity one. Check whether topic names embed unbounded identifiers, and scope tenant ids to the tenants you actually meter. The exact count is `egress_window_evicted_total{scope}` in production and createTestServer; the dev plugin registers no metrics, so there this line is the whole report.
- **Runtime help:** `docs/errors.md#adapter-err-egress-evicted`
- **Runtime sources:** [src/runtime/handler/egress-budget.js](../src/runtime/handler/egress-budget.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-egress-tenant-resolver"></a>
## `ADAPTER-ERR-EGRESS-TENANT-RESOLVER`

- **Code/event:** `egress.tenant-resolver-invalid`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.egress event=egress.tenant-resolver-invalid severity=error] The egress tenant resolver returned an unusable id; publishes are charged unattributed.`
- **Cause:** The handler module `egressTenantOf(topic)` export threw, or returned something other than null/undefined or a string of `[a-zA-Z0-9_-]` (1-64 chars) - the same id rule the attribution resolver enforces. The line fires once per worker: the defect repeats on every publish and refusing to attribute is already the fail-closed behavior.
- **Consequence:** Publishes on the affected topics are charged as unattributed: the topic-scope ceilings and the worker egress figures still apply, but no tenant window is charged, so a tenant ceiling cannot bound this traffic until the resolver is fixed. Nothing is misattributed - an invalid id is never used as a key.
- **Automatic recovery:** None. The resolver stays installed and its valid answers keep working; only invalid results (and thrown calls) stay unattributed.
- **Next action:** Fix `egressTenantOf` to return a rule-conforming tenant id or null. The attributes carry the returned value TYPE only; reproduce locally by calling the resolver with the topics your server publishes.
- **Runtime help:** `docs/errors.md#adapter-err-egress-tenant-resolver`
- **Runtime sources:** [src/runtime/handler/egress-budget.js](../src/runtime/handler/egress-budget.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-resume-hook"></a>
## `ADAPTER-ERR-RESUME-HOOK`

- **Code/event:** `resume.hook-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.resume event=resume.hook-failed severity=error] The resume hook threw; the client falls back to a fresh subscribe.`
- **Cause:** The application resume hook threw while answering a client GAP-FILL request, so some or all of the replay frames it owed were never sent. The same hook failing on the subscribe-time backfill is ADAPTER-ERR-RECOVER-HOOK instead.
- **Consequence:** The client gets `truncated` on `__replay:{topic}` for every topic handed to the hook, also for one the hook had finished, and then `resumed`, because that ack is not conditional on the hook.
- **Automatic recovery:** A client that handles `truncated` loads the topic again. The server neither repeats the hook nor triggers a subscribe.
- **Next action:** Fix the hook and check its store. Do not read a `resumed` ack as evidence that a gap was filled: a `truncated` before it says that it was not. Register setOperationalEventSink from svelte-adapter-uws/observability to receive resume.hook-failed with its stable errorId and bounded name, code and message projection (or log inside the hook when debugging full stack traces). The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-resume-hook`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/handler.js](../src/runtime/handler.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-resume-hook-read"></a>
## `ADAPTER-ERR-RESUME-HOOK-READ`

- **Code/event:** `resume.hook-read-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.resume event=resume.hook-read-failed severity=error] Reading the resume hook result threw for a topic; that topic is treated as covering nothing.`
- **Cause:** The resume hook returned a value whose properties threw while being read, typically a getter or a proxy.
- **Consequence:** That topic loses only the hook's watermark report, not its replay: the hook has already run to completion, so whatever it replayed is on the wire, and the held-frame flush falls back to the pre-window floor and delivers the whole captured window. The client can therefore see duplicates inside that window rather than a gap. Other topics in the same batch are unaffected: the read is guarded here precisely so one unreadable topic cannot abort the loop and leak the rest as permanently in-flight.
- **Automatic recovery:** The subscribe completes on the ordinary no-watermark path, the same answer a hook returning a non-number gives. Possible re-delivery inside the captured window is the cost; nothing is silently lost, because an overflowed or refused flush still escalates to the truncation signal like any other.
- **Next action:** Return a plain object from the resume hook. Values whose property reads have side effects cannot be read safely on this path. Register setOperationalEventSink from svelte-adapter-uws/observability to receive resume.hook-read-failed with its stable errorId, keyed topic reference and bounded name, code and message projection (or log inside the hook when debugging full stack traces). The default console and a failed sink's console fallback omit application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-resume-hook-read`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/handler/resume-buffer.js](../src/runtime/handler/resume-buffer.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-authenticate"></a>
## `ADAPTER-ERR-AUTHENTICATE`

- **Code/event:** `runtime.authenticate.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.authenticate event=runtime.authenticate.failed severity=error] The WebSocket authentication endpoint failed.`
- **Cause:** The application `authenticate` export threw or rejected while answering its HTTP POST endpoint, which the client posts to before opening its WebSocket.
- **Consequence:** That POST is answered 500. This is an ordinary HTTP route rather than the upgrade path, so no upgrade is refused and established connections are untouched; a client that treats the failed POST as fatal never goes on to open its WebSocket.
- **Automatic recovery:** None for the failed request. The client may post again, which runs the hook again.
- **Next action:** Read the attached error and requestId and fix the hook. Look at the authentication endpoint and its dependencies, not at the upgrade path: the two are separate routes and this event never comes from an upgrade.
- **Runtime help:** `docs/errors.md#adapter-err-authenticate`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js), [src/vite.js](../src/vite.js)

<a id="adapter-err-relay-gap"></a>
## `ADAPTER-ERR-RELAY-GAP`

- **Code/event:** `runtime.relay-gap.detected`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay-gap event=runtime.relay-gap.detected severity=error] This worker is missing relayed state that sibling workers received.`
- **Cause:** A gap was detected in the relayed sequence this worker received from its siblings.
- **Consequence:** Clients on this worker are missing events that clients on other workers received, so they disagree about state.
- **Automatic recovery:** The lost frames are gone and are never back-filled. Subscribers of a gapped sequence-lane topic that negotiated the relay.resync:1 capability (the bundled client always does) are pushed a gap marker that drops their poisoned resume offset and prompts a re-snapshot; the diagnostic reports them as signalledClients, and a subscriber whose socket refuses even the marker is closed 1013 (closedClients). The topic also gets a freshly minted generation on this worker, so a pre-loss offset presented with its recorded epoch - by a subscriber that disconnected before confirmation, or by a client that never negotiated the capability - cold-rehydrates at its next resume instead of gap-filling past the hole.
- **Next action:** Treat as a correctness incident. Check for accompanying relay frame or spill events, which usually name the cause of the loss. A signalledClients of 0 with live subscribers means those clients hear nothing until their next resume, where the minted generation repairs any that present epochs; a client that resumes without presenting epochs is the one case nothing repairs. A gap on a topic outside the signal scope (seq: false, or a reserved lane) always reports 0.
- **Runtime help:** `docs/errors.md#adapter-err-relay-gap`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js), [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-ssr"></a>
## `ADAPTER-ERR-SSR`

- **Code/event:** `runtime.ssr.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.ssr event=runtime.ssr.failed severity=error] SvelteKit request handling failed.`
- **Cause:** The SvelteKit server handler threw while rendering or handling a request.
- **Consequence:** A failure before the response starts is answered with an error response. A response already streaming its body is aborted instead, so the client sees the truncation rather than a clean end that reads as a complete response. Other requests and WebSocket connections are unaffected.
- **Automatic recovery:** None for the failed request.
- **Next action:** Read the attached error. This is application rendering code rather than adapter transport, so the fault is normally in a route, hook, or load function.
- **Runtime help:** `docs/errors.md#adapter-err-ssr`
- **Runtime sources:** [src/runtime/handler/ssr.js](../src/runtime/handler/ssr.js)

<a id="adapter-err-ssr-length"></a>
## `ADAPTER-ERR-SSR-LENGTH`

- **Code/event:** `runtime.ssr.length-mismatch`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.ssr event=runtime.ssr.length-mismatch severity=warn] A response body did not match its declared Content-Length.`
- **Cause:** An endpoint or page supplied a Response body that was shorter or longer than its declared Content-Length, most often a proxied fetch() body forwarded with the upstream headers after fetch decoded it. An empty stream counts as a supplied body. A Response with `body === null` sends length zero on ordinary native SSR responses, since it supplies no content. HEAD and 304 can report a declared representation length, and 204 omits it.
- **Consequence:** The declared length frames the answer on every lane, so the client receives at most the declared length less one byte and the connection closes: the answer reads as truncated. Reported once per SvelteKit route (its route id, or the request path when no route pattern matches it); after 1024 distinct routes the record of reported ones starts over, so a route can report again. The record carries the request id and the declared and observed lengths only.
- **Automatic recovery:** None for the answer. Other requests on other connections are unaffected.
- **Next action:** Drop the content-length header from a Response whose body is not exactly that many bytes, for example after copying the headers of a decoded fetch() response (see docs/proxy-responses.md), or set it to the body length.
- **Runtime help:** `docs/errors.md#adapter-err-ssr-length`
- **Runtime sources:** [src/runtime/handler/ssr.js](../src/runtime/handler/ssr.js)

<a id="adapter-err-static-file-changed"></a>
## `ADAPTER-ERR-STATIC-FILE-CHANGED`

- **Code/event:** `runtime.static.file-changed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.static event=runtime.static.file-changed severity=error] A static file changed on disk since the start; restart the server to serve it.`
- **Cause:** A static file that is read from disk on each request (above 4 MiB, or beyond 64 MiB in total) was replaced or touched while the server runs, usually by a deploy into the build directory in use.
- **Consequence:** Every request for that file's content answers 500, because the new bytes do not fit the ETag, type and length of the file indexed at startup. Other files are not affected. Reported once per file in each worker, with its path below the build directory.
- **Automatic recovery:** None, unless the indexed file comes back with its time.
- **Next action:** Restart the server. Deploy into a new directory and switch over, instead of writing into the one a server reads from.
- **Runtime help:** `docs/errors.md#adapter-err-static-file-changed`
- **Runtime sources:** [src/runtime/handler/static-assets.js](../src/runtime/handler/static-assets.js)

<a id="adapter-err-upgrade-hook"></a>
## `ADAPTER-ERR-UPGRADE-HOOK`

- **Code/event:** `runtime.websocket-upgrade.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-upgrade event=runtime.websocket-upgrade.failed severity=error] The WebSocket upgrade hook failed.`
- **Cause:** The application upgrade hook threw while a client was being upgraded, or it answered null, undefined, 0, NaN or an empty string, bare or as the user data of upgradeResponse(). Those are the answers of a lookup that found nobody.
- **Consequence:** That upgrade does not complete and the client cannot open its WebSocket. A throw answers 500, an empty answer 401 as false does.
- **Automatic recovery:** None. The client retries by reconnecting, which runs the hook again.
- **Next action:** Read the attached error and fix the hook. Persistent failure presents to users as a connection that never establishes, while HTTP continues to work. If the message names the type of an answer instead, return an object to accept, {} for a visitor without user data, and false to refuse; it is printed at most once a minute for each hook.
- **Runtime help:** `docs/errors.md#adapter-err-upgrade-hook`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js), [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js)

<a id="adapter-err-connection-setup"></a>
## `ADAPTER-ERR-CONNECTION-SETUP`

- **Code/event:** `runtime.websocket-open.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-open event=runtime.websocket-open.failed severity=error] Connection setup failed after the upgrade completed.`
- **Cause:** An internal connection setup step threw after the WebSocket handshake completed and before the application open hook ran.
- **Consequence:** The accepted connection is closed with code 1011. Its live-connection entry and admission permit are released. Application open and close hooks do not run for the failed setup; other connections remain available.
- **Automatic recovery:** The client can reconnect and repeat setup. The worker remains available to accept connections.
- **Next action:** Read the attached error and requestId. Check custom instrumentation or changes to runtime built-ins, then reproduce the exception with the same adapter version. This event describes internal setup, not an exception thrown by the application open hook.
- **Runtime help:** `docs/errors.md#adapter-err-connection-setup`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-subscription-sink-displaced"></a>
## `ADAPTER-ERR-SUBSCRIPTION-SINK-DISPLACED`

- **Code/event:** `runtime.subscription-accounting.sink-displaced`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription-accounting event=runtime.subscription-accounting.sink-displaced severity=warn] A second adapter runtime in this worker took over the subscription accounting sink. One subscription total is now frozen and the other is charged releases it never matched.`
- **Cause:** Only `src/runtime/handler.js` installs the worker subscription accounting sink at module evaluation (`setSubscriptionAccountingHook`), so a companion package resolving its own copy of `svelte-adapter-uws/subscriptions` cannot displace it. Displacement happens when a second copy of the built adapter handler runtime is evaluated in the same worker (for example loading two built servers, or importing the same built handler through two distinct module specifiers or URLs in one process or worker thread), or when test or harness code installs its own sink directly.
- **Consequence:** Subscription accounting splits across two sinks. The displaced counter freezes and drifts below live memberships (`subs.total-mismatch`), while the surviving counter receives unmatched releases (`subs.total-negative`, clamped to zero). The totals both handlers report for pressure and leases are then wrong. Delivery and the recipient counts of `websocket.egress` ceilings come from each handler's own subscriber index and are not affected.
- **Automatic recovery:** None. The takeover happens once at module evaluation and holds for the life of the worker.
- **Next action:** Ensure each worker evaluates only one built adapter handler module (avoid loading two built handlers or importing the handler under two module URLs in the same worker), and keep test or harness sink overrides out of production workers. Until then, treat this worker's subscription totals, per-topic subscriber counts, and auditor mismatch or negative reports as consequences of this displacement rather than separate defects.
- **Runtime help:** `docs/errors.md#adapter-err-subscription-sink-displaced`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js)

<a id="adapter-err-control-egress-exhausted"></a>
## `ADAPTER-ERR-CONTROL-EGRESS-EXHAUSTED`

- **Code/event:** `control-egress.exhausted`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.control-egress event=control-egress.exhausted severity=warn] A connection exhausted its control-frame egress budget and was closed.`
- **Cause:** The control channel answers what a client asks for - an ack per subscribe, a denial per refused topic - so it amplifies: a few inbound bytes buy a whole frame. One connection drove more control-frame bytes than its window allows. Usually a client in a resubscribe loop, or one sending oversized batches whose topics past the cap are each answered with a denial; occasionally a deliberate amplification attempt.
- **Consequence:** That one connection was closed with 4429, which the bundled client and its siblings classify as throttling: they reconnect on an accelerated backoff rather than treating it as terminal. No other connection is affected, and nothing the application published was dropped - the budget covers protocol frames the adapter emits, never application publishes or sends.
- **Automatic recovery:** The client reconnects on its own throttle curve. A client whose behavior is unchanged will reach the budget again and be closed again, backing off further each time.
- **Next action:** Identify the client. A repeating cycle from one page is usually a resubscribe loop - a store that re-subscribes on every render, or a reconnect handler that restores topics it never released - and fixing that removes the condition. The budget is a fixed ceiling with no option to raise it: about 4 MiB of control frames in ten seconds, and a subscribe ack costs roughly sixty bytes plus the topic name, once per topic whether or not the subscribes were batched. A binary-capable connection also receives a wire-id announce of about forty bytes plus the topic name for each shared-codec topic. The one legitimate shape that reaches it is a connection subscribing to, or a reconnect restoring, a topic set whose acks, wire-id announces, and denials for topics the app hook no longer grants add up to more than the window. The bundled client is one connection per page and restores every held topic in one burst, so with it the only lever is fewer topics per connection; a custom client can split the set across connections, or spread the subscribes across windows more than ten seconds apart.
- **Runtime help:** `docs/errors.md#adapter-err-control-egress-exhausted`
- **Runtime sources:** [src/runtime/handler/control-egress.js](../src/runtime/handler/control-egress.js)

<a id="adapter-err-loop-held"></a>
## `ADAPTER-ERR-LOOP-HELD`

- **Code/event:** `ws.loop-held`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.loop-held severity=warn] A connection sent faster than its frames could be handled, kept everything else waiting and was closed.`
- **Cause:** uWebSockets.js reads one connection again and again while more data waits than fits into one read (512 KiB), and nobody else on this worker has a turn meanwhile. One turn lasted more than 250 ms, more than 8 MiB of WebSocket messages went by in it, and more than 1 MiB of them came from this connection. A client in a send loop does that, and so does an import that sends more than 8 MiB at once to a message hook with slow synchronous work.
- **Consequence:** That connection was closed with 4429, which the bundled client takes as throttling: it reconnects with a longer delay. Frames it had sent and the server had not handled yet are lost. Every other connection goes on.
- **Automatic recovery:** The client connects again after its delay. If it sends the same way, it is closed again.
- **Next action:** Find the client by requestId. For an import of your own, send a part, wait for an answer and send the next, or make the message hook faster. Limits on ordinary traffic belong into websocket.messageAdmission.
- **Runtime help:** `docs/errors.md#adapter-err-loop-held`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js)

<a id="adapter-err-http-loop-held"></a>
## `ADAPTER-ERR-HTTP-LOOP-HELD`

- **Code/event:** `http.loop-held`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.http event=http.loop-held severity=warn] A connection sent HTTP requests faster than they could be handled, kept everything else waiting and was closed.`
- **Cause:** uWebSockets.js reads one connection again and again while more data waits than fits into one read (512 KiB), and nobody else on this worker has a turn meanwhile. For more than 25 ms and 64 requests in a row, this connection was the only one served. Only a client that sends requests without waiting for the answers does that, or one that sends a request body in thousands of tiny chunks. Browsers and proxies do not.
- **Consequence:** That connection was closed without a further answer. Every other connection goes on.
- **Automatic recovery:** None is needed. A client that connects again and sends the same way is closed again.
- **Next action:** If the client is your own script or load test, let it wait for the answers before it sends more, and send bodies in chunks of 1 KiB or more. If it is a stranger who keeps coming back, limit the connections of an address in the firewall or put a proxy in front.
- **Runtime help:** `docs/errors.md#adapter-err-http-loop-held`
- **Runtime sources:** [src/runtime/handler/http-helpers.js](../src/runtime/handler/http-helpers.js)

<a id="adapter-err-descriptors-low"></a>
## `ADAPTER-ERR-DESCRIPTORS-LOW`

- **Code/event:** `runtime.connection.descriptors-low`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.connection event=runtime.connection.descriptors-low severity=warn] New connections are closed because the process has nearly no file descriptors left.`
- **Cause:** Each HTTP connection and each WebSocket holds one file descriptor. The server keeps an eighth of the limit of the process (32 to 1,024) for files, databases and itself. The attribute `scope` is `process` when the connections have taken everything else. It is `address` when three quarters are taken and one public address holds more than a quarter by itself.
- **Consequence:** New connections are closed at once, all of them or those of that address. Open connections go on.
- **Automatic recovery:** New connections are taken again as soon as others have closed. The line is written at most once a minute per worker.
- **Next action:** Raise the limit of descriptors (ulimit -n, LimitNOFILE, nofile) if your visitors need more connections. For `address`, limit the connections of one address in the firewall or in the proxy. If that address is a proxy of yours, set ADDRESS_HEADER or TRUSTED_PROXIES.
- **Runtime help:** `docs/errors.md#adapter-err-descriptors-low`
- **Runtime sources:** [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-upgrade-capacity"></a>
## `ADAPTER-ERR-UPGRADE-CAPACITY`

- **Code/event:** `runtime.websocket-upgrade.capacity`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-upgrade event=runtime.websocket-upgrade.capacity severity=warn] New WebSocket connections are refused with 503.`
- **Cause:** The attribute `reason` says why. `connection_capacity`: this worker holds `upgradeAdmission.maxConnections` connections. `over_capacity`: `maxConcurrent` upgrades are being answered at this moment, often because an upgrade hook waits for something slow. `deferred_overflow`: more upgrades wait for their turn than `maxDeferred` allows. `cursor_lane`: the part of `maxConcurrent` that is set aside for cursor connections is taken. `siege`: the protection posture refuses new connections, and `ws.protection-posture.transition` in the log says what raised it. `shutdown`: the shutdown hook of the app is running.
- **Consequence:** The client gets 503 with `Retry-After`. The bundled client tries again by itself, and the page shows what it had until then. Somebody who opens the WebSocket path in a browser gets the waiting room with status 200, which opens the page again when there is room, and no line in the log. Only with `waitingRoom: false` is it a page with status 503. Pages, files and open connections are not affected.
- **Automatic recovery:** New connections are taken again as soon as there is room. A server that shuts down takes none any more.
- **Next action:** Nothing for `shutdown`. Otherwise compare the limit in websocket.upgradeAdmission with the connections that your visitors need, and look for a slow upgrade hook when the reason is `over_capacity`. The first refusal of a reason is written at once. `repeated` counts the others of that minute, in a second line.
- **Runtime help:** `docs/errors.md#adapter-err-upgrade-capacity`
- **Runtime sources:** [src/runtime/utils/refused-upgrades.js](../src/runtime/utils/refused-upgrades.js)

<a id="adapter-err-subscribe-open"></a>
## `ADAPTER-ERR-SUBSCRIBE-OPEN`

- **Code/event:** `runtime.subscription.open`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.open severity=warn] Any client can subscribe to any topic. Check access in subscribeBatch if present, or in subscribe. To require a server grant for each topic, set websocket.authorizeWireSubscribe to "strict". Set it to false to declare public access.`
- **Cause:** WebSockets are on without an upgrade hook, an explicit authorization setting or a gate at the end of init. The active subscription hook is missing or only records plugin state. When both hooks are exported, subscribeBatch handles even a single subscription.
- **Consequence:** Every connected client can subscribe to every topic whose name it knows or guesses, except system topics starting with __. That includes topics the server joins a client to in its open hook, such as one per user.
- **Automatic recovery:** None, and nothing is refused. The line is printed once per process after init; subscriptions are admitted as before.
- **Next action:** Check access in subscribeBatch if you export it, or in subscribe otherwise. To require a server grant for every topic, set websocket.authorizeWireSubscribe to strict. Set it to false to declare public access and silence the warning.
- **Runtime help:** `docs/errors.md#adapter-err-subscribe-open`
- **Runtime sources:** [src/runtime/utils/open-subscribe-notice.js](../src/runtime/utils/open-subscribe-notice.js)

<a id="adapter-err-subscribe-ungranted"></a>
## `ADAPTER-ERR-SUBSCRIBE-UNGRANTED`

- **Code/event:** `runtime.subscription.ungranted`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.ungranted severity=warn] A client subscription was refused because the handler exports upgrade and nothing granted the topic. Grant it with platform.subscribe(ws, topic), or check access in subscribeBatch if present or in subscribe. Only if every topic is public, set websocket.authorizeWireSubscribe to false.`
- **Cause:** The handler exports upgrade, authorizeWireSubscribe is not set or armed, and no hook of the application decides who may subscribe. A client then needs a server grant for each topic, and one asked for a topic without a grant. A plugin hook that only keeps its own records does not decide.
- **Consequence:** That subscription and every other one without a grant is refused with FORBIDDEN. The client gets no events for the topic unless the server joined it with ws.subscribe, which is not a grant.
- **Automatic recovery:** None. The line is printed once per process at the first such refusal; later refusals are only reported to the client.
- **Next action:** Grant the topic from the server with platform.subscribe(ws, topic), for example in the open hook; call it there before anything you await. A client that asks while that call waits for a subscribe hook gets its answer. Or check access in subscribeBatch if you export it, or in subscribe otherwise. When every topic is public, set websocket.authorizeWireSubscribe to false.
- **Runtime help:** `docs/errors.md#adapter-err-subscribe-ungranted`
- **Runtime sources:** [src/runtime/utils/open-subscribe-notice.js](../src/runtime/utils/open-subscribe-notice.js)

<a id="adapter-err-snapshot-unheld"></a>
## `ADAPTER-ERR-SNAPSHOT-UNHELD`

- **Code/event:** `runtime.subscription.snapshot-unheld`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.snapshot-unheld severity=warn] A client asked for the snapshot of a topic its connection does not hold, such as the people or the cursors of a room, and was refused. Its page stays empty. Read the topic on that page with on(topic), or grant it on the server with platform.subscribe(ws, topic).`
- **Cause:** A page that only watches, for example with presence(topic) or cursor(topic) alone, asks for a snapshot without subscribing to the topic. Such a request needs the topic itself on the connection when the application exports a subscription hook of its own, when it exports upgrade and websocket.authorizeWireSubscribe is not false, or when a prefix gate guards the topic. ws.subscribe(topic) does not count, and neither does ws.subscribe of the __cursor: or __presence: topic.
- **Consequence:** That connection gets no snapshot and no updates for the topic. Nothing is sent to the client and nothing else changes.
- **Automatic recovery:** None. The line is printed once per process, one second after such a refusal, if the connection still does not hold the topic, waits for no hook about it and was refused no subscription.
- **Next action:** Read the topic on the page with on(topic), or grant it with platform.subscribe(ws, topic). To watch without appearing in the list, call trackedSubscribe(ws, topic) from svelte-adapter-uws/subscriptions on the server. If every room is public and the subscribe hook only records, export it through markSideEffectHooks(hooks, names, { observerCheck: true }); behind an upgrade hook, also set websocket.authorizeWireSubscribe to false.
- **Runtime help:** `docs/errors.md#adapter-err-snapshot-unheld`
- **Runtime sources:** [src/runtime/utils/open-subscribe-notice.js](../src/runtime/utils/open-subscribe-notice.js)

<a id="adapter-err-subscribe-hook-loop"></a>
## `ADAPTER-ERR-SUBSCRIBE-HOOK-LOOP`

- **Code/event:** `runtime.subscription.hook-loop`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscription event=runtime.subscription.hook-loop severity=warn] A connection has 4096 subscribe checks waiting for their hook, or started 16384 without a pause, so further ones are refused with RATE_LIMITED until none waits. A subscribe or subscribeBatch hook that calls platform.subscribe or platform.checkSubscribe for the topic it is deciding runs itself again. Return the decision from the hook instead.`
- **Cause:** Both calls ask the application's hook, so a hook that makes one for its own topic, or for a topic whose rule asks back, starts another run of itself before it answers. A server that starts thousands of such calls on one connection against a slow hook reaches the same limit.
- **Consequence:** One request of a client runs the hook thousands of times. At the limit further calls for the connection return RATE_LIMITED until none waits, which refuses the topic if the hook passes that answer on. A hook that does not wait for the answer keeps the worker busy until then.
- **Automatic recovery:** The limit ends the loop and other connections keep their own count. The line is printed once per worker; the loop runs again with the next request for the topic.
- **Next action:** Decide in the hook itself: return false or a reason to refuse, and nothing to allow, which also subscribes the connection. Share a rule between topics as a plain function that the hook calls. Await every call the hook makes: one that is left running after a database query starts the hook again after each query, which is too slow to reach the limit and goes on. Calling platform.subscribe for another topic is fine as long as that topic's rule does not ask back.
- **Runtime help:** `docs/errors.md#adapter-err-subscribe-hook-loop`
- **Runtime sources:** [src/runtime/utils/subscribe-loop-notice.js](../src/runtime/utils/subscribe-loop-notice.js)

<a id="adapter-err-connection-unbounded"></a>
## `ADAPTER-ERR-CONNECTION-UNBOUNDED`

- **Code/event:** `runtime.connection.unbounded`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.connection event=runtime.connection.unbounded severity=warn] WebSocket connections have no per-worker limit. Set websocket.upgradeAdmission.maxConnections to bound open sockets and pending upgrades.`
- **Cause:** WebSockets are enabled and maxConnections is zero or absent.
- **Consequence:** The worker has no overall ceiling on pending upgrades and open sockets. Other configured limits still apply.
- **Automatic recovery:** The server continues to accept connections. The warning appears once at startup.
- **Next action:** Set websocket.upgradeAdmission.maxConnections to a positive integer that fits the file descriptor and memory budget of one worker. Clients that stop reading can queue up to maxConnections * maxBackpressure bytes.
- **Runtime help:** `docs/errors.md#adapter-err-connection-unbounded`
- **Runtime sources:** [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-delivery-authorization-denied"></a>
## `ADAPTER-ERR-DELIVERY-AUTHORIZATION-DENIED`

- **Code/event:** `delivery-authorization.denied`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.delivery-authorization event=delivery-authorization.denied severity=warn] The delivery policy refused a frame and its connection is closed; closeCode is 1013, or null when it was already closed.`
- **Cause:** The callback installed with platform.authorizeDelivery returned false for one logical message of an outgoing frame: a publish, send, replay, relayed frame or request the connection was about to receive. Usually the application revoked a session or a membership after the subscription was admitted, which is what the policy exists to catch.
- **Consequence:** That one connection was ended with 1013 and every frame still held for it was discarded, so nothing after the refused frame reached it. 1013 is a retry-class close: the bundled client reconnects after its base reconnect delay (about 3 s; each successful connection resets its backoff), and the authenticate, upgrade and subscribe hooks decide what the new connection may receive. The closeCode attribute is null when the connection was already closed when the decision landed (by the policy, the application or the client); nothing more was sent then. Other connections are unaffected.
- **Automatic recovery:** The client reconnects and is admitted again to what the admission hooks still allow. A fully revoked user is stopped by those hooks, for example a 4401 from authenticate.
- **Next action:** Nothing when the refusal follows a deliberate revocation. If this repeats for the same user about once per reconnect interval, the subscribe hook still admits a topic the delivery policy refuses: make the two agree, and unsubscribe a connection when its access changes so the policy only catches the race.
- **Runtime help:** `docs/errors.md#adapter-err-delivery-authorization-denied`
- **Runtime sources:** [src/runtime/utils/delivery-authorization.js](../src/runtime/utils/delivery-authorization.js)

<a id="adapter-err-delivery-authorization-failed"></a>
## `ADAPTER-ERR-DELIVERY-AUTHORIZATION-FAILED`

- **Code/event:** `delivery-authorization.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.delivery-authorization event=delivery-authorization.failed severity=error] The delivery policy could not decide a frame and its connection is closed; closeCode is 1011, or null when it was already closed.`
- **Cause:** The attribute reason names it. error: the platform.authorizeDelivery callback threw or its promise rejected (the error attribute carries it). invalid-result: it answered with something other than true or false. timeout: a pending decision outlived timeoutMs. unattributed: an outgoing frame could not be described for the policy (only the error class is reported, never the frame text). reset: the policy was removed while the connection still held frames.
- **Consequence:** That one connection was ended with 1011 and every frame still held for it was discarded, because a frame the adapter cannot decide is never delivered. The closeCode attribute is null when the connection was already closed when the decision landed. The bundled client reconnects after its base reconnect delay (about 3 s, reset by each successful connection), so a policy that keeps failing closes each new connection on its first frame, once per reconnect interval.
- **Automatic recovery:** The client reconnects. Delivery succeeds again once the policy answers in time.
- **Next action:** For error, fix the callback or the dependency it reads; resolve authorization from state the worker already holds where possible and keep remote lookups for misses. For invalid-result, return a boolean. For timeout, make the decision faster or raise timeoutMs within 2147483647. For unattributed, report it: every adapter frame can be described. For reset, install the policy once and let initialization finish.
- **Runtime help:** `docs/errors.md#adapter-err-delivery-authorization-failed`
- **Runtime sources:** [src/runtime/utils/delivery-authorization.js](../src/runtime/utils/delivery-authorization.js)

<a id="adapter-err-delivery-observer-failed"></a>
## `ADAPTER-ERR-DELIVERY-OBSERVER-FAILED`

- **Code/event:** `ws.delivery-observer.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.delivery-observer.failed severity=error] The platform.observeDelivery callback failed.`
- **Cause:** The attribute phase says where. decision: the observer threw, or returned something other than a boolean, a function or nothing, such as the promise of an async function. settlement: the function it had returned threw when it was told the outcome, or its promise rejected.
- **Consequence:** decision: the event did not go out to the subscribers on this worker. settlement: the event is not affected, but the accounting of the application can lack it. Reported at most once in ten seconds per phase; the attribute repeated counts the failures left out since the last report.
- **Automatic recovery:** The next event is asked about as usual.
- **Next action:** Read the error attribute and fix the callback. It has to answer synchronously from state the worker already holds.
- **Runtime help:** `docs/errors.md#adapter-err-delivery-observer-failed`
- **Runtime sources:** [src/runtime/utils/delivery-observer.js](../src/runtime/utils/delivery-observer.js)

<a id="adapter-err-attribution"></a>
## `ADAPTER-ERR-ATTRIBUTION`

- **Code/event:** `runtime.websocket-attribution.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket-attribution event=runtime.websocket-attribution.failed severity=error] The WebSocket attribution hook failed; the connection was refused at open.`
- **Cause:** The handler module's `attribution` export threw, returned a promise, returned a misshaped result, or returned an id outside the allowed form (a string of [a-zA-Z0-9_-], at most 64 characters). Diagnostics are throttled per failure kind to at most one emission per 60 seconds, with a suppressed count on the next window.
- **Consequence:** That connection is closed with code 1008 before the application open hook runs. Attribution is fail-closed: a connection that cannot be attributed is refused rather than admitted unattributed, because an unattributed admission would silently stand down every tenant-scoped limit that reads the attribution.
- **Automatic recovery:** None for that connection. The client may reconnect, which runs the resolver again against a fresh userData.
- **Next action:** Read the attached error and fix the `attribution` export: return { tenantId?, principalId?, entitlement? } synchronously - each present value a string of [a-zA-Z0-9_-] with 1-64 characters - or null/undefined for an unattributed connection. For a rejected resolver value, the diagnostic describes the field, its type, string length and failed rule without copying the value. Resolve identity itself in the upgrade hook; attribution only derives from the userData that hook produced.
- **Runtime help:** `docs/errors.md#adapter-err-attribution`
- **Runtime sources:** [src/runtime/utils/attribution.js](../src/runtime/utils/attribution.js), [src/runtime/handler.js](../src/runtime/handler.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-subscribe-batch-hook"></a>
## `ADAPTER-ERR-SUBSCRIBE-BATCH-HOOK`

- **Code/event:** `subscribe.batch-hook-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=subscribe.batch-hook-failed severity=error] The subscribeBatch hook threw; every topic in the batch was denied INTERNAL_ERROR.`
- **Cause:** The application subscribeBatch authorization hook threw.
- **Consequence:** Every topic in that batch is denied with INTERNAL_ERROR. Authorization is fail-closed, so a throwing hook denies rather than admits.
- **Automatic recovery:** None by default. With retryDenied: ['INTERNAL_ERROR'], the bundled client retries up to three times. Each retry runs the hook again.
- **Next action:** Check the hook and its dependencies for errors or timeouts. Because one throw denies every requested topic, a fault touching a single topic presents as a client that can subscribe to nothing. Register setOperationalEventSink from svelte-adapter-uws/observability to receive subscribe.batch-hook-failed with its stable errorId and bounded name, code and message projection (or log inside the hook when debugging full stack traces). The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-subscribe-batch-hook`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/utils/subscribe-hook-runner.js](../src/runtime/utils/subscribe-hook-runner.js)

<a id="adapter-err-subscribe-batch-result"></a>
## `ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT`

- **Code/event:** `subscribe.batch-result-read-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=subscribe.batch-result-read-failed severity=error] A subscribeBatch answer could not be read; every topic it decides was denied INTERNAL_ERROR.`
- **Cause:** The subscribeBatch hook returned something other than a plain object or nothing, such as an array, a Map, false or a string; it gave a topic a value other than false, a string, true, null or undefined, such as a number, an object or a promise that was not awaited; or reading its answer threw, typically in a getter or a proxy.
- **Consequence:** One unreadable value denies its own topic with INTERNAL_ERROR. In every other case all topics in that batch are denied with INTERNAL_ERROR, exactly as though the hook itself had thrown.
- **Automatic recovery:** None by default. With retryDenied: ['INTERNAL_ERROR'], the bundled client retries up to three times. Each retry runs the hook again.
- **Next action:** Return a plain object keyed by topic from the hook, and keep property reads on it free of side effects. Give a topic false or a reason string to refuse it, and true, null, undefined or no entry to allow it. Return nothing to allow the whole batch. For an answer of the wrong type the message names that type, at most once a minute for each hook. Register setOperationalEventSink from svelte-adapter-uws/observability to receive subscribe.batch-result-read-failed with its stable errorId and bounded name, code and message projection (or log inside the hook when debugging full stack traces). The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-subscribe-batch-result`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/utils/subscribe-hook-runner.js](../src/runtime/utils/subscribe-hook-runner.js)

<a id="adapter-err-subscribe-hook"></a>
## `ADAPTER-ERR-SUBSCRIBE-HOOK`

- **Code/event:** `subscribe.hook-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=subscribe.hook-failed severity=error] The subscribe hook threw or gave an unreadable answer; the subscribe was denied INTERNAL_ERROR.`
- **Cause:** The application subscribe authorization hook threw for a single topic, or it answered with something other than false, a string, true, null or undefined, such as a number, an object, a Response or an Error.
- **Consequence:** That subscribe is denied with INTERNAL_ERROR. Authorization is fail-closed, and the reason is deliberately distinct: returning false denies with FORBIDDEN, so a throw or an unreadable answer is reported as a fault rather than as a refusal.
- **Automatic recovery:** None by default. With retryDenied: ['INTERNAL_ERROR'], the bundled client retries up to three times. Each retry runs the hook again.
- **Next action:** Read the attached error and check the hook and its dependencies for errors or timeouts. INTERNAL_ERROR here means the authorization check failed. A permission decision returns FORBIDDEN or UNAUTHENTICATED. If the message names the type of an answer instead, return false or a reason string to refuse, and true, null or undefined to allow; it is printed at most once a minute for each hook. Register setOperationalEventSink from svelte-adapter-uws/observability to receive subscribe.hook-failed with its stable errorId and bounded name, code and message projection (or log inside the hook when debugging full stack traces). The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-subscribe-hook`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/utils/subscribe-hook-runner.js](../src/runtime/utils/subscribe-hook-runner.js)

<a id="adapter-err-unsubscribe-hook"></a>
## `ADAPTER-ERR-UNSUBSCRIBE-HOOK`

- **Code/event:** `unsubscribe.hook-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.subscribe event=unsubscribe.hook-failed severity=error] The unsubscribe hook threw or rejected; the connection and its remaining subscriptions are unaffected.`
- **Cause:** The application `unsubscribe` hook threw, or returned a promise that rejected. The hook is fire-and-forget: the adapter never awaits it, so a rejection has no other owner.
- **Consequence:** Nothing on the wire. The unsubscribe itself had already completed - the membership is gone and the client was told so before the hook ran - and the connection keeps every other subscription. Whatever per-topic cleanup the hook was doing did not finish. A configured sink receives the keyed topic reference, request id and bounded error. The default console prints the stable error id.
- **Automatic recovery:** None. The hook runs again on the next unsubscribe of that topic on any connection.
- **Next action:** Read the attached error in the configured sink and fix the hook. If the hook is async, keep the contract in mind: the adapter does not wait for it, so a cleanup that must finish before the socket is reused needs its own owner (a queue, a store, an awaited platform call inside the hook).
- **Runtime help:** `docs/errors.md#adapter-err-unsubscribe-hook`
- **Runtime sources:** [src/runtime/utils/unsubscribe-hook.js](../src/runtime/utils/unsubscribe-hook.js)

<a id="adapter-err-tls-reload-skipped"></a>
## `ADAPTER-ERR-TLS-RELOAD-SKIPPED`

- **Code/event:** `tls.reload-skipped`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.reload-skipped severity=warn] A certificate reload was skipped and the previous certificate was kept; the renewal on disk is not being served.`
- **Cause:** A certificate change was seen on disk but not applied, usually because the new material was unreadable or incomplete at the moment it was read.
- **Consequence:** The server keeps serving the previous certificate and enters a degraded TLS state. The renewal on disk is not in use, so the served certificate can expire while a valid one sits unread. READINESS PROBES STAY GREEN throughout, which is what makes this quiet.
- **Automatic recovery:** The next reload that succeeds applies the certificate and clears the degraded state.
- **Next action:** Confirm the served certificate matches the one on disk rather than assuming renewal succeeded, and read the TLS degraded state rather than the probe, which cannot see this. Treat the warning as expiry risk, not noise.
- **Runtime help:** `docs/errors.md#adapter-err-tls-reload-skipped`
- **Runtime sources:** [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-tls-swap"></a>
## `ADAPTER-ERR-TLS-SWAP`

- **Code/event:** `tls.swap-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.swap-failed severity=error] A certificate swap failed mid-apply; some SNI hosts may be unroutable until the retry succeeds.`
- **Cause:** Applying a new certificate set failed partway through the swap.
- **Consequence:** The swap is partial: a host already moved to the new certificate has a fresh, empty SNI router until the retry replays the routes, so its handshakes complete while its requests are force-closed; a host removed but not yet re-added falls back to the default context, so it serves the boot-time certificate and its handshakes complete wherever that certificate covers it. The TLS degraded state is set for the duration.
- **Automatic recovery:** A one-shot retry is armed from the failure itself, rather than from the next filesystem event, because the throw may have consumed the last event of a renewal burst and the next one could be months away. A persistent fault therefore retries at that cadence instead of spinning.
- **Next action:** Probe every SNI host with an HTTP request rather than only a handshake: both partial shapes complete handshakes while a host is either force-closing requests or still serving the boot certificate. Then read the attached error to pick the repair - certificate material explains only a throw inside the apply step, while a route-replay failure has nothing wrong with the material and resolves through the armed retry or a restart.
- **Runtime help:** `docs/errors.md#adapter-err-tls-swap`
- **Runtime sources:** [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-tls-watch"></a>
## `ADAPTER-ERR-TLS-WATCH`

- **Code/event:** `tls.watch-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.watch-failed severity=error] The certificate directory watch failed to start; a renewal is picked up by the check of the files every minute.`
- **Cause:** The filesystem watch on the certificate directory or its parent could not be established. Both directories must permit watching.
- **Consequence:** The status of the certificate and key files is still compared once a minute, so a renewal is served within about a minute instead of at once. The TLS degraded state is set and stays set, because no later reload can resurrect the watcher.
- **Automatic recovery:** None. The watch is not retried, but renewals are picked up all the same; the degraded state and its expiry sentinel survive them.
- **Next action:** Fix the path or permissions. A restart brings the watch back and is not needed for renewals. In a clustered deployment the primary reports its own watch failure separately as ADAPTER-ERR-TLS-PRIMARY-WATCH.
- **Runtime help:** `docs/errors.md#adapter-err-tls-watch`
- **Runtime sources:** [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-tls-watch-lost"></a>
## `ADAPTER-ERR-TLS-WATCH-LOST`

- **Code/event:** `tls.watch-lost`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.tls event=tls.watch-lost severity=error] The certificate directory watch stopped after running; a renewal is picked up by the check of the files every minute.`
- **Cause:** A watch that started successfully died later. The certificate or parent watch emitted an error event, a target notification found the certificate directory removed or replaced by checking its identity, or a parent notification detected removal, replacement or movement. A retained directory descriptor prevents inode reuse from hiding identity changes where supported; the parent watch detects removal while that descriptor remains open. This happens while the process is serving rather than at boot.
- **Consequence:** The status of the certificate and key files is still compared once a minute, so a renewal is served within about a minute instead of at once. A directory replaced by a new one at the same path is read once more right away. The TLS degraded state is set and stays set.
- **Automatic recovery:** None. The watch is not re-armed, but renewals are picked up all the same.
- **Next action:** Find what happened to the certificate directory - a redeployed secret volume that replaced the directory rather than the files in it, or a directory removed and rebuilt. A restart brings the watch back and is not needed for renewals.
- **Runtime help:** `docs/errors.md#adapter-err-tls-watch-lost`
- **Runtime sources:** [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-cluster-config-workers"></a>
## `ADAPTER-ERR-CLUSTER-CONFIG-WORKERS`

- **Code/event:** `cluster.config.invalid-workers`
- **Message prefix:** `[svelte-adapter-uws] Invalid CLUSTER_WORKERS value: '`
- **Cause:** CLUSTER_WORKERS is set to something other than a positive integer or 'auto'.
- **Consequence:** The cluster primary exits with status 1 before spawning any worker; the service never comes up.
- **Automatic recovery:** None. Startup configuration is validated once, at boot.
- **Next action:** Set CLUSTER_WORKERS to a positive integer or 'auto' (or unset it) and restart.
- **Runtime help:** `docs/errors.md#adapter-err-cluster-config-workers`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-cluster-config-compute"></a>
## `ADAPTER-ERR-CLUSTER-CONFIG-COMPUTE`

- **Code/event:** `cluster.config.invalid-compute-count`
- **Message prefix:** `[svelte-adapter-uws] websocket.workers.compute (`
- **Cause:** websocket.workers.compute is greater than or equal to the total worker count, which would leave no I/O worker to listen.
- **Consequence:** The cluster primary exits with status 1 before spawning any worker; the service never comes up.
- **Automatic recovery:** None. Startup configuration is validated once, at boot.
- **Next action:** Lower websocket.workers.compute or raise CLUSTER_WORKERS so at least one I/O worker remains.
- **Runtime help:** `docs/errors.md#adapter-err-cluster-config-compute`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-cluster-config-mode"></a>
## `ADAPTER-ERR-CLUSTER-CONFIG-MODE`

- **Code/event:** `cluster.config.invalid-mode`
- **Message prefix:** `[svelte-adapter-uws] Invalid CLUSTER_MODE: '`
- **Cause:** CLUSTER_MODE is set to an unknown value.
- **Consequence:** The cluster primary exits with status 1 before spawning any worker; the service never comes up.
- **Automatic recovery:** None. Startup configuration is validated once, at boot.
- **Next action:** Use 'reuseport' (Linux only) or 'acceptor', or unset CLUSTER_MODE for the platform default.
- **Runtime help:** `docs/errors.md#adapter-err-cluster-config-mode`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-cluster-config-port"></a>
## `ADAPTER-ERR-CLUSTER-CONFIG-PORT`

- **Code/event:** `cluster.config.ephemeral-port`
- **Message prefix:** `[svelte-adapter-uws] PORT=0 cannot be combined with CLUSTER_MODE=reuseport (each worker would bind its own kernel-assigned port, so the workers do not share one: `
- **Cause:** PORT=0 asks the kernel for an ephemeral port, and reuseport clustering has every I/O worker call listen() for itself. Each worker is then assigned a DIFFERENT port, so the one thing reuseport exists to provide - many workers behind a single shared port - does not happen.
- **Consequence:** The fleet boots green and serves on ports nobody knows. Nothing routes to it: a load balancer, a health check and the startup log all name the configured port, which is 0, while each worker answers somewhere else. Acceptor mode is unaffected, because there the primary binds once and hands descriptors to the workers.
- **Automatic recovery:** None. The primary exits with status 1 before spawning any worker, the way every other capacity misconfiguration in this block does.
- **Next action:** Set PORT to a real port when clustering with reuseport. If an ephemeral port is what you want - a test harness, a sandbox - either drop CLUSTER_WORKERS to run single-process, or use CLUSTER_MODE=acceptor, where one bind in the primary makes an ephemeral port meaningful again.
- **Operator shortlink:** `https://svti.me/cluster-mode`
- **Runtime help:** `docs/errors.md#adapter-err-cluster-config-port`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-cluster-config-reuseport"></a>
## `ADAPTER-ERR-CLUSTER-CONFIG-REUSEPORT`

- **Code/event:** `cluster.config.reuseport-unsupported`
- **Message prefix:** `[svelte-adapter-uws] CLUSTER_MODE=reuseport requires Linux (SO_REUSEPORT is not reliable on `
- **Cause:** CLUSTER_MODE=reuseport was requested on a platform other than Linux, where the kernel does not distribute accepts reliably across listeners.
- **Consequence:** The cluster primary exits with status 1 before spawning any worker; the service never comes up.
- **Automatic recovery:** None. Startup configuration is validated once, at boot.
- **Next action:** Remove CLUSTER_MODE to use the default acceptor mode on this platform, or deploy on Linux to keep reuseport.
- **Operator shortlink:** `https://svti.me/cluster-mode`
- **Runtime help:** `docs/errors.md#adapter-err-cluster-config-reuseport`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-tls-incomplete"></a>
## `ADAPTER-ERR-TLS-INCOMPLETE`

- **Code/event:** `tls.config.incomplete`
- **Message prefix:** `Incomplete TLS config: both `
- **Cause:** Only one of SSL_CERT and SSL_KEY is set.
- **Consequence:** The server exits before opening its listener.
- **Automatic recovery:** None. Startup stops until the configuration changes.
- **Next action:** Set both variables to the paths of a matching certificate and private key, or unset both when a proxy handles TLS.
- **Operator shortlink:** `https://svti.me/adapter-deploy`
- **Runtime help:** `docs/errors.md#adapter-err-tls-incomplete`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js)

<a id="adapter-err-origin-host-pin"></a>
## `ADAPTER-ERR-ORIGIN-HOST-PIN`

- **Code/event:** `origin.host-pin.missing`
- **Message prefix:** `WebSocket upgrade is configured with allowedOrigins: 'same-origin' but no host pin is in place: `
- **Cause:** The WebSocket endpoint uses the same-origin policy without a configured public host, native TLS, or an upgrade hook.
- **Consequence:** The server exits before opening its listener.
- **Automatic recovery:** None. Startup stops until the configuration changes.
- **Next action:** Set ORIGIN to the public origin of the application, including its scheme and any non-default port (behind a TLS proxy, also set ADDRESS_HEADER and TRUSTED_PROXIES), or supply SSL_CERT and SSL_KEY for native TLS. Use HOST_HEADER and PROTOCOL_HEADER only when one app serves several host names behind a proxy that refuses every other host name (see docs/proxies.md). Restart the server.
- **Operator shortlink:** `https://svti.me/adapter-trouble`
- **Runtime help:** `docs/errors.md#adapter-err-origin-host-pin`
- **Runtime sources:** [src/runtime/utils/origin.js](../src/runtime/utils/origin.js)

<a id="adapter-err-platform-argument"></a>
## `ADAPTER-ERR-PLATFORM-ARGUMENT`

- **Code/event:** `platform.argument.invalid`
- **Message prefix:** `[svelte-adapter-uws] Invalid platform argument. `
- **Cause:** A send or batch call received an unsupported argument.
- **Consequence:** A missing socket drops the message. An empty recipient set returns zero. Array-like input publishes its indexed entries.
- **Automatic recovery:** Each method warns once. Later calls with valid arguments work normally.
- **Next action:** Check the socket lookup, pass a synchronous filter to sendTo and supply an array of messages to batch.
- **Operator shortlink:** `https://svti.me/adapter-platform`
- **Runtime help:** `docs/errors.md#adapter-err-platform-argument`
- **Runtime sources:** [src/runtime/utils/publish-options.js](../src/runtime/utils/publish-options.js)

<a id="adapter-err-tls-files"></a>
## `ADAPTER-ERR-TLS-FILES`

- **Code/event:** `tls.config.invalid-files`
- **Message prefix:** `[svelte-adapter-uws] Invalid TLS files: `
- **Cause:** A configured certificate or key file could not be read, could not be parsed as PEM, or the private key does not match the certificate.
- **Consequence:** The server exits with status 1 before opening its TLS listener.
- **Automatic recovery:** None. The file watcher starts only after successful startup.
- **Next action:** Check the reported path and read permissions. Set SSL_CERT and SSL_KEY to a matching PEM certificate and unencrypted private key, then restart.
- **Runtime help:** `docs/errors.md#adapter-err-tls-files`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-tls-cipher-policy"></a>
## `ADAPTER-ERR-TLS-CIPHER-POLICY`

- **Code/event:** `tls.config.invalid-cipher-policy`
- **Message prefix:** `[svelte-adapter-uws] Invalid TLS cipher policy: `
- **Cause:** SSL_CIPHER_POLICY is set to a value other than aead or compatibility, including an empty value, at boot or by the primary init hook. It is read whether or not TLS is configured.
- **Consequence:** The process exits with status 1 and the service never comes up: a cluster primary before any worker spawns (a value set at boot before the primary init hook runs), a single-process server before it loads the application.
- **Automatic recovery:** None. Startup configuration is validated once, at boot.
- **Next action:** Unset SSL_CIPHER_POLICY for the default aead policy, or set it to compatibility to keep the native cipher defaults for older TLS 1.2 clients; a primary init hook that writes it must write one of the two.
- **Runtime help:** `docs/errors.md#adapter-err-tls-cipher-policy`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-tls-primary-boot-read"></a>
## `ADAPTER-ERR-TLS-PRIMARY-BOOT-READ`

- **Code/event:** `tls.primary.boot-read-failed`
- **Message prefix:** `[tls] boot certificate unreadable on the primary (hot-reload broadcast stays armed)`
- **Cause:** The cluster primary could not read or parse the boot certificate while arming the hot-reload watch.
- **Consequence:** Primary-side expiry observability starts blind: no baseline identity or expiry is recorded, so a later reload failure is reported without the number that says how urgent it is. Workers gate on their own certificate reads and keep serving; the reload broadcast stays armed.
- **Automatic recovery:** The next reload that reads cleanly records identity and expiry.
- **Next action:** Verify the certificate path and PEM contents on the primary host.
- **Runtime help:** `docs/errors.md#adapter-err-tls-primary-boot-read`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-tls-primary-reload-read"></a>
## `ADAPTER-ERR-TLS-PRIMARY-RELOAD-READ`

- **Code/event:** `tls.primary.reload-read-failed`
- **Message prefix:** `[tls] renewed certificate unreadable on the primary (workers gate on their own reads)`
- **Cause:** A certificate change was seen on disk but the renewed material was unreadable or incomplete when the primary read it.
- **Consequence:** The reload broadcast still goes out and every worker gates on its OWN read, so a primary-local failure (a read racing the renewal writer at the primary debounce instant) can leave the workers correctly swapped while only the primary is blind. What certainly failed is the primary side: no renewed identity or expiry is recorded, the primary enters the degraded TLS state with its expiry sentinel armed, and READINESS PROBES STAY GREEN. When the renewal itself is broken, every worker read fails the same way and the fleet keeps the previous certificate.
- **Automatic recovery:** Every certificate change broadcasts again; the next change the primary reads cleanly records identity and expiry and clears the degraded state.
- **Next action:** Check whether the workers actually swapped (compare the served certificate against the renewal on disk) before assuming the fleet is stale, then fix the certificate material or the primary-host read.
- **Runtime help:** `docs/errors.md#adapter-err-tls-primary-reload-read`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-tls-primary-watch"></a>
## `ADAPTER-ERR-TLS-PRIMARY-WATCH`

- **Code/event:** `tls.primary.watch-failed`
- **Message prefix:** `[tls] primary cert watch failed to start, renewals are picked up by the check of the files every minute`
- **Cause:** The filesystem watch on the certificate directory or its parent could not start on the cluster primary, commonly a not-yet-mounted secret volume, a mistyped path or permissions that deny watching either directory.
- **Consequence:** The primary still compares the status of the certificate and key files once a minute and tells every worker about a change, so a renewal is served within about a minute instead of at once. The primary enters the degraded TLS state for the process lifetime; readiness probes stay green throughout.
- **Automatic recovery:** None. The watch is not retried, but renewals are picked up all the same.
- **Next action:** Fix the path or permissions. A restart brings the watch back and is not needed for renewals.
- **Runtime help:** `docs/errors.md#adapter-err-tls-primary-watch`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-tls-primary-watch-lost"></a>
## `ADAPTER-ERR-TLS-PRIMARY-WATCH-LOST`

- **Code/event:** `tls.primary.watch-lost`
- **Message prefix:** `[tls] primary cert watch stopped after running, renewals are picked up by the check of the files every minute`
- **Cause:** On the cluster primary, the certificate or parent watch emitted an error event, a target notification found the certificate directory removed or replaced by checking its identity, or a parent notification detected removal, replacement or movement. The primary retains a directory descriptor where supported to prevent inode reuse from hiding identity changes, and watches the parent to detect removal while that descriptor remains open. A redeployed secret volume that replaces the directory rather than the files in it lands as the replaced case.
- **Consequence:** The primary still compares the status of the certificate and key files once a minute and tells every worker about a change, so a renewal is served within about a minute instead of at once. A directory replaced by a new one at the same path is read once more right away, and that reload is broadcast. The primary enters the degraded TLS state and stays there; readiness probes stay green throughout.
- **Automatic recovery:** None. The watch is not re-armed, but renewals are picked up all the same.
- **Next action:** Find what happened to the certificate directory. A restart brings the watch back and is not needed for renewals. A watch that never started at all is reported separately as ADAPTER-ERR-TLS-PRIMARY-WATCH.
- **Runtime help:** `docs/errors.md#adapter-err-tls-primary-watch-lost`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-shutdown-listener-rejected"></a>
## `ADAPTER-ERR-SHUTDOWN-LISTENER-REJECTED`

- **Code/event:** `shutdown.listener-rejected`
- **Message prefix:** `[svelte-adapter-uws] a sveltekit:shutdown listener rejected`
- **Cause:** An async sveltekit:shutdown listener's promise rejected during shutdown.
- **Consequence:** That listener's cleanup did not complete. The rejection is contained: remaining listeners still run, shutdown proceeds, and the exit is not held.
- **Automatic recovery:** Not applicable; shutdown proceeds without the failed cleanup.
- **Next action:** Fix the listener, and check whatever it was tearing down (pools, final writes) for leaked state, because that teardown did not happen.
- **Runtime help:** `docs/errors.md#adapter-err-shutdown-listener-rejected`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-shutdown-listener-threw"></a>
## `ADAPTER-ERR-SHUTDOWN-LISTENER-THREW`

- **Code/event:** `shutdown.listener-threw`
- **Message prefix:** `[svelte-adapter-uws] a sveltekit:shutdown listener threw`
- **Cause:** A sveltekit:shutdown listener threw synchronously during shutdown.
- **Consequence:** That listener's cleanup did not complete. The throw is contained: remaining listeners still run, shutdown proceeds, and the exit is not held.
- **Automatic recovery:** Not applicable; shutdown proceeds without the failed cleanup.
- **Next action:** Fix the listener, and check whatever it was tearing down (pools, final writes) for leaked state, because that teardown did not happen.
- **Runtime help:** `docs/errors.md#adapter-err-shutdown-listener-threw`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-shutdown-requests-dropped"></a>
## `ADAPTER-ERR-SHUTDOWN-REQUESTS-DROPPED`

- **Code/event:** `shutdown.requests-dropped`
- **Message prefix:** `[svelte-adapter-uws] in-flight requests did not finish within the shutdown budget (`
- **Cause:** In-flight HTTP requests were still open when the configured shutdown budget expired.
- **Consequence:** The remaining open requests are dropped as the sockets close; their clients see resets. The drop is bounded and deliberate: the budget exists so a wedged request cannot hold the process open.
- **Automatic recovery:** Not applicable; shutdown proceeds by design.
- **Next action:** Raise SHUTDOWN_TIMEOUT if legitimate requests need longer to drain, or find the handler that never finished. SHUTDOWN_TIMEOUT=0 removes the budget entirely and waits forever.
- **Runtime help:** `docs/errors.md#adapter-err-shutdown-requests-dropped`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-shutdown-listeners-unsettled"></a>
## `ADAPTER-ERR-SHUTDOWN-LISTENERS-UNSETTLED`

- **Code/event:** `shutdown.listeners-unsettled`
- **Message prefix:** `[svelte-adapter-uws] sveltekit:shutdown listeners did not settle within the shutdown budget (`
- **Cause:** One or more sveltekit:shutdown listeners were still pending when the shutdown budget expired.
- **Consequence:** The process exits with that cleanup unfinished: final writes and teardowns those listeners were performing did not complete.
- **Automatic recovery:** Not applicable; the budget exists so a wedged listener cannot hold the exit.
- **Next action:** Make the listener finish within the budget or raise SHUTDOWN_TIMEOUT; SHUTDOWN_TIMEOUT=0 removes the budget entirely and waits forever.
- **Runtime help:** `docs/errors.md#adapter-err-shutdown-listeners-unsettled`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-shutdown-failed"></a>
## `ADAPTER-ERR-SHUTDOWN-FAILED`

- **Code/event:** `shutdown.failed`
- **Message prefix:** `[svelte-adapter-uws] graceful shutdown failed`
- **Cause:** The graceful shutdown sequence itself threw. Every application-supplied input is contained behind its own entry (a throwing ws shutdown hook, a rejecting or wedged sveltekit:shutdown listener, an overrunning drain), so this line means the sequence's own machinery raised - an adapter defect, or an application-side patch of a global the sequence reads, such as an instrumentation layer's rewrap of process or EventEmitter internals throwing when the listener list is read.
- **Consequence:** The orderly steps after the throw were skipped, so the shutdown was not clean; the process still exits rather than hanging.
- **Automatic recovery:** Not applicable.
- **Next action:** Read the attached error. A stack through application instrumentation points at a broken global patch; anything else is adapter-owned and worth reporting with the attached error.
- **Runtime help:** `docs/errors.md#adapter-err-shutdown-failed`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-worker-restart-limit"></a>
## `ADAPTER-ERR-WORKER-RESTART-LIMIT`

- **Code/event:** `cluster.worker.restart-limit`
- **Message prefix:** `[svelte-adapter-uws] Worker restart limit reached for `
- **Cause:** A worker slot crashed and was respawned repeatedly without ever reaching stable uptime, exhausting its restart budget.
- **Consequence:** The primary exits - hard-killing if other workers are still alive, so the teardown is clean - and the whole service goes down until an orchestrator respawns the process.
- **Automatic recovery:** None inside the process. An orchestrator respawn, where one is configured, is the recovery path.
- **Next action:** Read the failing worker crash output above this line: the restart limit is the symptom and the repeated worker crash is the fault. A loop this fast is usually a boot-time error, not load.
- **Operator shortlink:** `https://svti.me/worker-restart-limit`
- **Runtime help:** `docs/errors.md#adapter-err-worker-restart-limit`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-tls-degraded-expiry"></a>
## `ADAPTER-ERR-TLS-DEGRADED-EXPIRY`

- **Code/event:** `tls.degraded-expiry-alert`
- **Message prefix:** `[svelte-adapter-uws] [tls] certificate hot-reload is DEGRADED (`
- **Cause:** TLS hot-reload is in the degraded state and the recorded certificate expiry is inside the alert window.
- **Consequence:** On a worker the figure is the certificate that worker actually serves, so the countdown is real: the renewal on disk is not being applied and handshakes fail at the printed expiry while readiness probes stay green. On the CLUSTER PRIMARY the figure is the last certificate the primary read cleanly, not necessarily what the workers serve - after a primary-local reload-read failure this alarm can count down against a certificate the fleet already replaced.
- **Automatic recovery:** The alert re-checks hourly while degraded. A reload that succeeds clears the degraded state and silences it.
- **Next action:** From a worker, treat this as an outage countdown: fix the certificate files now. A valid pair is picked up within about a minute, without a restart. From the primary, verify the served certificate first (see ADAPTER-ERR-TLS-PRIMARY-RELOAD-READ) before treating the countdown as real.
- **Runtime help:** `docs/errors.md#adapter-err-tls-degraded-expiry`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js), [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-sendto-async-filter"></a>
## `ADAPTER-ERR-SENDTO-ASYNC-FILTER`

- **Code/event:** `ws.sendto.async-filter-refused`
- **Message prefix:** `[ws] platform.sendTo filter returned a Promise; treating as fail-closed.`
- **Cause:** A platform.sendTo filter returned a Promise. The filter must be synchronous, because sendTo iterates every active connection in one pass.
- **Consequence:** Every connection whose filter returns a Promise is skipped - fail-closed - on this and every later sendTo call, so the targeted delivery silently reaches nobody the filter cannot answer synchronously. The warning prints once per worker.
- **Automatic recovery:** None. The filter stays fail-closed until the code is fixed.
- **Next action:** Resolve the fields the filter needs into userData in your upgrade hook so the filter can read them synchronously.
- **Operator shortlink:** `https://svti.me/sendto-async`
- **Runtime help:** `docs/errors.md#adapter-err-sendto-async-filter`
- **Runtime sources:** [src/runtime/handler/platform.js](../src/runtime/handler/platform.js)

<a id="adapter-err-ws-init-hook-threw"></a>
## `ADAPTER-ERR-WS-INIT-HOOK-THREW`

- **Code/event:** `ws.init-hook.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.init-hook.threw severity=error] The WebSocket init hook threw or rejected while the server was stopping.`
- **Cause:** The `init` export of the WebSocket handler was still running when the server was asked to stop, and failed after that. The error attribute carries its name, code and message.
- **Consequence:** The server stops with exit code 0, because it was asked to. What `init` was doing, such as a migration, did not finish. The `shutdown` and `dispose` hooks do not run. A failure without a stop signal ends the start instead and is not reported here.
- **Automatic recovery:** None. The next start runs `init` again.
- **Next action:** An error your code throws on purpose to end its wait needs nothing. For any other, fix it before the next start, which would fail the same way without a stop signal. The console and a configured sink both receive the message, which can hold application data; redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-ws-init-hook-threw`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/handler/lifecycle.js](../src/runtime/handler/lifecycle.js)

<a id="adapter-err-ws-shutdown-hook-threw"></a>
## `ADAPTER-ERR-WS-SHUTDOWN-HOOK-THREW`

- **Code/event:** `ws.shutdown-hook.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.shutdown-hook.threw severity=error] The WebSocket shutdown hook threw or rejected; teardown continues.`
- **Cause:** The `shutdown` or `dispose` export of the WebSocket handler threw synchronously or rejected while the server was closing.
- **Consequence:** Whatever that hook was flushing did not finish - final writes, external deregistration, or draining a queue. The throw is contained and the teardown carries on regardless, so the failure is reported through the operational sink. The same event is emitted for the same hook on all three surfaces: under the production runtime and createTestServer the listen socket closes after the hook, and on the dev server the hook runs from the server's own close event, so the socket is already gone by then.
- **Automatic recovery:** None. Shutdown is best-effort and proceeds without the hook.
- **Next action:** Fix the hook, then check whatever it was flushing for state left behind. Under the production runtime and createTestServer the hook is handed a `signal` it can watch to give up cleanly instead of throwing - but only when a shutdown budget is configured, and it is null without one. The dev server passes no such field at all, so a hook that reads it must tolerate undefined. Register setOperationalEventSink from svelte-adapter-uws/observability to receive this event with its stable errorId and bounded name, code and message projection. Stack and arbitrary error properties are omitted. The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-ws-shutdown-hook-threw`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/utils/closing-hook.js](../src/runtime/utils/closing-hook.js), [src/vite.js](../src/vite.js)

<a id="adapter-err-ws-shutdown-hook-unsettled"></a>
## `ADAPTER-ERR-WS-SHUTDOWN-HOOK-UNSETTLED`

- **Code/event:** `ws.shutdown-hook.unsettled`
- **Message prefix:** `[ws] the WebSocket shutdown hook has not settled after `
- **Cause:** The `shutdown` or `dispose` export of the WebSocket handler, or a `close` hook that `dispose` waits for, was still running when the shutdown budget or the 30-second development lifecycle deadline expired.
- **Consequence:** The close path stops waiting and the listen socket closes anyway. The hook keeps running - user code cannot be interrupted - but nothing awaits it any more, so whether it finishes is now a race against whatever ends the process next. It may well complete: under `createTestServer` the process often continues afterwards and the flush lands. What is gone is the guarantee, so a hook that prints this is one deploy timing away from losing whatever it was flushing. createTestServer prints the same line for the same hook. The development server continues the handler replacement. If the retiring instance still owns the current platform, its deadline resets that platform.
- **Automatic recovery:** None by design: the budget exists so a wedged hook cannot hold the process open.
- **Next action:** Make the hook finish inside its budget. Production and createTestServer can raise SHUTDOWN_TIMEOUT and pass the hook a `signal` that aborts at expiry. In development, restart the process after a platform reset if initialization relies on external state.
- **Runtime help:** `docs/errors.md#adapter-err-ws-shutdown-hook-unsettled`
- **Runtime sources:** [src/runtime/utils/closing-hook.js](../src/runtime/utils/closing-hook.js), [src/vite.js](../src/vite.js)

<a id="adapter-err-message-hook"></a>
## `ADAPTER-ERR-MESSAGE-HOOK`

- **Code/event:** `ws.message-hook.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.message-hook.threw severity=error] The message hook threw or rejected; the connection is closing with code 1011.`
- **Cause:** The application or plugin `message` hook threw or rejected while handling a client frame.
- **Consequence:** That client's connection is closed with code 1011 and the reason `Message handler error`; the cause stays server-side and is not sent to the client. Other connections are unaffected. A client that reconnects and replays the same frame is closed again.
- **Automatic recovery:** None for the frame. The client sees a close, and reconnection is the client library's own resume path.
- **Next action:** Fix the message hook. Register setOperationalEventSink from svelte-adapter-uws/observability to receive ws.message-hook.threw with its stable errorId and bounded name, code and message projection. Stack and arbitrary error properties are omitted. The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-message-hook`
- **Runtime sources:** [src/runtime/utils/hook-boundary.js](../src/runtime/utils/hook-boundary.js)

<a id="adapter-err-message-work"></a>
## `ADAPTER-ERR-MESSAGE-WORK`

- **Code/event:** `ws.message-work.failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.message-work.failed severity=error] Handling a client frame failed inside the adapter; the connection was closed.`
- **Cause:** Adapter-owned message handling threw or rejected while processing a control frame, a JSON or binary game relay, or binary ingress. Control work includes replies, subscriptions, resume, leases, and ingress binding. Frames the adapter can refuse with a typed answer are refused during validation.
- **Consequence:** That client's connection is closed with code 1011 and the reason `Message handling error`; the cause stays server-side and is not sent to the client. Other connections and the worker are unaffected.
- **Automatic recovery:** None for the frame. The client sees a close, and reconnection is the client library's own resume path.
- **Next action:** Register setOperationalEventSink from svelte-adapter-uws/observability to handle ws.message-work.failed. Use the stable errorId and connection requestId to correlate the event with application logs and inspect the bounded error projection. Review the event for application values before sharing it.
- **Runtime help:** `docs/errors.md#adapter-err-message-work`
- **Runtime sources:** [src/runtime/utils/message-admission.js](../src/runtime/utils/message-admission.js)

<a id="adapter-err-open-hook"></a>
## `ADAPTER-ERR-OPEN-HOOK`

- **Code/event:** `ws.open-hook.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.open-hook.threw severity=error] The open hook threw or rejected; the connection is closing with code 1011.`
- **Cause:** The application `open` hook threw, or the promise it returned rejected.
- **Consequence:** That connection is closed with code 1011 and the reason `Open handler error`, and the `close` hook runs for it as for any other close. The cause stays server-side and is not sent to the client. Other connections are unaffected.
- **Automatic recovery:** None for the connection. The client sees a close, and reconnecting runs `open` again.
- **Next action:** Fix the open hook. Register setOperationalEventSink from svelte-adapter-uws/observability to receive ws.open-hook.threw with its stable errorId and bounded name, code and message projection. Stack and arbitrary error properties are omitted. The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-open-hook`
- **Runtime sources:** [src/runtime/utils/hook-boundary.js](../src/runtime/utils/hook-boundary.js)

<a id="adapter-err-drain-hook"></a>
## `ADAPTER-ERR-DRAIN-HOOK`

- **Code/event:** `ws.drain-hook.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.drain-hook.threw severity=error] The drain hook threw or rejected; the connection is closing with code 1011.`
- **Cause:** The application `drain` hook threw, or the promise it returned rejected, when uWS reported the connection's send buffer draining.
- **Consequence:** That connection is closed with code 1011 and the reason `Drain handler error`. The cause stays server-side and is not sent to the client. Other connections are unaffected.
- **Automatic recovery:** None for the connection. The client sees a close and reconnects.
- **Next action:** Fix the drain hook. Register setOperationalEventSink from svelte-adapter-uws/observability to receive ws.drain-hook.threw with its stable errorId and bounded name, code and message projection. Stack and arbitrary error properties are omitted. The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-drain-hook`
- **Runtime sources:** [src/runtime/utils/hook-boundary.js](../src/runtime/utils/hook-boundary.js)

<a id="adapter-err-close-hook"></a>
## `ADAPTER-ERR-CLOSE-HOOK`

- **Code/event:** `ws.close-hook.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.close-hook.threw severity=error] The close hook threw or rejected; connection cleanup continues.`
- **Cause:** The application `close` hook threw, or the promise it returned rejected.
- **Consequence:** The failure is reported. The connection was already closed, and the runtime's own teardown for it (subscriptions, counters, the live connection set) still runs.
- **Automatic recovery:** Not needed; nothing is left half-closed.
- **Next action:** Fix the close hook. Register setOperationalEventSink from svelte-adapter-uws/observability to receive ws.close-hook.threw with its stable errorId and bounded name, code and message projection. Stack and arbitrary error properties are omitted. The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-close-hook`
- **Runtime sources:** [src/runtime/utils/hook-boundary.js](../src/runtime/utils/hook-boundary.js)

<a id="adapter-err-coalesced-unserializable"></a>
## `ADAPTER-ERR-COALESCED-UNSERIALIZABLE`

- **Code/event:** `ws.send-coalesced.unserializable`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.send-coalesced.unserializable severity=error] A queued sendCoalesced value could not be sent and was dropped.`
- **Cause:** A value passed to `platform.sendCoalesced` while the connection was backpressured could not be serialized when the queue drained: a BigInt, a cycle, a `toJSON` that throws, or a value such as a function that JSON has no form for. The same event, with a RangeError, reports a value whose `toJSON` queued its own key again on every serialization: after eight consecutive replacements the key is dropped instead of being serialized forever.
- **Consequence:** That one entry is dropped and the rest of the queue for the connection still goes out. The connection stays open. A value that fails while it is flushed at once throws from the `sendCoalesced` call instead and never emits this event.
- **Automatic recovery:** None for the entry; the next value set under the same key is sent normally.
- **Next action:** Send only JSON-serializable data, or convert it (for example a BigInt to a string) before calling sendCoalesced. Register setOperationalEventSink from svelte-adapter-uws/observability to handle ws.send-coalesced.unserializable. Attributes contain the stable errorId, connection requestId, process-local key/topic/event references and a bounded error projection. No queued payload object is retained; identifier fields use private references, while bounded error text remains application-provided and may contain identifiers. Without a custom sink the record goes to console.
- **Runtime help:** `docs/errors.md#adapter-err-coalesced-unserializable`
- **Runtime sources:** [src/runtime/handler/subscribe-hooks.js](../src/runtime/handler/subscribe-hooks.js), [src/testing.js](../src/testing.js), [src/vite.js](../src/vite.js)

<a id="adapter-err-recover-hook"></a>
## `ADAPTER-ERR-RECOVER-HOOK`

- **Code/event:** `ws.recover-hook.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.resume event=ws.recover-hook.threw severity=error] The recover-on-subscribe hook threw; live subscription continues without replay.`
- **Cause:** The `resume` hook threw on the RECOVER-ON-SUBSCRIBE path - a client subscribing to a topic the server was asked to backfill - so the backlog that subscription should have replayed could not be produced. The same hook failing on a client resume frame is ADAPTER-ERR-RESUME-HOOK instead.
- **Consequence:** The subscription itself still completes and live frames follow. Before each `subscribed`, the client gets `truncated` on `__replay:{topic}` for every topic it asked to recover, also for a topic the hook had finished, because the server cannot tell.
- **Automatic recovery:** The bundled client drops its offset for these topics. Code that handles `truncated` loads the topic again; the missed range is not retried.
- **Next action:** Fix the hook and check its store. A hook that throws for one topic truncates every topic of the request, so catch errors per topic and send `truncated` for the one that failed. A hook that throws for a topic it does not own should return an empty result for it instead. Register setOperationalEventSink from svelte-adapter-uws/observability to handle ws.recover-hook.threw. Attributes contain the stable errorId and a bounded error projection with name, code and message only; stack and arbitrary thrown-object properties are omitted. Error text remains application-provided and may contain private data, so redact it in the sink as required. The default console prints the stable error id.
- **Runtime help:** `docs/errors.md#adapter-err-recover-hook`
- **Runtime sources:** [src/runtime/utils/recover-hook-diagnostic.js](../src/runtime/utils/recover-hook-diagnostic.js), [src/runtime/handler.js](../src/runtime/handler.js), [src/vite.js](../src/vite.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-metrics-module-shape"></a>
## `ADAPTER-ERR-METRICS-MODULE-SHAPE`

- **Code/event:** `ws.metrics.module-shape`
- **Message prefix:** ``[ws] the metrics module must export a registry object as `default`, `metrics` or `registry`; got ``
- **Cause:** The export the build SELECTED from the module named by `websocket.metrics` cannot carry instrument factories. This is a statement about that one value, not about the module: the build takes the first of `default`, `metrics` and `registry` that is not nullish and forwards it without validating its shape, so a module carrying a perfectly good `metrics` registry prints this line whenever a primitive `default` sits in front of it.
- **Consequence:** In the built runtime, metrics are disabled for the whole worker: no instrument is ever created, so the adapter series are ABSENT from the scrape rather than present at zero. Dashboards read as no data and alerts that fire on a threshold never fire at all. On the dev plugin the shape is the same and the loss is smaller, because dev registers no adapter instruments in any case: `platform.metrics` stays null and `metricsSnapshot()` answers null, so a scrape route being developed against dev reads as though no registry were configured at all. Dev keeps serving either way - a metrics module is not worth a dev server.
- **Automatic recovery:** None. The runtime keeps serving traffic with metrics off - the alternative is a boot failure naming neither metrics nor the option that caused it.
- **Next action:** The guard accepts any object or function, so what printed this is a PRIMITIVE - the `got` value on the line says which type. Export the registry itself under any one of the three names the build reads, which it tries in order: `default`, then `metrics`, then `registry`. The first one that is not nullish wins, so a primitive `default` masks a perfectly good named `metrics` beside it and is worth ruling out first. Note the two shapes that pass this guard and still do not work: a module exporting none of those three names is treated as no registry configured and prints nothing at all, and a factory is accepted as-is and never called.
- **Runtime help:** `docs/errors.md#adapter-err-metrics-module-shape`
- **Runtime sources:** [src/runtime/utils/metrics.js](../src/runtime/utils/metrics.js), [src/vite.js](../src/vite.js)

<a id="adapter-err-metrics-instrument"></a>
## `ADAPTER-ERR-METRICS-INSTRUMENT`

- **Code/event:** `ws.metrics.instrument-threw`
- **Message prefix:** `[ws] a metrics instrument threw; further errors from it are suppressed`
- **Cause:** Recording a value threw. The containment wraps the adapter's own mirror of the instrument, so the throw is usually from the registry module the `websocket.metrics` option names, but adapter code runs first on that path and a failure there surfaces the same way.
- **Consequence:** Where the value ends up depends on which side threw. The adapter records into its own mirror BEFORE delegating, so a throw from the configured registry loses the value only from that registry's scrape - `metricsSnapshot()` still has it. Every later call is attempted again, the containment being per call, so an instrument that throws for one label set or one transient keeps recording the rest; but the failures are printed once and then suppressed, so nothing tells you whether it kept failing. A series that stops moving reads as an idle server rather than a broken instrument.
- **Automatic recovery:** The throw is contained per call, so the request or frame that triggered it completes normally, and a transient failure self-heals on the next call.
- **Next action:** Read the bounded error detail printed with this line (name, optional code, and bounded message; stack traces and extra properties are omitted). Label cardinality and type mismatches in the registry module are the usual causes.
- **Runtime help:** `docs/errors.md#adapter-err-metrics-instrument`
- **Runtime sources:** [src/runtime/utils/metrics.js](../src/runtime/utils/metrics.js)

<a id="adapter-err-posture-export-disabled"></a>
## `ADAPTER-ERR-POSTURE-EXPORT-DISABLED`

- **Code/event:** `ws.posture-export.disabled`
- **Message prefix:** `[ws] posture export disabled: `
- **Cause:** The posture export socket could not listen on its configured path, or its socket failed later in its life; the line says which. A failed listen means that another process is listening there, that something other than a socket is there, that the parent directory is missing or not writable, or, on Windows, that the pipe is taken. Nothing at the path is removed except a socket that no process serves any more.
- **Consequence:** The worker keeps serving traffic, but nothing can read its live pressure posture over that socket: an external supervisor watching it sees a connection failure rather than a posture, and any shedding decision built on it stops updating. A failed listen never had readers to lose; a later socket error drops whichever readers were connected.
- **Automatic recovery:** A failed listen is tried again every two seconds without another line, so the export comes up as soon as the path is free, for example when the process that this one replaces has stopped. A later socket error is not retried for the life of the process.
- **Next action:** Read the reason on the line. For a failed listen, point the export at a free path, move away what is there, stop the other process, or repair the directory; the export then comes up without a restart. After a later socket error, restart the process; its consumers key on the 1 Hz cadence stopping either way.
- **Runtime help:** `docs/errors.md#adapter-err-posture-export-disabled`
- **Runtime sources:** [src/runtime/utils/posture-export.js](../src/runtime/utils/posture-export.js)

<a id="adapter-err-posture-observer"></a>
## `ADAPTER-ERR-POSTURE-OBSERVER`

- **Code/event:** `ws.posture-observer.threw`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.posture-observer.threw severity=error] A posture transition observer threw after the posture changed.`
- **Cause:** The adapter's own protection-posture transition handler threw. It records the transition metric, prints the posture line, then pushes the new posture to the export socket. The metric is contained and the export push contains its own failures, so what remains is the console write.
- **Consequence:** The posture CHANGED and the runtime is shedding or recovering as configured, but the record of it did not finish. What went missing is the posture log line, and with it the IMMEDIATE export push that follows it - a defense daemon reacting to the change does not get it at the instant of transition. The staleness that leaves is shorter than a sample, not longer: the posture advances from inside the 1 Hz pressure sampler, and that same sampler run pushes the ordinary posture heartbeat a few statements later, so an export reader carries the true posture before the tick that raised it has finished.
- **Automatic recovery:** The heartbeat later in the SAME sampler run carries the new posture, so no export reader waits for another transition or another second; the next transition runs the handler again, since a throw does not unregister it. Only the incident-timeline console line for this transition is gone for good.
- **Next action:** Check the transition observer and its logger. A configured operational sink receives bounded exception details. The default console records the stable error ID.
- **Runtime help:** `docs/errors.md#adapter-err-posture-observer`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js)

<a id="adapter-err-upgrade-deferred"></a>
## `ADAPTER-ERR-UPGRADE-DEFERRED`

- **Code/event:** `ws.upgrade.deferred-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.upgrade.deferred-failed severity=error] A deferred upgrade failed; the admission queue continues.`
- **Cause:** A WebSocket upgrade held back by the admission queue threw when it was finally completed, after the client had already passed admission.
- **Consequence:** That one client never connects. Its response is left unfinished rather than refused, so it typically waits out its own timeout instead of seeing an error, and it retries as if the server were briefly unavailable. The admission slot it held is released, and the other upgrades in the same drain still run.
- **Automatic recovery:** None for that connection; the client reconnects on its own schedule.
- **Next action:** Inspect the bounded error attached to this event in your configured operational sink. Its source cannot be your upgrade hook - the hook had already resolved before the completion was deferred; what runs here is the socket write, the native upgrade, the permit bookkeeping, and, on the fast path, the tracing hook. A repeated throw usually means sockets are dying in the queue before their turn comes - the admission backlog is holding upgrades longer than clients wait. Register setOperationalEventSink from svelte-adapter-uws/observability to receive this event with its stable errorId and bounded name, code and message projection. Stack and arbitrary error properties are omitted. The default console and a failed sink's console fallback omit all application error fields; a configured sink receives application-provided text and must redact it as required.
- **Runtime help:** `docs/errors.md#adapter-err-upgrade-deferred`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js), [src/runtime/utils/upgrade-admission.js](../src/runtime/utils/upgrade-admission.js)

<a id="adapter-err-waiting-room-fallback"></a>
## `ADAPTER-ERR-WAITING-ROOM-FALLBACK`

- **Code/event:** `ws.waiting-room.renderer-failed`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.websocket event=ws.waiting-room.renderer-failed severity=error] The waiting-room renderer failed and the adapter served its built-in page.`
- **Cause:** The module named by `waitingRoom.renderer` threw, or returned a result the runtime could not accept, while rendering the over-capacity page.
- **Consequence:** The visitor turned away by that request receives the built-in English page instead of the rendered one, so localization, branding and any per-request content are lost for it. The capacity decision itself is unaffected. The line prints once per worker, so a renderer that keeps failing reports only the first one.
- **Automatic recovery:** The renderer is called again on the next request, so a failure that depends on the request self-heals; a renderer that always throws serves the built-in page every time.
- **Next action:** Fix the renderer and redeploy. Use a configured operational sink to inspect the bounded exception details. Check that the first successful result meets the accessible document requirements.
- **Runtime help:** `docs/errors.md#adapter-err-waiting-room-fallback`
- **Runtime sources:** [src/runtime/utils/hook-failure-diagnostic.js](../src/runtime/utils/hook-failure-diagnostic.js)

<a id="adapter-err-diagnostic-record-shape"></a>
## `ADAPTER-ERR-DIAGNOSTIC-RECORD-SHAPE`

- **Code/event:** `ws.diagnostic.record-shape`
- **Message prefix:** `[ws] operational event dropped, invalid record shape`
- **Cause:** Something emitted an operational diagnostic the runtime could not build a record from - a malformed event name, an unknown severity or data class, or a bad timestamp. A field that cannot be SERIALIZED is a different, quieter failure: the renderer absorbs it by printing the envelope with the attributes stripped, so the event still appears minus its attributes and no error line prints - the render path reports only its own total collapse (see ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE).
- **Consequence:** That diagnostic is DROPPED: it reaches neither the configured sink nor the log, so the failure it was reporting leaves no structured trace. Everything else keeps emitting normally.
- **Automatic recovery:** None for the dropped record. Telemetry deliberately never throws, so the emitting path continued as if it had been reported.
- **Next action:** Read the event name printed with this line and fix the emitter. If it is application or plugin code calling the diagnostic surface, check the record against the documented shape.
- **Runtime help:** `docs/errors.md#adapter-err-diagnostic-record-shape`
- **Runtime sources:** [src/runtime/diagnostic.js](../src/runtime/diagnostic.js), [src/runtime/utils/operational-diagnostic.js](../src/runtime/utils/operational-diagnostic.js)

<a id="adapter-err-diagnostic-render-collapse"></a>
## `ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE`

- **Code/event:** `ws.diagnostic.render-collapse`
- **Message prefix:** `[ws] diagnostic render failed: `
- **Cause:** Formatting an operational diagnostic threw, and formatting it again with the attributes stripped threw as well. That SECOND failure is what makes this environmental rather than a bad record: the strip leaves only fields createDiagnostic produced and validated itself, every one a bounded string or number - the message is cut to 512 characters at creation - so no record this runtime accepted can fail the retry. What can fail it is the JSON serialization the format is built on: a replaced or wrapped `JSON.stringify`, a `toJSON` added to `Object.prototype`, an instrumentation agent that patched either. A value in the ATTRIBUTES that cannot be serialized is absorbed by the retry and never reaches this line, and a console that refuses the finished text prints the diagnostic-console-write line instead.
- **Consequence:** That diagnostic is lost. How much goes with it depends on what the serialization refuses: one that fails outright takes the whole operational stream, and one that refuses only certain shapes - a wrapper scrubbing a field, a size ceiling - takes every diagnostic matching that shape and lets the rest through. So a log that still carries other events does NOT mean this was isolated to the record named here; it means the refusal is selective. The request path is unaffected either way: the failure is contained so telemetry cannot take a worker down with it.
- **Automatic recovery:** None for the lost record, and a later diagnostic printing normally is not recovery - under a selective refusal the ones that do not match keep working throughout, which is what makes the gap easy to miss. Nothing is retried and nothing is unregistered; each event is formatted independently and meets the same serialization.
- **Next action:** Do not start at the emitter or the record - neither can produce this line. Look for what changed this process's JSON serialization: an APM or instrumentation agent, a polyfill, a test harness stubbing `JSON.stringify`, or a dependency that added `toJSON` to `Object.prototype`. Do NOT clear it on `JSON.stringify({})` alone: a selective wrapper returns `{}` for that and still refuses the shape that produced this line. Serialize a record of the shape the RETRY formats - the diagnostic envelope with no attributes, every field a bounded string or number - and compare that with the trivial case; a difference between them IS the wrapper. Do not test the event's own attributes: an attribute that cannot be serialized is absorbed by the retry and never produces this line, so a throw from serializing them proves nothing about this failure and reads as a wrapper that is not there. The event name on the line is what was in flight, not a suspect.
- **Runtime help:** `docs/errors.md#adapter-err-diagnostic-render-collapse`
- **Runtime sources:** [src/runtime/diagnostic.js](../src/runtime/diagnostic.js)

<a id="adapter-err-diagnostic-console-write"></a>
## `ADAPTER-ERR-DIAGNOSTIC-CONSOLE-WRITE`

- **Code/event:** `ws.diagnostic.console-write`
- **Message prefix:** `[ws] diagnostic rendered but the console refused it: `
- **Cause:** The diagnostic formatted correctly and the console method carrying its severity threw when handed the finished line. The record is not the suspect here: a console replaced or wrapped by the host, or one whose write end has gone, refuses a well-formed string exactly the same way.
- **Consequence:** That one diagnostic is lost, and so is every later one carried by the SAME console method for as long as it keeps throwing - this is a broken channel rather than a bad value, so it does not stop at the record that revealed it. The mapping is not one method per severity: debug, info, and warn ride their own methods, while error and fatal share console.error, so a broken error channel loses both and a fatal line missing from the log means console.error is broken. Severities riding other methods are unaffected, and this line itself is written through console.error, which is a different method in every case but a failing error or fatal channel.
- **Automatic recovery:** None, and none is attempted: nothing re-routes a severity to another method, because silently moving warnings into the error stream would corrupt the log an operator reads.
- **Next action:** Look at the console rather than the emitter - specifically anything in the deployment that replaces, wraps, or proxies it (a log shipper, an APM agent, a test harness stub). The event name on the line says what was being reported when it went; the severity that is missing from the log tells you which method is broken. If nothing wraps the console, check whether its destination still exists - a closed pipe or a full stream refuses writes the same way.
- **Runtime help:** `docs/errors.md#adapter-err-diagnostic-console-write`
- **Runtime sources:** [src/runtime/diagnostic.js](../src/runtime/diagnostic.js)

<a id="adapter-err-diagnostic-sink-notice"></a>
## `ADAPTER-ERR-DIAGNOSTIC-SINK-NOTICE`

- **Code/event:** `ws.diagnostic.sink-notice`
- **Message prefix:** `[ws] operational sink failed and its failure notice could not be built: `
- **Cause:** A configured operational event sink threw, the console fallback printed the original event in its place, and then BUILDING the record that announces the sink failure threw. Only the wall clock the notice stamps can do that: every other field is a constant or a value read off the already-validated original record, and a clock either throws or returns a timestamp the shape accepts - no clock RETURN value can be rejected. The console is not implicated: this very line is written through it.
- **Consequence:** One record is lost, and it is the notice, not the event. The event named on this line was printed by the console fallback immediately above it, so the telemetry the sink was carrying is in the log; what is missing is the machine-readable statement that the sink is broken, which is what a collector watching for sink health would have keyed on.
- **Automatic recovery:** None for the lost notice. The sink is not unregistered and is called again for the next event. This line is inherently intermittent: it needs the same clock to succeed for the event's own record and then fail for the notice moments later, so a clock broken outright does not keep printing it - the next emission dies earlier, at record construction, and prints the record-shape line instead.
- **Next action:** Two independent things failed and both are worth a look. The sink is the deployment-supplied component that failed first, and the event name on the line says what it was carrying. The notice failure is separate and is the adapter-side wall clock - an injected clock that throws intermittently, or an async sink rejection settling after the clock broke. A deployment that has not injected a clock should treat this half as a defect worth reporting.
- **Runtime help:** `docs/errors.md#adapter-err-diagnostic-sink-notice`
- **Runtime sources:** [src/runtime/diagnostic.js](../src/runtime/diagnostic.js)

<a id="adapter-err-resource-growth"></a>
## `ADAPTER-ERR-RESOURCE-GROWTH`

- **Code/event:** `ws.resource-growth.trending`
- **Message prefix:** `[ws] resource-growth auditor: `
- **Cause:** A runtime structure the growth auditor samples has been trending upward across consecutive samples without shedding. The auditor is opt-in and off unless an audit interval is configured, so silence here means it is disabled just as often as it means nothing is growing.
- **Consequence:** Nothing is refused yet - this is the early warning, printed once per worker lifetime while the metric keeps carrying the ongoing signal. What the auditor has is a DIRECTION across consecutive samples, not a prediction: a trend that continues ends in memory pressure and eventually exhausts the heap, and one that levels off or starts shedding later never gets there, which is why the metric rather than this line is what says which happened. If it does continue, whether anything sheds before the end depends on configuration - the protection posture is opt-in, so on a default deployment there is no posture to raise. No worker is restarted on account of memory either, so what follows an exhausted heap is the process aborting rather than one thread being replaced.
- **Automatic recovery:** None. The auditor observes; it does not evict.
- **Next action:** The line names the structure. Find the path that stopped shedding for it - a close, unsubscribe or eviction that no longer runs - rather than raising a limit; framework_resource_growth_suspected_total carries the structure as its `resource` label and shows whether the trend continued.
- **Runtime help:** `docs/errors.md#adapter-err-resource-growth`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js)

<a id="adapter-err-relay-spill-quarantine"></a>
## `ADAPTER-ERR-RELAY-SPILL-QUARANTINE`

- **Code/event:** `cluster-relay.spill-quarantine`
- **Message prefix:** `[primary] relay spill quarantining `
- **Cause:** The primary could not hand relay traffic DOWN to this worker inside the worker's spill ceiling - its ring backlog crossed the byte limit, or the worker stopped making drain progress for longer than the age limit - so the primary quarantined it. This is the opposite direction from ADAPTER-ERR-RELAY-SPILL-OVERFLOW, which is a worker that could not reach the primary.
- **Consequence:** The primary stops forwarding relay traffic to that worker and asks it to exit, so its clients are dropped and reconnect onto a sibling. Until they do, that worker's subscribers were already missing whatever the ring could not deliver. Quarantine happens once per worker - the primary does not re-evaluate it - and the line names the reason, the bytes dropped and how long the backlog had been pending.
- **Automatic recovery:** The exit is a request, not a guarantee: quarantine posts a terminate message the quarantined worker's own event loop must process, and an AGE quarantine means exactly that loop stopped making progress. A worker that processes the request exits and the primary replaces it; one still wedged when the exit grace expires is resolved by killing the whole process for the orchestrator to respawn - the mechanism ADAPTER-ERR-WORKER-EXIT-SIGKILL documents. Either way the dropped frames are not resent, so a client that was subscribed on that worker has a hole its own resume path must fill when it reconnects.
- **Next action:** Read the reason on the line. An AGE spill means that worker stopped draining its ring - a blocked event loop is the usual cause, and it is the worker's own thread to profile, not the primary's. A BYTES spill can mean either: a peer merely behind on a ceiling sized too close to the largest relayed frame, where raising CLUSTER_RELAY_MAX_PENDING_KB to a few times that frame is the fix, or sustained fan-out the relay is undersized for, where a wider ceiling only delays the next spill. The droppedBytes on the line tells you which.
- **Runtime help:** `docs/errors.md#adapter-err-relay-spill-quarantine`
- **Runtime sources:** [src/runtime/relay-spill-policy.js](../src/runtime/relay-spill-policy.js)

<a id="adapter-err-posture-transition"></a>
## `ADAPTER-ERR-POSTURE-TRANSITION`

- **Code/event:** `ws.protection-posture.transition`
- **Message prefix:** `[ws] protection posture `
- **Cause:** The worker moved between protection postures - normal, elevated and siege. Normal to elevated is decided by sampled pressure holding over a configured threshold (memory, CPU quota, kernel stall time, publish rate or subscriber ratio). Elevated to siege is decided instead by the rate of capacity rejections crossing the siege rate, independently of those signals. Siege steps down to elevated once those rejections have stayed below that rate for a run of samples, whatever the pressure signals say, and elevated returns to normal after a run of samples without pressure or rejections. The line names the posture it left, the posture it entered, the rejection rate at that moment and the highest pressure signal.
- **Consequence:** What the posture changes depends on which one it entered. At ELEVATED nothing is refused - the admission effect is only a wider Retry-After jitter on capacity responses that were already going out - so this line is a warning rather than an outage. It does change what the worker REPORTS, though: from here a sample reads its pressure state as active, and its reason as CAPACITY unless the underlying signal is MEMORY, which is preserved and reported as itself - so `platform.pressure`, the pressure gauge, the posture export and any onPressure listener follow the posture rather than the underlying signal, except for the one signal you would least want masked. At SIEGE the worker additionally refuses EVERY new upgrade at static-serve cost, and clients see a capacity refusal rather than an error. A worker that settles at either is running at its ceiling.
- **Automatic recovery:** Yes, and a de-escalation prints this same line: the posture steps back down after a run of quiet samples, with asymmetric dwells damping brief spikes. Because siege short-circuit refusals are not counted as fresh admission-capacity rejects, a continuing upgrade flood causes siege to decay below threshold after the dwell window, probe elevated (where configured admission ceilings still enforce bounds), and re-escalate to siege if the flood persists.
- **Next action:** Read the two numbers together, because which one decided depends on the edge. Entering elevated is decided by the pressure signal named on the line. Entering siege is decided by rejected/s crossing the siege rate and can print pressure=NONE - that is a capacity-reject storm rather than a resource problem, so read rejected/s there. The step from elevated to normal always prints pressure=NONE. The step out of siege can still name a signal, because only the end of the rejections decides it. A posture that returns to normal on its own needs nothing; one that stays raised means the worker is undersized for the load or something is not shedding - the resource-growth line and the per-topic pressure entries cover that side.
- **Runtime help:** `docs/errors.md#adapter-err-posture-transition`
- **Runtime sources:** [src/runtime/handler.js](../src/runtime/handler.js)

<a id="adapter-err-worker-exit-sigkill"></a>
## `ADAPTER-ERR-WORKER-EXIT-SIGKILL`

- **Code/event:** `cluster.worker-exit-sigkill`
- **Message prefix:** `[primary] worker `
- **Cause:** A worker was asked to exit and had not done so within the exit grace period, so the primary killed the WHOLE PROCESS with SIGKILL. A wedged worker cannot close itself, and worker.terminate() would abort the process anyway. As process 1 of a container, where Linux ignores that signal, it aborts instead: a native stack trace from Node follows in the log and the exit code is 139 on x86-64, not 137. That is this event and no crash of its own.
- **Consequence:** Every worker dies, not just the wedged one: all connections drop, in-flight requests are lost, and no shutdown hook runs. The process is expected to be respawned by whatever supervises it - systemd, a container runtime, an orchestrator. Without one, the service stays down.
- **Automatic recovery:** None inside the process. Recovery is the supervisor restarting it.
- **Next action:** Find why the worker would not exit. A blocked event loop is the usual cause - a synchronous hook, an unbounded loop, or a native call that does not return - and it will happen again at the next exit request. Most exit requests print their reason above this line; the one that does not is the shutdown budget expiring, where the request went to every worker at once and this one did not go.
- **Runtime help:** `docs/errors.md#adapter-err-worker-exit-sigkill`
- **Runtime sources:** [src/runtime/index.js](../src/runtime/index.js)

<a id="adapter-err-shared-topics-full"></a>
## `ADAPTER-ERR-SHARED-TOPICS-FULL`

- **Code/event:** `wire.shared-topics.full`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.wire event=wire.shared-topics.full severity=warn] Shared binary topic registry is full; additional subscribed shared topics fall back to JSON.`
- **Cause:** More than 4096 simultaneously subscribed topics on this worker used a shared stateless binary codec, so no idle slot could be reclaimed from the bounded shared-topic registry.
- **Consequence:** Existing active shared binary cohorts keep their server-wide wire IDs and binary delivery. Additional subscribed shared topics on this worker deliver their JSON fallback envelope instead, while still carrying binary codec metadata over the cluster relay so sibling workers with free slots can still deliver binary. Emitted at most once per 60 seconds using the monotonic clock, with a suppressed counter on subsequent windows.
- **Automatic recovery:** When subscribers leave an active shared topic, its idle slot is reclaimed on a later shared publish to a subscribed topic, allowing that topic to upgrade to binary cohort delivery.
- **Next action:** Check whether shared binary fan-out is being used on high-cardinality per-user or short-lived topics instead of shared room topics, or reduce concurrent subscribed shared topics per worker below 4096.
- **Runtime help:** `docs/errors.md#adapter-err-shared-topics-full`
- **Runtime sources:** [src/runtime/handler/shared-wire-id.js](../src/runtime/handler/shared-wire-id.js), [src/runtime/handler/platform.js](../src/runtime/handler/platform.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-wire-fallback-unserializable"></a>
## `ADAPTER-ERR-WIRE-FALLBACK-UNSERIALIZABLE`

- **Code/event:** `wire.json-fallback.unserializable`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.wire event=wire.json-fallback.unserializable severity=error] A wire publish value had no JSON form when a connection needed its JSON envelope; that connection did not receive the frame.`
- **Cause:** The adapter stamped the seq without a JSON envelope because no known recipient, relay or resuming client needed one. A connection then required a fallback after a dropped wire-id announcement, a subscription change or a stateful codec declining a relayed frame. The value has no JSON form, for example a BigInt, a cycle or a `toJSON` that throws.
- **Consequence:** Those connections miss this one frame and see a gap in its seq; every other recipient received it, and the seq, watermark and publish accounting stand. A connection that fell back because its binary wire was degraded stays on JSON for the capability until it reconnects, so later publishes of such a value refuse with a TypeError before they stamp instead of reaching this point.
- **Automatic recovery:** None for the frame. A client that tracks seq can recover the gap the way it recovers any dropped frame.
- **Next action:** Publish values that have a JSON form, or convert them (for example a BigInt to a string) before publishing: whether the call needs the JSON form depends on who is connected, so the same value refuses as soon as a JSON reader is present. The event is emitted once per codec per minute; a later event with a repeated count above zero summarizes the publishes in that minute that were not reported on their own, and its topic and connections are null. The serialization error is not reported because it can echo the payload; reproduce with the same value in a test.
- **Runtime help:** `docs/errors.md#adapter-err-wire-fallback-unserializable`
- **Runtime sources:** [src/runtime/handler/platform.js](../src/runtime/handler/platform.js), [src/testing.js](../src/testing.js)

<a id="adapter-err-wire-message-oversized"></a>
## `ADAPTER-ERR-WIRE-MESSAGE-OVERSIZED`

- **Code/event:** `wire.message.oversized`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=runtime.wire event=wire.message.oversized severity=warn] A message is larger than the browser client reads; it was sent, and that client drops it.`
- **Cause:** One event or answer takes more than 1 MiB (1048576 bytes) on the wire. The limit is fixed in the browser client, where a larger text would block the page while it is parsed. `websocket.maxPayloadLength` does not change it: that option limits what the server accepts.
- **Consequence:** The bundled client drops the message and says so in the browser console and in its `oversized` store. The readers of the topic keep the value they have. A client of your own may take the message.
- **Automatic recovery:** None. The message is not sent again.
- **Next action:** Send less at once: load long lists in pages, publish the changed rows instead of the whole list, and serve exports over HTTP. The topic attribute is a hash; the browser console names the topic. The event is emitted once a minute; a later event with a repeated count above zero counts the sends in that minute that were not reported on their own, and its topic and bytes are null.
- **Runtime help:** `docs/errors.md#adapter-err-wire-message-oversized`
- **Runtime sources:** [src/runtime/utils/oversized-report.js](../src/runtime/utils/oversized-report.js)

<a id="adapter-err-group-async-on-join"></a>
## `ADAPTER-ERR-GROUP-ASYNC-ON-JOIN`

- **Code/event:** `group.async-on-join.rejected`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=plugins.groups event=group.async-on-join.rejected severity=error] An async group onJoin hook rejected after the join was refused.`
- **Cause:** A group onJoin hook returned a Promise (or thenable) instead of a synchronous verdict, so group.join() threw synchronously and refused membership; the returned Promise later rejected.
- **Consequence:** Membership was never installed and the late rejection was contained so it could not become an unhandled rejection that terminates the worker. A configured sink receives a redacted group reference and bounded error projection. The default console prints the stable error id.
- **Automatic recovery:** None; the join was already refused synchronously.
- **Next action:** Make onJoin synchronous: complete any async authorization or database checks before calling group.join() (or inside an async subscribe hook before delegating to group.join()).
- **Runtime help:** `docs/errors.md#adapter-err-group-async-on-join`
- **Runtime sources:** [src/plugins/groups/server.js](../src/plugins/groups/server.js)

<a id="adapter-err-throttle-publish"></a>
## `ADAPTER-ERR-THROTTLE-PUBLISH`

- **Code/event** `throttle.publish-failed`
- **Message prefix** `[lantean/diagnostic source=svelte-adapter-uws component=plugins.throttle event=throttle.publish-failed severity=error] A deferred publish failed.`
- **Cause** The platform threw while publishing a pending update. The `path` attribute identifies the timer (`throttle` or `debounce`) or a send at the topic limit (`eviction`). With `eviction` it can also mean that more evicted values were waiting than the limiter keeps, and the oldest were dropped.
- **Consequence** Subscribers may have missed this update.
- **Automatic recovery** Other updates continue. The limiter does not retry the failed call. Dropped values are reported once until no value waits any more.
- **Next action** Check the publisher for the indicated path. `vite dev` prints the thrown error, a sink registered with `setOperationalEventSink` gets its name, code and message. For `eviction`, also check for code that publishes several new topics from every send. Send the latest state if subscribers need to catch up.
- **Runtime help** `docs/errors.md#adapter-err-throttle-publish`
- **Runtime sources** [src/plugins/throttle/server.js](../src/plugins/throttle/server.js)

<a id="adapter-err-replay-dropped-topics-in-use"></a>
## `ADAPTER-ERR-REPLAY-DROPPED-TOPICS-IN-USE`

- **Code/event:** `replay.dropped-topics-in-use`
- **Message prefix:** `[lantean/diagnostic source=svelte-adapter-uws component=plugins.replay event=replay.dropped-topics-in-use severity=warn] Topics that the replay buffer dropped past maxTopics keep getting events.`
- **Cause:** More topics are in use than `maxTopics` allows. The buffer drops the one idle longest whenever another gets an event, and the dropped ones get events again: as many as `maxTopics`, but at least 10 and at most 100, within an hour. The `maxTopics` attribute is the configured limit.
- **Consequence:** A dropped topic has lost its events, so a client that missed one loads the full data instead of a replay. Live delivery goes on under the same numbers. Reported once per process.
- **Automatic recovery:** None; this is configuration.
- **Next action:** Set `maxTopics` of `createReplay()` above the number of topics in use at the same time. See [More topics than `maxTopics`](./plugins.md#more-topics-than-maxtopics).
- **Runtime help:** `docs/errors.md#adapter-err-replay-dropped-topics-in-use`
- **Runtime sources:** [src/plugins/replay/server.js](../src/plugins/replay/server.js)
