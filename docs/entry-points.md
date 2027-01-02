# Public entry points

[Package overview](../README.md)

| Entry point | Role | Environment | Stability | Guide | Deprecation |
|---|---|---|---|---|---|
| `svelte-adapter-uws` | SvelteKit adapter and build output | Node build | supported | [Quick start](./http.md#quick-start-http) | none |
| `svelte-adapter-uws/upgrade-response` | WebSocket 101 response headers | Node runtime | supported | [Custom 101 headers](./authentication.md#custom-101-response-headers-svelte-adapter-uwsupgrade-response) | none |
| `svelte-adapter-uws/connection` | Connection identity and the close contract | Node runtime | supported | [Session resume](./hooks.md#session-resume) | none |
| `svelte-adapter-uws/subscriptions` | Accounted topic membership for plugins | Node runtime | supported | [Plugins](./plugins.md#plugins) | none |
| `svelte-adapter-uws/egress` | Publish-egress ledger and option validation for external buses | Node runtime | supported | [External bus egress](./tenancy.md#external-bus-egress-configuration) | none |
| `svelte-adapter-uws/internal/native` | Native transport for generated servers | Node runtime | supported | [Native transport security](./native-security.md) | none |
| `svelte-adapter-uws/platform-contract` | Explicit platform capability contracts and member inventory | Universal | supported | [Platform contract](./platform-contract.md) | none |
| `svelte-adapter-uws/client` | Reactive connection and topic stores | Browser | supported | [Client store API](./client.md#client-store-api) | none |
| `svelte-adapter-uws/client/core` | Connection for sends, server requests, reserved events and topics that the server subscribes | Browser | supported | [RPC-only clients](./client.md#rpc-only-clients) | none |
| `svelte-adapter-uws/client/webtransport` | Opt-in reliable stream for the bundled client | Browser | experimental | [WebTransport client](./client-webtransport.md) | none |
| `svelte-adapter-uws/vite` | Development WebSocket and handler build plugin | Node build/dev | supported | [Development parity](./development.md#development-preview--production) | none |
| `svelte-adapter-uws/testing` | In-process handler integration harness | Node test | supported | [Test harness](./testing.md#test-harness-for-websocket-handlers) | none |
| `svelte-adapter-uws/sim` | Deterministic network and cluster simulator | Node test | experimental | [Simulation](./testing.md#deterministic-simulation) | none |
| `svelte-adapter-uws/safe-url` | Outbound SSRF policy and address classification | Node runtime | supported | [Outbound SSRF gate](./adapter-options.md#outbound-ssrf-gate-svelte-adapter-uwssafe-url) | none |
| `svelte-adapter-uws/observability` | Signal manifest, diagnostic formatter/parser, and schema validator | Universal | supported | [Package-attributed diagnostics](./adapter-options.md#package-attributed-diagnostics) | none |
| `svelte-adapter-uws/plugins/replay` | Server replay buffer | Node runtime | supported | [Replay](./plugins.md#replay-ssr-gap) | none |
| `svelte-adapter-uws/plugins/replay/client` | Browser replay client | Browser | supported | [Replay](./plugins.md#replay-ssr-gap) | none |
| `svelte-adapter-uws/plugins/revocation` | Local identity revocation | Node runtime | supported | [Identity revocation](./plugins.md#identity-revocation) | none |
| `svelte-adapter-uws/plugins/presence` | Server presence registry | Node runtime | supported | [Presence](./plugins.md#presence) | none |
| `svelte-adapter-uws/plugins/presence/client` | Reactive presence client | Browser | supported | [Presence](./plugins.md#presence) | none |
| `svelte-adapter-uws/plugins/channels` | Typed server topics | Node runtime | supported | [Typed channels](./plugins.md#typed-channels) | none |
| `svelte-adapter-uws/plugins/channels/client` | Typed client topics | Browser | supported | [Typed channels](./plugins.md#typed-channels) | none |
| `svelte-adapter-uws/plugins/throttle` | Topic throttle and debounce | Node runtime | supported | [Throttle and debounce](./plugins.md#throttledebounce) | none |
| `svelte-adapter-uws/plugins/ratelimit` | Message rate limiting | Node runtime | supported | [Rate limiting](./plugins.md#rate-limiting) | none |
| `svelte-adapter-uws/plugins/cursor` | Server cursor fan-out | Node runtime | supported | [Cursor](./plugins.md#cursor-ephemeral-state) | none |
| `svelte-adapter-uws/plugins/cursor/client` | Reactive cursor client | Browser/worker | supported | [Cursor](./plugins.md#cursor-ephemeral-state) | none |
| `svelte-adapter-uws/plugins/cursor/store` | Cursor store and moves for DOM rendering | Browser | supported | [Cursor](./plugins.md#cursor-ephemeral-state) | none |
| `svelte-adapter-uws/plugins/middleware` | Message middleware pipeline | Node runtime | supported | [Middleware](./plugins.md#middleware) | none |
| `svelte-adapter-uws/plugins/queue` | Per-key ordered work queue | Node runtime | supported | [Queue](./plugins.md#queue-ordered-delivery) | none |
| `svelte-adapter-uws/plugins/groups` | Server broadcast groups | Node runtime | supported | [Broadcast groups](./plugins.md#broadcast-groups) | none |
| `svelte-adapter-uws/plugins/groups/client` | Reactive group client | Browser | supported | [Broadcast groups](./plugins.md#broadcast-groups) | none |
| `svelte-adapter-uws/plugins/lock` | Per-key critical sections | Node runtime | supported | [Lock](./plugins.md#lock-per-key-serialization) | none |
| `svelte-adapter-uws/plugins/session` | In-process session store | Node runtime | supported | [Session](./plugins.md#session-in-process-store-with-sliding-ttl) | none |
| `svelte-adapter-uws/plugins/dedup` | Idempotency window | Node runtime | supported | [Dedup](./plugins.md#dedup-idempotency-window) | none |
| `svelte-adapter-uws/plugins/crdt` | CRDT wire codec and authority | Node runtime | supported | [CRDT documents](./plugins.md#crdt-documents-replicas-sync-persistence) | none |
| `svelte-adapter-uws/plugins/crdt/client` | Binary CRDT client sink | Browser | supported | [CRDT client sink](./plugins.md#crdt-binary-client-sink) | none |
| `svelte-adapter-uws/plugins/crdt/replica` | Local CRDT replica primitives | Browser/Node | supported | [CRDT documents](./plugins.md#crdt-documents-replicas-sync-persistence) | none |
| `svelte-adapter-uws/plugins/crdt/channel` | Reactive CRDT channel | Browser | supported | [CRDT documents](./plugins.md#crdt-documents-replicas-sync-persistence) | none |
| `svelte-adapter-uws/plugins/crdt/sync` | Sync answers for a Yjs document of your own | Browser/Node | supported | [Sync answers](./plugins.md#sync-answers-for-a-document-of-your-own) | none |
| `svelte-adapter-uws/plugins/smooth` | Server prediction authority and codec | Node runtime | supported | [Smooth](./plugins.md#smooth-prediction-and-reconciliation) | none |
| `svelte-adapter-uws/plugins/smooth/client` | Prediction and interpolation client | Browser | supported | [Smooth](./plugins.md#smooth-prediction-and-reconciliation) | none |
| `svelte-adapter-uws/plugins/smooth/commands` | Binary command sender on its own | Browser | supported | [Binary command batches](./plugins.md#binary-command-batches) | none |
| `svelte-adapter-uws/plugins/smooth/random` | Shared deterministic random stream | Browser/Node | supported | [Shared random](./plugins.md#deterministic-shared-random) | none |
| `svelte-adapter-uws/plugins/webhooks` | SSRF-gated webhook delivery | Node runtime | supported | [Webhooks](./adapter-options.md#verifying-a-received-webhook-svelte-adapter-uwspluginswebhooks) | none |
| `svelte-adapter-uws/package.json` | Package manifest and matching package versions | Universal | supported | [Package versions](./releasing.md#install-tuples) | none |

## Find a guide for this version

- See the [adapter reference](https://svelte-realtime.dev/docs/ecosystem/adapter)
  for [configuration](https://svelte-realtime.dev/docs/ecosystem/adapter/config),
  [server APIs](https://svelte-realtime.dev/docs/ecosystem/adapter/platform)
  and [client stores](https://svelte-realtime.dev/docs/ecosystem/adapter/client).
- Use [environment variables](./environment.md) to configure the built server
  and [OS tuning](./tuning.md) for a busy host. Read the
  [deployment guide](https://svelte-realtime.dev/docs/ecosystem/adapter/deployment)
  before going live. For a running service, see the
  [operations guide](./operations/v1/README.md) and
  [troubleshooting](https://svelte-realtime.dev/docs/ecosystem/adapter/troubleshooting).
- Compare [runtime performance](./performance.md) and
  [observability signals](./observability.md) on your own workload.
- Consult the [wire protocol](../PROTOCOL.md), [schema](../protocol.schema.json),
  [test vectors](../test-vectors/README.md) and
  [compatibility data](./compatibility.v2.csv) when implementing a client.
- For a multi-package deployment, see the
  [ecosystem architecture](https://svelte-realtime.dev/docs/architecture)
  and [upgrade sequence](./migrations/ecosystem-0.5-to-0.6.md).
- [Lantean on GitHub](https://github.com/lanteanio) hosts the packages and
  [demo source](https://github.com/lanteanio/svelte-realtime-demo).
  Runtime help links use the project's `svti.me` redirect domain.
