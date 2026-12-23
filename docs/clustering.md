# Clustering

[Package overview](../README.md) | [Public entry points](./entry-points.md)

The adapter supports multi-core scaling with two modes, auto-selected based on platform.

Set the `CLUSTER_WORKERS` environment variable to enable it:

```bash
# Use all available CPU cores
CLUSTER_WORKERS=auto node build

# Fixed number of workers
CLUSTER_WORKERS=4 node build

# Combined with other options, behind a TLS proxy on the same machine
CLUSTER_WORKERS=auto HOST=127.0.0.1 PORT=8080 ORIGIN=https://example.com ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 node build
```

If a worker crashes, it is automatically restarted with exponential backoff (100ms initial, doubling up to 5s, max 50 attempts before the primary exits). On `SIGTERM`/`SIGINT`, the primary tells all workers to drain in-flight requests and shut down gracefully.

A worker leaves through the adapter's own exit path - an uncaught exception, a failed internal check, the primary's request, shutdown - which closes the sockets it holds before the thread ends.

Code running in a worker should throw, or let shutdown run, rather than call `process.exit()` or `process.abort()`: those end the thread at once around sockets uWS still holds, and Node then aborts the whole process instead of losing one worker. The adapter does not reroute them, because a replacement could not keep their promise that nothing after the call runs.

The primary thread monitors worker health with a 10-second heartbeat interval. If a worker fails to acknowledge a heartbeat within 30 seconds (stuck event loop, deadlock), the primary asks it to exit and starts another. A worker that stays blocked for five more seconds cannot be replaced alone: the primary then kills the whole process, with all connections of all workers, and whatever supervises it has to start it again.

### Diagnose worker startup

The 30-second limit applies after readiness. During startup a worker can
acknowledge heartbeats even before `init` returns. The primary waits
`WORKER_BOOT_TIMEOUT_MS` (default 60 seconds) for a heartbeat.
Set `0` to disable the boot deadline. A positive value below 20 seconds
is raised to two heartbeat intervals so the worker can receive a ping
and acknowledge it between samples.

- A long asynchronous warmup that answers heartbeats can run to completion.
  Give external calls their own timeout because an unresolved promise can
  keep answering heartbeats indefinitely.
- A synchronous warmup blocks heartbeats. Keep long work asynchronous or
  move it out of startup.

On timeout, the primary asks the worker to close and exit. It cannot safely
terminate a blocked worker thread holding a uWS App. If the worker cannot
close itself, the process exits via `SIGKILL`. Configure systemd, Kubernetes
or Docker to restart it. As process 1 of a container, for example with
`CMD ["node", "build"]`, the server cannot send itself that signal and aborts
instead: exit code 139 on x86-64 instead of 137, with a native stack trace in the
log. `init: true` in Compose or `docker run --init` puts a small init process in
front, and the exit is a plain `SIGKILL` again.

## Clustering modes

**`reuseport`** (Linux default) - each worker binds to the same port via `SO_REUSEPORT`. The kernel distributes incoming connections across all listening workers. There is no single-threaded acceptor bottleneck and no single point of failure - one worker crashing does not affect the others.

**`acceptor`** (macOS/Windows default) - a primary thread creates an acceptor app that receives all connections and distributes them to worker threads via uWS child app descriptors. Works on all platforms.

The mode is auto-detected. Override it explicitly if needed:

```bash
# Force acceptor mode on Linux (e.g. for debugging)
CLUSTER_MODE=acceptor CLUSTER_WORKERS=auto node build
```

Setting `CLUSTER_MODE=reuseport` on non-Linux platforms is an error (SO_REUSEPORT is not reliable outside Linux).

## WebSocket + clustering

`platform.publish()` is automatically relayed across all workers via the primary thread, so subscribers on any worker receive the message. This is built in - no external pub/sub needed. The relay is batched: a SvelteKit action that calls `publish()` multiple times sends one batch per event-loop turn instead of one message per call. The other workers receive the events of one worker in the order of its calls, whichever publish method each call used.

The built-in relay provides cluster-wide **fan-out**, not a multi-origin sequence authority.

In a multi-worker runtime, publish calls therefore must either omit the promise with `{ seq:false }`, or carry an externally allocated positive seq with `{ relay:false }` while that external ordered source performs the fan-out (a caller that publishes through a wrapper performing that fan-out passes the seq without `relay` and leaves it to the wrapper; see its documentation).

Implicit per-worker counters and numeric seqs sent through the built-in multi-origin relay throw before delivery; this prevents clients observing sequences such as `1, 2, 1` under an unchanged epoch.

### Combine local relay with another message bus

If Redis, Postgres LISTEN/NOTIFY or another bus delivers to every worker,
use `{ seq: false, relay: false }` on local delivery to avoid duplicates.
When a wrapper handles fan-out, let it choose `relay`.

To keep the built-in relay within a process and use an external bus
between processes, stamp outgoing messages with `platform.processId`.
This non-secret UUID is shared by the process's workers and changes on
restart. Ignore incoming messages stamped with your own ID, and deliver
remote messages with `platform.deliverReceived()` or
`platform.deliverReceivedBatch()` so local egress limits do not double-charge
them.

In a multi-worker runtime, stamping `platform.processId` for echo suppression
is safe only with `seq: false` or `null`. Implicit counters are refused
regardless of relay settings, and positive externally allocated sequences need
`relay: false` with fan-out performed by the external bus rather than the
built-in relay. Note also that `onCommit` does not run when local egress
refuses a publish, and nothing orders the built-in worker relay against an
external bus: forward to the external bus from `onCommit` (checking `relayed`
when deciding whether to suppress same-process echoes) so a refused or un-relayed
local publish cannot drop the only delivery.

`platform.sendCoalesced` is local to one connection. Follow the local
loop with [`platform.relayCoalesced`](./platform.md#platformrelaycoalescedtopic-event-data-coalescekey)
to reach other workers' subscribers.

Each receiving worker re-encodes registered codecs for binary subscribers.
If encoding throws or returns an invalid payload, that frame uses JSON
and reports `relay.codec.failed`. A stateful codec stays on JSON for that
connection until reconnect. The publishing worker treats a stateful codec
the same way. When JSON is required but unavailable, the
affected connection misses that frame with `wire.json-fallback.unserializable`.
Local delivery reports the same event if JSON becomes necessary after
stamping the sequence.

Per-worker limitations (acceptable for most apps):

- `platform.connections` - returns the count for the local worker only
- `platform.subscribers(topic)` - returns the count for the local worker only
- `platform.sendTo(filter, ...)` - iterates the local worker's connections only, no cross-worker relay
- `platform.closedWsAborts` - per-worker counter; sum across workers for cluster total
- `platform.assertions` - per-worker counter Map

## Shared memory across workers, and compute workers

By default every worker is an island - there is no seam to hand them shared state, and every worker listens, so a latency-critical compute loop competes with connection I/O on the same thread. Two options change that.

**`primaryInit`** runs once in the primary thread, before any worker spawns. Use it to allocate cross-worker shared memory - a `SharedArrayBuffer`, SPSC/MPSC rings, a `MessagePort` - that every worker then receives with the same references, no race.

Its return value is surfaced to the `init` hook as `workerData`, and is replayed _identically_ when a crashed worker respawns (a fresh buffer would be a different world).

It is a **module path** (like `metrics`), not a live function: adapter options are serialized into the build, so a function passed inline to `adapter()` could never reach the runtime. The module is bundled as its own isolated entry, so the primary loads only it - never the app graph - and a top-level side effect in `hooks.ws` never runs in the supervisor.

**`workers: { compute }`** splits the `CLUSTER_WORKERS` pool into I/O workers (listen + serve) and `compute` dedicated compute workers that fire `init` (receiving the shared memory via `workerData`) but never bind a listen socket - so a tick loop pays no connection-I/O jitter - all under the same lifecycle (drain, crash-respawn with identical `workerData`, heartbeat, metrics). I/O workers = total - compute.

```js
// src/lib/server/cluster.js
export default function primaryInit({ env }) {
  const world = new SharedArrayBuffer(WORLD_BYTES);
  return { world }; // -> every worker's init({ workerData }) sees the same buffer
}

// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    primaryInit: "./src/lib/server/cluster.js",
    workers: { compute: 2 }, // of CLUSTER_WORKERS total; the rest serve connections
  },
});

// src/hooks.ws.js
export function init({ platform, workerData }) {
  const view = new Int32Array(workerData.world); // shared across all workers
  // ...I/O workers read/write it per request; compute workers drive it on a tick
}
```

```bash
# 12 workers: 10 serve connections, 2 run the shared-memory compute loop
CLUSTER_WORKERS=12 node build
```

General-purpose beyond simulations: a cross-worker LRU cache, a shared rate-limit / token-bucket table, shared metric counters, or shared model weights. No effect in single-process mode (`workerData` is `null`); with neither option set, behavior is byte-identical to a cluster without them.

## Cross-worker state-divergence detection

The relay carries each published message to every worker, so under healthy operation every worker has seen the same set of published messages per topic. Optionally, the cluster can watch for the case where it has _not_ - a relay frame that reached some workers but not another (a partial fan-out, a frame a worker failed to apply). This shows up as workers disagreeing on the highest sequence number they have delivered for a topic.

Enable it with `stateHashIntervalMs` (clustered mode only):

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    stateHashIntervalMs: 30000, // each worker reports a state hash every ~30s
  },
});
```

Each worker periodically reports two 32-bit hashes of its relay state.
Until a mismatch is proven, only hashes and the worker's thread ID cross
the boundary. The primary groups reports by its own clock to avoid worker
clock skew and compares once all live workers have reported.

| Topics | When they differ |
| --- | --- |
| Active, meaning the sequence changed during the last window | A restart requires the same groups of workers to disagree in two consecutive completed intervals. The hash values themselves may change with traffic. |
| Quiet | A restarted worker lacks the earlier history of an idle topic. This is expected. Each distinct pattern produces one `divergence.quiet-state` warning and never triggers a restart. |

On a mismatch the primary emits only an opaque `diagnosticId`, then asks the live workers for a bounded second-stage snapshot. Each worker HMACs topic names with a random key that exists only for that primary lifetime and reports at most 64 keyed stream ids with their highest sequence.

The primary classifies differing maxima as a `tail-sequence-gap` with a numeric lower bound; missing streams, truncated evidence, and missing worker reports remain explicitly inconclusive instead of being mislabeled as frame loss. It retains eight records, replicates them to every worker (including replacements), and rotates all keyed identifiers on process restart.

Default `platform.introspect()` output lists only recent diagnostic ids and counts. Detailed keyed stream evidence requires exact-id lookup through svelte-realtime's fail-closed admin plane:

```text
[primary] state-divergence diagnosticId=6e5f7c2e-...
GET /__realtime/diagnostics/6e5f7c2e-...
```

That HTTP lookup exists only when `realtime({ admin: { requires } })` is configured, runs the mandatory authorization check before touching the record, returns `404` for unknown/expired ids, and carries `cache-control: no-store`. `platform.diagnostic(id)` is the underlying server primitive; never place it on a public route. Raw topic names are absent even from the authenticated response.

The same interval uses [bounded relay-contiguity tracking](./operations/v1/state-delivery.md#diagnostic-retention) to check for a **lost interior frame**, which the hash comparison structurally cannot see: a worker that received frames 2 and 3 of a stream and one that received 1, 2 and 3 both top out at 3, so their hashes agree exactly.

Each worker numbers the frames it hands to the relay, per topic, and a receiver that finds a hole in that numbering has lost data - it does not need to be compared against anyone to know that, so it reports it directly rather than being voted on:

```
[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay-gap event=runtime.relay-gap.detected severity=error] This worker is missing relayed state that sibling workers received. {"count":1,"originWorker":3,"fromOrdinal":7,"toOrdinal":7,...}
[primary] relay-gap worker=5 frames=1
```

### Recover from a confirmed relay gap

Workers allow for delayed and reordered frames before reporting a loss.
Each loss is reported once. With metrics enabled, `relay_gap_frames_total`
counts missing frames. `RESTART_ON_STATE_DIVERGENCE=1` can restart the
reporting worker because the loss is local to that worker.

On a sequenced topic the subscriber's latest offset may already be past
the gap. The worker takes two steps on the same drain.

1. It sends a `gap` marker with the lost count on `__replay:{topic}`
   to affected subscribers advertising `relay.resync:1`, including the
   bundled client. Clients discard the offset and epoch. Event stores
   surface the marker so the app or `svelte-realtime` can fetch a snapshot.
   The delay spreads requests according to local subscriber count, up to
   two seconds. The diagnostic records `signalledClients`. If a socket
   cannot accept the marker under backpressure, it closes with `1013`.
2. It creates a new local epoch. Subscribers that disconnected before
   confirmation or lack the capability now present an outdated epoch
   and fetch fresh state instead of resuming past the gap. Other workers
   already have independent epochs, so a reconnect there detects the
   mismatch without changing their state.

A resume without epochs counts as a match and cannot detect that loss.
Topics using `{ seq: false }` have no offset. They recover using their
own mechanisms, such as presence heartbeats and absolute cursor frames.

This is observe-only by default: a divergence is logged, and (when a [`metrics`](./adapter-options.md#backpressure-and-connection-limits) registry is configured) the `state_divergence_total` counter is incremented. It never costs anything in single-process mode or when `stateHashIntervalMs` is `0` (the default) - no reporter timer is scheduled.

To have the primary automatically terminate a diverged (minority) worker so it restarts and re-converges, set the `RESTART_ON_STATE_DIVERGENCE=1` environment variable. This is **off by default** - a diverged worker is left running and only logged, because terminating a worker is disruptive and the right response is often operator judgement, not an automatic kill:

```bash
CLUSTER_WORKERS=auto RESTART_ON_STATE_DIVERGENCE=1 node build
```

Divergence between workers in the built-in relay indicates a framework or plugin bug and is worth reporting. Note that topics fed from an _external_ pub/sub source (passed with `{ relay: false }`) never travel the in-process relay, so the gap detector - which numbers relayed frames - has nothing to check for them. They are still included in the divergence hash, which projects the whole sequence map regardless of how a topic was published.

## Per-worker consistency auditor

Each worker runs a background consistency auditor that checks the framework's structural invariants - for example, that every connection's subscription bookkeeping is internally consistent - against a snapshot of its live connections. It is **on by default** and zero-config; it exists to turn a silent state-corruption bug into a loud, logged signal.

It is built to be safe and cheap:

- **Off the hot path.** Publish, send, subscribe, and close do not call the auditor. It reads state the worker already maintains on a slow, jittered, unref'd timer that never holds the event loop open.
- **Bounded.** It audits a fixed slice of connections per tick, walked round-robin, so a worker with a million connections does a constant amount of work each tick regardless of how many connections it holds.
- **Structure-only.** The snapshot carries no payloads, no topic strings, and no client identity beyond the per-connection session id used as a log label.
- **Soft by default.** A detected violation logs an `[lantean/diagnostic source=svelte-adapter-uws component=runtime.assertion event=invariant.violated severity=warn]` line and increments the queryable [`platform.assertions`](./platform.md#platformassertions) counter; it does **not** terminate the worker.

  The single exception is a subscription slot that has become corrupt (a non-`Set`, which cannot heal): if it persists across two consecutive audits, it escalates to a deferred worker restart (exit code 78), the same code the cross-worker divergence restart uses.

The cadence is configurable, and `0` disables the auditor entirely:

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    consistencyAuditIntervalMs: 5000, // default; 0 disables the auditor and its timer
  },
});
```

Unlike the state-divergence reporter, the auditor runs in single-process **and** clustered deployments alike - it is a per-worker net, not a cross-worker comparison.

## Docker / multi-process deployments (Linux)

On Linux, `SO_REUSEPORT` is set on every `app.listen()` call - including single-process mode. This means multiple independent `node build` processes can bind to the same port without any adapter-level clustering. The kernel distributes connections across them.

If you already have external pub/sub (Redis, Postgres LISTEN/NOTIFY) handling cross-process messaging, you do not need `CLUSTER_WORKERS` at all. Just run multiple replicas and let your infrastructure handle the rest:

The container policy must name the same three boundaries as the systemd unit: process restart, `/readyz` routing health, and enough `SIGTERM` grace for the routing delay plus shutdown budget.

This example covers Docker Compose (`restart`) and Swarm (`deploy.restart_policy`); the scheduler or load balancer must remove an unhealthy replica from routing, because a Compose health check labels readiness but does not itself restart a live unhealthy process:

```yaml
services:
  app:
    image: ghcr.io/your-org/your-app:latest
    init: true
    restart: unless-stopped
    stop_signal: SIGTERM
    stop_grace_period: 45s
    environment:
      NODE_ENV: production
      HOST: 0.0.0.0
      PORT: 3000
      SHUTDOWN_DELAY_MS: 5000
      SHUTDOWN_TIMEOUT: 30
    expose:
      - "3000"
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - >-
          fetch('http://127.0.0.1:3000/readyz')
          .then((response) => { if (!response.ok) process.exit(1); })
          .catch(() => process.exit(1))
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 30s
    deploy:
      replicas: 4
      restart_policy:
        condition: any
        delay: 2s
      update_config:
        order: start-first
        monitor: 45s
```

Each replica is a plain single-process `node build`. No coordinator thread, no built-in relay. The explicit supervisor policy restores a process after a fatal exit or `SIGKILL`; Redis or Postgres handles cross-process messaging. A health-aware ingress must route only to replicas whose `/readyz` check passes. `init: true` puts an init process in front of node, which can then [end itself](#diagnose-worker-startup) with `SIGKILL`. The complete copyable file is [`examples/deployment/compose.yaml`](../examples/deployment/compose.yaml).

If you instead use `network_mode: host`, containers share the host network stack directly - no port mapping needed, and services like Postgres and Redis are reachable via `127.0.0.1`. This avoids Docker bridge DNS and gives the best network performance.

Every app process uses `SO_REUSEPORT`, but a container-local `/readyz` check is meaningful only when it reaches that replica rather than another process sharing the host port; keep the health check in an isolated container network or probe each replica through an unshared endpoint.

**When to use what:**

- **`CLUSTER_WORKERS`** - single-machine deployments without Docker/k8s/systemd managing processes for you
- **Docker replicas** - production deployments where your infrastructure already handles process management and you have external pub/sub for cross-process messaging
