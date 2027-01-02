# Benchmark reproduction index

[Performance measurements](../docs/performance.md#performance) |
[deterministic CI budgets](../docs/performance.md#deterministic-ci-io-budgets) |
[contributor verification](../CONTRIBUTING.md#what-to-run-before-you-propose-a-change)

This directory contains repository-only performance experiments. It is not in
the npm package: these programs need source, development dependencies, local
ports, and sometimes a native addon or browser. Run every command below from
the repository root after `npm ci`. Output is written to stdout; no command is
supposed to rewrite a source file or a committed golden.

## Which command reproduces which claim

| Claim or question | Exact command | Output | Interpretation limit |
| --- | --- | --- | --- |
| What one page, message or connection costs, on every path and for every adapter | `node bench/paths/run.mjs --server-cpus <cpus> --client-cpus <cpus>`, then `node bench/paths/table.mjs bench/paths/work/results.jsonl` | instructions, CPU time, system calls and bytes for one unit of work, for two published versions of this adapter, an identical control, `svelte-adapter-ws`, `svelte-adapter-bunserve`, uWebSockets.js without an adapter and a C program | Linux with `perf` only. Counts hold on a busy machine too, times need an idle one. [How it measures](./paths/README.md). |
| HTTP adapter overhead by layer | `node bench/run.mjs` | requests/s, average and p99 latency, and deltas from bare uWS | Wall-clock, loopback, synthetic fixed responses; compare matched runs on one idle host. |
| HTTP and WebSocket comparison tables | `node bench/run-compare.mjs` | adapter/uWS/Node HTTP rows plus uWS/adapter/ws/socket.io delivery | Saturation on loopback is not an Internet workload or a general library ranking. Fan-out below the expected ratio means the sender outran delivery. |
| WebSocket implementations only | `node bench/run-ws-only.mjs` | sent/received rates and fan-out ratio for four servers | Treat received messages/s with the fan-out ratio; sent rate alone is not throughput. |
| Old versus optimized adapter WebSocket handler | `node bench/run-ws-compare.mjs` | old/current delivered messages/s | Historical code copies isolate one change; they are not supported server implementations. |
| Anonymous SSR render deduplication | `node bench/run-dedup.mjs` | renders per 200-request burst and reduction ratio | Proves same-key coalescing under the fixture's 5 ms delay, not end-user latency or personalized-route safety. |
| HTTP change A/B | `node bench/run-ab.mjs 4b-ssr-nodedup.mjs 4c-ssr-dedup.mjs 6 5` | alternating median/stddev requests/s and p99 | Replace both filenames only with HTTP servers that honor `PORT`; a delta inside baseline variation is noise. |
| WebSocket change A/B | `node bench/run-ws-ab.mjs 24-ws-adapter-uws.mjs 24-ws-adapter-uws-variant-dataview.mjs 5 6 50` | alternating median/stddev delivered messages/s | Both servers must implement the same adapter protocol and honor `PORT`; preserve client count and duration across comparisons. |
| Cursor binary decode claims | `node bench/micro-wire-decode.mjs` | JSON/v1/v2 bytes and median decode nanoseconds | CPU microbenchmark after warm-up; it excludes network, rendering, and compression. |
| Cursor encode/fan-out crossover | `node bench/encode-crossover.mjs` | per-subscriber CPU ratios and bytes/frame | A synthetic steady-state room; choose wire policy from CPU and bytes together, not one column. |
| Real compressed wire-size claims | `node bench/ws-compression-ab.mjs` | raw and TCP-observed bytes/frame for binary and JSON | Local negotiated permessage-deflate; proxy, TLS, dictionary history, and application payloads can change the result. |
| Smooth replay cost | `node bench/35-smooth-replay-ab.mjs` | nanoseconds per acknowledgement and replayed command | Pure steady-state predictor work; excludes transport and rendering. |
| CRDT merge/flush/compaction claims | `node bench/micro-crdt-apply.mjs` | nanoseconds/op, flush bytes, and explicit gates | Synthetic Yjs documents; data shape and edit locality matter in applications. |
| Accept-Encoding decision inside the static and single-chunk SSR lanes | `node bench/38-content-coding-lanes-ab.mjs` | requests/s and p99 per arm under a browser's Accept-Encoding, one route per arm, alternating every round: the replaced substring test, the shipped weighted decision, and the shipped decision loaded a second time as the control, for each lane; plus the built `serveStatic` when the fixture is built | Both lanes are transcriptions of the shipped 200 paths with only the selection swapped; read each arm against its lane's control, and treat a delta inside the control's spread as noise. Loopback saturation on synthetic bodies, not a page's real cost. |
| Request-framing guard ahead of the built static lane | `node bench/39-request-framing-guard-ab.mjs` | requests/s per arm serving one asset through the built `serveStatic`, alternating every round: no guard, the shipped one-lookup guard, both framing headers, a walk of the header list, that walk with a length gate, and no guard a second time as the control | Only the walk sees a framing header sent empty or twice, and it costs about 8% of every asset request across both runs recorded in the file, so one lookup runs in front of every route and those two shapes are refused only where the whole header set is read and acted on. The two lookup arms are within a few percent of each other and of the control, so read them as a pair rather than apart. Read any arm inside the control's drift as unchanged. Loopback saturation on one asset, not a page's real cost. |
| Request-target check ahead of the built static lane | `node bench/40-request-target-guard-ab.mjs` | requests/s per arm serving one asset through the built `serveStatic`, alternating every round: no check, the path read the lane makes anyway, the shipped query read and scan, and no check a second time as the control | The check measured inside the control's drift on every quiet run recorded in the file; a run taken while other work used the host is not evidence either way. Loopback saturation on one asset, not a page's real cost. |
| One header walk in place of the static lane's lookups | `node bench/41-static-header-walk-ab.mjs` | requests/s per arm through the built `serveStatic`: the shipped framing lookup and seven header lookups, one `req.forEach` collecting the same nine values, and the lookups a second time as the control | The walk costs about as much as bench/39 priced it on top of the lookups, so replacing them saves nothing; read the walk against the control, not against zero. Loopback saturation on one asset. |
| Resolution gate on rendered requests | `node bench/42-resolution-gate-cost.mjs` | ns per call on six paths and their mix, for the gate before and after the exact-mount change, each with and without a mounted admin route, and the old gate a second time as the control | Pure path work against the shipped route registry; excludes the request, the render and the network. A dot segment is the one shape that still pays the URL parse. |
| Host check in the request origin, and the same-origin Origin check | `node bench/43-origin-host-check-cost.mjs` | ns per call: the old `get_origin` body, the shipped `originFromHeaders`, and the old body again as the control, without and with the three proxy headers, beside `new Request()` alone for scale; then the old and shipped `isOriginAllowed` and a control | The check is tens of nanoseconds per rendered request against microseconds for the Request alone; the Origin check runs once per upgrade or auth POST. Pure header-string work, no sockets. |
| Many small messages to many readers, by the place they are published from | `node bench/hook-publish/run.mjs old=<build> new=<build> again=<old build>` | Per rate and build: messages/s that arrived, p50/p99 from the moment a message was due, CPU per message, and with `PERF=1` the writes and instructions for one delivered message | Linux, loopback, one server process. Read a difference against `again`, the old build a second time. A build that falls behind stops at that rate. |
| Work of a start | `node bench/start.mjs` | instructions, or CPU time without `perf`, until the built fixture listens; name build folders of one app to compare versions | Everything the process loads, without the page that is warmed up afterwards. Seven starts differ by about one percent. |
| Requests in flight, Set against the shipped list | `node --expose-gc bench/micro-request-signals-ab.mjs` | bytes of a finished request that outlive a collection of the young generation, the longest such collection, and ns for a request to enter and leave, with 1, 20 and 200 in flight and the Set again as the control | The bytes repeat within 5 percent, the pauses do not. A request stands for 1 kB here; a real one holds more, and other code can keep it alive too. |
| Publish-egress ledger reclamation and eviction policy | `node bench/37-egress-ledger-ab.mjs` | ns per publish, median and p90, on four ledger shapes, plus an independent enforcement oracle | The clock advances every publish on purpose: a frozen intra-window clock gives every resident window the same start and flatters any reclamation design. Read each arm against the CONTROL column, not against zero - the control is the same module loaded twice, so its spread is that shape's noise floor, and it has run as wide as 22%. |

The normal test gate does not consume these timings. It uses deterministic
operation counts in [`test/io-budget.test.js`](../test/io-budget.test.js) so a
slower CI runner cannot turn noise into a regression. Benchmark evidence may
support a change, but never replaces correctness, static checks, or the full
suite.

## Environment record

Record this beside any number you cite:

- repository revision or patch identity and whether the worktree was dirty;
- `node --version`, `npm --version`, operating system, architecture, CPU, and
  power profile;
- exact command and every non-default argument or environment variable;
- native-addon availability (`npm run doctor -- --require-uws` for a native
  profile), browser/headless mode for browser profiles, and client counts;
- warm-up/round counts, background-load posture, and the complete stdout,
  including variation and fan-out/recovery checks;
- the error, timeout, and non-2xx counts the runner printed beside the
  number. The autocannon runners surface these per row and mark any row
  with a nonzero count (or a failed server start) as not comparable; such
  a row is a failure artifact, never a publishable result, and a number
  cited without its counts cannot be told apart from one.

Use the Node release pinned by `.nvmrc`. Close competing workloads and keep the
power profile fixed. Do not compare results from different machines, Node
majors, browser modes, virtualization layers, or thermal states as if they were
an A/B. The runners use loopback ports (normally 9001, 9002, or 9100-9120); set
the script's documented `PORT` only when a default is occupied, and record it.

Environment labels used below:

- **JS**: pinned Node plus `npm ci`; no listening native server.
- **native**: JS plus a successful `npm run doctor -- --require-uws` and free
  loopback ports.
- **load**: native plus `autocannon`; use an idle, fixed-power host.
- **browser**: JS plus the Playwright Chromium installed by the repository
  bootstrap; headed and headless results are different profiles.
- **GC**: JS with the exact `--expose-gc` flag shown.

## Complete profile catalog

Every directly runnable profile is listed here. Defaults are part of the
command; if you change them, the changed command is the profile identity.

| Profile | Exact command | Environment | Output and limit |
| --- | --- | --- | --- |
| Publish-batched fan-out shapes | `node bench/27-publish-batched-ab.mjs` | native | Delivered messages/s for large-same, medium-over, and small-disjoint; local testing surface and synthetic subscribers. |
| Per-key throttle fairness | `node bench/28-throttle-per-key-ab.mjs` | JS | Fast/slow-user delivery percentages; deterministic algorithm model, not scheduler or network timing. |
| Cursor coalescing | `node bench/29-cursor-coalesce-ab.mjs` | JS | ns/update plus publish/byte reductions; timing is local, counts are the stronger evidence. |
| Cursor position processing and roster renewal | `node bench/micro-cursor-roster.mjs <base-commit>` | JS | Compares the working tree with the specified Git baseline on the same cores. A second baseline run measures timing variance. |
| SSR response bytes retained by slow waiters | `node --expose-gc bench/ssr-waiter-memory.mjs` | native | Measures ArrayBuffer memory while the built fixture holds writes for one leader and 64 waiters, then checks the response bytes. |
| Cursor viewport culling | `node bench/30-cursor-viewport-cull-ab.mjs` | JS | Entry and byte reductions, scan/index crossover and lazy-gate frames on a seeded synthetic board. Add `--lazy-gate` to run only scenario 3. |
| Non-advertising publish path | `node bench/31-gateless-publish-ab.mjs` | native | median/stddev publishes/s for all built-in shapes; compare against a matched baseline build. |
| Cursor renderer | `node bench/33-cursor-render-browser.mjs` | browser | Canvas/WebGL ms/frame and 1K-cursor bars; headless software/GPU selection is not headed production GPU behavior. Use `--headed` as a separately recorded profile. |
| Smooth interpolation | `node bench/34-smooth-straddle-ab.mjs` | JS | microseconds/frame and ns/entity; pure sampling without DOM, network, or game work. |
| Smooth reconciliation | `node bench/35-smooth-replay-ab.mjs` | JS | ns/ack and ns/replayed command; fixed steady-state windows. |
| Smooth ingest record decision | `node bench/36-smooth-ingest-record-ab.mjs` | JS | Median ns/command and encoded bytes for current objects, a fixed accessor, and flat integers through the current codec; the printed 70% gap-closure decision applies only to the synthetic command corpus. |
| Upgrade admission overhead | `node bench/admission-upgrade-overhead.mjs` | native | live upgrade/open/close rates for accept paths; `CYCLES` and `LANES` alter the profile. |
| Wire encode crossover | `node bench/encode-crossover.mjs` | JS | CPU ratios and frame sizes by subscriber count; synthetic stable dictionary state. |
| Duplex request body | `node bench/streamed-request-body.mjs` | Native | Median milliseconds for a 64 KiB upload echoed in two chunks over one keep-alive connection. The second chunk is sent after the first response bytes arrive. |
| Fatal-guard success path | `node bench/micro-assert-fatal-hotpath.mjs` | JS | alternating median/stddev and slowdown; success branch only. |
| Subscribe-batch landing policy | `node bench/micro-batch-landing-policy-ab.mjs` | JS | ns/frame for inline versus routed checks; armed/no-denial path only. |
| Subscription index churn | `node bench/44-subscription-churn-ab.mjs` | JS | ops/s and allocation deltas for single-member and shared-room subscribe/unsubscribe churn against a matched baseline. |
| CRDT map transaction memory | `node bench/crdt-transaction-memory.mjs` | JS | Heap change before and after collection in bytes, peak process RSS in KiB. |
| CRDT apply/diff/compaction | `node bench/micro-crdt-apply.mjs` | JS | ns/op, bytes, and gates; synthetic Yjs corpus. |
| Cursor feed boundary | `node bench/micro-cursor-feed-boundary.mjs` | JS | feed-boundary cost/reduction reported by the script; local synthetic scheduling. |
| Cursor microtask defer | `node bench/micro-cursor-microtask-defer.mjs` | JS | update fragmentation and bulk sizes; Promise turns model uWS dispatch but are not uWS. |
| Origin helper extraction | `node bench/micro-origin.mjs` | JS | alternating helper medians/stddev; valid hot-path inputs only. |
| Presence wire | `node bench/micro-presence-wire.mjs` | JS | raw JSON/binary size and codec timing; compressed results belong to the live compression profile. |
| Accept-Encoding decision | `node bench/micro-accept-encoding-ab.mjs` | JS | ns per decision, median and p90, on eight header shapes (the browser lists, `gzip, deflate`, absent, a weighted list, a `q=0` refusal, a wildcard): the replaced substring test, the shipped weighted decision, and the shipped module loaded a second time as the control. Every arm is warmed on every shape and then timed round-robin. The weighted, refusal and wildcard shapes were decided wrongly by the substring test, so their column is a cost of correctness rather than a regression; read the browser rows against control. |
| Per-connection slot write | `node bench/micro-userdata-slot-write-ab.mjs` | JS | alternating ways to put a runtime slot on the connection's userData - bare assignment, `defineProperty` per write, declared once at open, an object literal, a spread template, `defineProperties`, and a null prototype - priced separately for connection open, later state transitions, and the per-message read. `assign` runs twice and the second run is the control arm; arms are timed round-robin after a warmup because timing them one after another leaves the first with a monomorphic call site and every later one megamorphic. Plain objects, no sockets: the object a live connection gets is built by the native addon and inherits from `uWS.WebSocket`. |
| Publish after the contract check | `node bench/contract-check-publish.mjs` | native | CPU time of a publish on the built server before and after `assertPlatformContract()`, which every bus calls when it starts. Fails when the check made publishes dearer. |
| Memory of an open connection | `node --expose-gc bench/connection-memory.mjs --limit 2000` | bytes on the server's heap for one connection that said hello and does nothing; exit code 1 above the limit | The heap only, not the buffers of uWebSockets.js and the kernel. Two runs differ by less than 10 bytes, another number of clients gives another value. |
| Publish option capture | `node bench/micro-publish-capture-ab.mjs` | JS | alternating live-read versus one-read-capture option handling around the publish-lane sequence resolution; local synthetic topics, no sockets. |
| Publish codec gate | `node bench/micro-publish-codec-overhead.mjs` | JS | publish-path codec/no-codec timing and bytes; no sockets. |
| Resume-cutover publish guard | `node bench/micro-publish-resume-guard-ab.mjs` | JS | alternating publish-path cost; synthetic state distribution. |
| Relay marker read | `node bench/micro-relay-marker-ab.mjs` | JS | alternating string-key, Symbol-key and identity-token marker resolution on the publish lane, per option shape; the shape where no variant reads a property is the control arm. |
| Relay receive path | `node bench/micro-relay-receive-ab.mjs` | native | live fan-out receive variants and rates; loopback, fixed synthetic envelope. |
| Rate-limit consume | `node bench/micro-ratelimit-consume-ab.mjs <base-commit>` | JS | Resident allowed calls for IP, function-key and tenant-scoped buckets. Base and control load the same Git archive, and candidate uses the working tree. Each arm and round uses a fresh process. Add `--smoke` for one bounded run with allowance checks and no timing output. |
| Request construction | `node bench/micro-request.mjs` | JS | `Request` construction cost; isolated primitive, not SSR latency. |
| Sequence stamping | `node bench/micro-seq-stamp-ab.mjs` | JS | alternating sequence-path cost; local synthetic topics. |
| Observed-sequence record | `node bench/micro-seq-seen-record-ab.mjs` | JS | alternating bare-set versus membership-reporting max-seen record inside a publish proxy; the fresh-topic shape is held at a small count on purpose, because a larger one measures `Map` growth rather than the record. |
| Observed-maximum guard | `node bench/micro-seq-monotone-stamp-ab.mjs --arm=legacy\|gated\|ungated` | JS | prices the monotone-max compare on the counter arm against the bare write it replaced, inside a publish proxy. Run ONE ARM PER PROCESS and compare across runs: an earlier single-process version of this file reported a cost near three times the real one, because the arms shared inline caches. The hot-topic delta is around a percent with the arms crossing over between runs, so a single run cannot separate them. |
| Delivered-sequence tracker | `node bench/micro-seq-tracker.mjs` | JS | marginal tracker/fan-out cost; no production multiworker IPC. |
| Batch entry reads | `node bench/micro-wire-batch-alias-ab.mjs` | JS | alternating per-entry read shapes at 1/8/64 entries, and the seq contract through the shipped resolver against a hand-inlined copy, over entries with and without a seq; run-to-run spread exceeds the A/B delta, so treat a single run as inconclusive. |
| Batch commit report | `node bench/micro-wire-batch-commit-ab.mjs` | JS | the stateless batch reroute with and without the onCommit report at 1/8/64 entries, beside an identical control copy, called with realistic options; reads within the control arm's spread. |
| Per-viewer batch pinning | `node bench/micro-send-wire-batch-ab.mjs` | JS | alternating `sendWireBatch` payload-pinning shapes at 1/8/30/64 entries, on the JSON-only and binary paths separately; the JSON-only figures sit inside run-to-run spread because `JSON.stringify` dominates them, so read the binary column for the copy the change removes. |
| Smoother allocation | `node --expose-gc bench/micro-smooth-alloc.mjs` | GC | allocation/heap deltas; garbage collection and heap accounting are runtime-sensitive. |
| Replay allocation | `node --expose-gc bench/micro-smooth-replay-alloc.mjs` | GC | allocation/heap deltas by replay window; same GC caveat. |
| Subscribe try/catch | `node bench/micro-subscribe-trycatch.mjs` | JS | alternating exception-wrapper overhead; successful call path only. |
| Symbol versus string slot | `node bench/micro-symbol-vs-dunder.mjs` | JS | alternating access timing; engine-specific microbenchmark. |
| Shared utility extraction | `node bench/micro-utils.mjs` | JS | helper median/stddev, delta, and accumulator parity; a sub-percent delta is usually noise. |
| Cursor wire decode | `node bench/micro-wire-decode.mjs` | JS | bytes and decode ns/frame; warmed CPU-only frames. |
| Wire fan-out | `node bench/micro-wire-fanout.mjs` | JS | encode CPU and bytes/publish by subscriber count; no sockets or compression. |
| Pressure sampler bound | `node bench/pressure-sampler-micro.mjs` | JS | capped/uncapped microseconds/tick and growth ratio; synthetic connection objects. |
| Relay ring | `node bench/relay-ring-ab.mjs` | JS | primary-to-consumer transfer timing by variant; worker-thread model, not network IPC. |
| Relay frame admission | `node bench/relay-frame-admission-ab.mjs` | JS | best-of-round flush throughput with the sender frame ceiling on and off; the flush is driven synchronously through the injectable timer seam, so it isolates the admission branch and is not end-to-end relay timing. Repeat invocations - the per-invocation delta sits inside run-to-run spread. |
| Runtime clock/timer helpers | `node bench/runtime-overhead.mjs` | JS | ns/op and overhead gate; timer arm/clear cost is informational. |
| Compressed bytes on live uWS | `node bench/ws-compression-ab.mjs` | native | TCP-observed bytes/frame; loopback compression history and payload corpus constrain it. |
| Compression CPU scaling | `node bench/ws-compression-cpu.mjs` | native | microseconds/publish by mode and subscriber count; synchronous loop isolates server work and is not end-to-end latency. |
| Fan-out overload recovery | `node bench/ws-fanout-recovery.mjs` | native | buffered bytes, backpressured connections, recovery time, and close posture; loopback timing can vary, especially the optional close observation. |

### Messages published in a hook

`bench/hook-publish/app` is a small app that publishes from a message hook, a
subscribe hook, a timer and an HTTP handler. Copy it once for each build to
compare, run `npm install` and `npm install svelte-adapter-uws@<version or
tarball>` in the copy, then `npx vite build`. `ADAPTER=svelte-adapter-ws` or
`ADAPTER=svelte-adapter-bunserve` in front of the build makes one of those, and
`bun=<build>@<path to bun>` starts it with Bun. Every step sends at a fixed rate
whether the server keeps up or not, so a server that cannot shows it in the p99.
The other settings are at the top of `run.mjs`.

### Memory during repeated map writes

`node bench/crdt-transaction-memory.mjs` compares a plain Yjs document with an
offline client channel. Each row runs in a fresh process. It writes 500 to 4,000
numbers to the `progress` key, either in one transaction or in batches of
100. Each run checks the last value and verifies that the channel made no
sync or update requests.

`heap` is the change in used JavaScript heap immediately after editing.
`retained` is the change after forcing collection with the document still
open. Neither measures peak heap or cumulative allocation. `peakKiB` is the
highest process RSS from startup through editing. The `gc` column controls
Yjs history collection independently of the JavaScript collector.

## Runner-owned fixtures

The following files are components, not independent claims. Starting one alone
only opens a server or client and does not produce a comparable result. The
right-hand command is the exact orchestrator that owns its lifecycle.

| Component | Use through |
| --- | --- |
| [`1-baseline-uws.mjs`](./1-baseline-uws.mjs), [`2-baseline-cork.mjs`](./2-baseline-cork.mjs), [`3-static-sim.mjs`](./3-static-sim.mjs), [`4-ssr-sim.mjs`](./4-ssr-sim.mjs), [`5-request-only.mjs`](./5-request-only.mjs), [`6-async-overhead.mjs`](./6-async-overhead.mjs), [`7-header-iter.mjs`](./7-header-iter.mjs) | `node bench/run.mjs` |
| [`10-node-baseline.mjs`](./10-node-baseline.mjs), [`11-node-polka-sirv.mjs`](./11-node-polka-sirv.mjs), [`12-node-ssr-sim.mjs`](./12-node-ssr-sim.mjs) | `node bench/run-compare.mjs` |
| [`4b-ssr-nodedup.mjs`](./4b-ssr-nodedup.mjs), [`4c-ssr-dedup.mjs`](./4c-ssr-dedup.mjs) | `node bench/run-dedup.mjs` |
| [`20-ws-uws.mjs`](./20-ws-uws.mjs), [`21-ws-socketio.mjs`](./21-ws-socketio.mjs), [`22-ws-ws.mjs`](./22-ws-ws.mjs), [`23-ws-bench-client.mjs`](./23-ws-bench-client.mjs), [`24-ws-adapter-uws.mjs`](./24-ws-adapter-uws.mjs) | `node bench/run-ws-only.mjs` or `node bench/run-compare.mjs` |
| [`25-ws-adapter-uws-old.mjs`](./25-ws-adapter-uws-old.mjs) | `node bench/run-ws-compare.mjs` |
| [`24-ws-adapter-uws-variant-dataview.mjs`](./24-ws-adapter-uws-variant-dataview.mjs) | `node bench/run-ws-ab.mjs 24-ws-adapter-uws.mjs 24-ws-adapter-uws-variant-dataview.mjs 5 6 50` |

`run-dedup.mjs` compares synthetic SSR servers. The dedup fixture uses the
runtime's admission and body-sharing helpers with its own map of shared
promises. It measures render reuse under a simulated delay. The production
`InflightRender` path that parks and cancels individual waiters is covered by
the separate SSR waiter memory profile.

The orchestrators themselves are [`run.mjs`](./run.mjs),
[`run-compare.mjs`](./run-compare.mjs), [`run-ws-only.mjs`](./run-ws-only.mjs),
[`run-ws-compare.mjs`](./run-ws-compare.mjs),
[`run-dedup.mjs`](./run-dedup.mjs), [`run-ab.mjs`](./run-ab.mjs), and
[`run-ws-ab.mjs`](./run-ws-ab.mjs); the autocannon-based ones share
[`autocannon-evidence.mjs`](./autocannon-evidence.mjs), the helper that reads
each run's error, timeout, and non-2xx counters so a failing row is marked
not comparable instead of averaged.

[`_archive-source.mjs`](./_archive-source.mjs) extracts the source from a
selected Git commit into a temporary directory that shares the working tree's
installed dependencies. The cursor roster and rate-limit consume A/B profiles
use it to run their baseline and control arms.

This inventory is checked against every `.mjs` file in the directory so a
new profile cannot arrive undocumented.

## Reading a result honestly

- Prefer an alternating A/B runner and report median plus variation. One fast
  sample is not evidence.
- A result inside the baseline's variation is inconclusive. Do not relabel it
  as a win, and do not compare rounded reference numbers to a new raw run.
- Throughput without delivery, fan-out, error, backpressure, or recovery checks
  can reward dropped work. Keep every integrity line from stdout.
- Pure and deterministic profiles answer algorithm questions; live profiles
  answer one local runtime question. Neither predicts a production topology by
  itself.
- Preserve negative or neutral results. They delimit when an optimization is
  useful and prevent a later run from cherry-picking a friendlier profile.
