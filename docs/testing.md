# Testing

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## Test harness for WebSocket handlers

The `svelte-adapter-uws/testing` entry point provides `createTestServer()` for integration-testing your `hooks.ws` handlers against a real uWebSockets.js server. Its `TestWebSocketHandler` callbacks expose clock, RNG, HLC and connection request IDs; `server.platform`, `init` and `shutdown` have no request ID.

The harness runs no pressure sampler, so `onPressure` and `onPublishRate` are absent: exercise those subscriptions in the built runtime. `isWarmupRequest()` returns `false` because this server does not render warmup requests:

```js
import { createTestServer } from "svelte-adapter-uws/testing";
import { WebSocket } from "ws";
import { describe, it, expect, afterEach } from "vitest";
import * as myHandler from "../src/hooks.ws.js";

let server;
afterEach(() => server?.close());

it("rejects unauthenticated upgrades", async () => {
  server = await createTestServer({ handler: myHandler });

  const ws = new WebSocket(server.wsUrl);
  const code = await new Promise((resolve) => {
    ws.on("unexpected-response", (_, res) => resolve(res.statusCode));
    ws.on("open", () => resolve("open"));
  });
  expect(code).toBe(401);
});

it("publishes to subscribers", async () => {
  // myHandler grants this session access to todos in its subscribe hook.
  server = await createTestServer({ handler: myHandler });

  const ws = new WebSocket(server.wsUrl, {
    headers: { cookie: "session=valid-token" },
  });
  await new Promise((r) => ws.on("open", r));

  ws.send(JSON.stringify({ type: "subscribe", topic: "todos" }));
  await new Promise((r) => setTimeout(r, 10));

  const msg = new Promise((r) =>
    ws.on("message", (d) => r(JSON.parse(d.toString()))),
  );
  server.platform.publish("todos", "created", { id: 1 });
  expect(await msg).toMatchObject({ topic: "todos", event: "created" });

  ws.close();
});
```

The test server starts on a random port (typically in ~2ms), uses the same subscribe/unsubscribe protocol as production, and exposes the full Platform API (`publish`, `send`, `sendTo`, `topic`, `connections`, `subscribers`, `assertions`).

If a cursor test calls `connect()`, close the connection during teardown.
Unmounting a cursor stops its view, but the shared connection can still
check for activity and reconnect during the next test. Close it before
restoring the browser globals or the clock.

### `createTestServer` options

```js
server = await createTestServer({
  handler: myHandler,
  // Mirrors websocket.upgradeAdmission; pass it to test the same
  // behaviour your production app gets.
  upgradeAdmission: {
    maxConcurrent: 100,
    maxConnections: 5000,
    perTickBudget: 16,
    maxDeferred: 256,
  },
  // Other top-level production-equivalents available:
  // maxPayloadLength, idleTimeout, maxTopicSeqEntries,
  // authorizeWireSubscribe, allowSystemTopicSubscribe, allowNonAsciiTopics,
  // messageAdmission, egress, protection, metrics, reconnectDispersalMs
});
```

`createTestServer` warns about unknown options and hook names. For example, `upgradeAdmission.maxConections` leaves the connection limit unset. The warning suggests `upgradeAdmission.maxConnections`. You can pass production WebSocket settings for validation even when the harness ignores them. Use `wsPath` to change the test endpoint. The production `path` option has no effect here.

Supply functions for `primaryInit` and your handler hooks. Conditional hooks can be null or false. To omit the entire handler, use `undefined`. A conditional `handler: enabled && hooks` still starts with a warning when disabled. A null handler is an error. The same holds for the options themselves: `createTestServer(enabled && options)` starts with the defaults and a warning when disabled, and `null` options are an error. The server reads its options once, when it starts; changing the object afterwards has no effect.

The server warns about other non-function hooks and numeric ports outside the supported range. A non-empty string port is an error.

A `message` hook supplied through a getter or proxy is resolved when each connection opens.

Use an integer port from 0 to 65535. The default `0` lets the system choose a free port. Bind errors include the requested address and port, with the underlying error in `cause` when available.

`close()` fires your `shutdown` hook with the same `{ platform, reason, signal, deadline }` production passes, under the same `SHUTDOWN_TIMEOUT` budget (seconds, default 30, `0` = no budget), so a hook that gives up cleanly on `signal` - or one that wedges - behaves here the way it will in the deployment. A `dispose` hook runs at the end, once the `close` hooks have finished, within the same budget.

`/readyz` answers `503 starting` while your `init` hook runs, exactly as a real instance does. Two differences worth knowing rather than discovering: the harness reads `SHUTDOWN_TIMEOUT` without the `ENV_PREFIX` your deployment may apply, and it has no in-flight request drain and no `sveltekit:shutdown` phase for the budget to cover - here the budget bounds the hook only.

### Test upgrade admission

Pass `upgradeAdmission` with the production fields `maxConcurrent`,
`maxConnections`, `perTickBudget` and `maxDeferred`. Exercise HTTP 503
responses at handshake, connection and pacing limits without booting a
full SvelteKit app. Use the same `protection` and `metrics` options.

| Signals | Harness coverage |
| --- | --- |
| `upgrade_admitted_total` and `upgrade_rejected_total{reason}` | `shutdown`, `siege`, `over_capacity`, `connection_capacity`, `cursor_lane`, `deferred_overflow`, `auth_rejected`, `hook_error`, `duplicate_header`, `ambiguous_framing`, `malformed_handshake` |
| Pacing and limits | The three `upgrade_deferred_*` signals, live `upgrade_inflight`, `upgrade_max_concurrent`, `upgrade_per_tick_budget`, saturation and recovery |
| Capacity | `ws_connection_headroom` when `maxConnections` is enabled |

Use production for sampled gauges and `ip_rate_limit`, `bad_origin` and
`auth_timeout`. The harness has no pressure sampler, per-IP limiter,
origin check or upgrade timeout.

After an `over_capacity` refusal, `upgrade_admission_saturated` stays at 1 until the next in-flight slot opens. That transition increments `upgrade_admission_recoveries_total` once, even if many upgrades were refused. These metrics track the concurrent handshake limit only. A worker can still refuse connections for other reasons.

### Curated helper re-exports from `svelte-adapter-uws/testing`

Downstream test code (extensions, app-side integration tests, custom transport bridges) often needs to assert on the same wire shapes the production runtime produces. The `testing` entry point re-exports a curated set of pure helpers and userData slot constants so you don't redeclare helpers that would drift over time:

```js run
import {
  createTestServer,
  // wire-protocol helpers
  esc,
  completeEnvelope,
  wrapBatchEnvelope,
  isValidWireTopic,
  createScopedTopic,
  // behaviour helpers
  collapseByCoalesceKey,
  resolveRequestId,
  createChaosState,
  // per-connection userData slot constants (use as Symbol keys on userData)
  WS_SUBSCRIPTIONS,
  WS_COALESCED,
  WS_SESSION_ID,
  WS_PENDING_REQUESTS,
  WS_STATS,
  WS_PLATFORM,
  WS_CAPS,
} from "svelte-adapter-uws/testing";
```

Production-internal plumbing (mime lookup, byte parsing, cookie split, write-chunk backpressure, sampler internals, upgrade admission factory, origin allowlist matcher) is deliberately NOT re-exported so the test surface can stay stable while production hot paths remain free to refactor.

### Chaos / fault-injection

The test platform also carries `__chaos(cfg)` for simulating broken-network conditions. Use it to verify that protocol code (subscribe acks, session resume, sendCoalesced, request/reply) recovers from message loss and slow consumers without changing the test fixture's hooks.

```js
// Verify the client store's reconnect path delivers buffered seqs
// after a 30% packet-loss episode.
server.platform.__chaos({ scenario: "drop-outbound", dropRate: 0.3 });
for (let i = 0; i < 100; i++) {
  server.platform.publish("feed", "tick", { i });
}
await new Promise((r) => setTimeout(r, 200));
server.platform.__chaos(null); // back to normal delivery

// The client received some subset of the 100 ticks; on reconnect,
// the resume protocol should fill the gap.
```

```js
// Stretch the wire by 50ms per frame to exercise sendCoalesced
// drop semantics under backpressure.
server.platform.__chaos({ scenario: "slow-drain", delayMs: 50 });
```

```js
// Reorder publishes within a 50ms jitter window: each frame waits
// an independently-random delay before reaching subscribers.
// Adjacent frames can arrive out of order, exercising seq-gap
// detection and idempotency-key handling.
server.platform.__chaos({ scenario: "ipc-reorder", maxJitterMs: 50 });
```

```js
// Simulate a worker process restart: close all live WebSocket
// connections with a clean close frame. The server stays up and
// keeps accepting new connections, so the test can immediately
// observe the client's reconnect + resume behavior.
server.platform.__chaos({ scenario: "worker-flap" });
// Or with a custom close code / reason:
server.platform.__chaos({
  scenario: "worker-flap",
  code: 4001,
  reason: "maintenance",
});
```

**Continuous scenarios** (consulted on every outbound frame):

- **`drop-outbound`** - discards outbound frames before they reach the wire with the configured `dropRate` (a probability in `[0, 1]`). Affects every server-to-client frame: `platform.publish`, `platform.send`, `platform.sendTo`, `platform.request`, the welcome envelope, subscribe acks, and the resumed ack.
- **`slow-drain`** - defers outbound frames by `delayMs` milliseconds via `setTimeout`. Order is preserved per call site (every frame waits the same delay).
- **`ipc-reorder`** - defers each outbound frame by an independently-random delay in `[0, maxJitterMs)`. Adjacent frames can arrive out of order, simulating cross-worker relay reordering or queue jitter. `maxJitterMs` is capped at `60_000`.

**One-shot trigger** (does NOT change continuous chaos state):

- **`worker-flap`** - closes every currently-live WebSocket connection with a clean close frame. Defaults to `code: 1012` ("server restart") and `reason: 'worker restart'`; both are configurable, under the same rule as `ws.end()`, so a code the wire cannot carry throws before any connection is closed. The server stays up and accepts new connections; an active continuous scenario (e.g.

  `drop-outbound`) survives the flap and applies to subsequent frames. Use to verify clients reconnect, present their resume token, and your `resume` hook fills the gap correctly.

Pass `null` (or call `__chaos()` with no argument) to clear the active continuous scenario; the harness returns to its zero-overhead fast paths. While a scenario is active, `platform.publish` switches from uWS's C++ TopicTree fan-out to a JS-side fanout so the chaos state can intercept per recipient.

> Note: `__chaos` lives on the test platform only. The production runtime does not ship the harness; chaos belongs in test files, not user code.

#### Scope: WS-frame outbound only

`__chaos` is a WebSocket-frame outbound chokepoint - it intercepts what the test harness sends to its connected WS clients, and only that. Transport-level traffic to anything else you've wired up alongside the adapter (an ioredis client for cross-instance pub/sub, a `pg` connection for `LISTEN/NOTIFY`, a NATS subscription, a custom HTTP backend) does NOT pass through `sendOutboundT` and is untouched by the harness.

This is intentional: each layer's chaos surface stays cohesive with what that layer actually owns. The adapter knows its WS wire and ships chaos for that. Each backend / extension knows its own wire and is the right place to wrap that wire's client.

#### Wrap your own transport for cross-wire chaos

For cross-wire fault injection, the `createChaosState` factory re-exported from `svelte-adapter-uws/testing` is the same primitive `__chaos` uses internally. Wrap any transport client with it and you get the same `__chaos({ scenario, dropRate, delayMs })` ergonomic, scoped to that client. The pattern is one helper:

```js
import { createChaosState } from "svelte-adapter-uws/testing";

// Wrap any transport client (ioredis, pg, NATS, fetch, ...) so its
// outbound calls become chaos-controllable from test code. Same shape
// as __chaos on the test platform, scoped to this one client.
function makeChaosClient(client, methodName = "publish") {
  const chaos = createChaosState();
  const original = client[methodName].bind(client);

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "__chaos") return (cfg) => chaos.set(cfg);
      if (prop !== methodName) return Reflect.get(target, prop, receiver);
      return async (...args) => {
        if (chaos.shouldDropOutbound()) return 0;
        const delay = chaos.getDelayMs();
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        return original(...args);
      };
    },
  });
}

// Test:
const redis = makeChaosClient(realRedisClient, "publish");
redis.__chaos({ scenario: "drop-outbound", dropRate: 0.3 });
// ... drive the system, assert it tolerates 30% Redis publish loss ...
redis.__chaos(null);
```

Composes across transports: `makeChaosClient(pgClient, 'query')`, `makeChaosClient(natsClient, 'publish')`, etc. Zero new adapter surface; downstream extensions that need cross-wire fault injection own their own wrappers.

The test server uses the same [subscription defaults](./hooks.md#wire-subscribe-authorization) as production. When the handler uses getters or a proxy for these hooks, the test server skips the startup notice so it can resolve the actual hooks at dispatch.

## Deterministic simulation

`createTestServer` runs your handler against a real server with real timing. When you need to reproduce a rare interleaving exactly - a drop that only matters when it races a subscribe, an ordering that only breaks under reorder - reach for `svelte-adapter-uws/sim`.

It drives the **same** wire dispatch over an in-memory server under a virtual clock and a seeded fault model, so a seed reproduces a run bit-for-bit: a seed plus a commit is the entire bug report.

```js run
import { runSim, replaySim } from "svelte-adapter-uws/sim";

const result = await runSim({
  seed: "my-seed",
  clients: 4,
  topics: ["room"],
  faults: { drop: 0.2, reorder: 0.6, maxJitterMs: 30 },
  handler: {
    subscribe(ws, topic) {
      return topic.startsWith("admin:") ? "FORBIDDEN" : null;
    },
  },
});

result.invariantViolations; // [] when bookkeeping stayed sound under the faults
result.clientFrames; // each client's decoded frames, in delivery order

// Re-run the exact same seed and assert the outcome reproduces bit-for-bit.
const replay = await replaySim(result);
replay.reproduced; // true
```

The scheduler models microtasks, timers and the check phase.
`setTimeout(0)` lands in a later timers phase so the publish and relay
coalescers group calls as in production.

- A seeded generator controls clocks, randomness, UUIDs and timers.
- The fault engine applies `drop`, `delayMs`, `reorder`, `duplicate` or
  `corrupt` to individual wire frames.
- Provide `scenario(api, { clients, topics })` to script traffic or omit
  it for the default connect, subscribe and publish sequence.
- With an `upgrade` hook and no application subscription hook, clients need a server grant by default. Pass `authorizeWireSubscribe: false` to `runSim` for public topics. The same option applies to each simulated worker.
- Use `runSimMany({ seeds, base })` to sweep a range of seeds.

For [delivery queue conformance](./protocol-conformance.md#recipient-delivery-queue-conformance),
use `createDeliveryQueueModel`, `runDeliveryConformanceTrace`,
`exploreDeliveryConformance` and `DELIVERY_CONFORMANCE_SCHEMA_VERSION`.
These test utilities run a bounded independent model, versioned trace
vectors, ten invariants at every step and a seeded explorer that minimizes
failing traces. They add no runtime dependency.

### Seed swarm

`runSimSwarm` runs many seeds and reports pass/fail with an exact reproduce key - the failing seed string is the entire local reproduce command. It owns no wall clock and reads no environment, so it stays deterministic; supply the seed range and let a CI runner stamp the wall-clock metadata.

```js run
import { runSimSwarm } from "svelte-adapter-uws/sim";

const { summary } = await runSimSwarm({
  count: 500, // 500 consecutive integer seeds...
  startSeed: 1, // ...from seed 1 (or pass an explicit `seeds` list)
  faultMode: "random", // fault a per-seed seeded subset (off | on | random)
  faultProfile: { drop: 0.25, reorder: 0.5, maxJitterMs: 30 },
  checkRatio: 0.05, // replay 5% of seeds and assert they reproduce
});

summary.ok; // false if any seed failed or a re-check did not reproduce
summary.firstFailingSeed; // e.g. '237' - reproduce with runSim({ seed: '237' })
summary.failingSeeds; // every failing seed
```

`faultMode` sets how fault injection is applied across the swarm: `'off'` runs each seed unfaulted, `'on'` layers `faultProfile` on every run, and `'random'` flips a per-seed seeded coin (`faultProbability`, default `0.25`) so one swarm covers both quiet and chaotic interleavings reproducibly.

`checkRatio` re-runs a deterministically-chosen fraction through `replaySim` so a determinism regression fails the swarm distinctly from an invariant violation. Each run also carries an 8-hex-char structural `fingerprint`: if it ever changes for a fixed seed, determinism has regressed.

Run `npm run sim:swarm` from a checkout of the adapter repository. The runner is absent from the published package. It reads the swarm config from the environment, stamps wall-clock metadata, writes a result JSON, and exits non-zero on any failure - the shape a scheduled CI job runs.

The recorded `gitCommit` defaults to the checkout's `HEAD`, since a seed reproduces a run only alongside the revision it ran against; set `GIT_COMMIT` to override it, which is what a detached or synthesised CI checkout should do:

```sh
DST_COUNT=1000 DST_FAULTS=random DST_CHECK_RATIO=0.05 \
  npm run sim:swarm        # writes sim-swarm-result.json; exit 1 on a failing seed
```

### Golden-set regression gate

The swarm proves each seed reproduces _itself_, but a code change that deterministically alters sim behavior still reproduces the new behavior - so the swarm passes it unnoticed. The golden gate pins the fingerprints to a committed baseline.

`buildSimGoldens` projects a swarm result into a corpus (per-seed `{ seed, weight, fingerprint, digest }` plus the swarm config the fingerprints are only comparable under); `checkSimGoldens` re-runs those seeds and fails when the weighted sum of drifted fingerprints exceeds a budget (default `0` - any drift on a weighted seed fails).

```js run
import {
  runSimSwarm,
  buildSimGoldens,
  checkSimGoldens,
} from "svelte-adapter-uws/sim";

// Bless a corpus from a clean swarm (a runner does this on --update):
const swarm = await runSimSwarm({ seeds: ["1", "2", "3"], checkRatio: 1 });
const corpus = buildSimGoldens(swarm, { swarm: { faultMode: "off" } });

// Later, gate HEAD against it:
const report = checkSimGoldens(
  corpus,
  await runSimSwarm({ seeds: ["1", "2", "3"] }),
);
report.ok; // false if any weighted seed's fingerprint drifted or a new seed failed
report.drifts; // [{ seed, weight, kind: 'changed'|'missing'|'unreproduced', golden, actual }], weight-desc
report.newFailures; // failed seeds that are not in the corpus
```

With a `checkRatio`, a seed whose replay gave another outcome is a drift of the kind `unreproduced`, or a new failure. An empty corpus is never `ok`, and neither is a swarm that ran no seed.

A per-seed `weight` sets how much its drift counts against `maxDriftWeight`; `weight: 0` is a watch-list seed (drift is reported but never gates). Run these commands from a checkout of the adapter repository. The published package omits both the runner and the committed corpus in `test/dst-goldens/`.

```sh
npm run sim:golden               # verify HEAD against test/dst-goldens/*.json; exit 1 on drift
npm run sim:golden -- --update   # regenerate + bless (refuses a broken or nondeterministic swarm)
```

An intentional behavior change is blessed by re-running `--update` and committing the corpus diff - the reviewable record of exactly what moved.

### Building blocks for custom harnesses

`runSim` is itself composed from exported primitives, so a downstream package can assemble its own deterministic harness - for example, drive `createTestServer` over the in-memory server on the same virtual clock - without the checkout scripts:

| Export | What it is and when to reach for it |
| --- | --- |
| `createSeededRng(seed)` | The seeded PRNG behind every sim decision: `float()`, `u32()`, `int(n)`, `bytes(n)`, `uuid()`. Reach for it to derive reproducible values inside a custom scenario. |
| `createScheduler({ startEpoch, tz })` | The virtual-clock scheduler that drives event-loop rounds (microtasks, then timers, then setImmediate) so batching behaves as in production. `run(maxRounds)` drives rounds until idle, `now()` reads the virtual clock, `pending()` counts refed callbacks, and `buildEnv(rng)` produces the runtime-seam env. |
| `createFaultEngine({ rng, faults })` | The seeded per-frame fault model: `plan(payload)` maps one outbound frame to its deliveries (possibly dropped, delayed, duplicated, or corrupted); `active` reports whether any fault is configured. |
| `createInMemoryApp({ scheduler, faultEngine, port })` | The in-memory uWS-shaped server: `ws`, `get`, `publish`, `numSubscribers`, `listen`, plus the sim-only `connect()` that returns a scripted client facade. |
| `createInMemoryUwsHelpers(app)` | The uWS helper bundle (`App`, `SSLApp`, socket helpers, compressor flags) `createTestServer` needs alongside the in-memory app. |
| `setRuntimeEnv(env, { force: true })` / `resetRuntimeEnv()` | Install / restore the runtime seam (clock, RNG, timers) the adapter runtime reads. Always restore in a `finally`. |
| `resetProcessEpoch()` | Re-latch the per-process generation token from the (seeded) RNG so subscribe/resume acks reproduce bit-for-bit across runs. The token is opaque - equality-only, never a timestamp. |
| `DEFAULT_SEED` / `FIXED_EPOCH` | The seed and virtual start epoch a run falls back to when `seed` / `startEpoch` are omitted. |

```js run
import {
  createSeededRng,
  createScheduler,
  createFaultEngine,
  createInMemoryApp,
  setRuntimeEnv,
  resetRuntimeEnv,
  resetProcessEpoch,
  DEFAULT_SEED,
  FIXED_EPOCH,
} from "svelte-adapter-uws/sim";

const rng = createSeededRng(DEFAULT_SEED);
const scheduler = createScheduler({ startEpoch: FIXED_EPOCH });
const faultEngine = createFaultEngine({ rng, faults: { drop: 0.1 } });
const app = createInMemoryApp({ scheduler, faultEngine });

// A raw uWS-shaped behavior, driven under the virtual clock.
app.ws("/ws", {
  open(ws) {
    ws.subscribe("room");
    ws.send("welcome");
  },
});

setRuntimeEnv(scheduler.buildEnv(rng), { force: true });
resetProcessEpoch();
try {
  const client = app.connect();
  await scheduler.run(10); // settle the synthesized upgrade + open
  app.publish("room", "tick");
  await scheduler.run(100); // deliver through the fault-gated channel
  client.texts(); // ["welcome", "tick"] minus any seeded drops
} finally {
  resetRuntimeEnv();
  resetProcessEpoch();
}
```

## Resource-leak harness

`svelte-adapter-uws/sim` also ships a reusable leak detector. Its core is a pure, deterministic trend kernel: give `detectGrowth` a numeric series (successive samples of some bookkeeping size) and it votes four ways - least-squares **slope**, total **delta**, **monotonic fraction**, and the fit's **r-squared** (`minRSquared`, off by default) - so a flat or sawtooth series is never mistaken for a leak, only a sustained climb is.

For resident-memory lanes, `LEAK_LANE_THRESHOLDS` supplies the shared window, sample, growth and retention limits; `judgeLeakLane(measurements)` reports failures and measurement health, and `judgeLeakLaneSelfCheck(verdict)` requires a planted leak to trip the growth gate itself. A usable clean verdict has no `failures` and no `health` entries.

```js
import {
  createResourceTracker,
  structuralResourceProbes,
  assertNoResourceGrowth,
} from "svelte-adapter-uws/sim";

// Trend the live sizes of your own registries across a churn workload.
const tracker = createResourceTracker(
  structuralResourceProbes({ mySubs, myRooms }),
);
for (const _ of cycles) {
  churn();
  tracker.sample();
}
assertNoResourceGrowth(tracker); // throws LeakError (with .leaks) if any series climbs
```

In the simulator, pass `leakProbe: true` to sample the server's structural sizes each step; the result carries a per-series `resourceGrowth`, and because the samples are structural (Map/Set sizes only) it stays inside the determinism gate - `replaySim` reproduces it bit-for-bit.

The bundled `churnScenario` (open+subscribe+publish+close cycles) is a ready workload: a healthy close path sheds every entry, so a clean run reports zero leaks and a regression that retains per-connection state surfaces as a climbing series.

```js run
import { runSim, churnScenario } from "svelte-adapter-uws/sim";

const r = await runSim({
  scenario: churnScenario,
  leakProbe: true,
  clients: 4,
});
r.resourceGrowth.every((s) => !s.leaking); // true when the close path is clean
```

### Measure resource growth on a real server

Run under `node --expose-gc`. Use `processResourceProbes({ forceGc })`
to track `heapUsed`, `rss`, `external`, `arrayBuffers` and active handle
and request counts.

`npm run test:leak` starts a built server and exercises it at a fixed
rate over keepalive connections. After each forced collection it waits
for the working set to stabilize before measuring. It checks all of the
following.

- Growth slope with a minimum R-squared.
- Independent error-rate and p95 latency growth limits.
- Retained heap and external memory after collections settle at both ends.
- Sockets still registered after all clients close and the cooldown ends.

A control run introduces a known leak and fails if the checks miss it.

For production, set `resourceGrowthAuditIntervalMs` in the WebSocket
options to emit a metric and a throttled warning without stopping the
process. Use `createResourceGrowthAuditor({ probes, intervalMs, onGrowth })`
from the same subpath to monitor your own probes.

---

## Running the adapter test suite

These commands require a clone of the adapter repository. The npm package
does not include the test apps or benchmarks.

```bash
npm test              # static checks and Vitest
npm run test:e2e      # Playwright
npm run test:coverage # unit and browser coverage
```

The first case in `test/crdt-upload-parts.test.js` starts a real server,
records 600 edits and checks the state after each upload of at most 4096 bytes.
The 15-second deadline includes startup and editing. The wait for the replicas
to agree still has its own four-second limit.

Use these commands to set up and check the checkout.

| Command               | What it does                                                                         |
| --------------------- | ------------------------------------------------------------------------------------ |
| `npm run bootstrap`   | Root deps if absent, the fixture's own deps, then the doctor                         |
| `npm run doctor`      | Whether this machine can prove anything; `--require-uws` makes a missing addon fatal |
| `npm run verify:fast` | The static gates                                                                     |
| `npm run verify:pr`   | Suite and simulation checks; see CONTRIBUTING.md for the additional hosted jobs       |
| `npm run verify:full` | `verify:pr` plus the Playwright e2e run (Chromium by default)                      |
| `npm run check:links` | Dead anchors and dead relative links in the shipped docs                             |

Unit tests cover store patterns, adapter options, plugin logic, client behavior, and the WebSocket test harness. They run in vitest with the `vmForks` pool.

`test/delivery-authorization-scopes.test.js` runs a source audit over the
production, test-server and Vite delivery paths. The audit follows local calls
and nested functions. It distinguishes a callback passed to a helper that
returns a wrapper and invokes it once per wrapper call from callbacks that can
run repeatedly in one operation; the latter remain required to hold one scope
for their fan-out.

With `REQUIRE_UWS=1`, run `npx vitest run test/cursor-out-of-view-real.test.js`
to check what new viewers receive. A viewer who joins while a cursor move
is queued gets the last sent position in the snapshot, then the update.
After another viewer receives that update, a new snapshot must already
contain the new position. The test records the snapshot separately because
the live position can change before the test reads it.
The viewer with a limited viewport waits for a pong on its own socket
before the test checks that no further moves reached it.

Two seeded tests print the number of frames they exercised. Run
`npx vitest run test/event-equivalence.test.js test/codec-equivalence.test.js`
to repeat them. The delivery test uses real WebSockets and compares each
client's ordered events and sequence numbers to a JSON reader. The codec
test compares Smooth, cell and cursor data with JSON, allowing float32
rounding for a state that contains only `x` and `y`. Declines and the
successful frames that follow them share the same dictionaries. When a
comparison fails, rerun the file from the start to reproduce the seed and
its preceding connection state.

Run `npx vitest run test/cursor-cluster-real.test.js` with `REQUIRE_UWS=1`
to check cursor delivery across two and four workers. A paused viewer can
still receive a whole write into its operating system's socket buffer.
The test fills it repeatedly, then asks a second connection on the same
worker to check the viewer's queued bytes. The two moves must each cause
a new skip. After reading resumes, the viewer must jump from the first
position to the latest one. A viewer on the mover's worker must receive
all three positions in order.

E2e tests start a real SvelteKit app (`test/fixture/`) with the adapter installed via `file:../..`. Playwright runs three projects.

- **dev** - `vite dev` with the Vite plugin. Tests SSR, static files, WebSocket pub/sub (via `ws` clients), and the real [client entry](../src/client.js) running in a browser.
- **prod** - `vite build` + `node build/index.js` through uWebSockets.js. Tests the same surface against the production runtime, plus health checks, 404 handling, video seeking and the client connection across network loss, tab visibility changes, navigation and page closure. Playwright keeps pages visible, so the background cases dispatch visibility events in the page.
- **waiting** - two built servers at capacity. Tests the waiting room and the refusal page with the waiting room disabled.

The coverage script collects V8 coverage from the [development server](../src/vite.js)
and [production handler](../src/runtime/handler.js). Chromium and Edge also report
coverage for the [browser client](../src/client.js) via Chrome DevTools Protocol.
Firefox and WebKit run the same tests without the browser profiler.

The cursor tests check for canvas transfer before opening the demo. When the
browser can transfer a canvas, the tests require the render worker to start
and stop. Otherwise they check the main thread paints the same movements
without a worker warning. Both paths sample pixels during interpolation and
after the cursor settles. The canvas reuse test also checks the initial
paint before removing the canvas. Removing it before the worker takes
control cancels startup.

Local runs use Chromium by default. Set `E2E_BROWSER` to `firefox`, `webkit`
or `msedge` to use another browser. The hosted `browsers` job runs Chromium,
Firefox and WebKit. The nightly schedule adds Edge when the workflow is on
the default branch. Playwright's WebKit uses the same
engine as Safari. To verify Safari itself, run the app in Safari.

The production video test reads the asset URL from the server-rendered page
and compares full and partial responses with the fixture bytes on every engine.
A separate playback test checks the local clip's checksum and loads it as a
blob first. Only an unsupported source at that step skips seeking and playback.
Serving a damaged clip or a wrong range still fails the HTTP checks.

Install the browsers before your first run. On Linux the second command also
installs the system libraries they need.

```bash
npm run bootstrap
npx playwright install --with-deps chromium firefox webkit msedge
E2E_BROWSER=firefox npm run test:e2e
```
