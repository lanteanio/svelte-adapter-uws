# The Lantean protocol

[README](./README.md) | [migration guide](./MIGRATION.md) |
[conformance index](./docs/protocol-conformance.md) |
[protocol schema](./protocol.schema.json) | [test vectors](./test-vectors/README.md) |
[release history](./CHANGELOG.md)

The Lantean protocol is the WebSocket wire contract spoken by
`svelte-adapter-uws` and its client (`svelte-adapter-uws/client`). It is the
contract a third-party client - in any language - implements against.
`svelte-adapter-uws` is the reference implementation; `svelte-realtime` is
built on top of it and speaks the same wire. The name is implementation-neutral
on purpose: four surfaces speak this protocol (the uWS production runtime, the
Vite dev server, the in-process test handler, and the deterministic simulator),
and a third party may add more, so the contract is named for itself, not for
one package.
WebSocket is the protocol's canonical transport and the one every section
assumes unless it says otherwise. Section 14 additionally binds the
client-driven relay of sections 3.10/6.6 to WebTransport QUIC datagrams.
Section 15 binds the reliable protocol to one WebTransport bidirectional
stream. A single WebTransport session may use either binding or both; both
reuse the inner frames defined in this document.

**Transport status (reference runtime):**
WebSocket/WSS is the permanent default and complete transport for the
JavaScript adapter; no capability of this protocol requires sections 14 or 15
to be available. The [bundled client](./docs/client-webtransport.md) can opt into
the section 15 binding with a WebTransport endpoint. The JavaScript server
uses WebSocket/WSS. Native runtimes can implement the two bindings independently.

The reference implementation is [src/client.js](./src/client.js) with
[src/client-connection.js](./src/client-connection.js) and
[src/client-topics.js](./src/client-topics.js) (client) and
[src/runtime/wire.js](./src/runtime/wire.js) plus
[src/runtime/handler.js](./src/runtime/handler.js) (server);
[src/vite.js](./src/vite.js) (dev) and [src/testing.js](./src/testing.js) (test)
speak the identical wire.

## Meta

- **Canonical location:** `PROTOCOL.md` in the `svelte-adapter-uws` repository.
- **Revision:** 1.
- **Date:** 2026-12-31, the day revision 1 froze.
- **Applies to:** `svelte-adapter-uws` 0.6.0 and later, its bundled client, and
  `svelte-realtime` built on it.
- **Status: frozen** with `svelte-adapter-uws` 0.6.0. The prereleases
  `0.6.0-next.N` could change any surface of this document incompatibly, so do not
  mix them with each other or with 0.6.0. From the 0.6.0 release on,
  revision 1 is a backward-compatibility commitment: within the 0.6.x line the
  control-frame shapes, the data-event envelope, the binary `0x03` and `0x04` layouts, and
  the capability-token mechanics in this document will not change
  incompatibly. The wire then evolves only additively - new optional fields,
  new capability tokens, new schema versions within a token - per section 5 and
  section 10. A change that is not additive ships as revision 2 behind a new
  token and is never a silent reinterpretation of anything frozen here. The
  exceptions are the surfaces still marked provisional under Additive additions.
- **Additive additions.** A new optional carriage or token that no existing peer
  can observe until it opts in lands inside this revision rather than as a new
  one and stays provisional until it freezes. **Section 15's wire-status line
  is the single normative status** for its surface. This paragraph and the
  companion schema restate it. Section 15 is frozen with revision 1 since the 0.6.0
  release. The commitment covers the exact `lantean-cap` CONNECT query carrier
  and its registered tokens
  (section 14.7, appendix C.5), the reliable-stream error registry (appendix C.6),
  and every reference to these constructs, including section 13, the transport
  status, sections 14.1, 14.2, 14.4, 14.5 and 14.6, and appendices D, E and F.

  The `liveness:1` capability token is provisional under section 3.12's
  own wire-status line, along with its section 5.1
  registry row and the `liveness` frame of section 3.12 (added in
  0.6.0-next.97), with every reference to them elsewhere in this document
  (sections 1.3, 5 and 15.4, appendices C.1 and E). While that line reads
  anything other than frozen an implementer MUST NOT read the commitment above
  as covering them.

  The `lantean.dgram:1` CONNECT capability token is provisional under section
  14.8's own wire-status line, along with its section 14.7 and appendix C.5
  registry rows and every reference to it elsewhere in this document (section
  14.4 and appendix E). While that line reads anything other than frozen an
  implementer MUST NOT read the revision-1 freeze commitment above as covering
  it.
- **Errata:** corrections that document shipped behavior more accurately (never a
  wire change) land as editorial updates to this revision; report them on the
  repository issue tracker. After the freeze, a wire change lands as a new
  revision.
- **License:** this document may be reproduced, in whole or in part (including
  its frame tables), to implement or describe the protocol.

The keywords MUST, MUST NOT, REQUIRED, SHALL, SHOULD, SHOULD NOT, MAY, and
OPTIONAL in this document are to be interpreted as described in BCP 14
(RFC 2119, RFC 8174) when, and only when, they appear in all capitals. Prose
that describes the reference implementation without these keywords is
descriptive, not a conformance requirement.

---

## 1. Framing and demux

A connection carries three kinds of WebSocket frame, demuxed by the framework
before any application code runs:

- **Text frame, JSON object with a `type` field** - a *control frame* (section 3).
- **Text frame, JSON object with `topic` + `event`** - a *data-event* frame
  (section 4). It has no `type` field.
- **Binary frame, leading byte `0x03` or `0x04`** - a *binary payload frame* (section 6).
  Server to client it is a *binary topic payload* (sections 6.1-6.4); client to
  server only `0x03` carries a *binary ingress payload* (section 6.5), and ONLY when the
  `wire.ingress:1` capability was negotiated. Leading bytes `0x00`-`0x02` are
  reserved for the `svelte-realtime` layer (binary RPC and uploads); see the
  binary leading-byte registry (appendix C.3).

JSON is the default for everything. Binary topic frames are opt-in per connection (section 5). A client that speaks only
JSON is a complete, correct client.

All multi-byte text frames are UTF-8.

### 1.1 Control-frame recognition is by byte prefix (normative for c->s)

The server recognizes a client-to-server control frame by a hot-path byte check,
not by parsing: a text frame is treated as a control frame only when it is under
the control-frame size ceiling (section 1.2) AND its first 8 bytes are exactly
`{"type":` (ASCII `7b 22 74 79 70 65 22 3a`). Only then is it JSON-parsed.

A consequence a third-party client MUST honour: **client-to-server control
frames MUST be serialized as compact JSON with `"type"` as the first key, with
no leading whitespace and no whitespace before `:`.** A frame such as
`{ "type": "subscribe" }` (leading space), `{"type" : "subscribe"}` (space
before `:`), `{"ref":1,"type":"subscribe"}` (a key before `type`), or a
pretty-printed frame does not begin `{"type":`, so the server does not recognize
it as a control frame: it is delivered to the application message handler as
opaque data, with no ack and no error. Likewise, application frames whose first
key merely shares a byte (such as `{"sync":...}`, `{"system":...}`,
`{"types":...}`, or JSON arrays `[{"y":...}]`) do not begin `{"type":` and
reach the application message handler unchanged at any size up to the transport
limit. The reference client always emits compact, `type`-first control frames.
Server-to-client frames carry no such constraint - the reference client
full-parses every inbound text frame, so key order in a server frame is free.

Data-event frames (`{"topic":`) are not control frames and are
never subject to this check; they are identified after parsing by the presence
of `topic` + `event` (section 4) and MAY appear in either direction.

### 1.2 Control-frame size ceiling (normative)

A client-to-server control frame is recognized as a control frame only while its
total size is **under 8192 bytes**. A client MUST keep every control frame under
this limit. In particular a client MUST chunk `subscribe-batch` (its `topics`
array plus any `recover` map, section 3.2) so each frame stays below 8192 bytes,
rather than relying on the 256-topic cap alone; the reference client chunks at
8000 bytes and 200 topics for headroom.

A control-SHAPED text frame (it begins `{"type":`) that reaches or exceeds 8192
bytes is rejected: the server replies with an `error` control frame
(`{"type":"error","code":"CONTROL_FRAME_TOO_LARGE","limit":8192}`, section 3.7)
and does not act on the oversized frame. This turns what would otherwise be a
silent loss into a signal. A `reply` frame (section 3.3) is a control frame and
so is subject to this ceiling: a large reply payload MUST NOT be sent as a
`reply` control frame - use the application-layer binary RPC that `svelte-realtime`
provides for large request/reply payloads. The reference client answers such a
request with an `error` that names the size. A large text frame that is NOT
control-shaped (a data-event `{"topic":`, `{"sync":`, or any other application
text) is not rejected by this ceiling; it is bounded only by the transport limit
(section 1.3).

### 1.3 Transport limits and liveness

- **Inbound frame size.** The server enforces `maxPayloadLength` (default 1 MiB,
  deployment-configurable). A WebSocket frame larger than this causes a
  protocol-level connection close. A server MUST NOT assume application frames
  larger than its configured limit ever arrive intact.
- **Outbound frame size (the client's own inbound cap).** The reference client
  drops any server-to-client text or binary WebSocket message larger than 1 MiB,
  in either encoding, and tells only the page, in the console and its `oversized`
  store. The server gets no wire signal. It therefore
  SHOULD NOT publish a single envelope larger than 1 MiB to a browser client;
  oversized state SHOULD be chunked or moved to a binary codec.
- **Liveness.** The server relies on the WebSocket transport's own keepalive: it
  sends protocol-level pings automatically (default idle timeout 120 seconds) and
  closes an idle connection. A client only needs standard WebSocket pong behavior
  (automatic in browsers). That ping/pong never reaches browser script, so a
  client that wants its own view of the path MAY negotiate the `liveness` probe
  of section 3.12. Beyond that frame there is no application-level JSON
  heartbeat; a third-party client MUST NOT invent another.

### 1.4 Unknown frames

- **Unknown control `type` (section 3, appendix C.1).** A peer that receives a
  control frame whose `type` it does not recognize MUST NOT error. The server
  forwards an unrecognized (but parsed) control frame to the application message
  handler; the reference client ignores an unrecognized server `type`. This is
  the frame-level half of the forward-compatibility rule (section 10): a future
  control type is safe to introduce because existing peers pass it through or
  ignore it.
- **Unknown binary leading byte, by direction.** Client to server: a binary
  frame whose leading byte is not a recognized tag reaches the application
  message handler untouched (it is application payload). Server to client: the
  reference client DROPS any binary frame that is not a well-formed `0x03` or `0x04` frame
  for a known topic id - server-originated binary never falls through to the app
  surface.

---

## 2. Connection lifecycle

1. The client opens the WebSocket. The server immediately sends `welcome` with a
   session id and a positive integer `wireRevision` (currently 1).
2. The client MAY send `hello` to advertise capabilities (section 5). A client
   that never sends `hello` gets the zero-feature JSON path - the
   backward-compatible default, always correct.
3. The client subscribes to topics (`subscribe` / `subscribe-batch`), each
   acknowledged by `subscribed` or `subscribe-denied` (unless the request is in
   the silent mode, section 3.2).
4. Data flows as data-event frames (and, for capability-negotiated topics, as
   `0x03` or `0x04` binary frames).
5. On reconnect the client recovers missed events per topic instead of
   cold-starting (section 7).

Capabilities and the per-connection binary id space are connection-scoped: a
reconnect is a fresh connection that re-advertises `hello` and re-learns any
`wire-id`.

---

## 3. Control frames

Direction key: `[c->s]` client to server, `[s->c]` server to client, `[both]`
either direction.

### 3.1 Connection and capability

| Frame | Dir | Shape |
|---|---|---|
| `welcome` | s->c | `{"type":"welcome","wireRevision":1,"sessionId":"<uuid>","maxPayloadLength"?:<int>,"caps"?:["<string>", ...]}` |
| `hello` | c->s | `{"type":"hello","wireRevision":1,"caps":["batch","lease", ...]}` |
| `hello-ok` | s->c | `{"type":"hello-ok","t":<number>,"unsubscribeBatch"?:true,"lease"?:{"count":<int>,"ttlMs":<int>},"ingress"?:true,"liveness"?:true,"noSeq"?:true}` |
| `lease-ok` | s->c | `{"type":"lease-ok"}` |

`welcome` is sent once, unprompted, as the first server frame. It carries the
session id (used by `resume`), and MAY also carry two optional additive fields:
`maxPayloadLength` (a positive integer advertising the server's configured
inbound message limit in bytes) and `caps` (an array of non-empty server
capability tokens). Both fields are connection-scoped and reset on reconnect;
`maxPayloadLength` is advisory for outbound sizing and MUST NOT raise a browser
client's own inbound DoS guard (section 1.3). `hello` advertises the client's
decodable capabilities (section 5); it is OPTIONAL. `lease-ok` confirms the
server will honour credit-based flow control for a client that advertised
`lease`.

`wireRevision` names the incompatible state of this protocol and increases
with each incompatible change. Both bundled peers send it, and it is compared
once per connection:

- The bundled client reads the first server frame before it opens, subscribes
  or dispatches data. A `welcome` with another revision ends the connection,
  and so does a `welcome` without one, because servers up to 0.6.0-next.99
  sent none. The client then retries with backoff and
  [reloads the page](./docs/wire-compatibility.md) if the server is newer.
- A server that sends `welcome` MUST therefore include the `wireRevision` it
  implements. A minimal server may omit `welcome`. The bundled client opens on
  its first other frame, or after one second of silence.
- The server closes a `hello` with another revision with code 1008 before it
  processes capabilities. It also closes a `hello` without a revision that
  comes from an earlier bundled client: one with `seq.epoch:1`, or with `lease`
  and one of `presence.protocol:1`, `smooth.protocol:1` or `cellsnap.protocol:1`.
  See [custom clients](./docs/wire-compatibility.md#custom-clients-and-servers).
- Any other client may omit `hello` or its `wireRevision`. Everything a server
  sends before `hello` is base JSON. A client that decodes binary codecs SHOULD
  check the revision in `welcome` and send its own.

When `hello.caps` includes `hello.ok:1`, the server coalesces its post-`hello`
confirmations (`lease-ok`, the initial `lease` grant, `ingress-ok`, and the
initial `liveness` confirmation) into a single `hello-ok` frame instead of
emitting those frames individually. `hello-ok` always carries `t` (the server's
Unix-millisecond timestamp anchor) and `unsubscribeBatch: true`
(advertising support for `unsubscribe-batch`, section 3.2), plus `lease` (on
the first `hello` carrying `lease` only), `ingress: true` (when
`wire.ingress:1` was advertised), `liveness: true` (when `liveness:1` was
advertised), and `noSeq: true` (when `wire.noseq:1` was advertised: the server
accepts `0x03` ingress frames that omit a zero `seq`, section 6.5).
Connections that do not advertise `hello.ok:1` continue receiving the
individual legacy control frames unchanged.

A re-sent `hello` REPLACES the connection's capability set (it is not merged);
this supports a lazily-loaded plugin re-advertising an extended set. Two effects
are decided once and are NOT re-evaluated by a later `hello`: credit-based flow
control is armed only by the first `hello` that carries `lease`, and a stateful
binary codec's attach decision (which schema version this connection negotiated)
is fixed for the life of the connection. Both reset only on reconnect.

Parsing is lenient by construction: a `hello` whose `caps` is not an array is
ignored entirely (the capability set is unchanged), and non-string entries
inside the array are skipped. Unknown tokens are recorded but gate nothing, so
advertising a token the server does not know is harmless.

The reference server prioritizes built-in and registered-codec tokens, accepting
at most 64 tokens for a connection. It records at most eight unregistered tokens
per connection, each one to 64 printable ASCII characters, and at most 256
distinct unregistered tokens across live connections in a worker. Replacing a
connection's set or closing it releases the corresponding global entries. A
connection may send eight accepted `hello` frames in a 10-second window and 32
over its lifetime; excess frames are ignored without changing its capability
set.

### 3.2 Subscription

| Frame | Dir | Shape |
|---|---|---|
| `subscribe` | c->s | `{"type":"subscribe","topic":"<string>","ref":<int\|string>,"recover"?:{"offset":<int>,"epoch"?:<int>}}` |
| `subscribe-batch` | c->s | `{"type":"subscribe-batch","topics":["<string>", ...],"ref":<int\|string>,"recover"?:{"<topic>":{"offset":<int>,"epoch"?:<int>}}}` |
| `unsubscribe` | c->s | `{"type":"unsubscribe","topic":"<string>"}` |
| `unsubscribe-batch` | c->s | `{"type":"unsubscribe-batch","topics":["<string>", ...]}` |
| `subscribed` | s->c | `{"type":"subscribed","topic":"<string>","ref":<int\|string>,"epoch"?:<int>}` |
| `subscribe-denied` | s->c | `{"type":"subscribe-denied","topic":"<string>","ref":<int\|string>,"reason":"<string>"}` |

- `ref` is a client-allocated correlation id (a per-connection incrementing
  integer in the reference client; a string is also accepted). The server echoes
  it on the matching ack and never mints its own. **Silent mode:** a request
  whose `ref` is absent, or is not a number or string (null, boolean, object),
  is performed but NOT acked - the server sends no `subscribed` and no
  `subscribe-denied`. An emitted ack therefore always carries a number or string
  `ref`, never `null`. One exception, and it is not an ack: a `subscribe`
  carrying a `recover` of the shape below against a server with a resume hook is
  REFUSED rather than performed silently, with
  `{"type":"error","code":"RECOVER_REQUIRES_REF"}` (section 3.7). Silent mode
  trades away hearing the outcome; it cannot trade away history the client asked
  to be sent, because a client that never learns the gap-fill did not happen
  resumes over a hole in its own stream.
- A worker that enables subscription authorization, or makes it stricter, can
  withdraw a subscription it accepted earlier. For a request with a number
  or string `ref`, it sends `subscribe-denied` with reason `FORBIDDEN` and the
  `ref` that installed the subscription, even after `subscribed`. A withdrawal
  without a reference stays silent.
- `subscribe-batch` caps at **256 topics per frame** and emits one initial `subscribed`
  / `subscribe-denied` ack per entry of `topics`, all sharing the one `ref`; a
  topic named twice is acked twice. The second entry is a duplicate if the first
  installed the subscription, and is judged on its own otherwise. Topics past
  the cap are NOT subscribed and are each answered `subscribe-denied` with
  reason `BATCH_OVERFLOW` (under the silent-mode rule above: a ref-less batch
  stays silent) - never dropped without a signal. A client MUST NOT exceed the
  cap; it SHOULD chunk instead. (The reference client chunks well below this, at
  8000 bytes and 200 topics, to respect the control-frame ceiling of section
  1.2.)
- `unsubscribe` carries no `ref` and is not acked; the server drops the
  subscription silently. A topic that server code joined for the connection by
  itself keeps being delivered.
- `unsubscribe-batch` caps at **256 topics per frame**, carries no `ref`, and is
  not acked; the server drops each string entry in order with the same semantics
  as `unsubscribe` (including pending-subscribe cancellation, shared-cohort
  departure, and unsubscribe hooks). Clients SHOULD send `unsubscribe-batch`
  only when `hello-ok` reported `unsubscribeBatch: true`, falling back to
  individual `unsubscribe` frames against older servers, and SHOULD chunk well
  below the 8192-byte control-frame ceiling (section 1.2).
- A duplicate `subscribe` to a topic already subscribed is acked idempotently
  with the same `subscribed` shape (no double-count). Any authorization gate
  (below) re-runs on the duplicate, so a topic whose authorization has since been
  revoked MAY answer `subscribe-denied` instead.
- `epoch` on `subscribed` is the topic's sequence-space generation (section 7). A
  server that does not know the generation leaves it out. The client then keeps
  the epoch it has, or takes the one of the first numbered live frame.
- `reason` on `subscribe-denied` is a string. See section 3.2.2 for the
  framework-minted reasons and the application namespace.
- `recover` is resume-on-subscribe (section 7). On `subscribe` it is a single
  `{offset, epoch?}`; on `subscribe-batch` it is a map keyed by topic, so
  recovery for many topics rides the same already-chunked batch instead of a
  separate whole-session `resume` frame that would overflow the control-frame
  ceiling. For each recover-tagged topic the server gap-fills the missed tail
  ahead of the first live frame, exactly as the `resume` frame does, and omits
  it for a topic the auth gate denied. A client that omits `recover` (or a
  server that does not implement it) is byte-identical to a plain subscribe,
  unless an earlier `resume` frame left an offset for the topic (section 3.5). A
  `recover` outside that shape - not an object, or an `offset` that is not a
  non-negative integer - is treated as absent: the server performs the request
  as a plain subscribe, sends no history and acks it as one, not even from an
  offset a `resume` frame left (the field is present, so section 3.5 does not
  apply), and a server MUST NOT gap-fill for a `subscribe` or `subscribe-batch`
  that asks in any other way than the shape above or section 3.5's kept offset;
  a client that wants its offset honoured sends that shape, with a number or
  string `ref`.

#### 3.2.1 Topic names (normative)

A topic is a string. The server accepts a `subscribe` topic only when all of the
following hold; otherwise it answers `subscribe-denied` with reason
`INVALID_TOPIC`:

- non-empty, and at most **256 characters**;
- no character below `0x20` (control characters);
- no `"` (`0x22`) and no `\` (`0x5C`);
- no character above `0x7E` UNLESS the server enabled the `allowNonAsciiTopics`
  option (default off) - so by default topics are printable ASCII.

Independently, a wire `subscribe` to a topic beginning with `__` (two
underscores) is denied `INVALID_TOPIC` UNLESS the server enabled the
`allowSystemTopicSubscribe` option (default off). The `__` prefix is reserved for
framework channels (appendix C.2, e.g. `__replay:`, `__presence:`, `__signal:`)
that MUST NOT be client-subscribable by default. Both options are
deployment-dependent: a third-party client MUST NOT assume either is enabled and
SHOULD treat an `INVALID_TOPIC` on a `__`-prefixed or non-ASCII topic as expected.

A plugin that decides its own subscribes is the exception: `subscribe` to
`__group:{name}` reaches the group's hook, joins the group when it admits the
connection, and is denied `FORBIDDEN` otherwise. When server code already joined
the connection, the server answers `subscribed` and ignores `unsubscribe`.

Server-named topics may use well-formed Unicode. `platform.subscribe` and
`checkSubscribe` apply the 256-code-unit limit to the whole topic name. A server
hook's raw `ws.subscribe(topic)` and the logical subscription Set use that limit
for ordinary names. They also accept a longer name formed from one registered
derived or plugin-owned prefix and a non-empty base topic, each of which follows
the character and length rules. An invalid name throws before joining or
recording membership. The NUL separator used by native fan-out cohorts is
reserved for the transport.

A server hook's raw `ws.publish(topic, message)` follows the same topic rules
as raw `ws.subscribe(topic)`. An invalid name throws before publication.

#### 3.2.2 Denial reasons

`reason` on `subscribe-denied` is an open-ended string, but the FRAMEWORK itself
mints exactly these:

| Reason | When |
|---|---|
| `INVALID_TOPIC` | The topic failed section 3.2.1, or a default-reserved `__` topic. |
| `RATE_LIMITED` | The connection's subscription cap was reached. |
| `BATCH_OVERFLOW` | The topic sat past the 256-topic `subscribe-batch` cap (section 3.2) and was never subscribed. |
| `FORBIDDEN` | An application gate refused access or a required server grant was missing, including when a worker rechecks after its policy changed. |
| `INTERNAL_ERROR` | An application authorization gate threw or rejected (fail-closed). |

`UNAUTHENTICATED` is a recognized convention for an application gate to return,
but the framework does not mint or enforce it. An application authorization gate
MAY return any other string, which the server passes through verbatim as
`reason`. A client SHOULD treat an unrecognized `reason` as a denial it cannot
retry blindly.

### 3.3 Data and correlation

| Frame | Dir | Shape |
|---|---|---|
| `batch` | s->c | `{"type":"batch","topic"?:"<string>","event"?:"<string>","events":[<data-event>, ...]}` |
| `request` | s->c | `{"type":"request","ref":<int\|string>,"event":"<string>","data":<any\|null>}` |
| `reply` | c->s | `{"type":"reply","ref":<int\|string>,"data":<any\|null>}` or `{"type":"reply","ref":<int\|string>,"error":"<string>"}` |

- `batch` carries N data-event envelopes (section 4) in one frame; it is sent
  only to a client that advertised the `batch` capability. A client decodes it by
  dispatching each element as if it had arrived on its own. Each entry keeps its own
  optional `j` window (section 4). Any data event can arrive in one, not only
  those an application published as a list: a server may put together what it
  publishes in one turn of its event loop, across topics and in the order it was
  published. An entry is always a data event, never another `batch`. The adapter
  splits oversized batches between entries to keep each encoded UTF-8 batch at or
  below 1 MiB after hoisting. An entry that cannot fit the wrapper travels
  individually and remains subject to the receiver's frame limit.
  When the client also advertised `batch.hoist:1` and every item in the batch
  shares the same `topic` (and optionally the same `event`), the server MAY hoist
  `topic` (and `event`, when `topic` is also hoisted) to the top-level `batch`
  object and omit the hoisted field(s) from individual entries in `events`. A
  `batch.hoist:1` receiver fills each item's missing `topic` and `event` from the
  enclosing `batch` envelope before dispatch; connections without `batch.hoist:1`
  always receive full per-item `topic` and `event` fields.
- `request` is a server-initiated round-trip: the client answers with `reply`
  carrying the same `ref`. A `reply` with a string `error` field is a rejection;
  otherwise `data` is the result. The server times the pending request out
  (default 5000 ms). `reply` is a control frame and is bounded by the
  control-frame ceiling (section 1.2); for a large reply payload use the
  application-layer binary RPC rather than a `reply` control frame.

### 3.4 Binary topic-id announce

| Frame | Dir | Shape |
|---|---|---|
| `wire-id` | s->c | `{"type":"wire-id","topic":"<string>","id":<int>,"cap"?:"<string>"}` |
| `wire-id-batch` | s->c | `{"type":"wire-id-batch","p":"<string>","m":[["<suffix>",<int>], ...],"r"?:[<int>, ...],"cap"?:"<string>"}` |
| `wire-id-retire` | s->c | `{"type":"wire-id-retire","ids":[<int>, ...]}` |

Binds a numeric `id` to a topic name so the client can resolve an inbound `0x03` or `0x04`
frame (which carries only the numeric id). See section 6. The optional non-empty
`cap` string names the capability codec that owns frames for this binding: when
`cap` is absent, the client resolves the codec by topic prefix with
`game.fanout:1` fallback; when `cap` is `"game.fanout:1"`, the client routes
directly to the compact game fan-out decoder; when any other `cap` is present,
the client routes by registered capability token and MUST drop binary frames for
an unrecognized `cap` rather than falling back to `game.fanout:1`.

When `hello.caps` includes `wire.id.batch:1`, the server MAY coalesce multiple
topic-id announcements into `wire-id-batch` and MAY evict obsolete ids via
`wire-id-retire` (or inline via `wire-id-batch.r`). In `wire-id-batch`, `p` is
the common topic-name prefix (possibly `""`), each `[suffix, id]` pair in `m`
binds `p + suffix` to `id` (sharing the optional `cap`), and each numeric id in
optional `r` is deleted from the client's `wire-id` map. `wire-id-retire`
deletes every numeric id in `ids` from the client's `wire-id` map when the
server reclaims a dead shared topic id (whose last subscriber left) or evicts
an unsubscribed entry from its per-connection announced-id cache (bounded at
512 entries per connection; still-live shared ids are retained across temporary
unsubscribes so re-entry skips re-announcing). When a control write is
refused, the server keeps the retirements and sends them once the connection
drains, or with the next retirement or batch announcement. A refused
retirement never closes the connection. Every new id announcement carries all
pending retirements in `wire-id-batch.r`, and topics needing a new id are
delivered as JSON while the connection remains backpressured or while 512 or
more retirements are outstanding. Connections that did not advertise `wire.id.batch:1` receive
individual `wire-id` frames only. When an earlier delivery decision would
hold a shared topic's announcement, the joining reader receives JSON for
that topic. A delayed refusal cannot leave binary updates without an id.

### 3.5 Resume

| Frame | Dir | Shape |
|---|---|---|
| `resume` | c->s | `{"type":"resume","sessionId":"<uuid>","lastSeenSeqs":{"<topic>":<int>},"lastSeenEpochs"?:{"<topic>":<int>},"ref"?:<int\|string>}` |
| `resumed` | s->c | `{"type":"resumed","ref"?:<int\|string>}` |

See section 7. Resume-on-subscribe (`recover`, section 3.2) is the reference
client's mechanism; the whole-session `resume` frame is retained for compatibility.

For recognition as a `resume` frame, `sessionId` is a string and `lastSeenSeqs`
is a non-null object (arrays also satisfy this recognition rule). A frame
outside that shape is not acted on as a resume, follows section 1.4, and names
no topic for sections 15.1 and 15.7. Unless the lane ends or the server refuses
the frame under section 3.7, it MUST answer every recognized `resume` with
`resumed`, even without a resume hook.
The schema describes the canonical topic map clients send; array recognition
is permissive input handling only.

Each `lastSeenSeqs` key names a topic the client asks to recover. The frame
subscribes nothing, so a server that authorizes subscribes serves history at once
only for topics the connection already holds. It may keep the offset and epoch
of any other key. The next `subscribe` or `subscribe-batch` frame naming that
topic on the connection takes them; one that carries a `ref` and no `recover`
field at all (a `subscribe-batch` whose `recover` map leaves the topic out
carries one) recovers the topic as if it carried `recover` (section 3.2),
authorized and ordered by that subscribe. Whatever that frame does with the
topic uses them up, unless it refuses the topic with a reason that asks the
client to send the subscribe again: after `RATE_LIMITED` or `BATCH_OVERFLOW`
they stay kept for the retry, unless the same frame recovered the topic through
another entry and the connection holds it; for a topic one frame names twice
the offset comes back once that frame has answered every entry. A later
`resume` frame replaces what was kept.
For each key it refuses outright the server sends the
`__replay:{topic}` `denied` event (section 8.1) with the refusal reason as
`code`, ahead of `resumed`, so the client drops that topic's offset instead of
reading the ack as covering it. `lastSeenEpochs` entries are read only for
topics that are also `lastSeenSeqs` keys.

`ref` is an OPTIONAL client-allocated correlation id (a safe integer or string,
matching section 3.2). When a recognized `resume` carries a valid `ref`, the
server echoes that `ref` on its `resumed` reply; when `ref` is absent or not a
string or safe integer, the server omits `ref` and emits `{"type":"resumed"}`.
Clients that send keyed `resume` frames correlate keyed `resumed` replies
independently across concurrent resumes while falling back conservatively when
an older server answers with an unkeyed `{"type":"resumed"}`.

### 3.6 Flow control (optional)

| Frame | Dir | Shape |
|---|---|---|
| `lease` | s->c | `{"type":"lease","count":<int>,"ttlMs":<int>}` |
| `request-n` | c->s | `{"type":"request-n","n":<int>,"queued"?:<int>}` |

Credit-based backpressure, active only when the client advertised the `lease`
capability. The server grants a window (`lease`); the client replenishes
(`request-n`); the server re-grants. **The server sizes each grant from its own
pressure posture and MAY ignore `request-n`'s `n`**: `n` is advisory, and a
client MUST NOT build credit math that assumes the next grant equals the `n` it
sent. A client that does not advertise `lease` never sees these frames and is
never flow-controlled at the protocol layer.

Every `<int>` in these frames, and in the `lease` of `hello-ok`, is a whole
number from 0 through `2^53 - 1`; `n` is at least 1.

Each side measures the lease duration (`ttlMs`) using its own monotonic
clock. Adjusting the wall clock does not change the remaining credit window.

`queued` is the sender's permit-starved backlog at request time: how many
sends are waiting because the current window is spent or expired. It is an
optional additive field (section 10): a client with no backlog SHOULD omit it,
an absent or zero field claims no backlog, and a peer that predates the field
ignores it. It is advisory and untrusted - a server MAY fold it into its own
pressure accounting but MUST clamp any use of the value to its own bounds, MUST
ignore `queued` on a connection with no granted window, MUST deduplicate and
weight each connection's contribution by live connection count (so one peer on
an N-connection worker contributes at most `1 / N` to worker-wide saturation
and cannot unilaterally pin `platform.pressure.value` to `1.0`), and MUST NOT
require the field for any grant decision, so a client that never sends it
remains fully flow-controlled.

When sizing a grant window from subscriber density, a server SHOULD cap each
connection's contribution to the worker-wide subscription average (the reference
server caps each connection at 100 subscriptions in the worker mean while still
narrowing an individual heavy connection against its own subscription count), so
one subscriber-heavy peer cannot collapse healthy peers' lease windows.

### 3.7 Errors

| Frame | Dir | Shape |
|---|---|---|
| `error` | s->c | `{"type":"error","code":"<string>","limit"?:<int>,"size"?:<int>,"topic"?:<string\|null>}` |

A protocol-level error the server surfaces to the client (never to the
application). Revision 1 defines these `code` values:

- `CONTROL_FRAME_TOO_LARGE` - a control-shaped frame the client sent reached or
  exceeded the control-frame ceiling (section 1.2) and was rejected, not acted
  on. `limit` is the ceiling in bytes (8192); `size` is the offending frame's
  byte length. The frame was rejected WITHOUT being parsed, so no `ref` or
  `type` can be echoed - the size is the handle a developer has on which frame
  overflowed. The client SHOULD reduce the frame (chunk a batch, move a large
  payload off the control path) and MAY surface the error to a developer.

- `RECOVER_REQUIRES_REF` - a `subscribe` carrying a `recover` of section 3.2's
  shape arrived without a `ref` while the server has a resume hook. `topic`
  names the topic, or is `null` when a whole `subscribe-batch` frame is refused.
  History is the one reply a client must correlate, so the silent-mode rule of
  section 3.2 cannot apply to it: staying silent would leave the client
  believing it had subscribed AND been gap-filled, and resuming over a hole in
  its history. The subscription is NOT installed. The client MUST send a `ref`
  on any subscribe that asks for recovery.

A server bounds the bytes of control frames it will send one connection per
unit of time - every frame in this section is an answer the client asked for, so
the channel amplifies - and a connection that exhausts that bound is CLOSED with
WebSocket close code `4429`, with no `error` frame before it. A client SHOULD
treat `4429` as throttling: reconnect on a slower schedule rather than treat it
as terminal, and stop whatever was driving the control traffic. The bundled
client does exactly this. `4429` is a close code, not an `error` code, so it is
not in the registry below and adds nothing to any frame.

A server that refuses a client for good closes with `4401` (unauthorized) or
`4403` (forbidden). Both are terminal, as `1008` is: the client MUST NOT
reconnect on its own and surfaces the refusal instead.

A server that revokes a connection it had admitted closes with `4403` and a
close reason of exactly one token: `session_revoked`, `user_banned`,
`tenant_suspended`, `replaced` or `policy` (added in 0.6.0-next.97). The
token list is a registry (appendix C.7) and is additive: a client surfaces a
token it does not know as it arrived, with the code. A token is lowercase
letters, digits and underscores, starting with a letter, at most 64
characters. The reason carries
nothing else: no free text and nothing about the user, because a close reason
is logged and cannot be withdrawn; an application that wants to tell the user
more serves it over HTTP after the close. A `4403` without a token stays a
plain refusal. Applications revoke with a registered token. A token-shaped
reason that is not registered is still delivered and surfaced as it arrived,
but no other peer knows what it means; a new reason is added to the `4403`
row of appendix C.7 and to the schema's `x-close-reasons`.

A client whose user ended the session on purpose SHOULD close with `4410`
(leave; added in 0.6.0-next.97). Every other client close, including the
normal close of a page entering the back/forward cache and a close with no
code, says nothing about intent. A server MAY end per-user state such as a
presence entry at once on `4410` instead of holding it for a reconnect.
`4410` is the client's statement, not an authenticated fact, so a server MUST
NOT grant anything on it.

The reference server's presence plugin, when given a grace window, holds a
user's presence entry across a reconnect only after a close that says nothing
about the user, the kind a reload, a navigation, a network drop, a server
fault or a server restart produces: the WebSocket close codes named normal
closure, going away, no status received, abnormal closure, internal error,
service restart and bad gateway, and never after the client's `4410`. The native
runtime also holds the entry when it sends try again later to recover an
incomplete resume or an unreported relay gap. Its close hook marks that case
with `recovery: true`. A close reason from the peer carries no such authority. Every
other close ends the entry at once: a leave, a refusal or a revocation
(`1008`, `4401`, `4403`), throttling (`4429`), other try again later closes, and any other
code a server or an application chose. Of the closes a server sends, only a
refusal or a revocation is terminal for the client, so a server that removes a
user on purpose closes with one of them; a normal closure, or a close with no
close frame, reads as a navigation or a drop and is held. A revoked user's
entry ends with the `4403` that revokes it, since the client does not
reconnect to reclaim it.

Production, `createTestServer`, and Vite dev report peer-initiated closes
with service restart, try again later, bad gateway, or a library- or
framework-registered code as abnormal closure with the diagnostic reason
`Received invalid close payload`. Presence holds the member for its configured
grace window. Reserved or out-of-range peer codes also reach the hook as
abnormal closure. An adapter-initiated close retains its explicit code and
reason. Peer-sent `1008` and `4410` reach the close hook unchanged on each
surface.

These close codes are registered in appendix C.7, which section 10 makes
additive.

The `code` set is a registry (appendix C.4): a client MUST ignore an `error`
frame whose `code` it does not recognize (per section 1.4). Codes are additive
within a revision - a new one does not change any existing frame's shape, and
the ignore rule is what makes adding one safe.

### 3.8 Binary ingress (optional)

| Frame | Dir | Shape |
|---|---|---|
| `ingress-ok` | s->c | `{"type":"ingress-ok"}` |
| `ingress-bind` | c->s | `{"type":"ingress-bind","id":<int>,"kind":"<string>","target"?:<any>}` |
| `ingress-bound` | s->c | `{"type":"ingress-bound","id":<int>}` |
| `ingress-refused` | s->c | `{"type":"ingress-refused","id":<int>}` |

Negotiation for client-to-server binary payload frames (section 6.5), active only
when the client advertised the `wire.ingress:1` capability. `ingress-ok` confirms
the server understands ingress (mirror of `lease-ok`). The client then binds a
client-allocated numeric `id` to a decode-and-route destination: `kind` selects a
server-registered ingress handler, `target` is opaque data that handler
interprets. The server acks a successful bind with `ingress-bound`; the client
MUST NOT send `0x03` ingress frames for an `id` before its `ingress-bound` ack.

A registered owner can supply a synchronous `bind(ws, target, platform)`
policy. A strict `true` admits the destination. A refusal, exception or
asynchronous verdict clears that ID and answers `ingress-refused`; the
client continues over JSON. A later successful bind may use the ID again.
Detect this hook via `features?.ingressBind` on the smooth server module.
A connection may retain 32 bindings and 1,024 UTF-8 bytes of serialized
target per binding. The game kind derives its room from its grant and
retains no target.

A server that does not know the `kind` sends no ack (and no rejection), and the
client keeps that destination on its JSON path - a message is never silently
lost. The silence is deliberate, not an oversight: ingress handlers register
lazily on the server (a destination's handler may not exist yet when the bind
arrives), so "unknown kind" is routinely a TRANSIENT state, and a rejection
frame would force clients to distinguish transient from permanent. Instead the
client MAY re-send the same `ingress-bind` when it has reason to believe the
server is ready (the reference client re-announces after an application-level
round-trip on the same destination); a bind that arrives after the handler
registered acks normally. An unanswered bind therefore costs nothing but the
JSON fallback it would have used anyway. Ingress ids are connection-scoped and
re-announced on reconnect (like `wire-id`, reversed).

### 3.9 Drain / reconnect advisory

A server that is draining or restarting MAY send

```json
{"type":"reconnect","windowMs":<int>,"afterMs"?:<int>}
```

to a connection immediately before it closes it (a graceful `1001`). The client
rolls its OWN reconnect delay, uniform in `[afterMs, afterMs + windowMs)`, and
reconnects on that schedule instead of its normal backoff - so the clients of a
draining node scatter across the window rather than all reconnecting in one
backoff-interval burst and stampeding the replacement. `windowMs` (> 0) is the
dispersal width; `afterMs` (>= 0, default 0) is a floor that holds clients off
entirely while the replacement warms.

This reuses the de-herd design of the data-event `j` field (section 4, Appendix
D): the server advertises the WINDOW, never a pre-rolled offset, so every client
rolls independently. The frame is additive and unknown-type-safe (sections 1.4
and 10) - a client that predates it ignores the unknown `type` and falls back to
normal backoff, so it carries no capability token and the protocol revision is
unchanged. It is advisory only: the client arms the dispersed reconnect when the
close actually arrives, and discards the advisory if the close never comes or a
terminal `4401` / `1008` arrives first.

### 3.10 Client-driven relay (the `game` lane)

The core protocol lets the SERVER publish to a topic (section 4); the `game` lane
lets an AUTHORIZED CLIENT publish to the one room it was granted, with the server
stamping the ordering seq and fanning out to the room. It is the wire for a
real-time session where every participant emits input (a game, a shared
simulation) rather than one server-side author.

| Frame | Dir | Shape |
|---|---|---|
| `game` | c->s | `{"type":"game","event":"<string>","data":<any>,"id"?:<number\|string>}` |
| `game-denied` | s->c | `{"type":"game-denied","reason":"<string>","id"?:<number\|string>}` |

- The `game` frame carries **no topic**. The server derives the destination from
  the connection's *publish grant* - a single topic bound server-side (typically
  at join, once the connection is authorized for the room). A client therefore
  cannot publish to a room it was not granted, and cannot spoof a topic. A
  connection holds at most one grant (one room per socket); binding a second topic
  replaces the first.
- `event` is a string; `data` is any JSON value (or `null`); `id` is an OPTIONAL
  client-chosen input id (a finite number or string) the client attaches to correlate
  the server's fan-out back to its own local prediction.
- On a valid granted frame the server stamps a monotonic per-room `seq` (the
  session-home sequencer, section 7) and fans the frame out to the room's other
  subscribers as an ordinary **data-event** (section 4):
  `{"topic":"<grant>","event":"<string>","data":<any>,"seq":<int>,"id"?:<...>}`.
  The `id` is echoed only when the sender supplied one. The **sender is excluded**
  from the fan-out (echo suppression): it already holds its own input and predicts
  locally, so re-delivering its own frame would be redundant. A receiver reads
  `id` (when present) to reconcile a frame it can attribute; `seq` is the room's
  authoritative order.
- On a frame the server will not relay it answers the SENDER with `game-denied`
  and relays nothing. `reason` is one of:

  | Reason | When |
  |---|---|
  | `FORBIDDEN` | The connection holds no publish grant (never granted, or revoked). |
  | `INVALID` | A supplied `id` is neither a finite number nor a string, the granted event name is empty, exceeds 256 UTF-16 code units, or contains a quote, backslash, code unit below U+0020 or unpaired surrogate, or the granted payload cannot be serialized. A non-string event also receives this denial. |

  A valid `id` is echoed on `game-denied`. An invalid id is omitted. A client can tie
  the rejection to the input it sent. A well-behaved client stops sending `game`
  frames after a `FORBIDDEN` until it re-joins.
- The lane is additive and unknown-type-safe (sections 1.4, 10): a server that
  predates it treats `game` as an unknown control type and hands it to the
  application message handler (a JSON data-event of the app's own making), so the
  frame carries no capability token. The seq semantics are the oracle; a
  0x03 binary twin (section 6.6) carries the same semantics compact-encoded.
- The grant is a SERVER-SIDE primitive (`platform.grantPublish(ws, topic)` /
  `revokePublish` / `publishGrant`), the trusted dual of the subscribe
  authorization of section 3.2. There is no client frame to request a grant: a
  client publishes only to a room the application already bound for it.
- The reference JS adapter's in-memory sequencer is a **single-home** authority.
  It permits this lane in a clustered process only when exactly one I/O worker
  owns sockets (additional compute workers are harmless). With multiple I/O
  workers it refuses server grants/publishes and answers client frames
  `game-denied` / `FORBIDDEN`, rather than weakening the room-sequence promise
  or silently omitting subscribers on sibling workers. A multi-home deployment
  must place an external authoritative room sequencer ahead of this primitive.

### 3.11 Established-message overload

| Frame | Dir | Shape |
|---|---|---|
| `message-overloaded` | s->c | `{"type":"message-overloaded","reason":"<reason>","scope":"connection"|"global","retryAfterMs"?:<int>}` |

When server-side established-message admission refuses an application message,
the server sends `message-overloaded` and keeps the connection open. The refused
message was **not** handled and is not retained for a later retry. A connection
gets at most one such frame per `reason` and `scope` each second, and none for
that pair before `retryAfterMs` has passed; a refusal in between is silent. `reason` is
one of `rate_limit`, `concurrency_limit`, or `queue_full`; `scope` identifies
whether the connection-local or worker-global limit bound the decision.
`retryAfterMs` is present only for `rate_limit` and is a lower bound for another
attempt. Retrying a non-idempotent application message remains the
application's decision.

The gate applies to every server-side application-work lane: frames delegated
to the application `message` hook, client-to-server `0x03` binary ingress
routes, and JSON `game` publishes. Core control frames remain outside it so an
overloaded connection can unsubscribe, request another lease window, or
perform recovery. A concurrency-limited frame may wait only in the configured
bounded queue; once that queue is full, later frames receive `queue_full`
immediately.

### 3.12 Liveness (optional)

| Frame | Dir | Shape |
|---|---|---|
| `liveness` | both | `{"type":"liveness","c"?:<number>,"s"?:<number>}` |
| `0x05` binary | both | c->s: `[0x05][c:f64 BE]` (9 bytes); s->c: `[0x05][c:f64 BE][s:f64 BE]` (17 bytes) |

**Wire status:** provisional (see Meta). The token, the frame and the rules
below can still change before they freeze; an implementer that ships them
tracks this line.

A client that advertises `liveness:1` in `hello.caps` receives one `liveness`
frame right after that `hello`: the server's confirmation that it answers
probes. From then on the client MAY send `liveness` at any time, and the server
answers each one with a `liveness` frame of its own. A re-sent `hello` that
still carries the token is confirmed again; a client treats a confirmation it
already holds as a no-op. A re-sent `hello` without the token replaces the set
(3.1), so the server stops answering; a client MUST NOT drop the token from a
re-sent `hello` while it still probes.

A probe is any control-prefixed (`{"type":`, section 1.1) text frame within
section 1.2's control-frame ceiling whose `type` is `"liveness"` on a connection
that negotiated `liveness:1`. Two clock-sync forms ride this same `liveness:1`
capability without introducing a new `hello.caps` token:

- **JSON timestamped form.** When a `liveness` probe carries only `type` and a
  finite numeric `c` (`{"type":"liveness","c":<clientMonoMs>}`), the server
  answers with `{"type":"liveness","c":<c>,"s":<serverUnixMs>}`, echoing `c`
  and stamping `s` with the server's Unix time in milliseconds. Bare
  `{"type":"liveness"}`, or any `liveness` probe carrying a non-finite `c` or
  unrecognized additive fields, is answered with bare `{"type":"liveness"}`
  (preserving section 10 forward extensibility).
- **Binary `0x05` form.** A connection that negotiated `liveness:1` MAY send a
  9-byte binary clock-sync ping `[0x05][c:f64 BE]` where `c` is a finite
  IEEE-754 big-endian float64 client monotonic millisecond timestamp. The server
  answers with a 17-byte binary pong `[0x05][c:f64 BE][s:f64 BE]` echoing `c`
  and appending the server's Unix time in milliseconds `s` as a big-endian
  float64. A malformed `0x05` binary frame on a `liveness:1` connection (byte
  length other than 9 or non-finite `c`) is silently dropped and never reaches
  the application handler.

Any `liveness`-typed text frame that lacks the section 1.1 `{"type":` prefix,
any `liveness`-typed text frame on a connection that did not negotiate
`liveness:1`, and any `0x05` binary frame on a connection that did not negotiate
`liveness:1`, is not a probe: the server forwards it to the application message
handler unchanged (section 1.4) and does not answer it. The server never sends a
`liveness` or `0x05` frame to a connection that did not negotiate the token. A
client MUST NOT probe before it holds the confirmation for the current
connection; like every capability the token is connection-scoped (section 2), so
a reconnect learns it again.

The answer (text or binary `0x05`) is a core control frame, outside
established-message admission (3.11) and flow control (3.6), bounded by the
per-connection control-frame egress budget, and the server keeps no state for
it: a probe costs one small frame in each direction.

The reference client probes a socket that has received nothing for an idle
window it draws once per connection between 30 and 35 seconds, and drops it
without waiting for a closing handshake when no inbound frame of any kind
arrives within 15 seconds of the probe; any frame counts as the answer. It does
not condemn a socket on a budget its own timers did not keep (a throttled
background page asks again instead). It gives a probe queued behind outbound
data more time while that data visibly drains, and at most three further
budgets while it does not (the application keeps writing to a path that may be
dead). Those numbers are the reference client's, not a requirement. A client
chooses its own cadence and SHOULD probe only a socket that has been quiet for
several seconds, with a per-connection spread so the quiet subscribers of one
broadcast do not probe in the same instant; the probes then stay a negligible
share of a server's traffic.

---

## 4. The data-event envelope

The carrier for every published event. It has no `type` field - it is identified
by the presence of `topic` + `event`:

```
{"topic":"<string>","event":"<string>","data":<any>,"seq"?:<int>,"epoch"?:<int>,"j"?:<number>,"id"?:<number|string>}
```

- `data` is any JSON value (or `null`).
- `seq` is the per-topic monotonic sequence number. It is **omitted entirely**
  when the publisher disabled sequencing, so a frame without `seq` is the legacy
  shape and is valid. When present it is needed for resume (section 7) and
  for gap detection.
- `epoch` is an opaque uint32 (`0..4294967295`) replay generation token.
  A live data-event MUST carry both `seq` and `epoch` or neither, including
  inside a batch. A client compares epochs by equality only (section 7).
- `j` is an OPTIONAL de-herd window in milliseconds: a hint that the client
  SHOULD stagger its reaction to this event by a random delay in `[0, j)` to
  avoid a thundering herd. It is a number (floats are legal), not necessarily an
  integer. A client that ignores `j` is correct, just un-jittered.
- A client MAY additionally observe a reconstructed `t` field (a server
  timestamp) on events delivered through a binary codec; it is informational.
- `id` is an OPTIONAL echo of a client-supplied input id, present only on the
  fan-out of a `game`-lane frame (section 3.10). It is a number or a string, and
  lets a receiver correlate the event to a prediction. Absent on server-authored
  events.

A data-event frame is the one shape that flows in both directions: a
client-originated frame of this shape is delivered to the server's application
message handler.

### 4.1 External-source delivery gaps

An event named `__realtime.gap` without `type`, `seq`, `epoch` or `id` is reserved for a
server-authored notice that an external change source may have missed events
for the envelope's exact
application topic. Its data is `{ "source": "<non-blank identifier>",
"reason"?: "<string>" }`. `source` identifies the bridge or source, not a user;
`reason` is optional diagnostic context. Additional data fields are ignored by
a receiver that does not recognize them. The topic MUST NOT begin with `__`.
The event carries none of `type`, `seq`, `epoch` or `id`. Its optional `j` is a finite number
in `[0, 60000]` milliseconds, with the section 4 dispersal meaning.
A receiver MUST validate this complete shape before treating the envelope as
a notice. In particular, a frame carrying `type`, `seq`, `epoch` or `id` is application data,
including a `game` fan-out with the same event name, and MUST NOT trigger this
recovery behavior. A malformed unsequenced notice MUST be ignored.

A trusted source SHOULD publish this notice after delivery is re-established
following a reconnect or leadership change that may have lost events. It MUST
publish separately to each affected application topic; a pattern is not a
topic. The reference spelling is
`platform.publish(topic, '__realtime.gap', { source, reason }, { seq: false })`,
with an optional `jitterMs` in the options. This uses ordinary topic
subscription and recipient authorization, fan-out and relay. It allocates no
application sequence number and claims no replay offset. A refused publish
does not establish that subscribers were notified: the producer SHOULD retry
within its own bounded backoff policy while the source is available.

A server MAY also send the notice to one connection, outside of any publish, for
events it skipped because that connection's send buffer was full. It then names
the source `send-buffer`, sends one notice for each application topic the
connection is subscribed to, and sends it only to a connection that advertised
`relay.resync:1`. It SHOULD leave at least ten seconds between two rounds of
notices to one connection.

A receiver that implements this notice MUST invalidate the affected view's
saved resume offsets and obtain a fresh authoritative snapshot instead of
trying to replay an unknown gap. It MAY stagger the reload using `j`. Notices
received before that snapshot request starts MAY collapse into one request;
a notice received after it starts requires a snapshot taken after the later
notice. The notice is advisory and does not
itself close the connection or modify the application state. A receiver that
does not implement it MAY ignore the event; it gains no gap-recovery guarantee.

A connection that sent a `hello` without `relay.resync:1` would take the notice
for an event of the application, as browser clients before 0.6 do. A server
SHOULD NOT send it a published notice. A connection that never sent a `hello`
gets published notices.

The notice is ephemeral: it neither persists a source generation nor proves
that a disconnected receiver's later resume is complete. An application that
needs that guarantee MUST validate source generations or reload authoritative
state when reconnecting.

A client-originated `__realtime.gap` data-event is still an application message,
never an instruction to publish or reload another connection's state. An
application MUST authorize any client-triggered path that can cause the server
to publish this notice. The notice neither authenticates its `source` string
nor grants access to the replacement snapshot.

---

## 5. Capability negotiation

The client advertises a flat array of capability tokens in `hello.caps`. The
server records them for the connection and gates every optional feature on token
presence: a connection that did not advertise a token never receives a frame the
token guards. There is no per-topic negotiation and no server-driven downgrade
handshake - capability is connection-level and one-directional (the client
declares what it can decode; the server honours it or falls back to JSON).

The reference client assembles `caps` as `["batch", "batch.hoist:1", "lease",
"wire.ingress:1", "relay.resync:1", "liveness:1", "hello.ok:1",
"wire.noseq:1", "game.fanout:1", "wire.id.batch:1"]` plus every
token each registered wire codec can decode, also on the WebTransport reliable
stream (section 15). A bundle that subscribes no topic itself and registers no
codec cannot read binary topic frames and leaves out `game.fanout:1` and
`wire.id.batch:1`.

### 5.1 Capability registry

Tokens are allocated as `<plugin>.protocol:<n>` (or a bare feature name for the
two core tokens). This table is the registry; a new binary plugin claims a new
token here.

| Token | Binary | schema version | Gates |
|---|---|---|---|
| `batch` | no | n/a | Server may coalesce any data events into one `batch` frame (section 3.3). |
| `batch.hoist:1` | no | n/a | Top-level `topic` (and optional `event`) hoisting on `batch` frames (section 3.3); effective alongside `batch`. |
| `lease` | no | n/a | Credit-based flow control (`lease` / `request-n`, section 3.6). |
| `hello.ok:1` | no | n/a | Coalesces post-`hello` control confirmations into one `hello-ok` frame carrying Unix-ms timestamp `t` and `unsubscribeBatch: true` (section 3.1). |
| `wire.id.batch:1` | no | n/a | Enables prefix-compressed `wire-id-batch` announcements and `wire-id-retire` id evictions (section 3.4). |
| `wire.noseq:1` | yes | n/a | `0x03` frames whose `schemaVersion` bit 7 omits a zero `seq` varint (section 6.1): the server sends that layout only to this connection, and the client sends it on ingress only after `hello-ok` carried `noSeq: true` (section 6.5). |
| `cursor.protocol:2` | yes | 1 | Binary cursor wire, full-string keys (stateless). The GATING token for the whole cursor family: without it no cursor binary is sent at all. |
| `cursor.protocol:3` | yes | 2 | Binary cursor wire, per-connection short-id dictionary. Effective only alongside `cursor.protocol:2`; advertised alone it has no effect (no cursor binary is sent). |
| `cursor.protocol:4` | yes | 3 | Binary cursor wire, time-stamped short-id dictionary. Effective only alongside `cursor.protocol:2` AND `cursor.protocol:3`; without `:3` it has no effect (the connection falls back to the schema-version-1 full-string encode). |
| `cursor.protocol:5` | yes | 4 | Binary cursor wire, time-stamped short-id dictionary with temporally-streamed positions: each cursor's position is bit-packed against its own previous sample, and the streamed value is the float32-narrowed position, so the decoded value is identical to the schema-version-3 wire's. Effective only alongside `cursor.protocol:2` AND `:3` AND `:4`; without the full ladder the connection stays on its highest complete rung. |
| `cursor.protocol:6` | yes | 4 | Two more operations in the schema-version-4 cursor wire, for positions with `z`, `yaw` or `pitch`. `UPDATE_SPACE` is `[6][t:varint]{entry}` and `BULK_SPACE` is `[7][t:varint][count:varint]({entry})*`. An entry is `{keyref}[fields:u8][x:f32][y:f32]` and the values that `fields` names, in the order `z` (bit 0), `yaw` (bit 1) and `pitch` (bit 2), each a big-endian float32. A receiver drops a frame with another bit set. The value streams of `cursor.protocol:5` are neither read nor changed. Effective only alongside `cursor.protocol:2` to `:5`. Without it such a position travels as JSON. |
| `presence.protocol:1` | yes | 1 | Binary presence rosters and field updates (section 6.3.2). |
| `crdt.protocol:1` | yes | 1 | Binary CRDT update wire (opaque bytes; JSON fallback when absent). Whatever the capabilities are, the state vector of a sync request may have one entry that names the deletions of the replica, with clock 0. Its client id is `2^52 + a * 2^20 + (b >> 12)`, a hash of the update that encodes the replica against its own state vector: `a = 0x811c9dc5` and `b = 0x9e3779b9`, then for each byte `a = (a ^ byte) * 0x01000193` and `b = (b ^ byte) * 0x5bd1e995` modulo 2^32. A server may answer with a diff of no bytes when its own answer has the same hash. To any other server the entry says that the replica has no edit of that client, so it is left out when it has one. A sync answer with a v1 `diff` may hold `pieces`, a state vector. A client that knows the field cuts the `diff` into several updates up to that vector, in the order of `orderedPieces` (src/plugins/crdt/order.js), and applies one after the other. Any other client applies the `diff` as it is and ends with the same document. |
| `crdt.protocol:2` | no | n/a | The client reads a sync answer in the Yjs v2 update format, which the answer states as `format: 2`. The application carries that answer, and one without `format` is v1. The server sends v2 only for the state vector `[0]`. Frames, uploads and state vectors are the same as with `crdt.protocol:1`. |
| `smooth.protocol:1` | yes | 1 | Binary entity updates and owner acknowledgements, including field deltas and optional application state bytes. |
| `cellsnap.protocol:1` | yes | 1 | Stateless cell updates, removals and batches with string keys or numeric ids. |
| `wire.ingress:1` | yes | n/a | Client-to-server binary payload frames (sections 3.8, 6.5). |
| `game.fanout:1` | yes | 1 | Server-to-client compact binary fan-out of the `game` lane (section 6.7); the egress mirror of the `game:1` ingress twin. Independent of `wire.ingress:1`. |
| `relay.resync:1` | no | n/a | Unsolicited `__replay:{topic}` `gap` and `rehydrate` markers (section 8.1): the server MAY tell this connection, outside any `replay` request or resume, that it lost events for a topic the connection subscribes, or cannot rule that out. Also the `__realtime.gap` notices (section 4.1): those for events skipped for this connection, and published ones, which a connection that sent a `hello` gets only with this token. |
| `liveness:1` | no | n/a | Application-level liveness (section 3.12): the server confirms the token right after `hello` and answers each client `liveness` frame in kind. |

Rules:

1. **Per-feature, versioned tokens.** Each binary plugin owns its token and
   versions it independently. A future incompatible schema ships as a new token
   version. A client that does
   not know it simply never advertises it and keeps the version it knows, or JSON.
2. **The schema version is the fine gate within a token.** It is the second byte
   of every `0x03` or `0x04` frame (section 6). The cursor family shares one gating token
   family but selects its schema version (1, 2, 3, or 4) from the negotiated set,
   so a single connection always sees one cursor schema version on the wire.
3. **From 0.6.0 on, a token is never reinterpreted.** Adding a field to a frame an existing token
   already gates is fine (unknown JSON fields are ignored). Changing the meaning
   of an existing field requires a new token version.
4. **Absence is JSON.** Old client, old server, or a missing token all converge on
   the same JSON path.

### 5.1b Ingress kind registry

`ingress-bind` frames (section 3.8) bind a client-allocated ingress id to a
versioned `kind` token on connections that negotiated `wire.ingress:1`. This
table is the formal registry of core and plugin ingress kinds:

| Kind | schema version | Target | Payload / meaning |
|---|---|---|---|
| `smooth.command:1` | 1 | `{topic}` | Smoothed-entity command batch: `[count:varint]` followed by `[idDelta:varint][cmd:wire-value]` entries (section 6.5). |
| `smooth.command:2` | 2 | string or `{key}` by default | Command batches, center updates, center clears and application-defined actions (section 6.5). |
| `game:1` | 1 | none (derived from publish grant) | Client-driven relay binary twin: single `wire-value` array `[event, data]` or `[event, data, id]` (section 6.6). |
| `cursor.move:1` | 1 | `{topic}` | Binary cursor-movement ingress frame bound to a cursor topic (section 6.5). |
| `crdt.update:1` | 1 | `{topic}` | Binary CRDT update ingress frame bound to a CRDT document topic: `[mountId:varint]` followed by the raw update bytes (section 6.5). |

### 5.2 Not capability tokens

Three mechanisms look like they might be tokens but are not, and a client MUST
NOT advertise them:

- **Resume** (both the `resume` frame and resume-on-subscribe) is not a
  capability. It is always available; a server that predates resume-on-subscribe
  simply ignores the `recover` field and the client degrades to a plain
  resubscribe (section 7).
- **Resume epochs** require no negotiation. The `subscribed` ack, numbered
  live frames and the optional `lastSeenEpochs` field of `resume` carry
  the generation of a topic's sequence space (section 7).
- **Cursor viewport** culling is not negotiated. The `cursor-viewport` ingress
  frame (section 8) is plain JSON, gated only by topic membership; there is no
  `cursor.viewport` token. Viewport culling is a server-side option, transparent
  to the wire.

---

## 6. The binary topic frame (`0x03` and `0x04`)

A server sends unsequenced topic payloads in `0x03` frames and numbered
topic payloads with their replay generation in `0x04` frames. In the ingress
(client-to-server) direction `0x03` carries a bound input payload (section 6.5), and
ONLY when `wire.ingress:1` was negotiated; a client MUST NOT emit a `0x03` frame
otherwise (client-originated binary without an ingress binding is application
payload), and MUST NOT emit `0x04` in the ingress direction.

### 6.1 Layout

```
[0x03][schemaVersion:u8][topicId:varint][seq:varint][payload ...]
[0x03][schemaVersion|0x80:u8][topicId:varint][payload ...]           (seq == 0, wire.noseq:1)
[0x04][schemaVersion:u8][topicId:varint][seq:varint][epoch:varint][payload ...]
```

- `0x03` - the demux byte for ingress and unsequenced egress frames.
- `0x04` - the demux byte for all numbered egress frames (`seq >= 1`).
  A receiver MUST reject a `0x04` frame whose `schemaVersion` byte
  has bit 7 (`0x80`) set, whose `seq` is `0`, or whose `epoch` exceeds
  `4294967295` (uint32).
- `schemaVersion` - one unsigned byte. Bits 0-6 (`0x7f`) carry the 7-bit plugin
  codec schema version (`0..127`), the fine gate within a capability token
  (section 5). A sender MUST refuse a version outside that range instead of
  truncating it, which would select another schema. Bit 7
  (`0x80`, `WIRE_FLAG_NO_SEQ`) is a flag on `0x03` frames:
  when set, the `seq` varint is omitted from the wire header and decodes as
  `seq == 0`; when clear, the `seq` varint is present, including an explicit
  `0x00`. A receiver that negotiated `wire.noseq:1` accepts both forms. The
  layout is negotiated because a receiver without the token reads the `seq`
  varint unconditionally: a server sets bit 7 and omits a zero `seq` only on a
  frame to a connection that advertised `wire.noseq:1`, and SHOULD do so there;
  every other connection gets the explicit `0x00`. A frame shared byte for byte
  by several connections (a shared cohort, section 6.2) uses bit 7 only when
  every one of them may receive it. The client direction is section 6.5. Bit 7
  MUST be clear on `0x04` frames. A client rejects a schema version its codec
  does not implement.
- `topicId` - the numeric topic id (egress) or ingress id (section 6.5),
  announced by a `wire-id` frame (section 3.4, 6.2) at or before the first `0x03`
  or `0x04` frame that uses it. See section 6.2 for the id value range.
- `seq` - the per-topic monotonic sequence number (the same value the JSON
  envelope carries in `seq`). On `0x03` it is `0` (omitted via bit 7 `0x80`
  where the layout was negotiated) in three cases: the publisher disabled sequencing for the topic, the frame is
  a single-target send that lies outside the topic's sequence space, or the
  frame is an ingress frame (section 6.5). A client MUST NOT treat a `0` seq as
  a meaningful position. On `0x04`, `seq` MUST be at least `1`.
- `epoch` (`0x04` only) - the opaque uint32 replay generation token for this
  numbered frame, encoded as an unsigned LEB128 varint.
- `payload` - opaque codec bytes; the framework does not inspect them. Their
  layout is the plugin codec's own contract.

A separate binary leading byte `0x05` is assigned to provisional `liveness:1`
clock-sync ping/pong frames (section 3.12): `[0x05][c:f64 BE]` (9 bytes, c->s)
and `[0x05][c:f64 BE][s:f64 BE]` (17 bytes, s->c). It carries no `schemaVersion`,
`topicId`, or `seq`.

### 6.2 Topic-id binding and id range

A `0x03` or `0x04` frame carries a numeric `topicId`, never a topic name.
`topicId` is an unsigned integer up to 2^53-1. A client MUST decode and store it
as such (the varint decode of section 6.3 uses division, not 32-bit shifts, for
this reason), and resolves any `topicId` strictly through the `wire-id` mappings
it has recorded rather than assuming a fixed numeric range. The reference server
partitions its two monotonic id spaces by parity so they remain provably
disjoint across `1..2^53 - 1` without widening headers:

- **Per-connection ids are positive even integers starting at 2 (`2, 4, 6, ...`).**
  `0` is never allocated because section 14.6 reserves it for the WebTransport
  datagram implicit room binding. The server allocates an even id lazily, on the
  first binary frame it sends for a topic to a given connection, and announces it
  in a `wire-id` frame on the same ordered socket immediately before that first
  binary frame. The binding resets on reconnect.
- **Shared (cohort) fan-out ids are positive odd integers starting at 1 (`1, 3, 5, ...`).**
  A topic promoted to shared fan-out (a cohort of connections receiving one
  server-encoded frame) announces a SERVER-WIDE odd id, keeping the first 64
  shared topics in a 1-byte varint (`1..127`) and up to 8,192 in 2 bytes. Older
  servers allocated shared ids from 2^32 upward (4294967296 and above), and a
  long-lived monotonic counter can exceed 32 bits, so a client MUST still decode
  and store any `topicId` up to 2^53-1 without 32-bit truncation.

A shared-fan-out `wire-id` is announced at COHORT-JOIN time - at subscribe for
a topic already promoted to shared fan-out, or at the topic's FIRST shared
publish for connections that were already subscribed when the promotion
happened. Either way the announce MAY arrive long before any binary frame for
that topic and MAY never be followed by one. A per-connection `wire-id` is
announced immediately before its first binary frame. In all cases the announce
arrives at or before the first binary topic frame that uses the id; a client MUST
record every `wire-id` mapping on arrival.

### 6.3 Primitive encodings (for codec authors)

The framework helpers a plugin codec builds on:

- **varint** - canonical unsigned LEB128 carrying an unsigned safe integer in
  `0..2^53 - 1` (`9007199254740991`): 7 data bits per byte, least-significant
  byte first, continuation bit `0x80` set on every byte but the last. Because
  values above `2^53 - 1` cannot be represented, a canonical varint is at most
  8 bytes long, with byte index 7 (the 8th byte) carrying at most 4 payload bits
  (`<= 0x0f`, continuation bit clear). Senders MUST emit the minimal canonical
  form. Decoders MUST advance the accumulated value by multiplication/division
  (or 64-bit-safe math), NOT a 32-bit shift, so values above 2^32 (section 6.2)
  round-trip exactly and a sequence number is never truncated, and MUST reject
  varints exceeding 8 bytes, values exceeding `2^53 - 1` (8th byte `> 0x0f`),
  and non-canonical overlong encodings (a multi-byte varint whose trailing byte
  is `0x00`).
- **f32** - 4-byte big-endian IEEE-754 single precision.
- **f64** - 8-byte big-endian IEEE-754 double precision.
- **str** - a varint byte-length prefix followed by that many UTF-8 bytes (not
  null-terminated). Encoders MUST write well-formed UTF-8 (RFC 3629) and write
  U+FFFD for an unpaired surrogate. Decoders MUST reject ill-formed UTF-8 and
  MUST NOT repair it, because two peers that repair it differently would
  disagree about a key. A leading U+FEFF is part of the string. A receiver
  drops a frame with an ill-formed string whole, like any other malformed
  payload, and keeps the connection and its codec state. If that frame assigned a
  dictionary id, later frames that refer to the id are dropped too, until it is
  assigned again.
- **Per-connection key dictionaries (stateful codecs)** - stateful binary codecs
  (such as `cursor.protocol:3`+ and `smooth.protocol:1`) intern repeated key and
  field-name strings into per-connection short-id dictionaries (`v == 0`
  `KEY-ASSIGN` binding `id -> key`, `v == 1` `INLINE` key without binding,
  `v >= 2` `REF` resolving `id = v - 2`). Each dictionary id space is bounded to
  at most **65,536** entries (`0..65535`). Decoders MUST reject any `KEY-ASSIGN`
  whose `id` is `>= 65536` or that would grow the dictionary past 65,536
  entries. Re-assigning an existing `id` evicts the previously bound key; any
  associated per-key codec state (such as cursor value-stream slots or smooth
  delta state) MUST be evicted or bounded to the same 65,536-entry cap so
  neither `KEY-ASSIGN` nor `INLINE` key floods can grow decoder memory
  unboundedly.

#### 6.3.1 Generic compact value codec (`wire-value`) (normative)

The schema-free compact value codec used by `smooth.command:1` (section 6.5),
`game:1` (section 6.6), `game.fanout:1` (section 6.7), and compact literal
fields in `smooth.protocol:1` encodes the JSON value space plus raw byte slices
as a self-describing `[tag:u8][payload...]` stream. On JSON values, an encode
followed by a decode MUST match `JSON.stringify` / `JSON.parse` round-trip
semantics:

| Tag byte(s) | Name | Payload | Decoded value / notes |
| --- | --- | --- | --- |
| `0x00` | `TAG_NULL` | none | `null` (also encodes `undefined`, non-finite numbers, and unsupported JS scalars) |
| `0x01` | `TAG_FALSE` | none | `false` |
| `0x02` | `TAG_TRUE` | none | `true` |
| `0x03` | `TAG_INT` | `[zigzag:varint]` | Signed integer in `[-2^52, 2^52 - 1]`: `v >= 0 ? v * 2 : v * -2 - 1`; decode `(u % 2 === 0) ? u / 2 : -(u + 1) / 2` |
| `0x04` | `TAG_FLOAT` | `[f64]` (8-byte BE) | Finite IEEE-754 double; decoders MUST reject `NaN` and `+/-Infinity` |
| `0x05` | `TAG_STRING` | `[str]` (`[len:varint][utf8]`) | UTF-8 string |
| `0x06` | `TAG_ARRAY` | `[count:varint][value...]` | Array of `count` nested `wire-value` elements |
| `0x07` | `TAG_OBJECT` | `[count:varint]([key:str][value])...` | Plain object; each key is a raw `str` primitive (not tagged) |
| `0x08` | `TAG_BYTES` | `[len:varint][raw bytes]` | Raw byte slice of `len` bytes (`len <= 1048576`); decoders return an owned copy |
| `0x09` | `TAG_F32` | `[f32]` (4-byte BE) | Finite IEEE-754 single; decoders MUST reject `NaN` and `+/-Infinity` |
| `0x0A..0x3F` | reserved | - | Unassigned; decoders MUST reject with a decode error |
| `0x40..0x5F` | `INLINE_STR` | `[utf8]` (`tag & 0x1f` bytes) | UTF-8 string of `0..31` UTF-8 bytes |
| `0x60..0x6F` | `INLINE_ARR` | `[value...]` (`tag & 0x0f` items) | Array of `0..15` nested `wire-value` elements |
| `0x70` | `TAG_SHAPE_DEF` | `[count:varint][key:str]...[value...]` | Plain object; registers `[key_0..key_{n-1}]` as the next frame-local shape id (`0..255`) before decoding its values |
| `0x71` | `TAG_SHAPE_REF` | `[shapeId:varint][value...]` | Plain object using the keys of previously defined `shapeId` in the current value |
| `0x72..0x7F` | reserved | - | Unassigned; decoders MUST reject with a decode error |
| `0x80..0xFF` | `INLINE_INT` | none | Signed integer `tag - 0xA0` (`-32..95`; `0x80` = `-32`, `0xA0` = `0`, `0xFF` = `95`) |

Encoder selection rules:

- **Integers** - a finite integer `v` in `[-32, 95]` encodes as the single-byte
  `INLINE_INT` tag `v + 0xA0` (`-0` maps to `0xA0` and decodes as `0`, matching
  JSON). Any other integer in `[-2^52, 2^52 - 1]` encodes as `TAG_INT` with an
  unsigned LEB128 zigzag varint.
- **Floating-point and wider numbers** - any other finite number encodes as
  `TAG_F32` when single-precision round-trips losslessly (`Math.fround(v) === v`),
  and as `TAG_FLOAT` (`f64`) otherwise. Non-finite numbers (`NaN`, `+/-Infinity`)
  encode as `TAG_NULL`.
- **Strings** - encoders compute the UTF-8 byte length (NOT UTF-16 code unit
  count). Strings of `0..31` UTF-8 bytes encode as `INLINE_STR` (`0x40 | byteLength`)
  followed by the UTF-8 bytes; longer strings encode as `TAG_STRING` followed by
  a varint byte length and the UTF-8 bytes. The rules of `str` (section 6.3) on
  ill-formed UTF-8 and a leading U+FEFF hold for both forms and object keys.
- **Byte slices** - raw byte buffers (`Uint8Array`) encode as `TAG_BYTES`
  followed by `[len:varint][raw bytes]`. Encoders MUST reject slices longer than
  `1048576` bytes (1 MiB).
- **Arrays** - arrays of `0..15` elements encode as `INLINE_ARR` (`0x60 | count`)
  followed by the encoded elements; longer arrays encode as `TAG_ARRAY` followed
  by `[count:varint]` and the encoded elements.
- **Objects** - plain objects omit own-enumerable keys whose value is
  `undefined`, a function, or a symbol (matching `JSON.stringify`), then emit
  `TAG_OBJECT`, `[keptCount:varint]`, and each `[key:str][value]` pair. When
  opt-in shape interning is enabled, non-empty objects emit `TAG_SHAPE_DEF` on
  first occurrence of a key tuple (up to 256 shapes per value) and
  `TAG_SHAPE_REF` on subsequent occurrences.

Decoder requirements and resource bounds:

- **Backward compatibility** - decoders MUST accept both the compact inline tags
  (`INLINE_INT`, `INLINE_STR`, `INLINE_ARR`) and the long-form tags (`TAG_INT`,
  `TAG_STRING`, `TAG_ARRAY`) for every value, regardless of magnitude or length.
- **Unassigned tags and non-finite floats** - decoders MUST reject any byte in
  `0x0A..0x3F` or `0x72..0x7F`, any `TAG_SHAPE_DEF` past 256 shapes per value,
  any `TAG_SHAPE_REF` referencing an undefined shape id, any `TAG_INT` varint
  exceeding `2^53 - 1`, and any `TAG_F32` or `TAG_FLOAT` payload decoding to
  `NaN` or `+/-Infinity`.
- **Container and byte-slice bounds** - decoders MUST enforce at most **64**
  nested containers, at most **65,536** value nodes across a frame (counting
  roots, containers, and element/property values; object keys are raw `str`
  primitives outside the node count), and at most **1,048,576** bytes (`1 MiB`)
  for any single `TAG_BYTES` slice. Before allocating a container (`TAG_ARRAY`,
  `INLINE_ARR`, `TAG_OBJECT`, `TAG_SHAPE_DEF`, or `TAG_SHAPE_REF`), the decoder
  MUST verify that the nesting depth is below 64, that `count` fits in the
  remaining frame bytes (at least 1 byte per array element or `TAG_SHAPE_REF`
  value, and 2 bytes per `TAG_OBJECT` or `TAG_SHAPE_DEF` pair), and that
  `count` fits in the remaining per-frame node budget. Before copying a
  `TAG_BYTES` slice, the decoder MUST verify that `len <= 1048576` and `len`
  does not exceed the remaining frame bytes, and MUST return an owned copy so
  decoded values do not pin the incoming frame buffer. A `game:1` frame from a
  client is bounded more tightly, by its own size and by the names its shapes
  repeat (section 6.6).
- **Prototype safety** - a `"__proto__"` object key MUST be defined as an own
  enumerable data property on the decoded object (matching `JSON.parse`), never
  invoking a prototype setter.

#### 6.3.2 Presence (`presence.protocol:1`)

A schema 1 presence payload starts with one opcode byte. Each roster is
`[count:varint]` followed by that many `[key:string][valueJson:string]`
pairs. Both strings have the UTF-8 byte length prefix of section 6.3.
Leaves include the same member data as joins.

| Opcode | Event | Fields after the opcode |
| --- | --- | --- |
| 1 | `state` | roster |
| 2 | `diff` | joins roster, leaves roster |
| 3 | `heartbeat` | roster |
| 4 | `diff` | joins roster, leaves roster, `updates` object encoded as one `wire-value` (section 6.3.1) |

Use opcode 4 when a diff includes field changes. The keys of `updates` are
member keys and the values contain the fields to merge. The encoding is
stateless and shared by all binary subscribers to the same event. A receiver
drops a payload with bytes after its last field.

#### 6.3.3 Smooth entities (`smooth.protocol:1`)

A schema 1 payload starts with one opcode byte. `key` is a reference into the
connection's entity dictionary and `field` one into its field dictionary
(section 6.3). All smooth topics of a connection share these dictionaries, the
stamps and the streams below. `t` is the server time in integer milliseconds. The first stamp on
a connection is absolute and each later one is the nonnegative difference
from the stamp before it.

| Opcode | Event | Fields after the opcode |
| --- | --- | --- |
| 1 | `update` | `[t][key][json:str]`, a state of any type |
| 2 | `update` | `[t][key][x:f32][y:f32]`, a state with exactly these two fields |
| 3 | `ack` | `[flags:u8][id:varint][time:varint][body]`, see below |
| 4 | `remove` | `[key]` |
| 5 | `update` | `[t][key][delta][numbers]` |
| 6 | `update` | `[t][key][numbers]`, repeats the number fields of the entity's last delta |
| 7 | `update-batch` | `[t][count:varint]`, then `count` entries, then `[numbers]` |
| 8 | `update` | `[t][key][len:varint][bytes]`, an application-defined state |

A batch entry is `[opcode:u8][key]` followed by the fields that the same opcode
has after its key, without the `numbers`. The numbers of all entries follow
the last entry as a single bit stream in entry order. Opcodes 1, 2, 4, 5, 6
and 8 may appear in a batch. A batch carries 1 to 65,536 entries. The decoder
rejects a count if fewer than two bytes per entry remain for the opcode and key.

```
delta = [n:varint][field]*n  [m:varint][field, wire-value]*m  [k:varint][field]*k
```

The three lists hold the changed number fields, the other changed fields with
their values, and the removed fields. All other fields keep their value from
the entity's last delta. Opcodes 1, 2 and 8 replace the state for the
application and leave that basis alone. Opcode 4 and the eviction of a key
discard it.

**Numbers** form one bit stream, most significant bit first, padded with zero
bits to a full byte. Each number is encoded against the previous number of the
same entity and field. Number streams end when their field is sent as a value or
removed. A first number is one bit and its raw pattern, `0` with a
float32 or `1` with a float64. It selects the lane `int` for a safe integer
other than negative zero, and otherwise the lane of its width. A later
number starts with a prefix:

| Prefix | In lane `int` | In lane `f32` | In lane `f64` |
| --- | --- | --- | --- |
| `0` | same step as before | same value | same value |
| `10` | `step` | `xor32` | `xor64` |
| `110` | to `f32` | to `int` | to `int` |
| `111` | to `f64` | to `f64` | to `f32` |

A lane change is followed by `0` for an unchanged value, or for an unchanged
step in `int`, or by `1` and the payload of the new lane.

- `step` is the change of the difference between consecutive integers:
  `0` with 7 bits, `10` with 9, `110` with 12 or `111` with 32, each in two's
  complement. A value in another lane resets the difference to zero.
- `xor32` is the exclusive or with the float32 pattern of the previous number.
  `1` starts a window of `[lead:5][length-1:5]` and the `length` bits behind
  the leading zeros. `0` reuses the last window. A number too large for
  float32 leaves the pattern as it was, or zero if it was the first.
- `xor64` is the same on the float64 pattern, with `[lead:6][length-1:6]`.

**Acknowledgements** go to the owner of an entity. Bit 0 of `flags` marks
`id` as the nonnegative difference from the id of the previous
acknowledgement. Bit 1 marks `time` as the difference from its time, with the
zigzag mapping of section 6.3.1. Bits 2 to 4 hold the subtype, bits 5 to 7
MUST be zero:

| Subtype | Body |
| --- | --- |
| 0 | `[x:f32][y:f32]` |
| 1 | `[json:str]` |
| 2 | one `wire-value`, for a state that is not an object |
| 3 | `[0:u8][delta][numbers]`, or `[1:u8][numbers]` to repeat the last number fields |
| 4 | `[len:varint][bytes]`, an application-defined state |

Subtype 3 has its own basis and number streams on the connection, apart from
those of the entities. It shares their field dictionary. Every acknowledgement
delivers the complete current state, so a sender compares the values it sent
before, also when the application changed an object in place. A receiver that
hands the state to an application that may change it keeps its own copy.

A receiver MUST drop a payload that is truncated, has bytes left over or uses
an unknown opcode, flag or subtype. A rejected batch or acknowledgement MUST
leave every dictionary, basis and number stream as it was.

#### 6.3.4 Entity cells (`cellsnap.protocol:1`)

A schema 1 payload stands alone: it uses no dictionary and no earlier frame.
It starts with `[opcode:u8][flags:u8]`. Bit 0 of `flags` marks the entity as
`[entityId:varint]` instead of `[key:str]`. Bit 1 marks `t` as a varint with
the full time. Without it `t` is the time modulo 65536 in two big-endian
bytes. All other bits MUST be zero.

| Opcode | Event | Fields after the flags |
| --- | --- | --- |
| 1 | `update` | `[t][entity][json:str]` |
| 2 | `update` | `[t][entity][x:f32][y:f32]` |
| 3 | `remove` | `[entity]`, with flag bit 1 clear |
| 4 | `cell-batch` | `[t][count:varint]` and `count` entries, with flag bit 0 clear |
| 5 | `update` | `[t][entity][len:varint][bytes]`, an application-defined state |
| 6 | `update` | `[t][entity][state:wire-value]` |

A batch entry is `[kind:u8][entity]` and the state. Bit 7 of `kind` marks an
`entityId`. Its low bits select `0` two f32 coordinates, `1` a `wire-value`, `2`
application bytes with their length, `3` a removal without a state, or `4` a JSON string.
Entries apply in order, at most 65,536 of them.

A sender uses the short time only if its receivers know the server clock to
within 32768 ms. They choose the time nearest to their estimate, from 32768 ms
before it to 32767 ms after it. A receiver without an estimate MUST drop the
frame. A sender uses an `entityId` only after it told the receivers
which key it stands for.

### 6.4 Backward compatibility and degradation

A topic is sent in binary form only to a connection that advertised the matching
binary token. Any other connection (no `hello`, missing token, or unknown schema
version) receives the JSON data-event envelope for the same topic. The two forms
are interchangeable at the topic level; a deployment can serve binary and JSON
subscribers of the same topic simultaneously. JSON defines the value: a binary
cell state or acknowledgement decodes to what `JSON.parse` returns for the
same data. This includes text with unpaired surrogates, dates and typed arrays.
Two exceptions in plain entity updates carry more than JSON can: a byte slice
arrives as bytes, and a BigInt as `null`.

Binary delivery for a capability MAY cease permanently mid-connection. If a
`wire-id` announce or a stateful binary frame is dropped under backpressure, or a
stateful codec fails while encoding against that connection's state, the server
can no longer trust that connection's decoder state for that capability, so it
degrades that capability to JSON for the rest of the connection (it recovers on
reconnect). A server MAY also send any single frame as JSON, for example when a
stateless codec cannot encode that value. Therefore **a client MUST accept the JSON data-event form of any
topic at any time, even after it has received binary frames for that topic.** A
client that treats the first binary frame for a topic as a commitment to binary
will break.

### 6.5 Ingress direction (client -> server)

A connection that advertised `wire.ingress:1` (section 3.8) MAY send the same
`0x03` frame in the client-to-server direction, to move a hot client input path
off the JSON control envelope (and off the per-frame `JSON.parse` it costs). The
layout is identical:

```
[0x03][schemaVersion:u8][ingressId:varint][seq:varint][payload ...]  (explicit seq)
[0x03][schemaVersion|0x80:u8][ingressId:varint][payload ...]         (seq omitted, after hello-ok noSeq)
```

The only reinterpretation is the id slot: it carries a client-allocated *ingress
id*, bound to a destination by an `ingress-bind` frame (section 3.8) and confirmed
by `ingress-bound` before the first `0x03` ingress frame. `schemaVersion` (bits
0-6) selects the destination codec's payload revision; `payload` is the
consumer's encoded value, opaque to the framework. The reference client sends
`seq` `0`. It sets bit 7 (`0x80`, section 6.1) and omits that `seq` varint only
after the server's `hello-ok` carried `noSeq: true` in answer to its
`wire.noseq:1` (section 3.1); a server that never says so gets the explicit
`seq`, which every server parses. A server that confirms `noSeq` accepts both
forms.

The ingress id space is client-allocated and per-connection (starting at 1), fully
separate from the server-allocated topic-id space of the egress direction, so the
two never collide. On reconnect the client re-announces its bindings from a fresh
`ingress-ok` (the server reset its binding map with the new connection).

Ingress is opt-in and additive: a client that never advertises `wire.ingress:1`,
or a binding the server never acked, uses the equivalent JSON frame - the two are
interchangeable and a deployment can serve both on the same destination.

The first consumer is the smoothed-entity command channel (`smooth.command:1`): a
flush batch of `{id, cmd}` commands encodes as `[count:varint]` then, per command,
`[idDelta:varint][cmd]`, where `cmd` is encoded with the generic compact value
codec (`wire-value`, section 6.3.1 - matching a `JSON.stringify`/`JSON.parse`
round trip on the JSON value space). The decoded batch is identical
to what the JSON path delivers. On either path, command ids must increase
per binding: the reference authority drops a command whose id is not above
the last id it accepted for that binding, and a rebind of the entity to a new
connection starts a fresh id sequence. A client that resends recent commands
for loss tolerance relies on this to have each applied once. The adapter accepts up to 64 nested containers
and 65,536 compact values per frame, counting roots, containers and their
values. Object keys are length-prefixed strings outside the node count.
Declared child counts must fit the remaining bytes before a container is
allocated. These limits also apply to game payloads and to compact literals
in smooth-state deltas. Senders fall back to JSON when a compact value would
exceed them. Smooth full-state and JSON acknowledgment payloads carry JSON text.

For `crdt.update:1`, bind the document target `{topic}`. The schema 1
payload is `[mountId:varint][raw update bytes]`. Encode the mount id as a
canonical unsigned LEB128 integer from 0 through 4294967295 (at most five
bytes). All remaining bytes form one nonempty Yjs v1 update. The sender
requests reliable delivery (`volatile: false`) and uses its JSON update
transport when the binding is unavailable, the binary size limit excludes
the update, or the binary send returns false. The receiver must copy the
update before retaining it past the synchronous ingress route.

#### Smooth command batches and actions

A `smooth.command:2` binding uses schema version 2. Its payload starts with one
sub-op byte. The reference authority accepts an entity key string or
`{key}` as the target and checks ownership against the sending socket on
each enqueue. An application can supply its own bind policy and key resolver.

| Byte | Payload after the sub-op |
| --- | --- |
| `0x01` batch | `[flags:u8][count:varint]`, then `[idDelta:varint][input:wire-value]` per command |
| `0x02` center | `[x:f32 BE][y:f32 BE]` |
| `0x03` center-clear | Empty |
| `0x04` action | `[flags:u8]`, then the indicated application fields in bit order |

Batch flag bit 0 (`CMD_FLAG_ABSOLUTE`) makes the first id an absolute varint.
With bit 0 clear, add the first delta to the greatest command id decoded for
this binding (`prevCmdId`). Every subsequent delta adds to the preceding id
in this batch. The decoder accepts nondecreasing ids, each a nonnegative
safe integer. It commits the greatest id only after a complete, nonempty
batch. Older redundant entries cannot lower it. The authority separately
filters duplicate and stale commands using its last **accepted** id.

Both peers start with no base and reset their codec state on rebind or
reconnect. A relative batch requires an initialized base. Use it only on an
ordered binding after confirmation of the current base from that binding.
A transport can accept a send that the server later sheds before decode.
Until confirmation, or on an unreliable transport, send the first id in
full. An absolute frame with the latest commands restores the common base.
Switching to JSON requires a fresh absolute batch on return to binary.

Action flag bits select an optional id varint (bit 0), a pair of floats
`x, y` (bit 1), a float `angle` (bit 2), and `data` as one wire-value (bit 3).
The application defines their meaning. Only batches change the command base.

Drop a frame with the wrong schema, unknown sub-op or flag bits, a missing
base, an invalid id, a nonfinite float, a malformed or truncated value, or
trailing bytes. Floats are big-endian binary32. A batch may have at most
4096 entries, each requiring at least two remaining bytes before allocation.
All compact inputs in the frame share the section 6.3.1 limits. A rejected
frame leaves decoder state unchanged.

### 6.6 Client-driven relay binary twin (the `game` lane)

The `game` lane (section 3.10) has a binary twin: the same semantics
(topic-from-grant, server-stamped seq, sender-excluded fan-out, id echo)
compact-encoded on the `0x03` ingress seam, for a connection that runs its input
path off JSON. It is a NORMAL consumer of the ingress transport of section 6.5,
registered as the ingress kind **`game:1`** - it introduces no new leading byte
and no new framing:

```
[0x03][schemaVersion:u8][ingressId:varint][seq:varint][payload ...]  (explicit seq)
[0x03][schemaVersion|0x80:u8][ingressId:varint][payload ...]         (seq omitted, after hello-ok noSeq)
```

- The client `ingress-bind`s an id to kind `game:1` with **no `target`** (the
  destination topic is the connection's publish grant, resolved server-side, never
  named in the frame - the binary twin preserves the "no client topic" property of
  the JSON lane exactly).
- `schemaVersion` is `1`. `payload` is a SINGLE value-codec value (section 6.3, the
  generic codec the `smooth.command:1` kind also uses, so the ingress seam stays
  one codec table): the array `[event, data]`, or `[event, data, id]` when the
  client supplied an input id. A decoded non-array, or a `game`-with-no-grant, is a
  denial (below), never a crash. The frame's `seq` slot carries `0`, or is
  omitted via bit 7 (`0x80`) under the negotiation of section 6.5; the
  authoritative ROOM seq is the one the server stamps on fan-out, as in the
  JSON lane.
- The whole frame, header included, MUST stay **under 8192 bytes**, the ceiling
  of the JSON form (section 1.2). A server answers a frame that reaches it with
  `{"type":"game-denied","reason":"INVALID"}` (`FORBIDDEN` without a grant). It
  MUST NOT decode, number or relay any of it, so the answer has no `id`. The
  reason for the limit is a room member that takes JSON: raw bytes are about
  twelve times as long there. A fan-out frame (section 6.7) has no such limit.
- The names that shapes (`0x70` and `0x71`) give to the objects of one frame,
  counted once for every object, MUST NOT exceed **262,144** UTF-16 code units
  in all. A server answers a frame above that in the same way, without a number
  or a relay. Names of up to 32 code units can never reach the limit.
- Decode routes to the same server primitive the JSON lane calls
  (`platform.publishGame(ws, grant, event, data, id)`), so the fan-out is
  byte-identical to the JSON lane's fan-out: the JSON lane is the conformance
  ORACLE and the binary twin produces the identical room delivery.
- A grantless connection, or an `event` that is not a valid name, is answered
  `game-denied` (`FORBIDDEN` / `INVALID`) exactly as the JSON lane (the gate is on the grant, not
  the transport). A client uses the JSON `game` frame whenever it has not
  negotiated binary ingress; the two are interchangeable on the same grant.

**Wire status:** frozen with revision 1 since the 0.6.0 release. The reference
server decodes `game:1` and fans out identically to the JSON lane (`test/relay-oracle.test.js`
drives a real `0x03` frame end to end). Binary ingress is opt-in (section 5): a
client that has not negotiated `wire.ingress:1` uses the JSON `game` frame and is
complete and correct. The client-side binary ENCODER lives with the consuming
input channel (as the `smooth.command:1` encoder does), not in the core adapter.

### 6.7 Server-driven relay binary twin (the `game` lane fan-out)

The `game` lane fan-out (section 3.10) has a binary twin, the egress mirror of
the `game:1` ingress twin (section 6.6): the same event delivered to a
subscriber, compact-encoded on the `0x04` topic-payload frame instead of the
JSON data-event envelope (section 4), for a subscriber that runs its receive
path off binary. It is gated by the `game.fanout:1` capability (section 5.1) and
uses section 6.1's numbered header:

```
[0x04][schemaVersion:u8][topicId:varint][seq:varint][epoch:varint][payload ...]
```

- `schemaVersion` is `1`. `topicId` is the ordinary per-connection wire-id
  binding (section 6.2), announced by a `wire-id` control frame before the first
  `0x04` frame for the topic. Per-connection is exact, not shorthand: this
  fan-out allocates from section 6.2's per-connection range and never announces
  a shared-cohort id for its frames, so the cohort range's availability
  elsewhere in 6.2 does not extend here. The narrowing is invisible to a
  correct decoder, which resolves any `topicId` through the `wire-id` mappings
  it has recorded (6.2) without inspecting the range. `seq` is the
  authoritative ROOM seq the server stamped on fan-out - the same value the
  JSON envelope's `seq` carries. Its `epoch` is the same room generation.
- `payload` is a SINGLE value-codec value (section 6.3, the same generic codec
  the `game:1` ingress twin and the `smooth.command:1` kind use): the array
  `[event, data]`, or `[event, data, id]` when the relayed event carries the
  sender's echoed input id. This is the exact byte-inverse of the `game:1`
  ingress payload (section 6.6) - one codec table serves both directions.
- `topic` is never in the payload: it is carried by `topicId` in the header. The
  compact frame encodes exactly the fields the JSON `game` fan-out envelope
  carries (`event`, `data`, optional `id`), and nothing more - no `t`, no `j`
  (the JSON `game` envelope carries neither).
- Fan-out is otherwise identical to the JSON lane: one relay produces one logical
  event, the sender is excluded, and each subscriber receives the event over its
  own negotiated form. A subscriber that has NOT negotiated `game.fanout:1`
  receives the JSON data-event envelope, byte-identical to today. The JSON lane
  is the conformance ORACLE: the compact twin decodes to the identical
  `{event, data, id?}` the JSON subscriber receives, with the identical room
  `seq`.
- Degradation is section 6.4 verbatim: a dropped `wire-id` announce or frame
  poisons the topic to the JSON envelope for the connection's remainder; a client
  MUST accept the JSON envelope for a `game.fanout` topic at any time.

**Wire status:** frozen with revision 1 since the 0.6.0 release. The capability is
opt-in and additive (section 5). A subscriber that never advertises
`game.fanout:1` receives the JSON `game` envelope and is complete and correct. `game.fanout:1` is independent of
`wire.ingress:1` - a connection may decode compact fan-out while sending JSON
inputs, or send `game:1` binary inputs while receiving JSON fan-out, in any
combination.

### 6.8 Cursor move binary twin (`cursor.move:1`)

The `cursor` plugin ingress frame (section 8) has a compact binary twin on the
shared `0x03` ingress transport (section 6.5), registered as ingress kind
**`cursor.move:1`**:

```
[0x03][schemaVersion:u8][ingressId:varint][seq:varint][x:f64][y:f64]
[0x03][schemaVersion|0x80:u8][ingressId:varint][x:f64][y:f64]   (after hello-ok noSeq)
```

- The client `ingress-bind`s a per-connection id to kind `cursor.move:1` with
  target `{"topic":"<string>"}` where `topic` is a non-empty, safe,
  non-`__`-prefixed wire topic of at most 256 UTF-16 code units. Any other
  target shape is refused with `ingress-refused` (section 3.8).
- `schemaVersion` is `1`. `payload` is exactly 16 bytes: two big-endian
  IEEE-754 `f64` values (`x` then `y`, section 6.3), preserving finite JS
  numbers bit-for-bit without float32 narrowing (20 bytes total on the wire
  when `ingressId` fits in one varint byte, or 19 bytes once `seq` is omitted
  via bit 7 `0x80` under the negotiation of section 6.5).
- A frame with an unknown `schemaVersion`, byte length other than 16, or a
  non-finite decoded float (`NaN` or `Infinity`) is dropped.
- A valid frame decodes to the logical message
  `{"type":"cursor","topic":target.topic,"data":{"x":x,"y":y}}` and enters the
  application's `message` hook under the same established-message admission,
  authorization, confirmed tap membership, and exception containment as the
  JSON `cursor` frame.
- Clients MUST use the binary form only for plain `{ x, y }` objects (two own
  enumerable finite numeric keys `x` and `y`, plain prototype, no `toJSON`)
  while the binding is live, and MUST fall back to the JSON `cursor` frame for
  richer payloads, non-finite numbers, unnegotiated or refused bindings,
  and reconnect or rebind windows before the fresh `ingress-bound` ack arrives.
  A client MAY reuse a settled id for another topic after any previous bind
  response for that id arrives. Send moves to the new topic in binary only after
  the replacement receives its own `ingress-bound` response.

---

## 7. Resume

On reconnect a client recovers missed events instead of cold-starting. The model
is a per-topic `(offset, epoch)` pair:

- **offset** - the per-topic sequence number (`seq`) the client last observed,
  reported per topic (in `subscribe`/`subscribe-batch` `recover`, or in
  `resume.lastSeenSeqs`).
- **epoch** - the sequence-space generation for a topic. The server reports the
  current epoch in the `subscribed` ack; the client tracks it and reports it back
  per topic (in `recover.epoch`, or in the optional `resume.lastSeenEpochs`). An
  epoch is an OPAQUE generation token, never a timestamp (a random 32-bit
  integer latched once per process in the single-process default;
  backend-defined otherwise). **Epochs compare by EQUALITY ONLY** - a client
  MUST NOT infer ordering, age or time from epoch values.

Two mechanisms carry the same `(offset, epoch)` recovery, and both drive the
identical per-topic gap-fill:

- **Resume-on-subscribe (the reference client's mechanism).** Each resubscribed
  topic carries its recovery inline as the `recover` field (section 3.2). The
  recovery is chunked with the resubscribe, so it scales to any subscription
  count under the control-frame ceiling. The reference client uses this and sends
  no separate `resume` frame.
- **The `resume` frame (retained for compatibility).** A single whole-session
  frame carrying every topic's offset/epoch at once. The server still accepts it
  (so an older or third-party client keeps working), but at high subscription
  counts it overflows the control-frame ceiling (section 1.2) and is rejected
  (section 3.7) - which is why resume-on-subscribe is preferred. A silently
  downgraded resume would cold-start every topic with no signal; the explicit
  reject prevents that.

For each recovered topic (by either mechanism) the server compares the client's
reported epoch to the topic's current epoch:

- **Epochs match (or the client reported none)** - the offset is meaningful, and
  the server gap-fills the missed tail from its replay buffer (when the topic is
  recoverable).
- **Epochs differ** - the topic's sequence space was reset or repudiated (a
  restart, a buffer expiry, a shard move, or a confirmed relay loss minted a new
  epoch), so the client's offset belongs to a different counter or points past
  frames it never held. The server does not gap-fill; it cold-rehydrates that
  topic (signalled by a `rehydrate` replay event, section 8).

Resume-on-subscribe is acked per topic by the ordinary `subscribed` frame (the
gap-fill precedes it; on section 15's carriage its `__replay:` `end` may follow
it, 15.1); the whole-session `resume` frame is acked once with `resumed`. The
epoch is optional in a recovery request. The server treats an absent epoch
as a match. A client saving numbered live frames MUST save their epoch
with the offset and present both on recovery.

While a topic's recovery is unanswered, a client MUST NOT advance its resume
offset beyond the offset that request presented, even if newer live frames
arrive. It MAY keep their highest sequence separately and commit it once the
matching topic `subscribed` or whole-session `resumed` acknowledges completion;
`subscribe-denied` ends that attempt without committing speculative progress.
The same holds for the `seq` of a `__replay:{topic}` `msg` event (section 8.1)
without a `reqId`: it carries no epoch and belongs to the one the client asked
with. A client SHOULD count these, or it asks for the same messages again at the
next interruption. It MUST NOT count one with a `reqId`, which answers a request
of its own, nor any from a recovery that brought one of the markers below, nor
commit progress when the acknowledgement names another epoch. A server that
could not deliver a gap whole therefore MUST send `truncated` before the
acknowledgement.
A truncation, denial, rehydrate or gap marker still invalidates the saved
offset as described in section 8.1. If the connection ends before the answer,
the next recovery uses the saved offset, so live traffic cannot skip an
unreceived gap-fill. Match acknowledgements to the outstanding request's
reference and topic when the request carries a reference.

Every numbered live frame carries its replay generation token (`epoch` on
JSON data-event envelopes and on `0x04` binary frames). A client compares
epochs by equality only. A live frame missing its epoch MUST NOT seed or advance
a cursor. Once a `subscribed` ack, `rehydrate` or live frame has established
the active generation, a frame carrying a different epoch MUST NOT advance
or overwrite the saved cursor until a `subscribed` ack or `rehydrate` announces a
replacement generation. Frames whose `epoch` matches the active generation
advance the cursor normally without being disturbed by delayed frames from
another generation.

Some topic classes (cursors, for example) carry `seq` for uniformity and gap
*detection* but are not recoverable: a gap triggers a fresh snapshot, not a
replay. Recoverability is a per-topic property declared by the plugin, not a
property of the frame.

---

## 8. Plugin ingress frames

The bundled collaborative plugins receive a few plain-JSON control frames from
the client. These are plugin contracts layered on the core protocol, listed here
for completeness; an application that does not use a plugin never sees its frames.
Plugin server-to-client output is not a distinct control type - it rides the
data-event envelope (section 4) under reserved `__`-prefixed topics
(appendix C.2), or a binary topic frame when a binary token is negotiated.
The `__replay:{topic}` events of section 8.1 can also carry a resume's
gap-fill and its truncation (sections 7 and 15.7), so a client that recovers
topics sees them whether or not it uses a plugin.

| Frame | Dir | Shape |
|---|---|---|
| `cursor` | c->s | `{"type":"cursor","topic":"<string>","data":<any>}` |
| `cursor-snapshot` | c->s | `{"type":"cursor-snapshot","topic":"<string>","feed"?:false}` |
| `cursor-viewport` | c->s | `{"type":"cursor-viewport","topic":"<string>","rect":{"x":<num>,"y":<num>,"w":<num>,"h":<num>,"zoom":<num>}}` |
| `presence-update` | c->s | `{"type":"presence-update","topic":"<string>","fields":{ ... }}` |
| `presence-snapshot` | c->s | `{"type":"presence-snapshot","topic":"<string>"}` |
| `replay` | c->s | `{"type":"replay","topic":"<string>","since":<int>,"reqId"?:<id>,"epoch"?:<int>,"event"?:"<string>"}` |

A client that asked for a topic with one of the two snapshot frames ends it with
`unsubscribe` for `__cursor:{topic}` or `__presence:{topic}`. The server then also
removes the connection's cursor from that topic.

With `feed:false` a connection asks to move its own cursor without the frames of
the topic, as the page does whose canvas worker reads them on a second
connection. It gets only its own key, the `you` event, and ends this with
`unsubscribe` for `__cursor:__move:{topic}`. A connection that holds both keeps
its cursor until the second one ends. The data of that `you` event carries
`"feed":false`. A server that does not know the field answers as it does without
it, and the client then has the frames and ends them with `__cursor:{topic}`.

`event` in `replay` is the event name of the message the client saw at `since`. A
topic can carry messages that were numbered apart from its replay buffer. A server
whose buffer holds no message of that name at `since`, or whose newest sequence is
below `since`, MUST NOT report the recovery as whole: it answers `truncated`.

A client MAY send `replay` immediately behind `subscribe` (or `subscribe-batch`)
for the same topic without waiting a round trip for `subscribed`. An authorized
server replay handler MUST wait for any in-flight subscribe on that connection
and topic to settle before evaluating access, so an asynchronous subscribe hook
or plugin-owned join in flight does not race ahead of membership installation.
Authorization is fail-closed: under grant enforcement or for a plugin-owned
namespace (such as `__group:*`) or other `__`-prefixed topic, a connection that
does not hold confirmed membership after any in-flight subscribe settles MUST
receive zero `msg` frames and a terminal `__replay:{topic}` `denied` event
(below) rather than a silent drop.

### 8.1 Replay results

`replay` results arrive as data-event frames on the reserved topic
`__replay:{topic}`. Six events can appear; the client dispatches them by
`event`. The `reqId` field echoes the request's `reqId` and is OMITTED when the
request omitted it (a client that always sends `reqId` always sees it back).

A terminal event below ends only that recovery's `msg` stream. While the topic's
resume is unanswered, a standalone `truncated` can still follow `end` (with or
without `truncated:true`), `denied` or `rehydrate`. A client MUST process that
truncation even after a terminal event, until it has read the request's
`subscribed`, `subscribe-denied` or `resumed`; it acts on each truncation as
described below.

| Event | Payload | Meaning |
|---|---|---|
| `msg` | `{reqId?, seq, event, data}` | One recovered message. |
| `end` | `{reqId?}` (or `null` with no `reqId`), or `{reqId?, truncated:true}` | Terminal: recovery complete. `truncated:true` means the history from the requested point could not be delivered whole: the buffer was trimmed past it (the in-memory backend inlines truncation here), the requested point is not one of the buffer's, or on section 15's stream a message was too large to carry. |
| `truncated` | `null` | Standalone form of the same signal: the history from the requested point cannot be delivered whole (for example a trimmed buffer, or on section 15's stream a message too large to carry). Some backends emit it before `end`; it can also arrive on its own (below). |
| `denied` | `{code, reqId?}` | Terminal: the recovery was refused: a replay authorization failed, a resume-time subscribe was denied, or the server refused a `resume` key (section 3.5); `code` is the reason (section 3.2.2). |
| `rehydrate` | `{reqId?, epoch}` | Terminal: the reported epoch did not match the topic's current epoch (section 7); the topic must cold-rehydrate. `epoch` is the current generation. Without a recovery to answer it comes unsolicited, as `{}` (below). |
| `gap` | `{lost}` | Always unsolicited, and only on a connection that advertised `relay.resync:1` (section 5.1): the server proved it lost at least `lost` events of this sequenced topic on its own way to the subscribers, so the connection's view of it is short and its resume offset can no longer be trusted. `lost` is a lower bound. |

A client SHOULD treat `truncated` in either form - the event, or an `end` that
carries `truncated:true` - and `denied`, `rehydrate`, and `gap` alike: delivery
or recovery did not complete cleanly, so drop the topic's resume offset and
re-snapshot the topic rather than trusting a gap-fill. Each truncation needs a
snapshot requested after the client read it; one already in flight does not
satisfy a later event, because what was lost after it was taken is signalled
only by that later event. That holds for a `replay` request's own `end` too: the
offset is the cheap thing to drop, and a client cannot always tell a resume's
gap-fill from a replay. On `denied` for an in-flight `replay` request, a client
MUST NOT switch to live mode as if replay completed; if a `subscribed`
acknowledgement for that topic arrives later on the same connection (for example
after a `RATE_LIMITED` subscribe retry or delayed subscribe), the client MAY
reissue the `replay` request once with a fresh `reqId`. Not every backend emits every event: the in-memory
backend signals truncation inline on `end`, its authorized replay handler emits
`denied` on refusal, and an epoch mismatch produces `rehydrate` with the current generation.
Clustered backends emit the standalone `truncated`, `denied`,
and `rehydrate` forms, and the server sends `denied` for a `resume` key it
refuses (section 3.5) whatever the backend. A standalone `truncated` can also arrive with no `end` after
it, ahead of the frame that answers a topic's resume - its `subscribed`,
`subscribe-denied` or `resumed` - when the server could not deliver everything
the topic was owed while its recovery was open (section 15.1 is one such case);
a client acts on it the same way.

Two events come unsolicited, `gap` and `rehydrate`. A server that proves it lost
events of a sequenced topic on its own way to the subscribers MAY push `gap`, at any
time, to the subscribers of that topic that opted in. One that can no longer rule out
such a loss MAY push `rehydrate` with the payload `{}` to the same subscribers, which
treat it alike. Neither carries a `reqId` then. The loss
can be a frame relayed between workers (section 9's fan-out is otherwise
invisible to a client) or an event handed from one thread of a process to
another. An event that only one connection missed because its own send buffer
was full is not such a loss: a server that reports it sends that connection the
notice of section 4.1, and MUST NOT send both for one loss. The
distinction from `truncated`/`rehydrate` matters for the offset: by the time the
loss is confirmed, the delivered sequences have already stepped PAST the
lost frames, so a resume from the current offset would silently skip them
forever - which is exactly why the marker exists. The frame MAY carry the `j`
de-herd window of section 4, and a client SHOULD honor it before re-snapshotting
so one gap does not turn a large room into a synchronized stampede. A
connection that did not advertise `relay.resync:1` receives neither
(section 5) and keeps the revision's original silence.

The marker is the immediate half of the answer; the durable half needs no new
wire at all. A server that confirms such a loss also mints the affected
topic's next epoch (section 7), so an offset taken before the loss and
presented WITH its recorded epoch - by a subscriber that disconnected before
the loss was confirmed, or by a client that never advertised the capability -
fails the ordinary epoch compare at its next resume and cold-rehydrates
instead of gap-filling past the hole. Epochs compare by equality only, so
this is machinery every client already implements; the reference client
always presents its recorded epochs. A client that presents an offset with
no epoch is treated as a match by section 7's own rule, and is the one
resume shape neither half of the signal can repair.

---

## 9. What is not on the wire

The protocol has server-internal machinery that never reaches a client. A client
author can ignore all of it:

- **Cluster fan-out.** In a multi-worker or Redis-clustered deployment the server
  relays publishes between workers/instances and re-encodes binary frames locally
  for each instance's own subscribers. Cohort topic names, the server-wide
  binary-id allocation, the per-process codec registry, and the inter-worker relay
  envelopes are all server-side; a client only ever observes the `wire-id` frame
  and the binary topic frames defined above, identical whether the deployment is a single
  process or a cluster.
- **Inter-worker / worker-thread messages.** The framework's internal
  `postMessage` frames (publish relays, heartbeats, lifecycle, simulation) are not
  WebSocket frames and are not part of this protocol.

---

## 10. Compatibility and versioning

- Every optional feature is gated by a capability token; a client advertises only
  what it can decode, and the server falls back to JSON otherwise.
- New fields are additive: a peer MUST ignore fields it does not recognise. New
  frame behaviour ships behind a new token (or a new schema version within a
  token), never by reinterpreting an existing field. A new control `type` or a
  new binary leading byte is safe to introduce because existing peers pass it
  through or ignore it (section 1.4).
- The wire revision detects incompatible builds at connection setup (section 3.1).
  Capability tokens negotiate optional features within that revision.
- A zero-`hello`, JSON-only client is a fully supported first-class client.
- This document is revision 1, which is frozen for the 0.6.x line since the 0.6.0
  release (see Meta). The shapes above are stable and only additive
  changes land within revision 1.
- Application close codes this protocol gives a meaning form a registry
  (appendix C.7). Its rows are additive within a revision: a peer that does not
  know a code treats it as any other close of that code.

---

## 11. Guarantees and non-guarantees

What the protocol PROMISES (a client MAY rely on these):

- `welcome` is the first frame the server sends on a connection.
- Per-topic `seq` is monotonic per connection while the epoch is unchanged.
  A multi-worker reference server enforces this at publish time: an event is
  either unsequenced, or its positive seq and ordered fan-out come from one
  external authority. Independent worker counters and numeric seqs sent through
  the built-in multi-origin relay are refused rather than weakening this promise.
  One case is excepted: when the connection gets a topic in another way while it
  recovers that topic, from server code or by a `subscribe` without `recover`,
  the frames from before that come right before the `subscribed` ack of the
  recovery, behind the live ones that followed it. `seq` gives their order.
- A `wire-id` for an id arrives at or before the first binary topic frame that uses
  that id (section 6.2).
- On resume, a topic's gap-fill frames precede its `subscribed` ack (or the
  whole-session `resumed`); on section 15's carriage a gap-fill's `__replay:`
  `end` may follow that ack (15.1).
- `subscribe-batch` acks preserve the submission order of `topics` within a batch.
- Delivery of every event for a topic, across a disconnect, is guaranteed ONLY
  when that topic is recoverable AND the client resumes with a matching epoch and
  a valid offset (section 7).

What the protocol does NOT promise (a client MUST NOT assume these):

- **Subscribe acks do not resolve in request order.** An authorization gate is
  asynchronous, so two `subscribe` requests MAY be acked out of order. Correlate
  by `ref`/`topic`, never by arrival order.
- **No cross-topic ordering.** `seq` is per topic; there is no global order across
  topics.
- **No delivery guarantee without resume + a recoverable topic.** A non-recoverable
  topic (for example a cursor stream) fills a gap with a fresh snapshot, not a
  replay.
- **Binary is not a commitment.** A capability MAY revert to JSON mid-connection
  (section 6.4).
- **`request-n` credit is server-sized.** The next grant is not the `n` you sent
  (section 3.6).

---

## 12. Security considerations

- **Reserved-channel isolation.** Client `subscribe` to a `__`-prefixed topic is
  denied by default (section 3.2.1). Framework channels (`__signal:`, `__presence:`,
  `__replay:`, ...) carry control and other users' state; allowing arbitrary
  client subscription to them would be a channel-hijack vector. A deployment
  enables `allowSystemTopicSubscribe` only when it has its own gate.
- **Topic character rules are log-safety.** The control-character and
  quote/backslash bans (section 3.2.1) keep topic names from injecting into logs,
  metrics labels, and JSON. Non-ASCII is off by default so that bidirectional and
  line-separator code points cannot appear in a topic name unless a deployment
  opts in and accepts the responsibility.
- **DoS posture.** The 8192-byte ceiling of control frames (section 1.2) and
  binary game frames (section 6.6) and the configured inbound payload limit
  (section 1.3, default 1 MiB) bound per-frame work; an oversized control or game frame is rejected WITHOUT being parsed. Deployments SHOULD additionally apply
  per-IP upgrade rate limiting and a per-connection subscription cap
  (`RATE_LIMITED`, section 3.2.2).
- **Authorization is fail-closed.** An authorization gate that throws denies with
  `INTERNAL_ERROR` (section 3.2.2); it never falls open.
- **Origin and cookies.** The WebSocket upgrade is subject to the server's origin
  policy; a companion authenticate endpoint exists so a session cookie can be set
  on a plain HTTP response (a `Set-Cookie` on the 101 upgrade is dropped by some
  proxies). These are server-API concerns, not wire frames, but a third-party
  client MUST be prepared for an upgrade to be refused by policy.
- **Compression and secrets.** When permessage-deflate is enabled, mixing
  attacker-influenced and secret data in one compression context is a
  BREACH-class risk; the server gates compression accordingly. An application
  SHOULD NOT place secrets in a topic shared with untrusted subscribers.
- **No PII on the wire by default.** Protocol-level frames carry no personal data;
  an application MUST NOT rely on the framework to redact application payloads.

---

## 13. Conformance classes

A client MAY implement a subset of the protocol and still be a first-class
client. Four cumulative classes let a third party claim precise conformance:

| Class | Implements | Sections |
|---|---|---|
| **Core** | welcome, hello (MAY be empty), subscribe/unsubscribe, data-event dispatch, resume-on-subscribe | 1-4, 7 |
| **Batch** | Core + decodes `batch` (advertises `batch`) | + 3.3 |
| **Flow-controlled** | Batch + honours `lease`/`request-n` (advertises `lease`) | + 3.6 |
| **Binary** | Flow-controlled + decodes `0x03` and `0x04` for one or more binary tokens (advertises them) | + 5, 6 |

A Core client that advertises no capabilities is complete and correct: it
receives every topic as JSON and recovers on reconnect. Each higher class is an
opt-in optimization, never a correctness requirement. A client MUST honour the
requirements of every class at or below the one it claims (for example, a Binary
client MUST still accept the JSON form of any topic, section 6.4).

The classes are labels for common bundles, not the only legal combinations:
capability tokens negotiate independently (section 5), so a client MAY
implement any token subset (binary without `lease`, for example) and remain
fully conformant - it simply claims the highest class whose whole row it
satisfies. The ladder mirrors the reference client's own build-up.

These classes describe the inner reliable protocol. A WebSocket claimant
carries them directly; a WebTransport reliable-stream claimant carries the
same bytes through section 15's record layer and additionally conforms to
section 15. A section-14 datagram-only claimant is not Core: it implements only
the explicitly named `game` lane.

---

## 14. The WebTransport binding (the `game` lane over QUIC datagrams)

WebSocket carries the whole protocol; this section binds exactly ONE lane - the
client-driven relay of sections 3.10 and 6.6 - to a WebTransport session
(RFC 9220 extended CONNECT over HTTP/3, RFC 9297 datagrams). The lane is the
one part of the protocol whose payloads are natively loss-tolerant: an input
stream where the room `seq` already defines the authoritative order and a
stale input is worthless, which is what an unreliable datagram is
for. This section reuses the frames defined above. The lane's HOME transport
remains WebSocket:
sections 3.10 and 6.6 are complete over WebSocket on their own, a deployment
that games over wss uses them unchanged and never needs this section, and
nothing here is required to speak the `game` lane. What the binding adds is a
second carriage - and because the two transports share rooms (14.3), enabling
WebTransport later adds sessions to the same rooms without touching the
WebSocket path.

The reference `svelte-adapter-uws` runtime does not terminate QUIC and does
not implement this binding; it is normative for any runtime that does, and
the JSON lane of section 3.10 - including its committed conformance vectors -
is the behavioral oracle such a runtime's relay output is proved against.

### 14.1 Session establishment

The extended-CONNECT request is this binding's analogue of the WebSocket
upgrade (section 2), and the same trust boundary:

- The application authorizes the session from the CONNECT request - `:path`,
  request headers, and `origin` - exactly as an upgrade guard authorizes a
  WebSocket. The path shape is application-defined; embedding the room key in
  it (for example `/game/<room>`) is RECOMMENDED, since a session is bound to
  one room at accept and the path is the natural place to say which.
- When the datagram `game` lane is requested, accepting the session
  (`:status 200`) binds it, server-side, to exactly ONE room: the session is
  subscribed to that room's fan-out (14.3), and the application MAY also bind
  the publish grant of section 3.10 (a granted session is a *publisher*; an
  ungranted one is a *spectator* - its `game` frames are answered
  `game-denied` `FORBIDDEN`, its fan-out delivery is unaffected). One
  session holds at most one datagram room and one grant. A session that
  declares only the reliable binding of section 15 has no implicit room; its
  memberships come from `subscribe` records on the stream. A non-200 response
  is a refusal and carries no protocol meaning beyond HTTP semantics.
- Closing the session (either end, or QUIC idle timeout) is the analogue of a
  WebSocket close: the datagram subscription and any grant are dropped. The
  datagram membership has no resume; a client re-CONNECTs and re-joins.
  Reliable-topic recovery, when section 15 is also active, is independently
  carried on the new session's new stream (15.5).

### 14.2 Client-to-server datagrams

Section 1's frame demux maps onto the first payload byte of each datagram:

| First byte | Meaning |
|---|---|
| `0x03` | The binary relay frame of section 6.6, with the `ingressId` slot carrying `0`. |
| anything else | A UTF-8 JSON control frame; on this binding only `{"type":"game",...}` (section 3.10). |

The binary form is byte-compatible with section 6.6's layout
(`[0x03][schemaVersion:u8][ingressId:varint][seq:varint][payload]`,
`schemaVersion` 1, payload the value-codec array `[event, data]` or
`[event, data, id]`), so one decoder and one set of conformance vectors serve
both transports. The differences are carriage-level only:

- **`ingressId` is `0`.** There is no `hello` or `ingress-bind` on the
  datagram carriage; CONNECT declarations are its only capability carrier.
  A `hello` on a section-15 stream does not alter datagram negotiation. The
  datagram session itself IS the binding (one room, kind `game:1`), and id
  `0` - which the client-allocated WebSocket ingress space of section 6.5
  never uses (it starts at 1) - marks that implicit binding. A datagram with
  any other `ingressId` is dropped.
- **`seq`** is the per-session monotonic counter of section 6.5 (`0` allowed).
  It is diagnostic; the authoritative room order is the seq the server stamps
  on fan-out, exactly as on WebSocket.
- Relay semantics, denial reasons, and `id` echo are those of sections 3.10
  and 6.6, unchanged: the gate is the grant, not the transport. `game-denied`
  travels as a JSON datagram to the sender; it MAY be lost, and that is sound,
  because every further ungranted frame re-fires it - the sender converges on
  the denial.

A client SHOULD prefer the binary form (the JSON form exists so a minimal
client can speak the lane with no encoder at all), and MUST size its inputs to
the session's maximum datagram size - an oversized input cannot be sent as a
datagram and this binding defines no fragmentation.

### 14.3 Server-to-client fan-out

Fan-out to a WebTransport session is one datagram per event, carrying the
UTF-8 bytes of the ordinary data-event envelope of section 4 -
`{"topic":..,"event":..,"data":..,"seq":..,"id"?:..}` - byte-identical to what
a WebSocket subscriber of the same room receives. Consequences, all
intentional:

- **Rooms are transport-agnostic.** A room's subscribers may be WebSocket
  connections and WebTransport sessions in any mix; one relay produces one
  envelope, delivered to each subscriber over its own transport. Sender
  exclusion applies across transports (the sender is excluded whichever
  transport it used).
- **Loss is skipped, never repaired.** Each envelope carries the room `seq`;
  a receiver detects a gap and continues - fresher input supersedes lost
  input. The resume machinery of section 7 does NOT apply to this binding,
  and there is no gap-fill.
- **An envelope that exceeds the session's maximum datagram size is not
  delivered to that session.** The room seq advances regardless (WebSocket
  subscribers still receive the event), so the gap is visible to the session
  like any other loss. Applications running rooms over this binding SHOULD
  keep event payloads comfortably under a conservative path MTU (~1 KB).

A compact binary fan-out form is defined additively in section 14.6 (the
`game.fanout:1` capability, the egress mirror of the section 6.6 / 14.2 ingress
twins). When a session has not negotiated it, the JSON envelope above is the
fan-out shape, byte-identical to what a WebSocket subscriber of the same room
receives.

### 14.4 What does not apply

The datagram carriage carries the `game` lane and nothing else. It carries no
`welcome`, `hello`, `subscribe`, `batch`, `lease`/`request-n`, or
`resume`, and no server-to-client `0x03` topic frames except section 14.6's
compact `game` fan-out. Membership comes from CONNECT acceptance and its
carriage capabilities come only from section 14.7. A combined session may
carry all of those reliable frames on section 15's stream; they never appear
as datagrams. Section 14.8 is the additive exception for multiplexed
loss-tolerant payloads when `lantean.dgram:1` is negotiated alongside
`lantean.reliable:1`.
Liveness is the QUIC transport's own idle/keepalive machinery; the ping
expectations of section 1.3 do not apply. WebTransport STREAMS are reserved:
a session that did not declare `lantean.reliable:1` at CONNECT MUST NOT open
them and a server ignores or closes any that appear. Section 15 is the additive
exception: a declaring session may open exactly one client-initiated
bidirectional stream for the reliable protocol. Unidirectional streams and
additional bidirectional streams remain reserved.

### 14.5 Security considerations

Section 12 applies, with the transport-specific notes: the CONNECT `origin`
header SHOULD be checked exactly as the upgrade origin is on WebSocket; the
publish grant remains a server-side primitive that no frame can request
(sections 3.10, 6.5 notwithstanding, there is no bind handshake to abuse); and
because datagrams are cheap to emit, a server SHOULD rate-limit per-session
ingress the way it rate-limits WebSocket control traffic, and MAY close a
session that persists past denial.

A runtime claiming this datagram binding implements sections 3.10, 6.6, and
this section. The conformance classes of section 13 do not apply to the
datagram-only lane; they do apply independently when the same session also
implements section 15.

### 14.6 Compact fan-out (the `game.fanout:1` datagram carriage)

The compact `game` fan-out of section 6.7 has a WebTransport carriage: the same
value-codec payload, carried on the `0x03` datagram shape. It is the egress
mirror of section 14.2's ingress datagram, and shares its wire form with the
WebSocket carriage (section 6.7) so ONE decoder serves both transports.

```
[0x03][schemaVersion:u8][0][seq:varint][payload ...]
```

- `schemaVersion` is `1`. The id slot is the reserved id `0` = "the session's
  bound room" - the session holds exactly one room (14.1), so no `wire-id`
  announce exists or is needed on this carriage, mirroring 14.2's reservation of
  ingress id `0` in the opposite direction. This datagram-only room has no replay
  cursor. Its `seq` measures loss and carries no epoch, unlike section 6.7's
  reliable topic delivery.
- `payload` is byte-identical to the WebSocket carriage: a single value-codec
  value `[event, data]` or `[event, data, id]` (section 6.3). `seq` is the
  authoritative room seq.
- Direction disambiguates the two `0x03` datagram forms: a client-to-server
  `0x03` datagram is the ingress twin (14.2), a server-to-client `0x03` datagram
  is this fan-out; datagrams are directional, so the shapes never meet on one
  decode path.
- Loss semantics are 14.3 verbatim: skipped, never repaired; the header `seq`
  makes the gap visible. A payload that exceeds the session's datagram size is
  not delivered to that session (the room seq advances regardless).
  Applications SHOULD keep compact `game.fanout` payloads under a conservative
  path MTU (~1 KB), noting that the datagram's quarter-stream-ID varint consumes
  budget below this payload.
- **Negotiation.** The session declares compact-decode capability at CONNECT
  using the exact query carrier in section 14.7. A session that does not
  declare `game.fanout:1` receives the JSON envelope datagram (section 14.3),
  preserving the one-directional negotiation posture of section 5.

A runtime MAY implement the WebSocket carriage (section 6.7) without this
datagram carriage, and vice versa: the two are independently negotiated
(`game.fanout:1` in `hello.caps` on WebSocket; the CONNECT query declaration on
WebTransport) and share the payload and header shape defined above.

### 14.7 CONNECT capability declarations

WebTransport has no `hello` before CONNECT acceptance, so carriage-level
capabilities use the CONNECT request's query component. The query key is
**`lantean-cap`**, repeated once per token:

```
?lantean-cap=lantean.reliable%3A1&lantean-cap=game.fanout%3A1
```

The server applies normal URL query percent-decoding exactly once, then compares
the decoded value case-sensitively. Repeating the key is the only list form;
comma-separated values are one unknown token. Duplicate known tokens are
idempotent. A malformed or unknown value is ignored and grants no capability.
The registered CONNECT tokens are:

| Token | Gates |
|---|---|
| `game.fanout:1` | Compact server-to-client datagram fan-out (14.6); absence falls back to JSON datagrams. |
| `lantean.reliable:1` | Permission to open the one reliable bidirectional stream defined by section 15. |
| `lantean.dgram:1` | Multiplexed non-zero-id `0x03`/`0x04` datagrams paired with `lantean.reliable:1` (14.8; provisional). |

CONNECT declarations gate only WebTransport carriage. They do not populate the
reliable lane's `hello.caps`: after the stream opens, `hello` still negotiates
`batch`, `lease`, and binary codec tokens exactly as section 5 specifies.
This separation prevents a CONNECT routing intermediary from silently enabling
an inner codec the endpoint never advertised.

`lantean-cap` is transport-owned carriage metadata. Servers and intermediaries
that expose the CONNECT request's query parameters to application routing or
authentication hooks SHOULD strip `lantean-cap` parameters from application
query views, while clients appending `lantean-cap` to an already-signed URL
preserve existing query bytes untouched.

### 14.8 Multiplexed datagrams (the `lantean.dgram:1` carriage)

**Wire status: provisional.** The carriage is additive within revision 1 (see
Meta): its framing, eligibility rules, and negotiation details can still change
before they freeze, and an implementer that ships it tracks this line.

Sections 14.1-14.6 bind one implicit CONNECT-scoped `game` room to id `0`.
This section defines an optional hybrid carriage that pairs QUIC datagrams with
section 15's reliable bidirectional stream on the same WebTransport session so
stream-bound, loss-tolerant binary payloads can travel as unreliable datagrams
without head-of-line blocking, while control, recovery, and stateful traffic
remain on the reliable stream.

- **Negotiation and pairing.** A client declares this carriage at CONNECT via
  section 14.7's query carrier (`?lantean-cap=lantean.dgram%3A1`);
  `lantean.dgram:1` MUST NOT appear in `hello.caps`, which continues to
  negotiate inner codecs and protocol features solely on the section 15 stream.
  `lantean.dgram:1` is effective ONLY when `lantean.reliable:1` is also
  declared at CONNECT on the same session. Declared alone without
  `lantean.reliable:1`, it has no reliable control plane to bind non-zero ids
  and grants no multiplexed datagram carriage (the session stays on sections
  14.1-14.6 unchanged).
- **Datagram framing (no new leading byte).** Multiplexed datagrams reuse the
  existing `0x03` and `0x04` binary header layouts of sections 6.1 and 6.5
  without introducing any new leading byte:

  ```
  c->s: [0x03][schemaVersion:u8][ingressId:varint][seq:varint][payload ...]
  c->s: [0x03][schemaVersion|0x80:u8][ingressId:varint][payload ...]   (seq == 0)
  s->c: [0x03][schemaVersion:u8][topicId:varint][seq:varint][payload ...]
  s->c: [0x03][schemaVersion|0x80:u8][topicId:varint][payload ...]     (seq == 0)
  s->c: [0x04][schemaVersion:u8][topicId:varint][seq:varint][epoch:varint][payload ...]
  ```

  - **Client -> Server (ingress):** carries `[0x03]` with `ingressId >= 1`
    bound via `ingress-bind` and confirmed by `ingress-bound` (sections 3.8,
    6.5) on the session's section 15 reliable stream (requiring `wire.ingress:1`
    in `hello.caps`). `ingressId` `0` stays exclusively reserved for section
    14.2's implicit `game:1` room binding. A client MUST NOT send `0x04` in the
    ingress direction (section 6).
  - **Server -> Client (egress):** uses `topicId >= 1` announced via `wire-id`
    (sections 3.4, 6.2) on the session's section 15 reliable stream. The
    header is `[0x03]` for `seq == 0` and `[0x04]` for `seq >= 1`
    (section 6.1). The latter carries the opaque uint32
    replay generation `epoch` (`0..4294967295`; compared by equality only and
    never a timestamp). `topicId` `0` stays exclusively reserved for section
    14.6's implicit `game.fanout:1` room binding.
  - Direction disambiguates ingress (`ingressId`) from egress (`topicId`), and
    id `0` versus `id >= 1` separates section 14's implicit single-room lane
    from section 14.8's stream-bound multiplexed datagrams.
- **Stateless/self-contained eligibility.** Unreliable QUIC datagrams MAY be
  lost, duplicated, or reordered without transport recovery. Stateful
  cross-frame codecs - any codec relying on per-connection dictionaries or
  inter-frame delta state - MUST NOT ride `lantean.dgram:1`. Only
  self-contained, loss-tolerant payloads (for example stateless cell snapshots,
  self-contained absolute or redundant-tail command batches, stateless cursor
  frames, or stateless `game` frames) MAY ride `lantean.dgram:1`. Control
  frames (`welcome`, `hello`, `hello-ok`, `subscribe`, `subscribe-batch`,
  `unsubscribe`, `unsubscribe-batch`, `subscribed`, `subscribe-denied`,
  `wire-id`, `wire-id-batch`, `wire-id-retire`, `ingress-ok`, `ingress-bind`,
  `ingress-bound`, `ingress-refused`, `resume`, `resumed`, `batch`, `lease`,
  `lease-ok`, `request-n`, `request`, `reply`, `error`, `reconnect`,
  `message-overloaded`, `liveness`, and section 15.4 close records) MUST remain
  on the section 15 reliable stream and MUST NOT be sent as datagrams.
- **Redundant input.** For a bound `smooth.command:1` or `smooth.command:2`
  ingress, the client MAY prepend up to 16 recently sent commands to new
  input. Keep their original ids and values. The combined batch MUST contain
  1 to 4096 commands in strictly increasing id order and fit the datagram.
  Drop the oldest repeats first to fit. Each batch starts from zero, so its
  first id is absolute. Version 1 uses the section 6.5 count and entries.
  Version 2 uses `[0x01][0x01][count:varint]` followed by the same
  `[idDelta:varint][cmd:wire-value]` entries. The second byte sets the
  absolute-id flag. Never read or advance the reliable stream's delta
  baseline for a datagram.

  The authority keeps the greatest command id accepted for the binding
  across both lanes. It discards ids at or below that watermark, accepts
  gaps and processes the remaining inputs in order. A late missing input
  therefore cannot undo a newer one. Only a fresh binding starts a new id
  sequence. Discard the client's repeat history on rebind.
- **Stateless acknowledgement.** The server MAY return an `OP_ACK` as a
  self-contained smooth schema 1 payload on the bound egress topic. Use a
  datagram with sequence zero or the reliable stream fallback below. The
  inner payload is `[0x03][flags:u8][id:varint][t:varint][state]`. The
  `flags` byte carries the subtype in bits 2-4. Bits 0 and 1 (id and time
  deltas) and bits 5-7 (reserved) MUST be zero. Both fields are absolute.
  `id` is the greatest command id applied in the state sent with this
  acknowledgement. Commands still in the queue MUST NOT be acknowledged.
  `t` is the authoritative sample time in nonnegative integer milliseconds.
  The flags byte MUST have one of two values.

  - `0x00` (subtype 0) carries two big-endian float32 coordinates, x then y.
    For id 9, time 10 and position (1, 2), the payload is
    `03 00 09 0a 3f 80 00 00 40 00 00 00`.
  - `0x04` (subtype 1) carries a varint byte length followed by a UTF-8 JSON
    snapshot. For the same id and time with state `{}`, the payload is
    `03 04 09 0a 02 7b 7d`.

  Encode and decode each datagram independently. Discard its temporary
  state after the frame. Neither endpoint may read or update the reliable
  stream's acknowledgement baseline or dictionaries for a datagram. On
  fallback, encode the acknowledgement through the reliable stream's normal
  codec so its sender and receiver advance together.

  The client ignores stale acknowledgements and retires pending
  commands through the acknowledged id. This confirms the state after that
  input, without promising that every lower id arrived. A lost acknowledgement
  leaves the client waiting for a later snapshot. It does not reset a stream,
  require a retransmission or advance a resume cursor.
- **MTU bound, fallback, and fault isolation.** Each QUIC datagram carries
  exactly one logical frame; this carriage defines no application-layer
  fragmentation. Applications SHOULD keep datagram-eligible payloads
  comfortably under a conservative path MTU (~1,200 bytes total / ~1 KB
  payload). A frame exceeding the session's `maxDatagramSize` MUST NOT be sent
  as a datagram: the sender either drops volatile loss-tolerant payloads or
  falls back automatically to the section 15 reliable stream. When
  `lantean.dgram:1` is not negotiated, or on non-WebTransport transports such
  as WebSocket/WSS, all traffic rides the reliable stream transparently without
  changing inner payload codecs. A receiver that reads a malformed datagram
  (for example a truncated varint, an unknown leading byte, or a `0x04` frame
  with `seq == 0` or `epoch > 4294967295`), an unbound `id >= 1`, or a datagram
  for an ineligible stateful-only binding MUST silently drop that single
  datagram and MUST NOT reset the section 15 reliable stream or close the
  WebTransport session.
- **Ordering and resume isolation.** There is no cross-carriage ordering
  guarantee between datagrams and section 15's reliable stream; an early
  egress datagram that overtakes its `wire-id` control frame (or a premature
  ingress datagram arriving before its `ingress-bind` is installed) is simply
  dropped as unbound. Receivers MUST NOT advance reliable resume offsets
  (`lastSeenSeqs`, section 7) from unreliable datagram traffic (consistent with
  section 15.7), and sequence gaps on datagram-delivered topics are tolerated as
  loss rather than repaired via section 7 resume or gap-fill.
- **Security.** Sections 14.5 and 12 apply: the CONNECT `origin` header SHOULD
  be checked as on WebSocket; every non-zero `topicId` and `ingressId` remains
  gated by reliable-stream authorization (`subscribe` authorization,
  `ingress-bind`, and publish grants) so an unauthorized peer cannot mint or
  spoof a binding; and a server SHOULD enforce per-session datagram ingress
  rate limits and admission controls, dropping excess datagrams or closing a
  session that persists past denial.

---

## 15. The WebTransport reliable-stream binding

This section binds the reliable Lantean protocol to one long-lived
client-initiated WebTransport bidirectional stream. The stream is an ordered
byte stream, not a message transport, so it adds one record delimiter and one
message-type byte around the unchanged WebSocket message bytes. The same QUIC
connection may
simultaneously carry section 14's unreliable `game` datagrams.

Section 14 remains the datagram binding and section 15 remains the reliable
binding. A runtime may implement either or both. The reference
`svelte-adapter-uws` runtime does not terminate QUIC; this section is
normative for a runtime that claims the binding.

**Wire status:** frozen with revision 1 since the 0.6.0 release (see Meta).
The binding is additive within revision 1. Only a session that declares
`lantean.reliable:1` may open the stream. An older client opens none and an older server keeps section 14.4's
close-or-ignore behavior. The inner frames and their meanings do not change.
After the freeze, an incompatible carriage requires a new CONNECT token.

### 15.1 Record framing

Each stream record is:

```
[messageLength:varint][kind:u8][messageBytes:messageLength]
```

- `messageLength` is canonical unsigned LEB128, using the primitive encoding
  of section 6.3. It counts `messageBytes` only; the `kind` byte is carriage
  framing, exactly like the prefix, and is never counted. A canonical encoding is the
  shortest possible encoding; a redundant continuation byte is a protocol
  error. The prefix MUST NOT exceed **5 bytes**, which locally narrows the
  uncapped primitive of section 6.3. A receiver MUST reject a longer one with
  `PROTOCOL_ERROR`, and MAY do so the moment the breach is knowable - a fifth
  byte still carrying the continuation bit already proves it - rather than
  reading a sixth. This bounds the parse before any length is known, which a
  prefix whose width is inferred from a size limit does not. Five groups carry
  35 bits, so **34,359,738,367** is the largest length this carriage can
  express and therefore the ceiling on any limit below.
- **A sender MUST NOT emit a record whose `messageBytes` exceed 1,048,576
  bytes**, unless it knows out of band that its peer accepts more. Nothing on
  this carriage negotiates a size, so this bound is fixed and every sender can
  evaluate it against the record in hand. Except in the two cases below, a
  sender holding a message larger than it may emit MUST NOT emit it, drop it, or
  split it across records - a drop loses a reliable message without a word, and
  a split hands the receiver messages nobody sent - so it MUST reset the
  reliable lane with `RECORD_TOO_LARGE` instead. The first exception is
  recovery. Recovery over this carriage - section 7's resume by either
  mechanism, and section 8's `replay` - MUST NOT replay such a message and MUST
  NOT gap-fill past it: the server MUST answer that topic's recovery with
  section 8.1's truncation instead, placed as the next bullet says, so the
  client re-snapshots instead of replaying a message the sender cannot emit;
  only a gap-fill for which the next bullet leaves no place to put a truncation
  resets the lane instead. While a recovery window for a topic is open (next
  bullet), that answer also covers a live sequenced frame for the topic, which
  the wire cannot tell from the gap-fill. On this carriage truncation therefore
  also covers history the server holds but cannot carry; 8.1's client action
  applies as written. The second exception is live delivery on the relayed
  `game` lane (section 3.10) while no recovery window for its room is open,
  because its WebTransport carriage already treats an over-size event as loss:
  the server MUST NOT deliver a relayed event whose fan-out to a stream
  subscriber is larger than it may emit, and MUST NOT reset that subscriber's
  lane for it, as section 14.3 handles an over-size datagram. A `game.fanout:1`
  record left undelivered this way is a dropped frame for section 6.7. The room
  `seq` advances regardless, but the undelivered event is lost for that
  subscriber. No gap signal is sent, and later received events can advance
  the client's resume offset past the loss. A `batch` record (section 3.3) is one
  message on the wire, but which events share one is the server's own choice, so
  a server MUST NOT form one larger than it may emit: an event larger than the
  sender may emit goes out as a bare data-event in its place and is judged as
  above, so no event queued after it goes out in an earlier record.
- **Where a recovery's truncation goes** depends on how the recovery reaches the
  client. A frame for T, in this section, is a data-event for T that carries a
  `seq`, alone in its record or inside a `batch` record, or a `0x04` record
  bound to T; a message on `__replay:T` is not one. The
  standalone truncations an answer gets, one per topic it is owed for, go out as
  an unbroken run immediately before that answer, in any order, each in its own
  record or in a `batch` record that carries no event after the run's: nothing
  but the run's events goes between the run's first event and the answer, and a
  `wire-id` the server would write there goes before the run. In this bullet,
  writing means admitting to the lane's send queue, not waiting for transport
  delivery. The server MUST admit the complete run and its answer and close the
  windows that answer covers as one operation serialized with the handling of
  every frame for those topics. That operation MUST finish before any record in
  the run or its answer can be transmitted, and MUST NOT await transport
  progress between them. If admitting the group would cross a section 15.6
  bound, the server resets with `SLOW_CONSUMER` without admitting any part of
  the group. A frame handled after that operation is ordered after the answer
  and sees the remaining windows, if any. A recovery of topic T on `__replay:T`
  - a `replay` request, or a resume whose gap-fill uses that channel - is
  truncated at the message: the server writes neither that `msg` nor any later
  `msg` of the same recovery, and still ends the recovery with its `end`, which
  then carries `truncated:true`, section 8.1's inline form; a cut `replay`
  request's `end` always does, and a cut on that channel never resets the lane.
  If a resume's own gap-fill on that channel, with or without a `reqId` (one
  there echoes no request of the client's), is cut and has written no `end` when
  the server answers its request for T, the server writes the standalone
  `truncated` for T in that answer's run and writes no `end` for that gap-fill
  afterwards; section 11's promise covers the gap-fill's `msg` events, and its
  `end` may follow the answer, which is how a cut gap-fill reaches the answer
  without one. A gap-fill written as frames for T has no `end` to carry a
  truncation, so it is truncated by its recovery window. A recovery window for T
  belongs to one request that asks the server to recover T: a `subscribe` for T
  whose `recover` is an object with a non-negative integer `offset`, a
  `subscribe-batch` that names T in `topics` and whose `recover` entry for T is
  such an object (section 3.2), or a `resume` frame of section 3.5's shape whose
  `lastSeenSeqs` names T. It opens when the server takes up that request for T,
  before it awaits any authorization or resume hook, unless the server will
  answer that request with none of `subscribed`, `subscribe-denied` and
  `resumed`: it refuses the request (section 3.7), or it performs the request
  silently (section 3.2), which it decides when it takes the request up. For a
  `subscribe-batch` or a `resume` frame, every window the frame opens opens when
  the server takes up the frame, before it awaits a hook for any topic the frame
  names. Whether the server can recover T does not matter: a topic it does not
  recover, an epoch that does not match and history it no longer holds all open
  a window, so whether a window opens never depends on what the server knows
  about T. Nothing the server learns later changes that; the window closes only
  when the server answers that request for T, with the first of the request's
  `subscribed` or `subscribe-denied` acks for T or with its `resumed`, and,
  unless the lane ends first, the server MUST give that answer. A server MUST
  NOT gap-fill for a request that opens no window for T (section 3.2 performs
  such a request plain), so a frame for T written as gap-fill while no window
  for T is open is the server's own defect: it has nowhere to place a
  truncation, and one larger than its sender may emit resets the lane. A
  data-event for T without a `seq`, or a `0x03` record bound to T whose `seq` is
  `0`, is never gap-fill, which section 7 addresses by `seq`, so the hold never
  covers it, and an over-bound one resets the lane as the bullet above says.
  From the first frame for T larger than its sender may emit that the server
  comes to while a recovery window for T is open, whether gap-fill, live, or a
  relayed `game` event, until no recovery window for T remains open, the server
  withholds every frame for T: it never writes one, and a `batch` record goes
  out without them, or not at all if they were all it carried. The hold is
  bounded: while a hold for T is on, a server that has not answered a window for
  T within a bounded time of the later of the hold's start and that window's
  opening MUST reset the lane with `RECORD_TOO_LARGE` rather than withhold T any
  longer, and the client then gives that recovery up (15.7) instead of repeating
  it. The bound is the server's own; it SHOULD be no shorter than the longest a
  request's authorization and resume hooks may take together, and a server that
  does not bound its hooks chooses it itself. A withheld `0x04` record counts
  for sections 6.4 and 6.7 as a frame dropped under backpressure would: a
  stateful capability degrades to JSON, and a `game.fanout:1` topic falls back
  to its JSON envelope. A `wire-id` frame is never withheld: the server
  allocates a binding and writes its `wire-id` where it would without the hold,
  so a binding arrives before the first binary topic record that uses it, as section
  11 promises, though not always immediately before it as section 6.2 describes,
  and a binding whose first `0x04` record is withheld, which degrades a stateful
  capability to JSON (6.4) or sends a `game.fanout:1` room back to its envelope
  (6.7), is then never used. Every answer that closes a window for T while the
  hold is on gets one standalone truncation for T,
  `{"topic":"__replay:T","event":"truncated","data":null}`, in its run, after
  every frame the server has withheld so far, so each such answer's gap-fill,
  its truncation included, precedes it, as section 11 promises for `subscribed`
  and `resumed`. One event serves both the hold and a cut gap-fill when they
  meet at the same answer. The hold ends with the answer that closes the last
  window for T. Live frames for T look the same as the gap-fill on the wire,
  which is why they are withheld too and why each event follows every frame
  withheld before it: a client that re-snapshots T as soon as it reads an event,
  as section 8.1 asks, does so after every frame covered by that event was
  withheld. The atomic queue operation prevents a frame from being withheld
  between the final event and its answer; a frame withheld for a window that
  remains open is followed by another event.
- **A receiver's limit is its section 1.3 inbound message limit applied to this
  carriage** - `maxPayloadLength` under another name: deployment-configurable,
  and **1,048,576 bytes** absent configuration - except that it is never below
  125 bytes, so that every legal close record (15.4) fits. A deployment SHOULD
  apply one value to both carriages whether it raises that limit or lowers it,
  so that a message its WebSocket accepts is not refused on its stream and a
  message its WebSocket refuses is not accepted on its stream; a configured
  limit under 125 bytes is the one case in which the stream accepts what the
  WebSocket refuses. A receiver MUST reject a declared length above its own
  limit (immediately on the complete prefix, before allocating for that length
  and without waiting for body bytes), or a record whose bytes are incomplete
  when the peer finishes its sending direction. The LENGTH VALUE is judged only
  once the prefix is complete, never on a partial accumulation, which would let
  the same bytes be answered with two different codes. A length of zero is
  legal: the `kind` byte still follows, and the record carries an empty message
  of that kind, exactly as WebSocket carries an empty text or binary message.
- The two directions are not symmetric, and this section does not pretend
  otherwise: a client's inbound capacity is a property of its runtime rather
  than a deployment knob, and section 1.3 describes what the reference client
  applies. A sender within the unnegotiated bound may therefore still be
  refused by a peer that accepts less, exactly as on WebSocket. What the
  carriage improves is diagnosis: an over-limit server-to-client message is a
  SILENT drop on WebSocket (section 1.3) but a signalled `RECORD_TOO_LARGE`
  here (15.1's two exceptions aside), so the same mistake is visible
  instead of invisible.
- `kind` re-supplies the part of WebSocket framing a byte stream discards: the
  frame type. `0x00` is a text message, `0x01` is a binary message, and `0x02`
  is a close record, the WebSocket close frame (15.4). Ping and pong have no
  kind, because QUIC liveness replaces them (15.4). A receiver MUST reject any
  other value with `PROTOCOL_ERROR`; values `0x03`-`0xFF` are reserved and only
  a later revision of this section may define one. The forward-compatibility pass-through of
  sections 1.4 and 10 deliberately does NOT apply to this byte: an unknown
  frame can be forwarded or ignored, but a record whose TYPE is unknown cannot
  be safely delivered anywhere, so it is a structural error, not an extension
  point. The byte is read only after the length verdict of the complete
  prefix, so a record refused for its length is answered for its length and
  its `kind` byte is never inspected.
- `messageBytes` are EXACTLY the bytes the corresponding WebSocket message
  carries, and `kind` is that message's WebSocket type; a close record's
  `messageBytes` are the close frame's payload, read by 15.4 and never handed
  to demux. No opcode, compression marker, checksum, or carriage header is
  inserted inside `messageBytes`. Demux after deframing follows the WebSocket
  rules unchanged, gated by `kind` exactly as they are gated by the opcode
  there: a text record is subject to section 1.1's control-frame recognition
  and MUST be valid UTF-8 in whole - RFC 6455 parity, rejected per 15.6,
  because two peers that repair invalid bytes differently would silently
  disagree about the record's content - while a binary record is subject to
  the leading-byte registry of appendix C.3 and section 1.4's
  unknown-leading-byte rule, and never to control-frame recognition. A control
  record is therefore a TEXT record beginning exactly `{"type":`, a binary topic
  record is a BINARY record beginning `0x03` or `0x04`, and a binary record whose bytes
  happen to be printable JSON stays an application binary payload: two records
  with identical `messageBytes` and different `kind` are as distinct here as a
  text and a binary WebSocket message carrying the same bytes, which is what
  makes the carriage lossless rather than merely length-delimited.
- Record boundaries are independent of QUIC read boundaries. A prefix or body
  may arrive across any number of reads, and one read may contain any number of
  complete records plus a partial next record. A receiver MUST parse
  incrementally and MUST NOT treat a read boundary as a message boundary. A
  record is complete once its last byte has arrived - for an empty record, its
  `kind` byte - and a receiver MUST NOT hold a complete record back waiting for
  bytes after it.

The prefix and the `kind` byte are carriage, not an inner frame. Consequently every JSON schema,
binary topic codec, conformance vector, unknown-frame rule, control-frame recognition
rule (section 1.1), and the 8192-byte control-frame ceiling with its
`CONTROL_FRAME_TOO_LARGE` reply (section 1.2) remain shared with WebSocket after
the prefix and the `kind` byte are removed. Section 1.2's ceiling keeps its
DIRECTION as well as its
value: it bounds CLIENT-TO-SERVER control records only, and a server-to-client
control record - a large `batch` (section 3.3), say - is bounded by the record
limit alone, exactly as on WebSocket. The two limits are independent and answer
differently: a record-limit breach resets the lane, while a client-to-server
control record that reaches section 1.2's ceiling is answered with the ordinary
`error` control frame (section 3.7) on the same stream and leaves the lane open.

A server enforcing the bounded recovery-window hold above without an explicit
hook-timeout configuration SHOULD default its hold deadline to **30 seconds**
from the later of the hold's start and the window's opening, resetting the lane
with `RECORD_TOO_LARGE` once that deadline elapses. When a server advertises
`welcome.maxPayloadLength` (section 3.1) on the reliable stream, a client MAY
clamp its outbound message limit to `[125, 34359738367]` using that advisory
value and scale its pending-byte bound to at least
`max(1,048,576, sendMessageLimit)` (section 15.6) while keeping its own inbound
receiver cap bounded independently.

### 15.2 Negotiation and topology

The client MUST declare `lantean.reliable:1` using section 14.7 before opening
the stream. After a successful CONNECT response it MAY open exactly **one**
bidirectional stream. The client MUST NOT open the stream before the response:
WebTransport lets a client open streams optimistically, and this lane does not
take up that permission. The stream is optional: a declaring session may still
use only datagrams.

The binding uses only WebTransport stream opening, FIN, `RESET_STREAM`,
`STOP_SENDING`, and session close, leaves HTTP/3 session negotiation to
WebTransport, and assigns no meaning to bytes discarded by a reset, so an
endpoint MAY use `RESET_STREAM_AT` as an optional transport detail.

The reliable lane is the first client-initiated bidirectional stream of the
session that the server's WebTransport stack hands it, unless the server
refuses that stream as early (below). The server MUST NOT open the reliable
stream. A second
client-initiated bidirectional stream, any unidirectional stream, or any
stream from a session that omitted the token is not another protocol lane; the
endpoint closes it with `STREAM_LIMIT` (appendix C.6) and leaves an
already-open reliable lane unchanged. A server whose stack shows it that a
stream arrived before the server sent its successful response MAY refuse that
stream the same way; the session then has no lane, and every later stream is
refused with `STREAM_LIMIT`. A stack that buffers early streams and
hands them over afterwards gives the server nothing to judge. Once the
reliable stream closes it cannot be replaced within the same WebTransport
session; recovery opens a new CONNECT session (15.5). This single-stream
topology preserves the ordering guarantees of section 11 and prevents
control, subscription, and data records from acquiring cross-stream race
rules.

### 15.3 Inner protocol lifecycle

Opening the stream creates one logical protocol connection:

1. The server's first stream record MUST be the unchanged `welcome` frame,
   unless the server closes the lane before admitting it: then its first and
   only record is a close record (15.4). A close record is carriage, not one
   of the frames whose order section 11 promises.
2. The client MUST send its first record as soon as the stream is open and
   MUST NOT wait for `welcome` with it. WebTransport does not promise that the
   peer learns of a stream before data is sent on it, and a server cannot send
   `welcome` on a stream it has not heard of. The record is normally the
   unchanged `hello` frame, which the bundled client sends. Inner capabilities
   are negotiated solely by `hello.caps`, not copied from CONNECT declarations.
   A server MUST accept records that arrive before it has sent `welcome`, and
   handles them after it. A client SHOULD limit how long it waits for `welcome`
   and then close the lane with a close record (15.4). The bundled client waits
   ten seconds from the moment the stream is open and closes with `1002`.
3. Subscribe, batch, lease/request-n, resume, data-event, and binary topic records
   then behave as sections 2-11 specify, except where this section says
   otherwise - 15.1's rules on a message larger than its sender may emit
   among them: recovery never replays one, the sequenced frames for a topic
   with an open recovery window are withheld from the first over-bound one
   until no window for it remains open, and a relayed `game` event too large
   for the lane is otherwise not delivered live.

The `welcome.sessionId`, capability set, wire-id space, ingress-id space,
subscriptions, leases, and resume state belong to the reliable stream. The
CONNECT-accepted datagram room and publish grant of section 14 belong to the
datagram lane. They are independent:

- a stream `subscribe` neither joins nor leaves the CONNECT datagram room;
- a datagram-room grant does not authorize a stream subscription or ingress
  binding;
- subscribing on the stream to the same room as the datagram lane requests
  both deliveries. The peer MAY observe the same logical room `seq` on both
  carriages and must deduplicate if it wants only one.

There is no cross-carriage ordering. Stream record order is total within the
reliable lane; datagram order and loss remain section 14's. CONNECT acceptance
and datagram membership may precede the first `welcome`, but the server takes no
reliable protocol action before it has sent `welcome`.

### 15.4 Liveness and closure

Liveness uses QUIC/WebTransport idle timeout, keepalive, path validation, and
connection health. The WebSocket ping behavior in section 1.3 does not become an
inner record, and a peer MUST NOT invent a JSON heartbeat. A browser shows a page
none of that: a quiet lane and a dead one look the same to the script. A stream
client SHOULD therefore negotiate `liveness:1` as on WebSocket; probes and clock
sync (section 3.12) work unchanged on this carriage.

A close record (`kind` `0x02`, 15.1) is the WebSocket close frame. Its
`messageBytes` are that frame's payload: empty, or a 2-byte big-endian status
code followed by a UTF-8 reason of at most **123 bytes**. The code is one of
1000-1003, 1007-1014, or 3000-4999, the set a WebSocket endpoint may put in a
close frame today; this revision fixes that set, so a code outside it,
including one registered later, is refused here. Wherever an endpoint would
send a WebSocket close frame - empty, or carrying the throttling `4429` of
section 3.7, the `1001` that follows a `reconnect` advisory (section 3.9), a
terminal `4401` or `1008`, or any code an application closes with - it MUST
instead write a close record carrying that payload as the last record on its
direction, then FIN, cutting a longer reason to the longest run of whole UTF-8
code points that fits in 123 bytes; the receiver acts on the code exactly as
it would on WebSocket. An error in the records themselves is not such a close:
it resets the lane (15.6). Being an ordinary record, a close record follows
everything written before it on its direction, so a `reconnect` advisory is
never overtaken by its close, which a reset could not promise.

A close record whose payload is one byte long, whose code is outside that set,
or whose reason is longer than 123 bytes or not valid UTF-8 is a
`PROTOCOL_ERROR`, and so is any byte its sender writes on that direction after
a close record - a verdict reached on arrival, before any prefix is judged. A
receiver MAY refuse a close record that declares more than 125 bytes as soon
as it has read its `kind` byte. A receiver needs nothing more from a direction
once it has read its close record, and MAY stop reading it with `NO_ERROR`
(appendix C.6); one that reads on and finds such a byte MUST reset with
`PROTOCOL_ERROR`, and the close it already read stands.

An endpoint that reads the peer's close record and has not written its own
MUST write one in reply, normally echoing the code it read, and FIN within a
bounded time, as RFC 6455 answers a close frame with one. Unless it has
received the peer's STOP_SENDING, which it answers per 15.6, it MAY first
finish writing complete records it had already queued; it MUST NOT FIN inside
a record, which its peer would have to refuse (15.1), and resets with
`NO_ERROR` when it cannot finish one in time. An endpoint that reads the
peer's FIN or receives its RESET_STREAM likewise ends its own direction within
a bounded time, with FIN at a record boundary or with RESET_STREAM `NO_ERROR`.
An endpoint that has written its own close record keeps reading the lane
until it has read the peer's close record, FIN, or RESET_STREAM, or its
bounded wait runs out, and until then sends STOP_SENDING only for a lane
error.

What an endpoint reports is RFC 6455's close code: the code of the first
well-formed close record it read, or `1005` for an empty one, and `1006` when
it read none - the lane ended with a FIN alone, a reset, or a wait that ran
out. A close record refused as malformed is not read. Because a close record
is answered with one, each side normally reports the code the other sent, as
on WebSocket, and a client and a server report the same way.

A close record, a FIN, or a reset in either direction closes the whole logical
reliable lane, and the server drops its reliable subscriptions, leases, ids,
and session id exactly as on WebSocket close. Once an endpoint has written its
own close record or ended its own direction, or read the peer's close record,
FIN, or reset, it MUST NOT act on any further text or binary record it reads:
it neither delivers one to the application nor processes it as a control,
relay, ingress, or plugin frame; a close record it reads still decides what it
reports. An endpoint reads no record on a receiving direction past one it
refused with a lane error (15.6), or after it has ended that direction; a
close record there is not read. A sending direction has ended once the endpoint has asked its stack
to send its FIN or RESET_STREAM; a receiving direction has ended once the
endpoint has read its FIN, received its RESET_STREAM, or asked its stack to
send STOP_SENDING for it. Closing the lane does **not** close the surrounding
WebTransport session or its datagram membership.

Closing the CONNECT session or the QUIC connection closes both lanes and
discards stream data still in flight, a close record included. An endpoint
that has ended its own direction SHOULD therefore keep the session open until
it has read the peer's FIN or received its RESET_STREAM, or a bounded wait has
run out. An orderly shutdown SHOULD finish queued complete records, write a
close record (`1001` when the server is going away, as on WebSocket), send
FIN, and wait the same way before it closes a session whose datagram lane is
no longer useful. The application error code and message of a WebTransport
session close carry no meaning in this binding: only a close record carries a
close code. A browser that unloads a page ends its session without one, so the
server reports `1006` where WebSocket would report `1001`.

### 15.5 Resume and QUIC migration

QUIC connection migration changes the network path of the SAME connection. It
does not create a new protocol connection, does not emit a new `welcome`, and
does not trigger resume; the open stream and both lane memberships continue.

Recovery applies only after a different WebTransport CONNECT session is
created. The client declares `lantean.reliable:1`, opens its new reliable
stream, sends `hello` on it at once (15.3), receives the new `welcome`, and uses
the unchanged resume-on-subscribe `recover` fields (or compatibility `resume`
frame) from section 7. Offset and epoch comparison is identical to WebSocket; only the
gap-fill, and what the server writes for a topic while a recovery window for
it is open, differ, by 15.1's rule for a message larger than its sender may
emit. Datagram `game` membership is re-authorized independently at CONNECT
and has no gap-fill.

### 15.6 Flow control and slow consumers

QUIC stream flow control and section 3.6 leases solve different layers and both
apply:

- QUIC flow control says how many bytes the peer will currently take.
- A negotiated `lease` says how many application messages the server permits;
  `request-n` is still advisory and does not enlarge any byte limit.

An endpoint MUST bound, per session, the message bytes of complete records
framed for this lane but not yet sent. A byte counts until the transport has
sent it, whether or not the peer has acknowledged it: a byte a stack holds only
because the peer's flow control has not admitted it is still pending, and a byte
in flight is not, so acknowledgement delay cannot eat into the floor. An
endpoint whose stack does not show what it has sent counts a byte until the
write carrying it settles (the W3C WebTransport API's `write()` promise),
accepting that such a stack may settle a write flow control still holds; a stack
whose write settles only on acknowledgement reports only acknowledgement. An
endpoint whose stack reports only acknowledgement counts unsent and
unacknowledged bytes together against one bound of at least the unsent-byte
floor plus 1,048,576 bytes - **2,097,152 bytes** unless out-of-band knowledge
raised that floor. The unsent-byte bound MUST be at least **1,048,576 bytes per
session**, and at least the largest record this endpoint may itself emit (15.1)
where out-of-band knowledge raised that above the unnegotiated maximum -
otherwise emitting a record the sender is permitted to emit would force it to
reset its own lane. The sum is over the unsent message bytes of each queued
record; the length prefix (at most 5 bytes, 15.1) and the `kind` byte are fixed
framing overhead and do not count. One maximum-size message therefore always
fits. Because an empty message adds nothing to that sum, an endpoint MAY also
bound the number of pending records per session; that bound MUST be at least
**65,536 records**. A close record (15.4) counts against neither bound. The
endpoint MUST stop pulling or producing optional work while the stream is
blocked. If adding the next complete record would cross either bound, it MUST
reset the reliable lane with `SLOW_CONSUMER`. Recoverable topics then resume on
a new connection by section 15.5; non-recoverable topics re-snapshot as section
7 already requires. The datagram lane may continue after the reset. While the
lane is open it MUST NOT drop that record or any queued record, or spill into a
second stream; section 6.4's drop under backpressure does not apply on this
carriage. This binding leaves out a message the server would otherwise write
only where 15.1 withholds it (a `batch` record that would have carried only
withheld events included), cuts it from a `__replay:{topic}` recovery, drops the
`end` of a cut gap-fill whose standalone `truncated` came first, or does not
deliver it, and such a message never enters the send queue: 15.1's truncation
signals the gaps that withheld frames and cut messages leave, an undelivered
`game` event is lost without a gap signal, and a withheld or undelivered
`0x04` record degrades a capability or a room only as 15.1 says.

Bytes sent but not yet acknowledged are a separate store: a peer that grants
flow control yet never acknowledges one range would otherwise hold that
storage without limit. A server MUST bound them, at no less than
**1,048,576 bytes** so a maximum-size record can be in flight whole, and a
client SHOULD. At that bound the endpoint MUST stop sending, and further
records wait against the pending bounds above, so a peer that keeps
withholding acknowledgement meets `SLOW_CONSUMER`.

An inbound declared record above the receiver's 15.1 limit is stopped/reset with
`RECORD_TOO_LARGE`, and a sender holding a message larger than it may emit
resets its lane with the same code (15.1), as does a server whose recovery
hold outlasts its bound (15.1). A non-canonical prefix, a prefix
over 5 bytes, an unknown `kind` (anything but `0x00`-`0x02`, 15.1), a text
record that is not valid UTF-8, a malformed close record or any byte after one
(15.4), or FIN inside a record is reset with `PROTOCOL_ERROR`. Of the checks
on received bytes, only these record-layer checks reset the lane: a
well-formed record whose inner message is malformed is handled exactly as the
same message would be on WebSocket - dropped, denied, passed through, or
closed with a close record (15.4). The two codes never overlap because the checks are
ordered: a byte after a close record on its direction is refused before
anything else (15.4); otherwise the prefix is decided first and COMPLETE
(15.1), with structure before size - a prefix over 5 bytes or not canonically
encoded is `PROTOCOL_ERROR` whatever length it would have denoted, and
`RECORD_TOO_LARGE` applies only to a well-formed length. Only a record that
passed both prefix verdicts has its `kind` byte and body judged at all, so a
refused length is never also reported for its `kind`. A receiver that judged a
partial prefix value instead could answer the same bytes with either code,
which is why 15.1 forbids it. These errors close the reliable lane and its
state, not the whole WebTransport session.

An endpoint that finds a lane error MUST close both directions with its code,
except a direction that has already ended (15.4): RESET_STREAM on the
direction it sends and STOP_SENDING on the one it receives. It MUST NOT reset
a direction it finished with FIN except in answer to the peer's STOP_SENDING.
An endpoint answering the peer's STOP_SENDING SHOULD copy its code into its
own RESET_STREAM, as QUIC recommends; one that has already reset that
direction sends nothing more. A code alone therefore does not say which side
found the error. `NO_ERROR` reports none: an endpoint uses it to close a
direction of a lane that is already closing - answering the peer's
RESET_STREAM before it has received any STOP_SENDING from the peer, stopping reads
it no longer needs, or abandoning a record it cannot finish (15.4) - and it is
the code the W3C WebTransport API sends when an application aborts a stream
without one. A reset carries no close code, whatever its code: what an
endpoint reports is still decided by 15.4, and an unlisted code means no more
than that.

So a CLIENT-TO-SERVER control-shaped record that reaches section 1.2's
8192-byte ceiling is deliberately NOT a lane reset: it is answered with the
ordinary `error` control frame and the lane stays open (15.1). That
ceiling does not apply server-to-client, so a large `batch` record is bounded
only by the record limit. Section 12's authorization and rate limits still
apply after deframing. An empty text or binary record is a message to section
3.11's admission and to every other per-message limit, exactly as an empty
WebSocket message is; a close record is not a message.

### 15.7 Conformance and coexistence

A client or server claiming the reliable-stream binding MUST implement Core
conformance from section 13 over this carriage, the framing/topology/lifecycle
rules of section 15, and every optional inner capability it advertises or emits.
Binary conformance continues to require JSON fallback. The unanswered-recovery
offset rule in section 7 applies to every lane ending, including network loss
and slow-consumer resets. A client that recovers topics over this carriage MUST
also act on the truncation that section 15.1 answers such a recovery with - a
`truncated` event on `__replay:{topic}`, or an
`end` there that carries `truncated:true`, with or without a `reqId` - even if
it implements no section 8 plugin: it drops the topic's resume offset and
surfaces the truncation to the application, which re-snapshots the topic as
section 8.1 describes, once per truncation: a snapshot already in flight does
not satisfy a later event, since frames withheld after it was taken are
signalled only by that event. A client whose lane ends with `RECORD_TOO_LARGE`,
whichever side reset it, MUST likewise drop the resume offset of every topic it
asked that lane to recover and has not read every answer for, and surface a
truncation for each such topic to the application, as for a `truncated` event,
so its next session re-snapshots those topics instead of replaying that
recovery. If a client's own receiver limit is lower than the sender's, a frame
within the sender's bound can reset live delivery first and recovery on the next
session; that second reset drops the unanswered recovery offset, so the
following session re-snapshots. The requests that count are those 15.1's
recovery windows belong to, in the shapes 15.1 defines: a `subscribe` or
`subscribe-batch` that names the topic in `topic` or `topics` and carries a
number or string `ref` and a `recover` entry for the topic that is an object
with a non-negative integer `offset`, whose topic counts as answered only once
the client has read as many `subscribed` or `subscribe-denied` frames for it as
the times the client has named it in `topic` or `topics` of any `subscribe` or
`subscribe-batch` on that lane that carries a number or string `ref`, with or
without `recover`, since a `ref` can be reused (a request without one is never
acked and does not count, section 3.2), and a `resume` frame of section 3.5's
shape, answered by a `resumed`. A keyed `resume` frame, one whose `ref` is a
string or safe integer, is answered by a `resumed` that echoes that `ref`; keyed
frames sharing a `ref` are answered in the order they were sent. A `resumed`
without a `ref` names no frame: while unkeyed `resume` frames are unanswered,
each one answers one of them, and the client counts as unanswered the topics of
every unkeyed `resume` frame it sent since the last time none was unanswered. An
unkeyed `resumed` read while no unkeyed `resume` frame is unanswered comes from
a server that does not echo `ref` (section 3.5); the client counts those, and
once their number reaches the number of keyed `resume` frames still unanswered
it counts all of them as answered and starts that count again, so with one keyed
frame outstanding the first such `resumed` answers it. A `replay` request does
not count. A request the server refuses with an `error` (section 3.7) gets none
of these answers, so its topics stay unanswered for the rest of the lane; for an
unkeyed `resume` frame that reaches the topics of every later unkeyed `resume`
frame too, and for a keyed one sent to a server that does not echo `ref` the
topics of every later keyed frame, since the two counts never meet again; that
is the intended outcome, a re-snapshot of those topics at each later reset, and
a client that resends a refused frame in smaller pieces names its topics again,
which counts like any other request. The reset names no topic, so every
unanswered recovery
counts as truncated; the cost is a re-snapshot of each. A stream client MUST
take a topic's resume offset only from frames for that topic, as 15.1 defines
them, that a reliable lane or a WebSocket carries, and from `__replay:{topic}`
messages under section 7's rule, never from the datagram lane. Such messages can
keep flowing while the topic is withheld, but they count only once the recovery
is answered, and the `truncated` that comes before that answer discards them. A
datagram-only implementation claims section 14, not section 15.

A session may therefore be:

- datagram-only (section 14 declarations and room membership);
- reliable-only (`lantean.reliable:1`, no implicit datagram room); or
- combined (one reliable stream plus the unchanged datagram lane).

Neither declaration implies the other. In particular the CONNECT
`game.fanout:1` token gates compact datagram fan-out only, while a
`game.fanout:1` token inside `hello.caps` gates compact fan-out on the reliable
lane in section 6.7's WebSocket form: the ordinary `wire-id` binding of section
6.2, announced before the first `0x04` frame for the topic, and NOT section
14.6's reserved id `0`. That reserved
id exists only because a datagram session holds exactly one CONNECT-bound room
(14.1), which is not true of the reliable lane. Nothing here is a special case:
15.1 carries the WebSocket message bytes unchanged, so the reliable lane carries
the WebSocket form of every capability.

---

## Appendix A. Annotated session transcript

One connection, from open to a binary frame to a reconnect gap-fill. `->` is
client-to-server, `<-` is server-to-client. This transcript doubles as an
eyeball-checkable test vector (machine-readable vectors: appendix F).

```
     (WebSocket opens)
<-   {"type":"welcome","sessionId":"7b1c0d2e-...-a90f"}
->   {"type":"hello","caps":["batch","smooth.protocol:1"]}
->   {"type":"subscribe","topic":"arena:1","ref":1}
<-   {"type":"subscribed","topic":"arena:1","ref":1,"epoch":17}
<-   {"topic":"arena:1","event":"state","data":{"tick":41},"seq":1,"epoch":17}
<-   {"type":"wire-id","topic":"arena:1","id":4294967297}
<-   04 01 81 80 80 80 10 AC 02 11 AA BB CC

     (connection drops; client reconnects, gets a fresh welcome, re-hellos)
->   {"type":"subscribe","topic":"arena:1","ref":1,
      "recover":{"offset":300,"epoch":17}}
<-   (gap-fill for seq 301..now, as codec frames or __replay events)
<-   {"type":"subscribed","topic":"arena:1","ref":1,"epoch":17}
```

Reading the `0x04` frame byte by byte:

- `04` - numbered binary topic frame.
- `01` - schema version 1.
- `81 80 80 80 10` - `topicId` varint. LEB128, least-significant byte first,
  continuation bit `0x80`: `0x01 + (0x00<<7) + (0x00<<14) + (0x00<<21) + (0x10<<28)`
  = `1 + (16 * 2^28)` = `4294967297`. This wide odd id sits above 2^32
  (exercising the legacy shared-cohort base and long-lived monotonic counters,
  section 6.2) - a client decoding this with 32-bit shifts would read the wrong
  number.
- `AC 02` - `seq` varint: `0x2C + (0x02<<7)` = `44 + 256` = `300`.
- `11` - `epoch` varint, the generation token `17`.
- `AA BB CC` - payload, opaque to the framework (the `smooth.protocol:1` codec's
  own bytes).

The epoch `17` is an example generation token, an opaque integer
with no meaning beyond equality; the client stores it verbatim and reports it
back on `recover`. Because the reconnect reported the same epoch, the server gap-fills
from seq 300 rather than cold-rehydrating.

---

## Appendix B. Sequence diagrams

### B.1 Binary negotiation (with JSON fallback)

```
Client                                  Server
  |                                        |
  |--- hello caps:[smooth.protocol:1] ---->|
  |--- subscribe arena:1 ----------------->|
  |<-- subscribed arena:1 (epoch) ---------|
  |                                        |
  |            [token known + backpressure OK]
  |<-- wire-id arena:1 -> id --------------|
  |<-- 0x04 [id][seq][epoch][payload] ------------|   (binary from here)
  |                                        |
  |            [token absent, OR a frame dropped -> poisoned]
  |<-- {topic:arena:1,event,data,seq} -----|   (JSON, permanently for this cap)
```

A client MUST accept the JSON envelope for `arena:1` at any time, even after
binary frames, because the server can revert to JSON for the rest of the
connection (section 6.4).

### B.2 Resume

```
Client reconnects, re-subscribes with recover:{offset, epoch}
  |
  |  server compares reported epoch to the topic's current epoch
  |
  +-- epochs EQUAL ------> gap-fill seq (offset+1 .. now) --> subscribed
  |
  +-- epochs DIFFER -----> rehydrate {epoch} (no gap-fill) --> subscribed
  |                        (client re-snapshots the topic)
  |
  +-- buffer trimmed ----> truncated / end{truncated:true} --> subscribed
                           (client re-snapshots the topic)
```

---

## Appendix C. Registries

### C.1 Control-frame `type` registry

Framework-defined `type` values. An unrecognized `type` is passed through
(server: to the app handler; client: ignored) per section 1.4.

`welcome`, `hello`, `hello-ok`, `lease-ok`, `subscribe`, `subscribe-batch`,
`unsubscribe`, `unsubscribe-batch`,
`subscribed`, `subscribe-denied`, `batch`, `request`, `reply`, `wire-id`,
`wire-id-batch`, `wire-id-retire`,
`resume`, `resumed`, `lease`, `request-n`, `error`, `ingress-ok`,
`ingress-bind`, `ingress-bound`, `ingress-refused`, `reconnect`, `game`, `game-denied`,
`message-overloaded`, `liveness`, and the
plugin frames of section 8 (`cursor`,
`cursor-snapshot`, `cursor-viewport`, `presence-update`, `presence-snapshot`,
`replay`).

### C.2 Reserved topic-prefix registry

Topics beginning `__` are framework-owned and client-subscribe is denied by
default (section 3.2.1). Known prefixes and their owning layer:

| Prefix | Layer |
|---|---|
| `__replay:` | Replay / resume gap-fill |
| `__presence:` | Presence roster |
| `__cursor:` | Cursor |
| `__crdt:` | CRDT updates |
| `__smooth:` / `__smoothcell:` | Smoothed-entity state and interest cells |
| `__group:` | Group membership |
| `__signal:` | Signalling |
| `__conn:` | Per-connection channel |
| `__subscriptions:` | Subscription bookkeeping |

The list is illustrative, not closed: the whole `__` namespace is reserved. An
application MUST NOT define its own `__`-prefixed topics.

### C.3 Binary leading-byte registry

| Byte | Meaning |
|---|---|
| `0x00` | `svelte-realtime` binary RPC (client to server) |
| `0x01` | Upload chunk (`svelte-realtime`, client to server) |
| `0x02` | Upload cancel (`svelte-realtime`, client to server) |
| `0x03` | Unsequenced topic payload (egress) / ingress payload (section 6) |
| `0x04` | Topic payload with replay generation (numbered egress, section 6) |
| `0x05` | Clock-sync ping/pong (both directions, gated by `liveness:1`, provisional, section 3.12) |
| `0x06`-`0xFF` | Reserved |

A Reserved value is not an open slot: it is assignable only behind a future
negotiated capability token (sections 5, 10), whether that token arrives in
this revision or a later one, so its meaning can never change for a peer that
did not opt in. Until such an assignment is negotiated on a connection, a
leading byte with no registered
meaning follows section 1.4 - client to server it reaches the application
message handler untouched, server to client the reference client drops it - so
untagged application binary is, and remains, legal on every connection that
has not negotiated a future assignment.

### C.4 Protocol `error` code registry

| Code | Meaning |
|---|---|
| `CONTROL_FRAME_TOO_LARGE` | A control-shaped frame exceeded the ceiling (sections 1.2, 3.7). |
| `RECOVER_REQUIRES_REF` | A `subscribe` asked for `recover` without a `ref` (sections 3.2, 3.7). |

### C.5 WebTransport CONNECT capability registry

The repeated query key is `lantean-cap` (section 14.7). Registered decoded
values are:

| Token | Meaning |
|---|---|
| `game.fanout:1` | Decode compact `game` fan-out datagrams (14.6). |
| `lantean.reliable:1` | Permit the reliable bidirectional stream (15). |
| `lantean.dgram:1` | Multiplexed non-zero-id `0x03`/`0x04` datagrams paired with `lantean.reliable:1` (14.8; provisional). |

### C.6 WebTransport reliable-stream error registry

These are WebTransport application error codes carried by RESET_STREAM and/or
STOP_SENDING for section 15's stream. They close only the reliable lane unless
the transport itself also closes.

| Code | Name | Meaning |
|---|---|---|
| `0x00` | `NO_ERROR` | The lane is already closing and this direction closes with it - answering the peer's reset before it has received any STOP_SENDING from the peer, stopping reads the endpoint no longer needs, or abandoning a record it cannot finish - or the application named no code (15.4, 15.6). It reports no error. |
| `0x01` | `STREAM_LIMIT` | A reserved, additional, wrong-direction, or undeclared stream was opened, or a stream arrived before the server sent its successful response, where the server can tell (15.2). |
| `0x02` | `RECORD_TOO_LARGE` | A decoded inner message length exceeded the receiver's own limit (15.1; deployment-configurable, 1 MiB absent configuration, never below 125 bytes - a sender within the unnegotiated 1 MiB bound may still exceed a lowered limit, and refusing it is conforming), or a sender held a message larger than it may emit (15.1), or a server's recovery hold outlasted its bound (15.1). |
| `0x03` | `PROTOCOL_ERROR` | Record framing or body was malformed: a bad prefix (including one over 5 bytes), an unknown `kind` byte, an invalid-UTF-8 text record, a malformed close record or bytes after one, or FIN inside a record (15.1, 15.4, 15.6). A malformed inner message is handled as on WebSocket instead. |
| `0x04` | `SLOW_CONSUMER` | Pending unsent message bytes would exceed this endpoint's own per-session bound (15.6; at least 1 MiB, and at least the largest record this endpoint may itself emit), or pending records would exceed its optional record bound (at least 65,536); also the combined bound of an endpoint whose stack reports only acknowledgement (at least 2 MiB), and a peer withholding acknowledgement until the pending bounds fill (15.6). |

### C.7 Application close code registry

Close codes in the 3000-4999 range that this protocol gives a meaning. A peer
that does not know one treats it as any other close of that code.

| Code | Sent by | Meaning |
|---|---|---|
| `4401` | server | Unauthorized; terminal (3.7). |
| `4403` | server | Forbidden; terminal (3.7). A revocation carries one reason token: `session_revoked`, `user_banned`, `tenant_suspended`, `replaced`, `policy` (3.7; tokens added in 0.6.0-next.97). |
| `4410` | client | Leave: the user ended the session on purpose (3.7; added in 0.6.0-next.97). |
| `4429` | server | Throttled; reconnect on a slower schedule (3.7). |

---

## Appendix D. Design rationale (why the wire is shaped this way)

These non-choices are deliberate and are recorded so they are not relitigated:

- **Independent feature negotiation.** A change that preserves compatibility
  needs no new wire revision. Each peer advertises its optional features with
  capability tokens. Reserve a revision change for incompatible formats.
- **JSON default, binary opt-in.** A JSON-only client is complete and debuggable
  with no tooling. Binary is a per-capability optimization for hot paths, never a
  precondition for correctness.
- **Per-connection lazy topic ids.** No global id registry to coordinate,
  reconnect-safe, and an id is allocated only for a topic that actually sends
  binary to that connection.
- **Binary is server-to-client for topic payloads; client-to-server only for a
  negotiated ingress binding.** Fan-out is the dominant direction, so that is
  where the encoding lives; client input rides binary only when a hot path
  justifies the `wire.ingress:1` handshake.
- **Flow control is server-sized lease/grant, not client credit.** For a
  fan-out-dominant workload the server observes its own pressure and paces from
  there; per-stream client credit would over-engineer for a load shape that does
  not occur.
- **`j` is a de-herd window, not a server-rolled delay.** One frame fans out to
  many clients; a value the server pre-rolled would synchronize the herd it is
  meant to spread, so each client rolls its own delay in `[0, j)`.
- **Poison-to-JSON on a dropped binary frame** degrades one capability rather than
  desyncing a client dictionary or dropping the connection.
- **Epoch on resume.** A generation token per topic is what lets a resume survive
  a server restart or a shard move without silently serving stale sequence
  numbers - the failure mode most homegrown resume schemes hit.
- **`schemaVersion` rides every binary topic frame** even though a connection's
  negotiated version is fixed at attach. The byte is what lets DIFFERENT tiers
  coexist on one topic and one connection - a per-connection dictionary encode
  and the shared baseline encode a degraded sibling receives carry different
  versions frame by frame - without re-announcing ids. One byte buys the whole
  degradation model of section 6.4.
- **Per-topic subscribe acks, even for a 256-topic batch.** Each `subscribed`
  ack is the ORDERING FENCE for its topic's resume gap-fill (section 11): the
  gap-fill precedes exactly that ack. One combined batch ack would have to wait
  for the slowest authorization gate and would leave gap-fill boundaries
  unmarked; N small acks are the price of per-topic resume that starts flowing
  immediately.
- **Acks exist only where the client must ACT.** `lease` gets `lease-ok`
  (start honouring windows), ingress gets `ingress-ok`/`ingress-bound` (start
  sending binary), but codec tokens get no acknowledgement: decoding is
  reactive, so there is nothing a client would do differently on a codec-token
  ack. `hello` therefore has no general ack, and an `ingress-bind` for a kind
  the server has not (yet) registered gets silence rather than a rejection -
  handlers register lazily, so "unknown" is routinely transient (section 3.8),
  and the JSON fallback is already correct while it lasts.
- **One ordered WebTransport stream, not one stream per topic.** The reliable
  protocol already promises one ordering domain per connection and uses
  control records as fences. Splitting it across QUIC streams would add
  cross-stream races for welcome, hello, wire-id, resume, and subscribe acks.
  One long-lived bidi stream preserves the WebSocket ordering model.
- **Length prefix and kind byte outside byte-identical inner messages.** A QUIC
  stream needs record boundaries; placing canonical varint length and the
  message type outside the message lets every schema, codec, vector, and
  fallback stay shared across transports. CONNECT capability gating makes the
  new carriage additive without reinterpreting reserved streams for old
  sessions.
- **The kind byte re-supplies the WebSocket opcode; nothing else could.** A
  WebSocket message carries a type the protocol observably routes on: the
  adapter surfaces `isBinary`, and section 1.4 delivers opaque client binary
  untouched, so an application binary payload may be byte-identical to a text
  message (arbitrary binary may begin `{` and be valid UTF-8). Without a
  discriminator those two distinct inputs become indistinguishable records, and
  first-byte demux cannot recover them. That is not only lost fidelity - it is type
  confusion: a peer could be steered into `JSON.parse` on attacker-controlled
  binary, or into handing text to a binary decode path, which is exactly the
  class of failure a framing layer exists to prevent. The byte is separate
  rather than folded into the varint's low bit because the fold makes the
  prefix stop being the length: every implementer carries a shift, one
  forgotten shift silently corrupts BOTH fields at once, error messages report
  doubled numbers, and the expressible length halves - all to save less than
  one byte amortised on a lane whose records are dominated by control frames
  and batches well past 100 bytes, while the 60 Hz traffic rides section 14
  datagrams. An unknown kind is rejected rather than passed through because the
  pass-through rule exists for frames a peer can safely ignore or forward; a
  record whose type is unknown can be delivered nowhere safely. A text record
  must be whole-record valid UTF-8 for RFC 6455 parity, so the carriage never
  accepts a text message the WebSocket carriage would have failed. A zero
  length is legal for the same parity: an empty WebSocket message exists, and
  with the `kind` byte after the prefix a zero-length record is unambiguous.
- **Close is a record, not a reset code.** Sections 3.7 and 3.9 give WebSocket
  close codes meanings a client acts on - slow down, disperse, stop - so the
  carriage has to carry them. A reset code could, but a reset may overtake
  records still in flight, losing the `reconnect` advisory a drain sends just
  before its close, and it has no room for the reason. Closing the
  WebTransport session could, but it takes the datagram lane down with it. A
  close record is ordered behind everything written before it, keeps the
  reason, closes only this lane, and carries the close frame's own payload, so
  one parser reads both carriages. As on WebSocket, a close needs the
  connection to stay up until the peer has ended its own direction, which is
  why 15.4 asks the closer to wait. The wait is bounded by each side's own
  clock rather than a number here: each bound only shortens that side's own
  exposure, the session close backs both up, and what each side reports
  depends only on which close records reach it before its wait ends.
- **QUIC flow control does not replace leases.** QUIC limits the bytes the
  peer will take; `lease` limits application messages according to server
  pressure. The finite pending-byte bound - at least 1 MiB, and at least what
  this endpoint may itself emit - prevents either mechanism from becoming an
  unbounded userspace queue, and the optional record count bounds what bytes
  cannot, because an empty message counts nothing. Its floor of 65,536 is the
  byte floor divided by 16, so with both bounds at their floors it binds first
  only on records averaging under 16 bytes.
- **What a sender may emit is fixed; what a receiver accepts is its own.** A
  single fixed ceiling would have been simpler, but the inbound message limit is
  a documented deployment knob, so one fixed stream ceiling would make the same
  message legal on a deployment's WebSocket and refused on its stream. Making
  the whole bound configurable is worse still: nothing here negotiates a size,
  so a sender bound only by its peer's setting could never tell whether it is
  conformant. Splitting the two obligations gives each side a rule it can apply
  alone - the sender a constant it always satisfies, the receiver its own
  configuration - and leaves exceeding the constant to deployments that know
  both ends, which is the same standing the WebSocket carriage gives it. The
  5-byte prefix cap bounds the parse before any length is known.

---

## Appendix E. Frame index

| Frame | Dir | Section |
|---|---|---|
| `welcome` | s->c | 3.1 |
| `hello` | c->s | 3.1 |
| `hello-ok` | s->c | 3.1 |
| `lease-ok` | s->c | 3.1 |
| `subscribe` | c->s | 3.2 |
| `subscribe-batch` | c->s | 3.2 |
| `unsubscribe` | c->s | 3.2 |
| `unsubscribe-batch` | c->s | 3.2 |
| `subscribed` | s->c | 3.2 |
| `subscribe-denied` | s->c | 3.2 |
| `batch` | s->c | 3.3 |
| `request` | s->c | 3.3 |
| `reply` | c->s | 3.3 |
| `wire-id` | s->c | 3.4 |
| `wire-id-batch` | s->c | 3.4 |
| `wire-id-retire` | s->c | 3.4 |
| `resume` | c->s | 3.5 |
| `resumed` | s->c | 3.5 |
| `lease` | s->c | 3.6 |
| `request-n` | c->s | 3.6 |
| `error` | s->c | 3.7 |
| `ingress-ok` | s->c | 3.8 |
| `ingress-bind` | c->s | 3.8 |
| `ingress-bound` | s->c | 3.8 |
| `ingress-refused` | s->c | 3.8 |
| `reconnect` | s->c | 3.9 |
| `game` | c->s | 3.10 |
| `game-denied` | s->c | 3.10 |
| `message-overloaded` | s->c | 3.11 |
| `liveness` | both | 3.12 |
| data-event envelope | both | 4 |
| `0x03` binary | both | 6 |
| `0x04` binary (replay generation) | s->c | 6 |
| `0x05` binary (clock-sync ping/pong, gated by `liveness:1`; provisional) | both | 3.12 |
| plugin ingress (`cursor`, `presence-*`, `replay`, ...) | c->s | 8 |
| varint-length + kind stream record (carriage; inner frame unchanged) | both | 15.1 |
| close record (`kind` `0x02`; the WebSocket close frame's payload) | both | 15.4 |
| multiplexed `0x03`/`0x04` datagram (carriage; `0x03` both, `0x04` s->c; gated by `lantean.dgram:1` + `lantean.reliable:1`; provisional) | both | 14.8 |

*Provisional entries:* `liveness` (`liveness:1`, section 3.12) and multiplexed
`0x03`/`0x04` datagrams (`lantean.dgram:1`, section 14.8) remain provisional
under their sections' wire-status lines (see Meta).

---

## Appendix F. Companion artifacts

The [conformance index](./docs/protocol-conformance.md) is the task-oriented
entry point for these artifacts and their executable proofs. Three
machine-checkable artifact families live beside this document and are validated
in CI against the reference implementation, so the spec cannot drift from the
wire:

- **[`protocol.schema.json`](./protocol.schema.json)** - a JSON Schema for every control frame and the
  data-event envelope. A third-party implementer can validate captured frames
  against it.
- **[`test-vectors/`](./test-vectors/README.md)** - recorded transcripts (including byte-exact `0x03`
  and `0x04` frames and a fragmented WebTransport reliable-stream transcript) a third-party
  implementer can replay to check a decoder.
- **`protocol.schema.json#x-webtransport`** - machine-readable CONNECT token,
  record-limit, topology, and stream-error constants for runtimes whose schema
  tooling ignores prose.

A [minimal dependency-free Core client](./examples/minimal-client.mjs) (~40
lines) implements connect, subscribe, data-event dispatch, and
resume-on-subscribe - the complete Core class (section 13) by construction. It
is exercised by the repository's
[minimal-client conformance test](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/test/minimal-client.test.js)
against the reference server.
