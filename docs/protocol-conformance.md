# Lantean protocol conformance index

[README](../README.md) | [wire protocol](../PROTOCOL.md) |
[protocol schema](../protocol.schema.json) | [test vectors](../test-vectors/README.md) |
[minimal Core client](../examples/minimal-client.mjs) |
[release history](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/CHANGELOG.md)

This is the traversal map for implementing or auditing the Lantean wire. It
does not define another protocol surface: normative prose remains in the
[wire protocol](../PROTOCOL.md), while the schema, vectors, example, reference
implementation, and CI proofs below make that prose executable.

## Choose the artifact for the task

| Task | Start here | What it establishes |
| --- | --- | --- |
| Decide what a peer MUST send or accept | [Wire protocol](../PROTOCOL.md) | The normative framing, lifecycle, capability, failure, and conformance-class contract. |
| Validate a JSON frame | [Protocol schema](../protocol.schema.json) | The machine-readable control-frame and data-event union, plus the carriage constants at their own wire status. |
| Replay known-good and known-bad bytes | [Test-vector index](../test-vectors/README.md) | Canonical JSON, binary, relay, and WebTransport reliable-stream transcripts. |
| Bootstrap a third-party implementation | [Minimal Core client](../examples/minimal-client.mjs) | A dependency-free JSON-only implementation of the Core class. It is an example, not a replacement for the normative protocol. |
| Compare client behavior | [Reference client](../src/client.js), its [connection](../src/client-connection.js) and [topic plane](../src/client-topics.js) | The shipped browser implementation, including negotiation, reconnect, resume, and binary dispatch. |
| Compare server behavior | [Wire primitives](../src/runtime/wire.js) and [runtime handler](../src/runtime/handler.js) | The shipped production encoder, decoder, and connection lifecycle. |
| Compare non-production behavior | [Vite surface](../src/vite.js) and [testing surface](../src/testing.js) | Development and in-process implementations that are required to speak the same wire. |
| Inspect the executable proof | [Protocol/schema test](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/test/protocol-schema.test.js), [minimal-client test](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/test/minimal-client.test.js), and [relay oracle](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/test/relay-oracle.test.js) | Schema/vector validation, real-server Core behavior, and byte-exact relay output. These repository-only tests are intentionally not part of the npm package. |
| Inspect when the proof runs | [CI workflow](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/.github/workflows/test.yml) | The hosted environment and blocking suite invocation. |

Relative links above name files that ship in the npm package. Repository-only
proofs use stable source links so the packaged copy of this index never points
at a file that is absent from the tarball.

## Conformance workflow

1. Choose the highest cumulative class you intend to claim from
   [protocol section 13](../PROTOCOL.md#13-conformance-classes): Core, Batch,
   Flow-controlled, or Binary. Capability tokens remain independently
   negotiable; a class claim does not authorize an unadvertised token.
2. Implement the normative sections named by that class. JSON fallback remains
   required even for a Binary implementation.
3. Validate captured JSON frames against
   [the schema](../protocol.schema.json), then replay every applicable valid and
   invalid corpus listed in the [vector index](../test-vectors/README.md).
4. Exercise reconnect, resume, refusal, malformed input, and unknown-version
   behavior against an independent server or client. Matching only successful
   example frames is not a conformance claim.
5. Record the protocol revision, claimed class, transport binding, capability
   tokens, Node/runtime versions, and exact vector revision with the result.

The WebTransport datagram lane is not Core. A datagram-only implementation
claims only [section 14](../PROTOCOL.md#14-the-webtransport-binding-the-game-lane-over-quic-datagrams).
A reliable-stream implementation carries the same inner classes and also
satisfies [section 15](../PROTOCOL.md#15-the-webtransport-reliable-stream-binding).

## Run the repository proofs

From a clean repository checkout with the pinned Node release and dependencies
installed:

```bash
npm run doctor -- --require-uws
npm exec vitest -- run test/protocol-schema.test.js test/minimal-client.test.js test/relay-oracle.test.js
```

The doctor command matters: `uWebSockets.js` is optional at install time, and a
missing native addon otherwise turns real-runtime suites into skips outside CI.
The focused command writes no conformance certificate or golden replacement;
its stdout is evidence for the exact checkout only. Run the normal static gate
and full suite before proposing a protocol change:

```bash
npm run check
npm test
```

## Interpretation limits

- The schema proves structural validity, not legal sequencing, authorization,
  delivery, or application-payload meaning.
- Vectors prove exact named cases, not every state-machine transition. Invalid
  vectors are as important as valid examples.
- The minimal client proves Core behavior only. It deliberately does not claim
  Batch, Flow-controlled, Binary, or either WebTransport binding.
- Source agreement is supporting evidence, never permission to contradict a
  normative MUST or silently edit a frozen shape.
- Passing against one checkout establishes that checkout and environment. A
  reusable result must identify revisions and must not hide skipped native
  tests.

When any companion disagrees with the normative document, treat the result as
a protocol defect: do not choose whichever artifact is most convenient.

## Recipient delivery-queue conformance

`runSim` and `replaySim` verify wire-level subscription bookkeeping and whole-run
delivery monotonicity over `createInMemoryApp`, whose sockets always report
`getBufferedAmount() === 0` and do not model transport backpressure blocking,
mid-authorization policy revisions, exact deadline equality (`now === deadline`),
per-frame payload reference release, or late-callback isolation across recipient
replacement.

`svelte-adapter-uws/sim` fills that semantic gap inside the same simulation and
conformance structure via `createDeliveryQueueModel`, `runDeliveryConformanceTrace`,
`exploreDeliveryConformance`, and the portable versioned trace corpus in
[`test-vectors/delivery-authorization-traces.json`](../test-vectors/delivery-authorization-traces.json)
(`DELIVERY_CONFORMANCE_SCHEMA_VERSION = 1`).

### Frozen linearization points and revocation guarantee

1. **Inline admit (L1):** With no held frames and an empty transport buffer
   (`bufferedBytes === 0`), an application frame invokes the policy synchronously:
   `true` transmits inline, a thenable holds the frame and arms one deadline
   timer at `now + timeoutMs`, and any refusal (`false`, throw, invalid result,
   unattributed frame) fails closed (`1013` for denial, `1011` for failure).
2. **Queued admit and bound (L2):** Once any frame is held or `bufferedBytes > 0`,
   the admission check is `bufferedBytes + pendingAccountedBytes <= maxPendingBytes`
   (strict `>` drops with status `2`; one async frame on an empty queue and empty
   buffer always admits once). Application text frames are charged `2 * size + 128`
   bytes; binary and control frames are charged `size + 128` bytes. Control frames
   never invoke policy, transmit directly when nothing is held, and queue strictly
   FIFO behind held frames once a queue exists.
3. **Revocation guarantee (L3):** Every held application frame is decided at
   dequeue time when `bufferedBytes === 0` immediately before transport handover.
   An asynchronous approval that lands while `bufferedBytes > 0` is discarded and
   re-decided against the current policy revision on drain.
4. **Deadline equality (L4):** Decision and graceful-end timers do not fire at
   `now < deadline` and fire at exact equality `now === deadline`, closing the
   connection with `1011` (`timeout`) and discarding all held entries.
5. **Reentrancy and replacement (L5):** Operations issued inside a synchronous
   policy callback run in FIFO order after the enclosing operation finishes and
   never invoke `ws.send()` on a closed socket. Late callbacks (`resolve`,
   `reject`, `drain`) after close, timeout, or recipient replacement never revive
   a closed queue or affect a replacement connection.

### Experiment card

- **Question:** Does `src/runtime/utils/delivery-authorization.js` satisfy all 10
  recipient-queue invariants (`no-send-closed`, `no-overtake`, `fail-closed`,
  `admission-and-cleanup`, `no-late-revival-or-cross-talk`, `payload-ref-once`,
  `deadline-equality`, `control-fifo`, `no-double-settlement`, `safe-diagnostics`)
  and match an independent bounded reference model across the 7 portable initial
  traces and bounded seeded action histories?
- **Pins:** `svelte-adapter-uws@0.6.0-next.98`, `DELIVERY_CONFORMANCE_SCHEMA_VERSION = 1`,
  [`test-vectors/delivery-authorization-traces.json`](../test-vectors/delivery-authorization-traces.json),
  `createScheduler` virtual clock (`FIXED_EPOCH = 1700000000000`).
- **Contract:** Frozen linearization points L1-L5 above, synthetic payloads only.
- **Oracle provenance:** `createDeliveryQueueModel` in `src/sim.js`, written
  independently from the specification with zero shared implementation code with
  `src/runtime/utils/delivery-authorization.js`.
- **Workloads:** 7 portable initial traces (async close + late allow/drain,
  blocked transport FIFO + control frame drain, policy change + delayed approval,
  exact pending-byte limit boundary + deny cleanup, reject/throw/exact-deadline
  timeout + secret-redaction check, reentrant enqueue/close, recipient
  replacement + old callback) plus 120 bounded seeded histories (up to 18 actions
  each over `maxPendingBytes` in `[224, 384, 512]`, `timeoutMs` in `[10, 25, 50]`,
  `closeOnOverflow` in `[false, true]`).
- **Held-out cases:** Zero-byte binary and control frames, exact `deadline - 1`
  versus `now === deadline` transition, reentrant enqueue/close closed-socket
  guard, and a planted-bug mutant SUT verifying delta-minimization catches and
  shrinks discrepancies while retaining the original failing history alongside
  the minimized one.
- **Budget:** Deterministic virtual-clock run in under 2 seconds with zero network
  or filesystem I/O during execution.
- **Acceptance:** 7/7 initial traces and 120/120 bounded seeded histories pass
  with `"no discrepancy within the declared scope"`; planted mutant fails and
  shrinks to a reproducible minimal history.
- **Result:** The first oracle run caught a genuine `no-send-closed` defect in
  `src/runtime/utils/delivery-authorization.js` where closed sockets still
  received `ws.send()` on inline policy self-close and deferred reentrant sends
  (plus `drain()` returning `true` on an async-close failed backlog). After
  fixing those paths to throw without calling `ws.send()`, all 7 initial traces,
  all held-out boundary cases, and 120/120 bounded seeded histories report
  `"no discrepancy within the declared scope"`.
- **Next decision:** Replay the same `test-vectors/delivery-authorization-traces.json`
  corpus through `runDeliveryConformanceTrace(..., { sutFactory })` in the `ws`,
  `bunserve`, and `svelte-adapter-uws-cpp` follower suites to verify cross-runtime
  conformance before widening the action vocabulary.
