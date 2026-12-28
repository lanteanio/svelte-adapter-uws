# Native transport security policies

## Package managers

Generated servers import `svelte-adapter-uws/internal/native`. Keep the adapter
and its dependencies in the production installation. The adapter declares
the upstream GitHub release archive as an optional dependency. Installation
runs no adapter scripts. The adapter checks the native addon when it builds
the server, and the server checks it again at startup. Both fail with the
original loader error if the addon is missing or incompatible.

npm, Yarn 1, Yarn 4 and Bun can fetch the HTTPS archive directly.
pnpm 11 and 12 reject transitive URL dependencies by default. To keep this
policy, add the following override in the root `pnpm-workspace.yaml`. It
removes just the adapter's optional copy of the addon.

```yaml
overrides:
  "svelte-adapter-uws>uWebSockets.js": "-"
```

Add this production dependency next to the adapter, then run `pnpm install`. In
a workspace it belongs in the `package.json` of each app that is deployed, because
`pnpm deploy` copies only what the app declares. With `hoist: false`, add it to the
root `package.json` as well.

```json
{
  "dependencies": {
    "uWebSockets.js": "https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.72.0.tar.gz"
  }
}
```

Both steps matter. The direct dependency alone still leaves the blocked
URL in the adapter's dependency tree. Review the pin when updating the
adapter. Projects that already allow transitive URLs with
`blockExoticSubdeps: false` can use the adapter's default copy instead.
The adapter requires no build script approval.

A direct uWebSockets.js dependency at the installation root takes precedence
over a nested adapter default. For a hoisted workspace, set the override
at the workspace root so all applications use the same release.

Use `npm exec -- svelte-adapter-uws-preflight`, `pnpm exec svelte-adapter-uws-preflight`,
`yarn svelte-adapter-uws-preflight` or `bunx svelte-adapter-uws-preflight` to
check the installed binary on the deployment host.

## Request body budgets

The adapter bodyLimits option bounds the bytes a request body may deliver, including
chunked uploads without Content-Length. A declared length over the budget is refused
before the application sees any of the body; a chunked body is counted as it arrives
and refused the moment it passes the budget. The 413 waits for the rest of the body,
which is read and discarded, so a client that sends its whole body before it reads
the response still receives it, and the connection is kept. The server reads at most
8 MiB past the budget that way: a declared length beyond that is answered at once, and
a chunked body as soon as it runs past it, and both close the connection, so a client
still sending can see a reset before it reads the 413. If response bytes are already
on the wire, passing the budget closes the connection instead. Every matching limit is combined with BODY_SIZE_LIMIT by
taking the minimum; multipart framing counts too. A request with neither
Content-Length nor Transfer-Encoding has no body, and has all of it: a disconnect
leaves its request.signal alone. GET and HEAD bodies are never read or budgeted;
uWebSockets reads and discards them.

Rules use decoded absolute paths including the SvelteKit base, optional uppercase
methods, optional segment-boundary prefix matching, and a nonnegative safe integer byte
limit. methods is compared with the request method in upper case, the form the adapter
hands to SvelteKit, so a request line spelling post matches POST on the SSR and admin
lanes; the auth path is routed as the request line spells it and answers post with
405. methods cannot name GET or HEAD, since no rule could apply to them. A fallback
handler, or a route exporting one handler for several methods, can receive any
method, so list every method that should share the budget. Rules match the path the
client requested, before any reroute hook. The target is always read as a path,
never an authority: dot segments resolve, escapes decode, backslashes and repeated
slashes become one slash, and a trailing slash is ignored. Malformed encodings fail
closed with a zero budget.

For example, configure bodyLimits with { path: '/api/uploads', methods: ['POST'],
bytes: 3 * 1024 * 1024 } while retaining a larger global video budget. A rule with
prefix: true also matches descendants, but /api/uploads-other is not a descendant.
A zero-byte rule rejects any nonempty body it covers; GET and HEAD bodies stay
outside every rule. The native auth route retains its own 64 KiB ceiling even if a
matching application rule grants more.

These are native production HTTP rules; Vite owns its own HTTP transport, and under
vite dev only the auth endpoint's cap follows them. The request
stream queues 64 KiB, then pauses native input until the application reads again.
uWebSockets pauses reading and writing together and stops the socket timeout, so
pausing ends for a request once its response starts. If no reader owns the body,
an incoming chunk that would overfill the queue fails a later read and the
adapter discards subsequent bytes. A body that has already arrived in full and fits
remains readable. If the queue is already full when the response starts and the
body is still arriving, the adapter fails the unclaimed read immediately.
An application that already holds the reader can finish reading its body. A single pause also lasts at
most ten seconds: the socket is then read again, a peer that closed or reset the
connection shows and aborts request.signal, and the next read pauses it again while
the queue is full. A peer that vanished without either is noticed by the receive
timeout uWebSockets arms when the socket is read again. A read by
the application resumes the socket earlier, and the next pause starts a new ten
seconds. A pause takes effect once the current read pass is over, and that pass reads
on for as long as the kernel keeps a full native read buffer of data waiting, so what
a paused request holds beyond its queue depends on socket buffer sizes and the
sender. On Windows it can be the whole body, up to its limit (see
[the proxy](./deployment.md#the-proxy)). For example, with 16 simultaneous 8 MiB
uploads over direct TLS on Windows loopback, the server queued all 128 MiB before
the application read anything. When each client sent 128 KiB first and offered the
rest after that read pass, each queue held at most 128 KiB until the application
read it. Size route budgets for the allowed concurrent uploads and the application
parser's own memory.

An answer never leaves its connection open behind a request body that has not
arrived in full. Once a response has ended, uWebSockets offers no way back to the
connection, and gives it no idle timeout when a body that arrives later completes, so
the adapter settles the body before it writes the answer. A body the application
still holds, or handed on without reading, is read on under the same backpressure,
and the answer waits until the body has arrived: an application can return its
response first and finish reading, and the client receives that response once its
upload is complete. A reader that takes nothing during a whole ten-second pause has
stopped; its read fails, and the answer waits for the rest to be discarded. Under a
response already under way nothing can pause, so only a body the application holds
(for example a reader taken early, request.clone(), or a pipe stalled behind a slow
response reader) is queued in memory as it arrives, up to its route budget, while
the response streams, along with what a slower reader has yet to take, until the
end of the response waits for it; a cancelled body is discarded as it arrives. A
body nothing holds fails its read and discards incoming chunks once the 64 KiB read
queue fills, with discarded bytes still counted against the route budget. Once the
end of the response waits for the body, a read pass that leaves the reader's 64 KiB
queue full fails the read of a body the application holds, and the end of the
response waits for the rest to be discarded instead, as it does for a body nothing
holds.

The rest of a body nothing reads is read and discarded before its answer goes out,
and the connection is kept, so a client that writes its whole request before it
reads still receives the answer. Closing earlier would let the kernel reset the
connection under bytes still in flight, and that reset can reach the client before
the answer does. The rest is discarded up to 8 MiB past what had arrived when
nothing used the body any more - the application answered without reading it,
cancelled its read, or stopped reading. Under a streamed response, the allowance
starts when the unclaimed read fails. The route budget still applies and can
refuse the request with a 413. A rest declared longer closes the connection behind the
answer once the read in progress is over, and one of undeclared length as soon as it
runs past that, or, for an answer that cannot carry the close, goes with the
connection. A 204, a 304 without a length and the end of a streamed response cannot
carry the close. Every such wait has a bound of its own, since uWebSockets stops
timing a response that has met backpressure: while the socket is read, the rest has
to arrive at 16 KiB/s or more over each ten-second period. A wait that falls short
closes the connection, with the answer when it can carry the close and without it
otherwise, so a client that waits for an early response before sending the rest of
its body receives that response with Connection: close, and the application's read
fails. The receive timeout uWebSockets arms for a body still arriving runs beside
that bound: it is checked every four seconds, so a body has to deliver 160 KiB
within every eight seconds to be sure of outlasting it.

A refusal decided before any body reader exists - an invalid target, a forbidden
method, an adapter mount reached through another spelling, a repeated header, a bad
Host, a canonical-host redirect or refusal, the auth endpoint's origin, rate-limit
and method refusals, the admin lane's refusals - is written the same way once a body
still coming has arrived, up to 8 MiB of it; a body declared longer gets the refusal
at once, which closes the connection, and so does a chunked body once it runs past
8 MiB. Only the receive timeout bounds such a wait, and the refusal goes with the
connection when it fires. A refusal that closes because its body ran past a drain
limit is written when the read in progress is over, with the response pending until
then, so uWebSockets closes the connection rather than serve a request pipelined
behind that body. A request without a body is answered at once and keeps its
connection. A refused WebSocket handshake closes it.

A framing with two readings - a Transfer-Encoding naming anything but chunked, both
framing headers at once, or a Content-Length or Transfer-Encoding sent twice or sent
empty - is refused with a 400 that closes the connection, since nothing can tell
where that body ends, by every lane that reads the whole header set: the SSR,
authentication and admin lanes, the canonical-host check and an accepted WebSocket
handshake. Every refusal decided before the header set is read walks the header
lines for it first and answers the same way: among them the WebSocket handshake's
refusals, and the 400, 426 and 503 a GET to the WebSocket path is refused with, for a
handshake whose key is not 24 characters long or, under an admission ceiling, for a
navigation. Every route refuses a Transfer-Encoding that is not chunked.

With the default uWebSockets.js 20.72 parser, the native layer itself rejects
additional shapes with its own HTML `400 Bad Request` page (`Connection: close`, no
body drain) at two points:

- **Before any adapter code runs**: an empty `Host` or a `Host` containing a space,
  control byte, `,`, `@`, `/`, `?`, or `#` (on every route, including built assets,
  prerendered pages, probes, the holding page, and deployments using `ORIGIN` or
  `HOST_HEADER`); `Transfer-Encoding` alongside `Content-Length` (including an empty
  `Transfer-Encoding`); any request line other than `HTTP/1.1` (returning `400`
  instead of `505`); header blocks exceeding
  [16 KiB by default](./environment.md#request-head-size) or more than 100 headers
  (returning `400` instead of `431`); a header line with an empty name (served by
  uWebSockets.js 20.69); and raw target bytes outside
  visible ASCII (`0x21`-`0x7E`). Because no adapter handler runs, these refusals are
  not counted in metrics, traces, or `WS_DEBUG` logs.
- **After the route handler returns**:
  - A **non-empty, non-chunked `Transfer-Encoding`** is intercepted by the
    adapter's framing guard before any route handler runs (including built
    assets, prerendered pages, probes, and the waiting room); uWebSockets.js
    20.72 then rejects the request after the deferred refusal returns, sends
    the native `400` page, closes the connection, never flushes a `200`, and
    counts `http_requests_total{outcome="aborted"}` on every lane.
  - An **empty `Transfer-Encoding`**, an **empty `Content-Length`**, or
    **two `Content-Length` headers with different values** bypass the single-lookup
    route guard on non-reading serving lanes (built assets, prerendered pages,
    liveness and readiness probes, and the waiting room's holding page and
    admission poll) and are rejected by the native parser after the handler
    returns. Responses that fit inside the 16 KiB cork buffer are discarded in
    favor of the native `400` page and closed connection. On a non-reading
    serving lane whose response exceeds 16 KiB (such as a larger uncompressed
    static file), the handler flushes the `200` bytes before the parser appends
    the native `400` page and closes the socket; a pipelined follower request
    never runs, and only the sender's own connection is affected. These
    post-handler parser refusals count as `outcome="aborted"` on header-reading
    refusing lanes and `outcome="ok"` on non-reading serving lanes
    (`http_requests_total`).

An **identical** repeated `Content-Length` is still accepted by the native parser
and served on non-reading lanes (built assets, prerendered pages, probes, and the
holding page), while reading lanes and `CANONICAL_HOST_ALIASES` refuse it. A
deployment behind a proxy that can forward conflicting, repeated, or empty
`Content-Length` or `Transfer-Encoding` headers should have that proxy normalize or
reject them at the edge.

## Pre-frame message-policy attestation

The `open` context carries a read-only `message` field containing the exact
function reference mounted as the final handler's `message` export, or
`undefined` when there is none. The adapter captures it before `open` runs and
before any client frame on the production, test-server and Vite surfaces.
A composition layer can map that identity to a fixed policy in its own registry
without relying on `this` or waiting for a message invocation. Identity is the
whole proof: an unregistered open/delivery wrapper must not inherit its
delegate's policy and must fail closed for binary commands. The same reference
handles subsequent ordinary and decoded cursor messages on that connection,
even if the handler object or a live export changes after `open`. Capture runs
inside setup containment, so a throwing getter refuses only that connection.

## Authorization before application delivery

Install platform.authorizeDelivery(authorize, options) once, during initialization,
in every worker; a second installation throws. The callback receives the recipient
socket and { topic, event, data, binary, kind }, and only a literal true admits the
message. Consult current authoritative session and membership state; checking only
the identity captured on connection cannot detect later revocation. Deliveries
made before installation were not checked. A text frame one adapter call sends to
several sockets is parsed once and the same frozen object is shown to every
recipient's check; a binary frame's descriptor is built for each recipient.

The policy sees every adapter-built frame that carries application data, per
recipient: sends, publishes, batches (once per event), replay, resume flushes,
relayed frames, requests and binary wire frames. Branch on kind first. kind is
message for ordinary frames. It is replay for a replay-channel frame, shown under
the topic it replays: the replay plugin's own msg and end frames on __replay:chat
(end may carry truncated: true) arrive as topic chat. It is request for a
server request. A platform.requestTopic delivery carries the addressed topic
through the policy, including when it waits to be delivered. A direct
platform.request delivery has a null topic. A binary frame carries its
application topic, a null event and no data. An envelope with no event name also
reports a null event. Plugin channels keep their own
topic names, for example __group:name. The adapter's own payload-free markers, the
relay gap marker and the resume truncation marker, ride the control lane with
protocol control frames and are never shown to the policy. The object is frozen;
its data is not, and must be treated as read-only.

A synchronous true delivers at once. A promise, or any thenable, holds that frame,
and every later frame for the socket, control frames and markers included, queues
behind it, so nothing overtakes a pending decision. A frame sent from inside a
policy call for the same socket follows the frame being decided. An application
frame that meets unflushed transport bytes waits too and is decided when the
socket drains; a control frame waits only behind held frames. sendCoalesced keeps
only the newest value per key while frames are held or a policy call is running.
bufferedAmount adds the payload bytes held, and so does the production runtime's
pressure sample (maxBufferedBytes); createTestServer and the Vite plugin report
no pressure sample.

With a policy installed, a publish no longer rides the native topic fan-out: it
visits the topic's local subscribers, asks the policy for each one and sends to
each one separately. In production the walk starts from the topic's indexed
subscribers, so it costs O(subscribers) per publish; createTestServer and the
Vite plugin visit every local connection. There is at most one shared parse per adapter call and a policy call per recipient. It still
answers as the native publish does: true when the topic had a subscriber, whatever
each send returned. A policy that answers from state the worker already holds
keeps the per-recipient cost to one function call.

maxPendingBytes bounds what a socket may hold, counted with the transport's own
unflushed bytes, and defaults to websocket.maxBackpressure. The bound charges a
held application text frame twice its encoded size, because it keeps its parse,
and a held control or binary frame once; every held frame adds a fixed 128-byte
entry. bufferedAmount reports the payload bytes held, not this charge. A frame
offered once what is held plus the unflushed transport bytes exceed the bound is
dropped with send status 2 and, in the production runtime, counted in the pressure
sample's droppedFrames as a transport drop is; createTestServer and the Vite
plugin report no pressure sample. closeOnBackpressureLimit closes the connection
instead, once the adapter call in progress finished, as the transport closes after
its own drop. A frame is never refused for its own size: one offered to an empty
transport with nothing held is admitted. timeoutMs (default 5000, at most
2147483647) bounds each pending decision.

A refusal ends the connection with 1013 and emits delivery-authorization.denied.
1013 is a retry-class close: the bundled client reconnects after its base
reconnect delay (about 3 s; every successful connection resets its backoff), and
the authenticate, upgrade and subscribe hooks decide what the new connection may
receive, so revoking one room does not strand the user; a fully revoked user is
stopped there, for example with 4401 from authenticate. Every refusal is reported
once. If the connection was already closed when the decision landed - by the
policy itself (ws.end(4401) and return false, synchronously or not), by the
application or by the client - the report carries a null closeCode, nothing more
is sent, and a decision still pending at that moment arms no timeout. A throw, a
non-boolean answer, a decision slower than timeoutMs or a frame that cannot be
described ends the connection with 1011 and emits delivery-authorization.failed.
The reason attribute tells refusal and failure apart; a frame that could not be
described is reported by error class only, never its text. Both discard every
frame still held, so a stateful binary stream never continues past a refused
frame. A platform.request whose frame was held and then refused rejects as never
sent. Unsubscribe a connection when its access changes, and keep the subscribe
hook consistent with the policy: one that admits what the policy refuses lets each
reconnect subscribe again and be refused, once per reconnect interval.

Every send, publish, control frame or end a policy issues through the adapter
while a policy call is running, for any socket, runs after the platform call
being decided, in the order
the policy issued them, and none runs while a policy call is still running. A
platform method that hands several frames to the policy decides them all first:
publish, publishWire (both cohorts of a shared codec), publishWireBatch,
publishBatched on either path, batch, sendTo, sendWireBatch, sendCoalesced,
publishGame and requestTopic, and so do relayed publishes and resume flushes, with
the same rule in createTestServer and the Vite plugin. A refusal decided inside
such a call closes its connection once the call finished, so what the close hook
publishes follows the frame being decided. Drain advisories, gap markers and
shutdown send only control frames and ends, which the policy never decides.
Plugin helpers that send through the platform make one platform call per frame:
replay.replay(), for example, sends each missed row and its end separately, so an
operation a policy issues while deciding one row can precede the next. Operations
a policy issues after an await are not deferred.

A publish or wire send issued synchronously by the policy validates seq options,
captures scalar options and entry references, and serializes its JSON data
payload at the call, throwing synchronously there; the queued delivery reuses
those call-time JSON bytes rather than serializing again. Codec encoding, codec
state, sequence allocation and relay still run after the enclosing platform call
returns, so only a wire codec and its live input object have to stay unchanged
until then. Exceptions: publishWireBatch captures each entry's data JSON at the
call while an invalid topic or event name throws on drain, and sendWire /
sendWireBatch to a connection holding an active binary capability (with a
stateful codec for sendWireBatch) capture no JSON up front, so if the codec
declines on drain an unserializable value fails then. A queued wire send returns
0. A publish reports current subscribers (or relay), not eventual admission. A
failure of the queued part (codec encode throw or deferred drain failure) fails
the policy recipient with 1011. A nested publishGame returns
{ seq: null, delivered: 0 }, meaning queued with no assigned sequence or delivered
frames yet; that result does not change later. Issue it outside the policy when
the assigned sequence is needed.

After a connection's close event, adapter sends to it fail exactly as sends to the
closed socket do (the native socket and the Vite plugin's socket throw),
publishes skip it, and nothing is held for it.

Adapter-initiated closes (drain advisories, shutdown, resync and incomplete
resume) wait for held frames, bounded by timeoutMs; shutdown waits within its own
budget, then the worker, or a createTestServer close, closes what still waits. A
direct ws.end() is not seen by the adapter: it delivers what was already handed to
the transport, which with a synchronous policy and no backlog includes a send made
just before it, and discards frames still waiting for a decision. Raw ws.send and
ws.publish calls are outside the policy, and bytes already accepted by native or
kernel buffers cannot be recalled. Without this option every send and publish is
the native call.

## PROXY protocol v2 and the transport address

The published uWebSockets.js v20.72.0 binaries include `UWS_WITH_PROXY` and
`UWS_REMOTE_ADDRESS_USERSPACE`. uWS can parse a PROXY protocol v2 preamble, and
the adapter uses the direct socket peer as the transport address by default.
Set `PROXY_PROTOCOL=1` to use the address supplied by the proxy. With
`TRUSTED_PROXIES` configured, the direct peer must match that allowlist before
the adapter uses its claim. To also accept `ADDRESS_HEADER`, the source named
in the preamble must be a listed HTTP proxy. Otherwise the adapter uses that
source as the client address. Without a preamble the direct peer stays in use.
The same rule gates `HOST_HEADER`, `PROTOCOL_HEADER` and `PORT_HEADER`: with
`TRUSTED_PROXIES` configured, the adapter reads them only when the direct peer
and any PROXY-protocol source are listed, and otherwise builds the request
origin from `Host` and the listener's own TLS state.
The installed package records its build source in `source_commit`.
[Upstream build flags](https://github.com/uNetworking/uWebSockets.js/blob/42aee84b3677747ec7417c406c593898e81f2100/build.c#L134-L157).

## One spelling per client address

SSR `event.getClientAddress()`, the `authenticate` event (`remoteAddress` and
`getClientAddress()`), the `upgrade` context's `remoteAddress` and
`ws.getUserData().remoteAddress` report the same string for one client, with or
without `ADDRESS_HEADER`, so an app can compare or store it across HTTP and
WebSocket. An IPv4 client is a dotted quad (`203.0.113.7`) even on a dual-stack
`HOST=::` listener, where the socket sees it as an IPv4-mapped IPv6 address and
uWS prints `0000:0000:0000:0000:0000:ffff:cb00:7107`. IPv6 is RFC 5952
compressed lowercase (`2001:db8::1`, `::1`), and a forwarded address loses its
brackets and port. A forwarded value that is not an IP address, such as
`unknown`, is passed on as written. The upgrade and authentication rate limits
key on the same address. `createTestServer` and `vite dev` report the same
spelling; under `vite dev` that includes SvelteKit's own `getClientAddress()`,
which reads the request socket. `ws.getRemoteAddressAsText()` is the
uWebSockets.js call itself and still returns the socket's own text.

## Native TLS cipher policy

SSL_CIPHER_POLICY=aead is the default. TLS 1.2 accepts only ECDHE with AES-GCM or
ChaCha20-Poly1305, using RSA or ECDSA certificates and forward-secret key exchange.
TLS 1.3 retains native AES-GCM and ChaCha20-Poly1305 suites; TLS 1.0/1.1 are rejected.
The same policy applies to each listener, a cluster acceptor's included, and to
renewed SNI certificates. An acceptor hands each connection to a worker before its
handshake, so connections negotiate under the worker's context. A non-SNI or
unmatched-SNI client retains the boot certificate until restart because the native
default certificate context is static.

This deliberately rejects CBC and static-RSA TLS 1.2 clients accepted by older
native defaults. Update those clients, or explicitly select
SSL_CIPHER_POLICY=compatibility while migrating. Compatibility restores the native
cipher defaults and does not guarantee AEAD-only negotiation. An empty or unknown
value stops startup, even without TLS configured; a cluster primary refuses it with
ADAPTER-ERR-TLS-CIPHER-POLICY before its primary init hook runs, and again after the
hook, which is handed the environment its workers inherit. A terminating proxy owns
its external TLS policy independently.

The published uWebSockets.js v20.72.0 binary links BoringSSL. Its TLS 1.2
server rejects client-initiated renegotiation. When several offered suites
meet the cipher policy and match the certificate, the client's order decides.
Both `aead` and `compatibility` use these rules. The JavaScript binding exposes
the TLS 1.2 cipher list through `ssl_ciphers` and provides no option for
renegotiation or server cipher preference.
[Pinned addon build](https://github.com/uNetworking/uWebSockets.js/blob/42aee84b3677747ec7417c406c593898e81f2100/build.c#L130-L162),
[uSockets context](https://github.com/uNetworking/uSockets/blob/86097c490263ab662d62e8e7b541390bdec7d149/src/crypto/openssl.c#L436-L531),
[BoringSSL server renegotiation policy](https://github.com/google/boringssl/blob/617634bc015344093f5ea0b0a5b653c924cfa20d/include/openssl/ssl.h#L4929-L4931),
and [TLS 1.2 cipher selection](https://github.com/google/boringssl/blob/617634bc015344093f5ea0b0a5b653c924cfa20d/ssl/handshake_server.cc#L173-L198).
