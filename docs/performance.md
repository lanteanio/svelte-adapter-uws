# Performance

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## Deterministic CI I/O budgets

Wall-clock benchmarks remain useful for local and scheduled performance work,
but they are too machine-sensitive to gate every change. The regular test suite
therefore also counts operations at the runtime's injectable boundaries. It
pins one cork and one terminal write for transport errors, one write/cork for a
buffered response chunk regardless of body size, one allocation and one payload
copy for an outbound binary frame, a zero-copy inbound payload view,
encode-once fan-out for stateless codecs, and one encoded socket write per
subscriber for a stateful batch regardless of entry count. Each scaling
invariant includes a deliberately failing control so a disconnected counter
cannot turn the gate into a vacuous pass.

These are measured budgets, not timing estimates: lowering a budget is welcome
at any time. Raising one is a design decision and must record the reason beside
the changed budget in the same change. Keep wall-clock evidence in
`bench/`; keep deterministic operation counts in the normal test gate.

## Why uWebSockets.js?

uWebSockets.js is a C++ HTTP and WebSocket server compiled to a native V8
addon. This repository compares specific adapter, Node HTTP, `ws`, and
`socket.io` fixtures; it does not claim a universal server ranking. The
repository-only [benchmark reproduction index](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/bench/README.md)
maps every retained measurement to its exact command and interpretation limit.

## HTTP: adapter-uws vs adapter-node

**Measured:** One local loopback sample with the trivial fixed-response fixtures
produced:

|                  | adapter-uws  | adapter-node | Multiplier |
| ---------------- | ------------ | ------------ | ---------- |
| **Static files** | 86,294 req/s | 5,174 req/s  | **16.7x**  |
| **SSR**          | 81,533 req/s | 34,427 req/s | **2.4x**   |

**Conditions:** 2026-08-02 development worktree; 100 connections, pipelining
10, 10 seconds, two runs averaged; Node 24.13.1 (not the pinned 22.23.2
baseline), npm 11.8.0, Windows 10.0.26200, AMD Ryzen 9 9950X3D. This is a
synthetic loopback saturation profile, not application or Internet latency.

**In the adapter repository**, run `node bench/run-compare.mjs` from a clean install and retain
its complete stdout. Compare only matched runs on one idle host.

## WebSocket: uWS vs socket.io vs ws

**Measured:** The same local session produced:

| Server                         | Messages delivered/s | vs adapter-uws |
| ------------------------------ | -------------------- | -------------- |
| **uWS native** (barebones)     | 3,454,683            | 1.22x          |
| **adapter-uws** (full handler) | 2,840,927            | baseline       |
| **ws** library                 | 129,595              | 21.9x lower    |
| **socket.io**                  | 136,676              | 20.8x lower    |

**Conditions:** 50 local clients, 10 senders, burst size 50, eight seconds, one
sample per server, with the same Node/OS/CPU session as the HTTP table. Fan-out
was 19.0x for bare uWS, 11.9x for the adapter, 0.3x for `ws`, and 0.4x for
`socket.io`, versus an expected 50x. The sender therefore outran complete
delivery in every row; these are saturated delivered-rate observations, not a
lossless capacity promise.

**In the adapter repository**, run `node bench/run-compare.mjs` and interpret delivered rate
together with fan-out.

## Where the overhead goes

The end-to-end comparison runner does not isolate causal percentages by layer,
so the old per-layer percentage table has been withdrawn. The implementation
still makes its costs inspectable: SSR constructs the Fetch `Request`, collects
headers, schedules body reads, and emits the response; the WebSocket path
discriminates control frames, validates topic/event names, builds envelopes,
and tracks connections. In an adapter checkout, use `node bench/run.mjs` for a matched local breakdown,
and use the deterministic I/O budgets above for merge-blocking operation counts.

**What we don't add:**

- No middleware chain (no Polka, no Express)
- No routing layer (uWS native routing + SvelteKit's router)
- No per-request stream allocation for static files (in-memory Buffer, not `fs.createReadStream`)
- No Node.js `http.IncomingMessage` shim (we construct `Request` directly from uWS)

## Internal optimizations

The adapter applies several allocation and caching strategies to stay off the GC's radar on the hot path:

- **Request state pooling** - SSR requests need a `{ aborted: false }` state object. Instead of allocating one per request, the adapter maintains a pool of up to 256 reusable state objects, reducing that allocation source under sustained load.
- **Envelope prefix cache** - `platform.publish()` and `platform.send()` reuse JSON prefixes for up to 8,192 topic and event pairs per worker. At capacity the cache tracks one candidate for up to 128 further misses. A repeat admits that pair and replaces a pair from the oldest event. Other pairs can repeat while the slot is occupied and still stay uncached. Periodic admissions let longer rotations enter and reset the candidate slot. Every 60 seconds the worker releases half the entries if the cache is full. A pair whose topic and event together exceed 512 characters is built on every call and never held, so names a client chooses cannot grow the cache.

## Streamed response bodies

HEAD cancels the response body without pulling it and preserves only a declared
identity length. A client disconnect also cancels an unfinished body. The adapter
cancels rather than drains HEAD bodies because an event stream may never end.

A stream source must stop its timers and unsubscribe from producers in `cancel()`.
Enqueueing after cancellation throws inside the callback; an uncaught timer error
can terminate the server process. For example, an SSE route clears its interval:

```js run
// src/routes/events/+server.js
export function GET() {
  const encoder = new TextEncoder();
  let timer;
  const body = new ReadableStream({
    start(controller) {
      timer = setInterval(() => {
        controller.enqueue(encoder.encode('data: ping\n\n'));
      }, 1000);
    },
    cancel() {
      clearInterval(timer);
    }
  });
  return new Response(body, {
    headers: { 'Content-Type': 'text/event-stream' }
  });
}
```

## SSR request deduplication

When concurrent uncredentialed GETs arrive for the same page and its response declares itself public, one of them is dispatched to SvelteKit and the others reconstruct their own response from its buffered result. Sharing waits for the end of the body even when the response declares a `Content-Length`.

The adapter checks the headers again when the body ends. A `Set-Cookie` added while the body is being read keeps that response with its caller. For a shared render, the adapter captures the status and headers at that point. Each request negotiates compression independently using those headers. Later changes to the application's `Response` have no effect on any of the shared replies.

This prevents redundant rendering work during traffic spikes, a common pattern when a post goes viral or a cron job hits a popular page at the same time as real users.

A response is public when `Cache-Control` includes `public` or an unquoted
positive integer `s-maxage` (RFC 9111 `delta-seconds`: ASCII digits with at
least one non-zero digit and no whitespace around `=`) without `private`,
`no-store`, `no-cache`, malformed quote syntax, or any disqualifying
`s-maxage`. Without an explicit caching policy, the adapter leaves the render
private. Even a cookieless request may depend on credentials, client address
or server state.

An `s-maxage` directive with a zero lifetime (`s-maxage=0`, `s-maxage=00`),
a missing value (`s-maxage`, `s-maxage=`), a quoted value (`s-maxage="0"`,
`s-maxage="60"`, `s-maxage=""`), or any other invalid value (`s-maxage=abc`,
`s-maxage=-1`, `s-maxage=1.5`, `s-maxage=60s`, whitespace around `=`) fails
closed and prevents sharing both alone and alongside `public`. Repeated
`s-maxage` directives, within one header or across multiple `Cache-Control`
headers, decline sharing whenever any occurrence is zero, missing, quoted, or
invalid regardless of order; repeated valid positive `s-maxage` values allow
sharing.

SvelteKit marks `__data.json` and remote-function answers
`private, no-store` unless `setHeaders` or a `handle` hook overrides it.

For a page that is identical for all visitors, call
`setHeaders({ 'cache-control': 'public, max-age=0' })` in its `load`.
Concurrent requests can share the render, while browsers and CDNs must
revalidate before reuse. A longer `max-age` or a positive `s-maxage` permits
reuse; `s-maxage=0` disables shared-cache reuse and render sharing even when
`public` is also set.

That header also applies to error pages and `__data.json`. Keep it
out of shared layouts and hooks that handle personalized routes.

#### Distinguishing current and older generated builds

Older generated builds (from `0.6.0-next.99` and earlier) checked only whether
an `s-maxage` token appeared in `Cache-Control` and treated `s-maxage=0`,
`public, s-maxage=0`, and malformed `s-maxage` values as shareable. Consumers
inspecting a generated server build can distinguish the current contract in
three ways:

- **Declarative contract marker:** `<build>/handler/ssr-dedup.js` exports a
  frozen `SSR_SHARING_CONTRACT` object (`{ version: 2, sMaxAgeZeroDeclines: true }`).
  Older generated builds omit this export (`undefined`).
- **Direct predicate check:** importing `responseMayBeShared` from
  `<build>/handler/ssr-dedup.js` and testing a `Response` with
  `Cache-Control: s-maxage=0` (and `public, s-maxage=0`) returns `false` on
  current builds and `true` on older builds.
- **Build metadata and live check:** `<build>/meta/svelte-adapter-uws/package.json`
  records the adapter version that produced the build. Because unreleased
  commits can share a prerelease version string before a version bump, check
  `SSR_SHARING_CONTRACT` or `responseMayBeShared` when inspecting generated
  files. Against a live server, warming a route that returns
  `Cache-Control: public, s-maxage=0` and issuing two concurrent uncredentialed
  GETs runs two independent renders on current builds instead of sharing one.

#### Requests that render separately

- Requests carrying `Cookie`, `Authorization` or `Proxy-Authorization`.
- Reloads with `Cache-Control: no-cache`, `no-store` or `Pragma: no-cache`.
- Requests with `Range` or a precondition (`If-None-Match`, `If-Modified-Since`,
  `If-Range`, `If-Match`, `If-Unmodified-Since`).
- Requests with `x-sveltekit-pathname` or `x-sveltekit-search`, which identify
  the page for a remote function, or `x-sveltekit-error` for the static fallback page.
- All methods other than GET; mutations reach the handler individually. HEAD and client disconnects follow the [stream cancellation contract](#streamed-response-bodies).
- Responses that are not public as above, partial answers (206), responses with a `Set-Cookie` or with a `Content-Encoding` the application chose, and responses with a `Vary` naming any request header other than `Accept-Encoding` and `Accept`
- Bodies over 512 KB. A declared oversize body streams immediately.
  Without a declared size, streaming starts when the body crosses the cap.

#### Response framing and cancellation

Both shared and direct responses encode strings as UTF-8 and preserve the
exact bytes of ArrayBuffers and views. Unsupported chunks cancel the source
and fail the response. String bytes count toward the cap and qualify for
compression.

A body whose chunks are all ready is sent complete, with `Content-Length`
and compression, however many chunks it has and whatever the request method.
Reading ahead stops at 1 MiB, and after one check phase of the event loop
when the next chunk is not there yet. The response then streams, starting
with what was read. Deferred page shells and SSE events can leave
immediately. The adapter neither shares nor compresses these streams. If a
chunk fails while nothing has been sent, the client gets a 500.

| Response | Length handling |
| --- | --- |
| Declared `Content-Length` | Use the declared size even for a stream. |
| No length or both length and `Transfer-Encoding` | Use chunked streaming. |
| Compressed by the adapter | Use the encoded length. |
| Native SSR with `body === null` | Send `Content-Length: 0` for ordinary responses. HEAD and 304 may report a declared representation size. 204 omits it. |

The adapter checks all supplied bodies against their declared length,
including streams that produce zero bytes. A short or oversized body ends
the connection before the advertised length completes. The client sees
at most that length minus one byte.

[ADAPTER-ERR-SSR-LENGTH](./errors.md#adapter-err-ssr-length) is reported
once per SvelteKit route ID or unmatched request path. Tracking starts
over after 1024 distinct routes.

Use a fresh buffer for each enqueue or make a copy. Framed and large
responses read remaining bytes from the producer's buffer as the socket
drains. Changing it can change those bytes. Detaching it fails the
response and closes the connection.

A disconnect cancels the active producer and releases backpressure waits,
even after a POST body arrives. SSR, authentication and admin relays
discard upstream `Transfer-Encoding` because each writer chooses its own
framing. Use the [proxy response recipe](./proxy-responses.md) for stale
encoding and length headers on decoded Node fetch bodies.

#### When a request joins another render

No adapter setting is needed. The route's `Cache-Control` controls
sharing. A client can request its own render with `Cache-Control: no-cache`.
There is no dedicated opt-out header.

The first requests render independently. Later requests can wait on a
new render if a matching key and `Accept` returned a complete public
response within the cap in the last 30 seconds. A private, streaming or
oversized response ends sharing for that combination until another
qualifying response. Other `Accept` values remain independent.

| Remembered data | Bound |
| --- | --- |
| Request keys | 1024 keys of up to 2048 characters each |
| `Accept` values per key | Four values of up to 512 characters each |
| Concurrent leaders or buffered reads | 500 |

Longer keys and values render immediately. Least recently used entries
leave first. A public response or a request that starts a shared render
counts as use. Above the concurrency limit a request can still join a
render or otherwise stream its own response.

Each key can have one current render per `Accept` for up to four values.
A connected leader can accept matching requests even after the 30 seconds
expire. There is no waiter count limit or separate deadline. Give slow
upstream calls a timeout.

If a waiting client disconnects, its place is released immediately.
If the leader disconnects, one of the waiting requests renders for the
others. The first render may have observed an abort, so its result is
neither shared nor remembered.

Within the concurrency limit, each uncredentialed GET reads up to the
size cap before writing to keep framing and compression consistent.
The leader and waiters read the same adapter-owned buffer. Each can
finish or disconnect independently and negotiates compression separately.

**What the key covers:** method, origin (scheme, host and port) and the request target including its query string. A request joins a render in flight only when it sent the same `Accept` header as the request that started it, since SvelteKit uses that header to choose between a page and an endpoint and between an HTML and a JSON error body; with any other `Accept` it renders at once.

A public response must be the same for every request with the same key and `Accept`: if it depends on another request header (`Accept-Language` included, which SvelteKit passes on to a page's server-side `fetch` calls), list that header in `Vary`, which stops sharing; if it depends on the client address or on per-request server state, it is not public, so do not mark it `public`.

**Measured:** In three 200-request bursts with a 5 ms synthetic render delay,
the no-dedup fixture averaged 200 render calls and the dedup fixture averaged
2.0, a 100x reduction in render calls.

**Conditions:** Anonymous same-key concurrent GET requests, no personalization
headers, bufferable public response, the page rendered once before each burst so
a public answer is on record; sampled on 2026-11-30 with Node 24.22.3 on Linux
(Debian 13, x86-64) on eight dedicated cores. Render calls are a deterministic work
count; the ratio is not an end-user latency or memory measurement.

**In the adapter repository**, run `node bench/run-dedup.mjs`; keep the request count, delay,
round count, and full output with the result.

## The bottom line

The bounded samples above show this adapter ahead of the compared adapter-node,
`ws`, and `socket.io` fixtures on this host, while also showing measurable space
between the adapter and bare uWS. They do not establish a universal ranking,
zero overhead, or an application-level result. Application code, payloads,
network shape, backpressure, Node/native versions, and hardware can change the
ordering and the magnitude; rerun the matched profile that resembles your
deployment.

Run these benchmarks from the root of an adapter checkout. Use the
[benchmark reproduction index](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/bench/README.md)
for the complete profile catalog and the environment record required when
citing a result:

```bash
npm install  # installs uWebSockets.js, autocannon, etc.
node bench/run.mjs          # adapter overhead breakdown
node bench/run-compare.mjs  # full comparison vs adapter-node + socket.io
node bench/run-dedup.mjs    # SSR dedup render-call reduction
```
