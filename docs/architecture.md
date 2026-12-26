# Ecosystem architecture

This document is the versioned responsibility and accepted-decision contract for the
`svelte-adapter-uws` ecosystem. It answers which layer owns a behavior, which
topologies preserve it, and where a failure must be handled. The
[documentation site](https://svelte-realtime.dev/docs/architecture) provides
the long-form, cross-version tour. Package and wire facts that vary by installed
version remain authoritative in this package-shipped corpus.

## Official links and domains

**Official links:** [GitHub owner](https://github.com/lanteanio) | [Documentation](https://svelte-realtime.dev/) | [Live demo](https://svelte-realtime-demo.lantean.io/) | `svti.me` is the ecosystem-owned runtime-help redirect domain.

The GitHub owner is the source and issue-tracker identity, the documentation
site is the canonical product guide, and the hosted demo is the public example
application. Runtime `https://svti.me/<slug>` URLs are permanent compatibility
surfaces that redirect to reviewed pages on the documentation site; the opaque
domain never changes the package or ecosystem that owns the diagnostic.

Redirect destinations must carry the svelte-realtime family breadcrumb and
routes back to the official owner, documentation, and demo. Existing runtime
slugs are preserved indefinitely. Retiring or transferring an official domain
is an identity and security migration, not routine link maintenance.

## Context and package boundaries

| Layer | Owns | Does not own |
|---|---|---|
| Application | Authentication policy, authorization policy, business invariants, tenant boundaries, and the application's durable data | Socket transport, protocol framing, or generic distributed primitives |
| `svelte-adapter-uws` | SvelteKit build output, native HTTP/TLS and WebSocket transport, connection lifecycle, protocol framing, local pub/sub, and fan-out between this runtime's worker threads | Application authorization, application records, Redis/Postgres schemas, or RPC semantics |
| `svelte-realtime` | Live-module discovery, RPC and stream dispatch, application-facing guards, client stores, reconnect orchestration, and recovery composition | Native listener ownership, external datastore provisioning, or application business policy |
| `svelte-adapter-uws-extensions` | Optional Redis/Postgres buses, durable or distributed stores, leader election, and backend-specific lifecycle | Starting the SvelteKit server, defining the client wire protocol, or deciding who may access application data |
| Documentation site | Tutorials, how-to guides, explanations, and searchable reference | Redefining a package contract independently of the versioned source document |

The adapter is the required base. Realtime is an optional application
framework above it. Extensions are optional infrastructure beneath either
adapter-level plugins or realtime composition. An application may use the
adapter alone, adapter plus extensions, adapter plus realtime, or all three.

## Request and event flow

An HTTP request terminates at the adapter's native listener and enters the
SvelteKit server generated at build time. The application remains responsible
for route authorization and business data.

A WebSocket flow crosses these boundaries in order:

1. The adapter validates the HTTP upgrade. If the application exports an
   authentication hook, the adapter calls it before accepting the socket. With
   no hook, the default is an anonymous accepted connection, not an
   authenticated identity.
2. Identity returned by an application hook is stored as trusted server-side
   socket data. An anonymous connection carries only adapter-owned socket data.
3. The adapter decodes transport frames and applies configured transport/topic
   gates. Connections accepted by an `upgrade` hook require server grants
   by default unless an application subscription hook decides. See
   [wire-subscribe authorization](./hooks.md#wire-subscribe-authorization).
4. If realtime is installed, it dispatches RPC or stream frames to the
   application's live module and applies the application's declared guards.
5. A publish reaches local subscribers through the adapter. In a multi-worker
   runtime, the adapter relays it through the primary to sibling workers.
6. In a multi-instance deployment, an extension-owned bus carries the event
   between processes or hosts. The receive path suppresses a second adapter
   relay where required, so one external event is not multiplied.
7. The adapter encodes the client capability's supported carriage, with JSON
   as the compatibility fallback.

No lower layer may infer business authorization from a topic, user-shaped key,
or storage record. Applications that require identity authenticate at upgrade,
authorize at the subscribe/RPC boundary, and pass only trusted identifiers into
plugins or stores. A deliberately public application may keep the anonymous,
open defaults.

## Replay and recovery flow

The adapter stamps and transports sequence metadata where the selected lane
supports it. The realtime client detects a reconnect or sequence gap and asks
for recovery. The server authorizes the requested topic before reading history.
An in-memory adapter replay buffer can cover a bounded same-process gap; an
extension-owned Redis/Postgres replay store can cover the store's configured
cross-instance or restart window. If history is absent or truncated, realtime
discards the partial recovery and runs the application loader for a fresh
snapshot. The application owns whether that loader and its business records
are durable.

Replay does not make every event exactly-once. A publish, persistence write,
and client acknowledgement cross separate failure boundaries unless the
application introduces one authoritative transaction/outbox and an idempotent
consumer.

## Publish and send outcomes

### Existing return values

`platform.publish()` keeps its boolean return. In the JavaScript adapter,
`true` means native local fan-out found subscribers or worker relay was
scheduled. A subscribed socket can still drop the message under backpressure,
and scheduling a relay does not confirm admission or delivery on another
worker. `false` means no local subscribers and no relay, or refusal by a
configured egress ceiling. The boolean cannot distinguish those cases.

`platform.send()` keeps its numeric uWS result: `0` is `BACKPRESSURE` (accepted
into the local buffer), `1` is `SUCCESS`, and `2` is `DROPPED`. The platform
also maps a send on an already closed socket to `2`. Test the numeric value,
not its truthiness. A buffered or successful local write does not prove the
remote application received or processed the event; disconnects can still
lose accepted writes.

A send result is local to the implementation that returns it. The later
transport outcome can differ. Wire and batch methods retain their own documented return
contracts; no result is an aggregate receipt from every recipient or worker.
The `delivered` label in the publish-outcome metric also classifies local
fan-out, not remote acknowledgements.

### Decision on asynchronous receipts

The family rejects a separate asynchronous publish/send receipt API. There is
no new method, option, receipt store, or change to legacy return values.
Transport outcomes help diagnose pressure, but do not establish whether it is
safe to retry an application operation. A publish may reach some recipients
before another drops it; retrying the publication can duplicate that prefix.
Use the adapter's bounded pressure/drop signals for operations, and an
application acknowledgement with stable event identity and idempotent
handling when processing confirmation is required.

Exact per-publication transport counts would require instrumentation below the
native broadcast boolean and a new response path from every participating
worker or engine. The existing relay forwards events without a per-operation
outcome reply. A count taken from current membership or buffered bytes cannot
reconstruct which recipients a previous write reached. A correct receipt
contract would also need to distinguish transport admission, queued writes,
drops, closed recipients, and unknown outcomes after worker loss or timeout;
cancellation could stop observation but could not undo an admitted write.

Those costs are not justified by the existing diagnostic and processing needs.
This decision preserves native broadcast and relay behavior without adding a
second acknowledgement mechanism that applications could mistake for
processing confirmation. It does not strengthen any delivery guarantee.

## Observability flow

The adapter owns transport, listener, worker, backpressure, and connection
signals defined in [`observability.md`](./observability.md). Realtime owns
RPC/stream and application-operation signals. Extensions own Redis/Postgres
operation, breaker, queue, and durable-worker signals. The application supplies
the registry/exporter and operational sink that collect those package-owned
events, then attaches deployment-specific service, tenant-safe, and trace
context. Raw user identifiers and payloads are not default metric labels.

An adapter-only snapshot cannot prove a Redis store or live handler is healthy;
an extension metric cannot prove the socket delivered a frame. Incident
correlation joins the owning signals rather than treating one package as the
whole system.

## Contract authorities

| Contract | Authority |
|---|---|
| Wire semantics and compatibility rules | [`PROTOCOL.md`](../PROTOCOL.md) |
| Core-owned machine-readable frame schema | [`protocol.schema.json`](../protocol.schema.json) |
| Conformance examples | [`test-vectors/`](../test-vectors/README.md) |
| Supported release lines and native tuple | [`docs/compatibility.v2.csv`](./compatibility.v2.csv) |
| Adapter release facts and ecosystem resolution | `installTuple` (schema v2) in [`package.json`](../package.json), as [releasing.md](./releasing.md#install-tuples) describes |
| Adapter observability names and aggregation | [`observability.md`](./observability.md) |
| Tenancy: namespace, budget, and attribution ownership | [`docs/tenancy.md`](./tenancy.md) |
| Cross-package responsibility decisions | This document |
| Tutorials, how-to guides, explanations, and searchable reference | [`svelte-realtime.dev`](https://svelte-realtime.dev/) |

The core schema deliberately covers core-owned frames, not every frame a
higher layer may pass through. Realtime ships its companion schema for its RPC,
stream, and revision frames.

Wire-level rationale stays with the wire: [`PROTOCOL.md`](../PROTOCOL.md)
holds the compatibility rules, guarantees, conformance classes, and the
design-rationale appendix.

## Deployment topologies

### One worker

The zero-configuration topology keeps connections, pub/sub, counters, and
in-memory plugin state in one worker. It needs no external bus. Restarting the
process loses in-memory state; durable business state remains application-owned.

### Multiple workers in one runtime

The adapter owns worker creation, health, restart, and inter-worker relay.
Connections remain local to their owning worker, while eligible publishes fan
out through adapter IPC. Per-topic ordering that needs one global allocator
must use a single authority: choose an unordered `seq:false` lane or provide an
externally authoritative sequence with external fan-out. The runtime refuses
configurations that would silently claim a global order it cannot provide.

### Multiple processes or hosts

Each process still owns its local listener, workers, and connections. An
extensions bus or an application-provided equivalent owns cross-instance
fan-out. `platform.processId`, a non-secret id every worker of one process
shares and a restart replaces, lets that bus drop the messages its own process
published, so the in-process relay keeps serving sibling workers when the bus
is unavailable. Distributed presence, replay, rate limits, locks, and leaders require
the matching extension primitive; enabling a bus does not make unrelated
in-memory state distributed.

## Persistence boundary

The adapter and realtime ship bounded in-memory defaults where eviction or
rejection preserves correctness, and explicitly named warn-only registries
where eviction would corrupt routing. For example, realtime's
`TOPIC_WS_COUNTS_WARN_THRESHOLD` warns at its threshold but the map may keep
growing so unsubscribe routing remains correct. A warn-only threshold is not a
memory bound. These local defaults are not durable and are not silently
promoted to distributed guarantees.

Extensions own their Redis/Postgres key layouts, tables, migrations, cleanup,
and backend failure behavior. The application owns business tables and the
decision to fail closed, degrade to local-only behavior, or stop accepting
writes when an infrastructure guarantee is unavailable. A circuit breaker is
optional and is passed to the extension that should use it. It bounds backend
failure latency; it does not prove that missed cross-instance events or writes
were reconstructed.

A store that erases by user must carry the tenant dimension or declare itself
unscoped. A topic-bearing store must scope erasure by the tenant-qualified topic
its records carry; an unscoped store relies on globally unique user IDs or on
one physical store per tenant that the caller selects.

## Subscription-pressure signal

Subscription pressure is the per-connection mean: every settled logical
subscription on a worker divided by that worker's live connection count, or
zero with no connections. The default threshold is 50. This is not a total
membership budget: 10,000 connections with 49 subscriptions each remain below
this threshold, even though they retain 490,000 memberships. Other memory,
publication, and admission signals measure different resource constraints.

Each connection contributes its actual membership count, up to the independent
65,536-subscription admission cap. One connection at that cap alone crosses the
default threshold on a worker with up to 1,310 live connections. That effect is
intentional: membership state and publication fanout consume worker resources
even when the memberships belong to one client. Clipping each contribution at
50 would prevent the mean from reaching 50 unless every connection reached
that count, masking concentrated membership load.

Newly issued flow-control lease windows shrink above a mean of 25 subscriptions
per connection, including windows granted to other clients on the worker. In
that mean one connection counts for at most 100, so a single heavy client
narrows mainly its own window. With `protection: 'auto'`, five consecutive
active pressure samples move a normal worker to elevated posture, which refuses
nobody. The subscription signal neither starts siege nor prolongs it. It can
therefore affect other clients' grants and their retry delay; it is deliberately
a worker-wide response to shared cost.

Operators can change `websocket.pressure.subscriberRatio`, or set it to `false`
to disable this pressure signal. That setting does not disable the independent
lease-window scaling above 25. Use subscribe authorization to enforce
application-specific topic access and per-client membership limits below the
hard admission cap. These controls preserve the measured mean rather than
silently clipping one client's contribution.

## Memory-pressure signal

Every adapter in the family reports memory pressure as the distance to the
nearest memory wall: the worse of two arms, each measured with the quantity its
wall kills on.

- The engine arm compares `heapUsed` with the engine's reported allocation
  ceiling (V8: `v8.getHeapStatistics().heap_size_limit`). An engine that
  reports no ceiling contributes nothing on this arm.
- The container arm compares the resident set with the cgroup memory limit
  (v2 `memory.max`, v1 `memory.limit_in_bytes`), found at the cgroup root and
  along the process's own group path; `max` and the v1 unlimited sentinel mean
  no wall.

A known wall yields a 0..1 saturation that approaches 1 as the nearest
out-of-memory death approaches. No discoverable wall means an unavailable
measurement, not measured zero. Pressure decisions use zero in that case:
`MEMORY` remains silent, the memory contribution to `value` is zero, and the
send gate does not shrink its window for memory. Measured PSI pressure and
`resident_memory_bytes` remain independent signals.

The `heap_used_ratio` metric is absent when neither wall is available. Its
worker mirror removes an earlier sample if a cgroup-only limit becomes
unlimited and resumes reporting when a finite limit returns. External metrics
registries can support this transition with optional `gauge.remove()`, which
removes the gauge's sample. Registries without removal receive this gauge only
when a latched engine ceiling makes its availability permanent; cgroup-only
samples are omitted there to avoid retaining a stale ratio. Empty HELP/TYPE
metadata may remain registered. A registry whose removal method throws is
contained like other metric failures; its external sample may remain stale,
while the worker mirror still clears the value.

The `memoryHeapUsedRatio` option name and its 0.85 default are shared across
the family. Setting the threshold to `false` disables `MEMORY` without
disabling measurement or independent PSI thresholds. A known reading feeds
the `MEMORY` reason, which outranks every other pressure reason, the `value`
fold, the gauge and send-gate window sizing. Arena fullness
(`heapUsed/heapTotal`) is not part of the contract on any engine. This adapter
implements measurement in `src/runtime/utils/memory-wall.js`.

### OS memory notifications

For adapters that expose native memory notifications, OS warning and critical
notifications are sampling hints, not measurements of memory capacity. Both levels set the same pending hint. Multiple notifications
coalesce until the next normally scheduled pressure tick, which refreshes
cgroup membership discovery before reading the memory walls. The tick still
owns the counter window, measured PSI readings, pressure fold and posture
transition; notifications do not run an extra sample or create another timer.

The hint is consumed by that tick and carries no pressure level to decay or
clear. `memoryHeapUsedRatio: false` continues to disable only the `MEMORY`
threshold; independent PSI thresholds keep their configured behavior. Without
a discoverable wall or measured PSI, an OS notification alone cannot assert
memory saturation. This preserves the meaning of the reported measurements.
A runtime with no notifications keeps its ordinary sampling behavior.

Native listeners belong to sampler lifecycle and are detached when sampling
stops. Simulations supply notifications and source readings through their
controlled runtime environment; they never install a host notification
listener or derive a fingerprint from host pressure events.

## Response headers

SSR, authentication and admin responses relay Fetch Headers values byte for
byte, including separate Set-Cookie values. Application cookie serializer
output remains UTF-8 text. Connection-specific fields and fields named by
Connection are removed before writing to the client; the serving transport
owns framing and connection lifetime. The Vite authentication lane applies
the same rule over HTTP/1.1 and HTTP/2.

## Failure ownership

| Failure | First owner | Required response |
|---|---|---|
| Unsupported native binary, Node ABI, OS, CPU, or libc | Adapter | Stop the build or server startup and explain how to select a supported native binary |
| Upgrade identity rejected | Application policy through adapter hook | Refuse before the socket becomes trusted |
| Unauthorized topic or RPC | Application policy through adapter/realtime gate | Fail closed before subscription, handler work, or data disclosure |
| Backpressure or closed socket | Adapter transport | Report/drop/close according to the documented delivery contract; application retries only idempotent work |
| Worker crash or stalled worker | Adapter runtime | Replace or terminate according to worker policy; clients reconnect |
| Redis/Postgres unavailable | Owning extension and application | Without a configured breaker, handle the backend operation's native error/timeout; with a breaker, fail fast once it opens. In either case apply the application's declared degradation or stop policy |
| Durable schema or migration failure | Owning extension or application datastore | Stop the dependent feature and follow that owner's migration/rollback guide |
| Live-module handler failure | Realtime/application | Return the typed application error or route the operational failure to the configured sink |
| Incompatible package tuple | Release process | Refuse promotion and restore one verified tuple |

## Release coupling

The packages are independently published but not independently proven. Verify
and promote in dependency order:

1. `svelte-adapter-uws` with its exact native-addon tuple.
2. `svelte-adapter-uws-extensions` against that packed adapter.
3. `svelte-realtime` against the packed adapter and extensions pair.
4. The application and browser fixtures against the complete tuple.

Use the [compatibility manifest](./compatibility.v2.csv) for supported release
lines and the native tuple. Follow the
[ordered ecosystem migration](./migrations/ecosystem-0.5-to-0.6.md). On
rollback, restore dependants before dependencies unless the whole tuple is
replaced atomically. A breaking client/server cutover follows the
[coordinated release runbook](./operations/v1/coordinated-release.md), which
owns the forward/rollback matrix and the abort criteria.

## Extra server entries

A Vite plugin can put code in front of the handler by writing a file into the
SvelteKit server output whose name starts with `__` and ends in `.js` (the
realtime layer's generated registry is one). The adapter bundles each such file
as its own entry and imports all of them in file-name order before the handler
loads, so the order is the same on every filesystem. With SvelteKit 3, the
entry graph loads after server initialization in each serving process or
worker; the cluster coordinator does not evaluate it. SvelteKit 2 entries
remain static imports at the top of the built `index.js`. Within either
entry graph they are static ES module imports: one whose top level
awaits does not hold back the next, so an entry that needs another's finished
work should import that entry itself. Each is imported by the file name Rollup
wrote for it, which differs from the entry name when the name holds a
character Rollup will not put in a file name.

## HTTP pipelining

uWS answers pipelined HTTP/1.1 requests only while each response is completed
before the next request on the connection is parsed. If a route is still awaiting
its first response bytes, parsing the next request closes the connection without
answering either request. If a response has already written a prefix and is
waiting for socket capacity, that close can truncate its body and leave the next
request unanswered.

An answer with a body goes out by `tryEnd`, whatever its size: what the socket
does not take is written as it drains, and the response stays open until all of
it is out. `end()` would copy the rest into a native buffer of the connection
that has no limit, and report the response as finished. A static file waits in
the shared cache. So does an SSR body over 64 KiB, the single chunk of an endpoint
that serves a buffer it holds: the unsent part stays in that buffer. A smaller SSR
body is copied once when it has to wait. HTTP/1.1 pipelining does not override
that memory bound. The parser closes before JavaScript receives the later request,
so the adapter cannot queue it. Clients should send one outstanding request per
connection; a client that pipelines must detect incomplete bodies and retry
eligible idempotent requests on a new connection, including a truncated first
request. node:http, and therefore `vite dev`, queues pipelined requests instead.

Two kinds of answers still end with the native call. One that closes the connection
behind an unread request body needs `end()`, the only call that carries the
close. Answers without a body (HEAD, 204, 304, redirects) and short fixed texts
have nothing that could wait outside the native buffer. A `Response` built from a
buffer is copied once per request by the Fetch layer itself; the per-connection
saving is for a body stream that hands over the application's own buffer.

`test/http-pipelining-real.test.js` pins synchronous responses, waiting routes, and
the Linux large-static case. `test/unread-answers-real.test.js` pins the bound for
small files, pages and the authenticate answer, `test/static-backpressure-real.test.js`
bounded memory and complete delivery for slow clients without pipelining, and
`test/slow-client-real.test.js` the
[time limit](./tuning.md#connection-management-uws-defaults) for every response.
`test/ssr-large-body-backpressure-real.test.js` pins complete delivery to paused
readers on the credentialed, POST and declared-length anonymous lanes, and on
Linux the release of an abandoned request and bounded memory for eight paused
readers.

The native close flag is not a request-dispatch boundary on its own. With
uWebSockets.js 20.69, a response ended with `end(body, true)` inside the native
read has its close flag reset when the parser dispatches the next request from
the same buffer, so the connection stays open and the bytes behind it are
served. A refusal for ambiguous framing (a repeated `Content-Length`, an empty
or non-chunked `Transfer-Encoding`) therefore stays pending until the check
phase. When the parser reaches a further request while a response is pending,
it closes the connection before dispatching it, inside the read, so the 400 is
never written and complete answers to requests earlier in that read are dropped
with it; a refused request with nothing behind it gets the 400 and the close.
Not serving the follower is the point: its bytes start where the two readings of
the refused request disagree, and an earlier answer lost with the connection is
one a pipelining client has to retry anyway, as described above for
pipelining. `test/request-framing-real.test.js` and
`test/canonical-host-real.test.js` pin every door that refuses for framing
with a pipelined follower that must never reach application code, and
`test/request-body-budget-real.test.js` and `test/request-framing-real.test.js`
pin the refusals, those of the WebSocket handshake and of a GET to its path
among them, that check the framing by walking the header lines before the
header set is collected. Other
refusals are written once their body has been read and discarded: their framing
has been checked, so a request the parser dispatches after that body starts
where the sender said it does. One that closes because its body runs past the
drain limit stays pending until the check phase the same way, so a request
pipelined behind that body closes the connection instead of being served.

A native cork spans every request callback of one read, and a `res.close()`
inside that read discards what the cork holds, complete answers to earlier
pipelined requests included. The SSR writer closes a stream that fails after its
headers went out at the next check phase rather than inline. When the failing
request is the last one in its read, the cork has been handed to the socket by
then, the earlier answers first and the failed answer's prefix behind them, and
the missing terminating chunk marks the failed answer as truncated. When the
read holds another request behind it, uWS closes the connection inside the read
as soon as it parses that request behind the pending response, and the earlier
answers go with the cork. The other closes inside a read stay inline: a request
body that passes its budget once the response is under way, and the last-resort
close of a request whose promise chain rejected. They mark the request aborted
at once so nothing writes to it again, and a deferred close would fire its
abort callback after the request handed its state back. So the adapter does not
promise that an earlier completed response survives a later close in the same
read; a pipelining client detects the incomplete exchange and retries, as
described above. Every one of these closes is abrupt: bytes the socket could not
take yet and uWS still buffers for a slow reader end with the connection.
`test/http-pipelining-real.test.js` pins a complete answer followed, in the same
read, by a stream that fails after its prefix.
