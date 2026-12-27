# WebSocket handler (`hooks.ws`)

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## No handler needed (simplest)

With `websocket: true`, a built-in handler accepts all connections and handles subscribe/unsubscribe messages from the client store. No file needed.

> **Note:** `websocket: true` only sets up the server side. To actually receive messages in the browser, you need to import the client store (`on`, `crud`, etc.) in your Svelte components. Without the client store, the WebSocket endpoint exists but nothing connects to it.

## Auto-discovered handler

Create `src/hooks.ws.js` (or `.ts`, `.mjs`) and it will be automatically discovered - no config needed. Top-level `__proto__` and native WebSocket method names are dropped from upgrade user data. See [upgrade refusal accounting](./adapter-options.md#upgrade-refusal-accounting) for HTTP 401 and client retries. The `data` a `message` hook receives and the close hook's `message` belong to the hook, so an async hook may read them after an `await`.

**src/hooks.ws.js**

```js
// Called during the HTTP -> WebSocket upgrade handshake.
// Return an object to accept (becomes ws.getUserData()), {} for a visitor
// without user data.
// Return false to reject with 401, or a Response to reject with that answer.
// null, undefined, 0 and '' reject with 401 too: a lookup that found nobody
// must not open the connection.
// Omit this export to accept all connections.
export async function upgrade({ headers, cookies, url, remoteAddress }) {
  const sessionId = cookies.session_id;
  if (!sessionId) return false;

  const user = await validateSession(sessionId);
  if (!user) return false;

  // Whatever you return here is available as ws.getUserData()
  return { userId: user.id, name: user.name };
}

// Called when a connection is established
export function open(ws, { platform }) {
  const { userId } = ws.getUserData();
  console.log(`User ${userId} connected`);

  // Subscribe this connection to a user-specific topic
  ws.subscribe(`user:${userId}`);
}

// Called when a message is received.
// Note: subscribe/unsubscribe messages from the client store are
// handled automatically BEFORE this function is called.
//
// `msg` is the JSON-parsed envelope when the adapter parsed the frame
// for control-message routing but no control type matched (i.e. it
// looks like `{"type":"<custom>",...}` from a plugin). The adapter
// already did `TextDecoder + JSON.parse` once during routing, so this
// avoids a second parse on the dispatch path. `msg` is `undefined`
// for binary frames, prefix-miss frames, parse failures, and frames
// that parse to anything but a plain object (an array included).
export function message(ws, { data, isBinary, msg }) {
  if (msg) {
    // Already-parsed JSON object envelope - dispatch by msg.type
    console.log("Got envelope:", msg);
    return;
  }
  // Binary or non-envelope text frame - decode manually
  console.log("Got raw frame, byteLength:", data.byteLength);
}

// Called for every topic a client asks for (optional)
// Return false to deny the subscription. Returning nothing admits.
export function subscribe(ws, topic, { platform }) {
  const { role } = ws.getUserData();
  if (topic === "news") return true;
  if (topic === "admin") return role === "admin";
  return false; // every topic this hook does not know
}

// Called when a client unsubscribes from a topic (optional). Clean up per-topic
// state here. It also runs for a topic your subscribe hook admitted when the
// connection has no subscription left and the adapter answers RATE_LIMITED, and
// a second time when the topic was unsubscribed before an async subscribe hook
// had finished, whatever that hook answered. It is fire-and-forget, a returned promise is not awaited. A throw
// or a rejection is reported as ADAPTER-ERR-UNSUBSCRIBE-HOOK and the connection survives.
export function unsubscribe(ws, topic, { platform }) {
  console.log(`Unsubscribed from ${topic}`);
}

// Called when the connection closes. The context carries per-connection
// stats (id / duration / messagesIn / messagesOut / bytesIn / bytesOut)
// alongside `code` / `message` / `leave` / `subscriptions`. Counters are only
// populated when this hook is exported - the adapter skips the
// per-connection bookkeeping otherwise to keep the hot path zero-cost.
export function close(
  ws,
  {
    code,
    id,
    duration,
    messagesIn,
    messagesOut,
    bytesIn,
    bytesOut,
    subscriptions,
  },
) {
  const { userId } = ws.getUserData();
  console.log(
    `User ${userId} (session ${id}) disconnected after ${duration}ms ` +
      `(${messagesIn} in / ${messagesOut} out, ${bytesIn} / ${bytesOut} bytes, ` +
      `topics: ${[...subscriptions].join(", ")})`,
  );
}

// Called when backpressure has drained (optional, for flow control)
export function drain(ws, { platform }) {
  // You can resume sending large messages here
}

// Called when a reconnecting client asks for what it missed, with the
// per-topic seq numbers it last saw, for topics it may read (see Session
// resume). Use this to fill the disconnect gap, typically by replaying
// buffered events. Optional - without this hook, reconnects
// still work; the client just falls through to live mode.
export function resume(ws, { sessionId, lastSeenSeqs, platform }) {
  for (const [topic, sinceSeq] of Object.entries(lastSeenSeqs)) {
    replay.replay(ws, topic, sinceSeq, platform);
  }
}
```

### Counting who reads a topic

For the number alone, [`platform.subscribers(topic)`](platform.md) already counts the connections of this worker. The rest of this section is for something of your own that you keep for each reader.

A page can leave a topic while your async `subscribe` hook is still deciding. `unsubscribe` then runs at once, so that nobody stays in a room they left, and once more when the hook has finished. A plain number that goes up in one hook and down in the other ends up too low. Keep the connections instead:

```js
const readers = new Map(); // topic -> Set of connections
const closed = new WeakSet();

export async function subscribe(ws, topic, { authorizationOnly }) {
  if (!(await mayRead(ws.getUserData(), topic)) || closed.has(ws)) return false;
  if (authorizationOnly) return; // asks for a list, does not subscribe
  if (!readers.has(topic)) readers.set(topic, new Set());
  readers.get(topic).add(ws);
}

export function unsubscribe(ws, topic) {
  const connections = readers.get(topic);
  connections?.delete(ws);
  if (connections?.size === 0) readers.delete(topic);
}

export function close(ws) {
  closed.add(ws);
  for (const topic of [...readers.keys()]) unsubscribe(ws, topic);
}
```

`readers.get(topic)?.size ?? 0` is the number of readers in this worker. A `platform.checkSubscribe()` of your own server code looks like a reader to this hook.

## Session resume

On every WS open, the server stamps a session id and announces it to the client (`{"type":"welcome","wireRevision":1,"sessionId":"..."}`).

If the socket refuses the welcome frame, the adapter releases the connection permit and closes with code 1011 before either the application `open` or `close` hook runs. A welcome queued by the transport under backpressure counts as accepted. The client stores the id in `sessionStorage` (keyed per ws path) and tracks the highest `seq` it has seen for each topic. A replayed message counts once the server has answered the recovery it belongs to.

Server-side integrations can read that adapter-owned transport id without
loading test helpers or reaching into `ws.getUserData()` symbols:

```js
import { connectionSessionId } from "svelte-adapter-uws/connection";

const id = connectionSessionId(ws); // string | undefined
```

`upgradeStartedAt(ws)` from the same subpath says when the upgrade request of
the connection arrived, before the `upgrade` hook ran, on the scale of
`performance.now()`. [Identity revocation](./plugins.md#identity-revocation)
uses it to tell a new sign-in from an upgrade that was already in flight.

The session id is client-visible resume
metadata, changes with the transport session, and must not be treated as an
application authentication identity. The subpath loads one import-free module beyond itself, the close contract it also exports: the leave and revocation codes and `mayHoldAfterClose(ctx)` ([held state](./plugins.md#leave-revocation-and-held-state)).

The bundled client reconnects by subscribing with `recover` and the last
sequence number for each topic. A topic must pass that subscription's
authorization and have a non-negative integer offset. The server calls
`resume` before switching that topic to live updates.

Your hook receives `(ws, { sessionId, lastSeenSeqs, lastSeenEpochs, platform })`.
Replay missed events using the offsets in `lastSeenSeqs`. A matching
integer epoch may also appear in `lastSeenEpochs`. Missing epochs leave
their offsets intact.

`replay.replay()` sends these events on `__replay:{topic}`. A plain `on(topic)`
store and the stores built on it do not apply them. Read them from
`on('__replay:' + topic)`, or use [`onReplay()`](./plugins.md#reconnects), which
asks for its own gap.

Everything up to the highest replayed number counts as received. A hook that
sends the messages itself has to look at what `platform.send()` answers: on `2`
the message was dropped, so stop there and send
`platform.send(ws, "__replay:" + topic, "truncated", null)`.

### Whole-session recovery

Older or third-party clients can send one
`{ type: 'resume', sessionId, lastSeenSeqs, lastSeenEpochs? }` frame.
This frame does not subscribe. The server replies with `{ type: 'resumed' }`
after the hook returns. It keeps only non-negative safe integer offsets.
If none remain, the server skips the hook and still replies.

| Topic the client names | When the hook receives it |
| --- | --- |
| Already held | Immediately. Live frames may interleave with replay, so order by `seq`. |
| Unheld, with no authorization in force | Immediately if valid, except for plugin channels. |
| Unheld, with a truthy `subscribe` or `subscribeBatch` export (including plugins or non-functions), `authorizeWireSubscribe` enabled, or a connection admitted by an `upgrade` hook while `authorizeWireSubscribe` is unset | On the next qualifying subscription. |
| Unheld plugin channel such as `__group:*` | On the next qualifying subscription. |
| Unheld, malformed or otherwise reserved by `__` without `allowSystemTopicSubscribe` | Omitted from both maps. The server sends a `denied` event with a reason on `__replay:{topic}` so the client can request a fresh snapshot. |

A deferred topic waits for a subscribe frame naming it. A frame with a
`ref` and no `recover` uses the stored offset after authorization.
The whole-session request itself never runs the subscribe hook.

A subscribe attempt consumes the offset even if it omits `ref` or supplies
its own `recover`. `RATE_LIMITED` and `BATCH_OVERFLOW` leave it available
for retry unless another entry in the same `subscribe-batch` already
recovered the topic and joined it.

Use `sessionId` only for correlation. Whole-session requests supply the
previous welcome ID without verification. A `recover` subscription uses
the current connection's own ID.

Without a `resume` hook the protocol is still safe: the server acks the resume frame, the client falls through to live mode, and your app behaves the same as a cold connect.

The session id is per-process and per-connection. It does not persist across server restarts; a client presenting a session id the server has never seen receives the same `resumed` ack and falls through.

### Detecting a reset seq space (per-topic epoch)

The in-memory seq counters live in process memory and restart at 1 on every server boot. A client that reconnects to a freshly restarted process and presents an old `lastSeenSeqs[topic]` would, if gap-filled naively, be served a brand-new seq space as if it were a continuation - silently skipping or duplicating state.

To detect this, each `subscribed` ack carries an `epoch`: the current generation of that topic's seq space. The client tracks it per topic and presents it back as `lastSeenEpochs` (parallel to `lastSeenSeqs`) on resume.

Compare the presented epoch with `platform.topicEpoch(topic)`. When you
move a topic to a different allocator, partition or store, call
`platform.bumpTopicEpoch(topic)` on every affected worker. The new
generation forces clients with previous offsets to fetch a fresh snapshot.
Confirmed relay losses use the same mechanism. The in-memory replay
plugin does so on clear. See
[sequence generations](./plugins.md#sequence-generations).

Each worker retains 4096 exact epochs. For evicted entries a 65536-bucket
counter table derives an epoch distinct from the original process epoch.
A further bump makes about 1/65536 of other topics request fresh state
on their next resume, about 1.5% after 1000 bumps or 14% after 10000.

```js
export function resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
  for (const [topic, sinceSeq] of Object.entries(lastSeenSeqs)) {
    const presented = lastSeenEpochs?.[topic];
    if (presented !== undefined && presented !== platform.topicEpoch(topic)) {
      // The seq space reset since the client last saw it. Re-read this topic
      // from the source of truth instead of replaying a reset space against a
      // stale offset (e.g. signal a cold-rehydrate on '__replay:' + topic).
      continue;
    }
    replay.replay(ws, topic, sinceSeq, platform); // match: gap-fill as usual
  }
}
```

A custom client may omit the epoch, and the server then treats its offset as a match. The bundled client records an offset only from a live message that carries the epoch of its topic, or from a replayed one, which belongs to the epoch the client asked with. In a single worker every topic shares the one per-process generation, so a restart cold-rehydrates every tracked topic at once - correct, since the whole in-memory seq map reset together.

## Subscribe acknowledgements

When the client subscribes, it includes a numeric `ref` so the server can ack with the result:

- `{"type":"subscribed", topic, ref, epoch}` - subscription accepted. `epoch` is the current generation of the topic's seq space (see [Detecting a reset seq space](#detecting-a-reset-seq-space-per-topic-epoch)); old clients ignore it.
- `{"type":"subscribe-denied", topic, ref, reason}` - subscription rejected. `reason` is one of the canonical codes `'UNAUTHENTICATED'`, `'FORBIDDEN'`, `'INVALID_TOPIC'`, `'RATE_LIMITED'`, `'INTERNAL_ERROR'`, or any custom string the server's `subscribe` hook returned.

The denial is surfaced on the client through the `denials` store. Show it as a banner, route to a login page, anything you like:

```svelte
<script>
  import { denials } from 'svelte-adapter-uws/client';
</script>

{#if $denials}
  <p class="error">Cannot subscribe to {$denials.topic}: {$denials.reason}</p>
{/if}
```

A page can release a topic before the server has answered its subscribe, for example
when somebody leaves a room and comes back at once. The denial of a released subscribe
does not appear in `denials`, because the page no longer asks for it.

The server's `subscribe` hook controls denial reasons:

```js run
export function subscribe(ws, topic, { platform }) {
  const { userId, role } = ws.getUserData();
  if (!userId) return "UNAUTHENTICATED"; // -> subscribe-denied
  if (topic === `user:${userId}`) return true; // -> subscribed
  if (topic === "admin" && role === "admin") return true;
  return "FORBIDDEN"; // every topic this hook does not know
}
```

No return value, `undefined`, `null` and `true` all admit. The hook decides
about every topic a client asks for, so end it with a refusal.

Any other answer, such as `403`, `{ allowed: false }`, a `Response` or an
`Error`, is refused with `INTERNAL_ERROR`. The server
[reports its type](./errors.md#adapter-err-subscribe-hook), at most once a
minute for each hook.

Decide in the hook itself. `platform.subscribe` and `platform.checkSubscribe` ask
the hook, so calling one for the topic the hook is deciding, or for the parent of a
topic that has none, runs the hook again, thousands of times for one request, also
when the hook does not wait for the answer. Once 4096 of these calls wait on one
connection, or 16384 started without a pause, its further ones answer `RATE_LIMITED`
until none waits, and the server [says so
once](./errors.md#adapter-err-subscribe-hook-loop). Await every such call: one that
a function of its own makes without being awaited can still hold the worker for
good, because each check has ended before the next one starts. Calling them for
another topic is fine unless the rule for that topic asks back.

The client automatically retries only `RATE_LIMITED` by default (see
[Capacity model](./adapter-options.md#capacity-model)). If a temporary database or session-store
failure can make `subscribe` or `subscribeBatch` throw, opt into retries
before creating any stores with `connect({ retryDenied: ['INTERNAL_ERROR'] })`.
Omitting `retryDenied` or passing `[]` keeps the default. Any other list
throws a `TypeError`.

Each retry sent to the server runs authorization again. A topic can retry
`INTERNAL_ERROR` on its first three retry attempts and `RATE_LIMITED` on
its first six. The two reasons share a counter. The first retry group waits
250 to 500 ms, then the delay range doubles at each step. Topics at the same
step retry together, including their recovery offsets after reconnect.
If the lease queue is full, a dropped retry consumes one attempt. The
client schedules the next step if the topic has attempts left. Every one
of these denials still reaches `denials`, even if a later attempt succeeds.

`FORBIDDEN`, `UNAUTHENTICATED`, `INVALID_TOPIC` and custom reasons are final.
Reserve `INTERNAL_ERROR` for failures you want to retry if you enable this
option. Releasing the last listener, closing the socket or receiving a final
decision cancels pending retries. A new connection starts fresh.

Old clients that send `subscribe` without a `ref` get no ack frame (silent allow / silent deny, as before), with one exception: a subscribe that carries `recover` while the server has a resume hook is asking for history, the one reply a client must correlate, so sending it without a `ref` is refused with `{"type":"error","code":"RECOVER_REQUIRES_REF","topic":...}` instead of dying silently on some later gate (`topic` is `null` when a `subscribe-batch` frame is refused whole).

The bundled client stamps a `ref` on every path, so only hand-rolled clients ever see it - and a hand-rolled client replaying an offset with no way to hear the answer is a bug worth failing loudly. Old servers that ignore `ref` don't break new clients - they just don't emit acks; the client sees no entry in `denials` and treats the subscription as active.

`subscribe-batch` sends one initial acknowledgment per topic, all sharing the same `ref`. A [change of the authorization policy](#wire-subscribe-authorization) can later withdraw a subscription.

For batch subscribes (typically the resubscribe-on-reconnect path) you can opt into a single-call `subscribeBatch` hook instead of paying N `subscribe` calls. The framework calls it once with all pre-validated topics and applies the returned per-topic decisions:

```js
export async function subscribeBatch(ws, topics, { platform }) {
  const { userId } = ws.getUserData();
  // One DB query for all topics instead of N
  const allowed = await db.allowedTopics(userId, topics);
  const allowedSet = new Set(allowed);
  const denials = {};
  for (const topic of topics) {
    if (!allowedSet.has(topic)) denials[topic] = "FORBIDDEN";
  }
  return denials; // omit a topic -> allow; false -> FORBIDDEN; string -> that reason
}
```

The framework awaits `subscribeBatch` before applying its decisions. If the
hook throws or its promise rejects, every topic passed to it is denied with
`INTERNAL_ERROR`. The same happens when it returns anything but a plain object,
`null` or `undefined`: `false`, a string, an array or a `Map` allows nothing.
The values in the object follow the same rule as the answers of `subscribe`,
one topic at a time. If you export only `subscribe`, the framework calls it once
per topic.

## Message protocol

The adapter uses a JSON envelope format for all pub/sub messages: `{ topic, event, data, seq? }`. Control messages from a client (`subscribe`, `unsubscribe`, `subscribe-batch`, and the whole-session `resume` older clients send) use `{ type, topic, ref? }`, `{ type, topics, ref? }`, or `{ type, sessionId, lastSeenSeqs }`.

The server emits `{"type":"welcome","wireRevision":1,"sessionId":"..."}` on open, `{"type":"resumed"}` after a resume frame, and `{"type":"subscribed",...}` / `{"type":"subscribe-denied",...}` per topic when the client supplied a `ref`.

To avoid JSON-parsing every incoming message, the handler uses an 8-byte prefix check: compact control messages start with `{"type":`, while user envelopes (`{"topic":`) and other application JSON frames do not match and skip `JSON.parse` entirely. Control-shaped frames (`{"type":`) at or above 8 KiB are rejected with `CONTROL_FRAME_TOO_LARGE` without parsing, while non-control application text frames pass through up to `maxPayloadLength`.

For the complete frame-by-frame wire contract - every control frame, the capability table, the binary `0x03` and `0x04` payload layouts, and the resume model - see [PROTOCOL.md](../PROTOCOL.md). It is the spec a non-JavaScript client implements against; this section is the at-a-glance summary.

## Topic validation

Topics submitted by clients are validated before being accepted:

- Must be between 1 and 256 UTF-16 code units (an astral symbol such as an emoji costs two, matching the `maxTopicLength` caps in the cursor and throttle plugins)
- Default accept set is printable ASCII (0x20-0x7E) excluding `"` and `\`. Control bytes, line separators (U+2028/U+2029), bidirectional overrides (U+202E), the byte-order mark, and other non-ASCII runes are rejected at the wire boundary so log dashboards and admin UIs see a clean, greppable topic name.

  Apps that legitimately accept non-ASCII topic names from clients can opt in via `websocket.allowNonAsciiTopics: true` (always-illegal `"` and `\` remain rejected, and so do unpaired surrogates, which have no UTF-8 encoding and would reach the client as a different name than the one that was subscribed to).

  The opt-in widens the letters and nothing else: with it on, a topic may again contain a bidirectional control or the byte-order mark, so a console that renders topic names back to a human sees whatever the client sent.
- `subscribe-batch` accepts at most 256 topics per message (the client only sends what it was subscribed to before a reconnect)

### Reserved topics

The framework reserves `__` for channels such as `__presence:*`,
`__replay:*`, `__signal:*`, `__group:*` and `__rpc`.

- Client subscriptions to these topics receive `INVALID_TOPIC` by default.
- A registered plugin namespace can route a request to its own hook.
  The hook must establish tracked membership before returning.
  For example, `group.hooks` can join a group. Importing the group
  plugin alone grants no access.
- Server calls such as `platform.subscribe(ws, '__signal:userId')`
  (used by `enableSignals`) and `platform.checkSubscribe(ws, topic)`
  accept system topics and consult your application hook.

Validate client-selected names before passing them to a server API.
`websocket.allowSystemTopicSubscribe: true` disables the general
restriction for applications that deliberately use public `__` topics.

## Wire-subscribe authorization

When your WebSocket handler exports `upgrade` and no application `subscribe` or `subscribeBatch` hook, clients can only subscribe to topics the server has granted to that connection. Use `platform.subscribe(ws, topic)` to grant a topic. For an ungranted topic, a client request with a `ref` receives `subscribe-denied` with reason `FORBIDDEN`. This applies to individual requests and each topic in a batch. The default follows each connection that passed the upgrade hook. Replacing the hook affects future connections.

Without `upgrade` or an application subscription hook, clients can subscribe to any valid non-system topic by default. The server [says so once at startup](./errors.md#adapter-err-subscribe-open) if no policy has been set by the end of `init`. The notice checks `subscribeBatch` first because it handles single requests too. If a plugin supplies that hook only for bookkeeping, an exported `subscribe` cannot decide access. Check access in the active hook.

- Set `websocket.authorizeWireSubscribe: false` to allow public topics even behind `upgrade`. This silences the notice. Application hooks still run.
- Set `websocket.authorizeWireSubscribe: true` or call `platform.authorizeWireSubscribe()` to require grants even without `upgrade`. If you export an application [subscription hook](./authentication.md#authentication), that hook decides which topics a client can join. It is read once per request. If it is gone when its answer arrives, the topic needs a grant.

Until one of these decides, the first refusal behind `upgrade` [prints the choices](./errors.md#adapter-err-subscribe-ungranted) once on the server.

Two things do _not_ stand the gate down, because neither is your app deciding: a plugin hook you re-export verbatim (presence's and groups' are marked as side effects, so following their READMEs no longer disables the gate for every other topic), and a plugin's own `__`-prefixed channel (a group is joined by subscribing to `__group:<name>`, which that plugin's hook authorizes - the gate defers to it there and nowhere else).

Wrap a plugin hook in your own function and it counts as yours again.

Use `websocket.authorizeWireSubscribe: 'strict'` (or require `platform.authorizeWireSubscribe('strict') === 'strict'` at startup) when server grants and an application hook coexist. Strict mode is conjunctive: the topic must already be in that connection's server grant set **and** the hook must allow it.

A permissive hybrid hook therefore cannot replace a framework's tenant or room grant, while a restrictive hook can still narrow a grant. Strict arming is latched for the worker lifetime; a later legacy/no-argument call cannot downgrade it.

Clients can subscribe directly to a listening worker while `init` is awaiting other work, even while [readiness](./environment.md#graceful-shutdown) returns `503`. The first call that turns on authorization in a worker rechecks subscriptions clients already made there, and so does a call that changes legacy to strict, at any time. Server grants stay in place, including a grant made after the client joined. In legacy mode, a subscription allowed by your application hook also stays. Strict ends it, but the client keeps the events of a topic the server also joined with `ws.subscribe(topic)`.

The server removes a subscription that fails this check. If the request that joined the topic had a number or string `ref`, the client receives `subscribe-denied` with that reference, the topic and `FORBIDDEN`, even if it already received `subscribed`. This cannot recall messages already delivered. To require grants from the first connection, set `websocket.authorizeWireSubscribe: 'strict'` in the adapter configuration.

### Check presence and cursor access

`platform.subscribe` establishes a grant through the application hook.
Presence and cursor snapshots use
`platform.checkSubscribe(ws, topic, { requireGrant: true })`.
Base membership, or a place in the room from `presence.join` or
`cursors.attach`, is required when the connection needs server grants, a
prefix gate matches, or a subscription hook has no observer opt-in. The
bundled stores retry when membership is confirmed.

A deployment with public topics can serve snapshots without membership if
it has no hook or explicitly opts a side-effect hook in with
`markSideEffectHooks(hooks, names, { observerCheck: true })`.
For an observer check the hook receives `authorizationOnly: true`.
Skip joins and all other side effects.

### Use server-managed topics

[svelte-realtime](https://github.com/lanteanio/svelte-realtime) authorizes
subscriptions in its stream RPC and requires strict mode automatically.
For server-managed topics call `setTopicManaged(topic)` from
`svelte-adapter-uws/client`. All holders wait for server authorization.
A denial never falls back to a wire subscribe. The topic stays managed
even after the managed holder leaves, until the last holder releases
the topic or it is explicitly unsubscribed.

The Vite dev server applies the same default to its handler and reads an explicit choice from the adapter options. To develop with another policy than the build enforces, set `uws({ authorizeWireSubscribe })` in `vite.config.js`; the dev server then says that the two differ. It also says so when only the plugin asks for grants and the adapter does not set the option.

## Explicit handler path

If your handler is somewhere other than `src/hooks.ws.js`:

```js
adapter({
  websocket: {
    handler: "./src/lib/server/websocket.js",
  },
});
```

Name it here and you are done: the Vite dev plugin reads the value from SvelteKit's resolved configuration (whether it came from `svelte.config.js` or the direct `sveltekit(config)` form), so the module the dev server runs is the module the build bundles. Adapter handler paths keep the adapter's project-working-directory base even when Vite has an explicit `root`.

For `handler` and `websocket.metrics`, use a filesystem path as shown above or an explicit SvelteKit alias (plain or `key/*`). SvelteKit 2 also supports `$lib/server/websocket.js`. The `#lib` package import map is for imports in application code.

The plugin also accepts a `handler` of its own (`uws({ handler })`); naming a _different_ module on both fails the build rather than one of them quietly winning, and the build log names the module it actually bundled.

## What the handler gets

The `upgrade` function receives an `UpgradeContext`:

<!-- doc-code: fragment reason="illustrative object shape with elided members" -->
```js
{
  headers: { 'cookie': '...', 'host': 'localhost:3000', ... },  // all lowercase
  cookies: { session_id: 'abc123', theme: 'dark' },             // parsed from Cookie header
  url: '/ws?token=abc',                                           // request path + query string
  remoteAddress: '127.0.0.1'                                     // client IP
}
```

A returned `Response` refuses the handshake and is sent as the answer, with its status, headers and body. The connection never opens, even for a 200. The server writes `Date`, `Content-Length` and the handshake headers itself. A browser's `WebSocket` shows every refusal as close code 1006, so return the `Response` for clients that can read it and for proxies and logs. A hook that throws or returns an `Error` answers 500.

Both `WebSocketHandler` and `TestWebSocketHandler` accept `void | Promise<void>` from `open`, `message`, `drain` and `close`. Return the promise directly so the adapter can handle rejections. It awaits each `message` hook inside its callback, which can overlap with later messages. It observes rejections from `open`, `drain` and `close` without waiting for them to finish.

Return `false` from `subscribe(ws, topic)` to refuse a subscription.
Omitting the hook allows ordinary subscriptions by default.

### Handle hook failures

A throw or rejection affects only its own connection, in production, in
`createTestServer` and under `vite dev` alike.

| Hook | Effect and diagnostic IDs |
| --- | --- |
| `open`, `message`, `drain` | Close with code 1011. `ADAPTER-ERR-OPEN-HOOK`, `ADAPTER-ERR-MESSAGE-HOOK` or `ADAPTER-ERR-DRAIN-HOOK`. |
| `close` | Cleanup still runs. `ADAPTER-ERR-CLOSE-HOOK`. |
| `subscribe`, `subscribeBatch` | `ADAPTER-ERR-SUBSCRIBE-HOOK`, `ADAPTER-ERR-SUBSCRIBE-BATCH-HOOK` or `ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT`. |
| `unsubscribe` | `ADAPTER-ERR-UNSUBSCRIBE-HOOK`. |
| `resume` and subscribe-time recovery | The client gets `truncated` for each topic it asked for. `ADAPTER-ERR-RESUME-HOOK`, `ADAPTER-ERR-RESUME-HOOK-READ` or `ADAPTER-ERR-RECOVER-HOOK`. |

`vite dev` and `createTestServer` print the [error ID](./errors.md) and then the
error itself with its stack, for `upgrade` and `authenticate` too, as long as no
event sink is set. Production prints only the ID, because an error can contain user data. To get its `name`,
`code` and `message` there, register `setOperationalEventSink` from
`svelte-adapter-uws/observability`. For the stack, catch and log the error inside
the hook.

The `ws` object in `open`, `message`, `close`, and `drain` is a [uWebSockets.js WebSocket](https://github.com/uNetworking/uWebSockets.js). Key methods:

- `ws.getUserData()` - returns whatever `upgrade` returned. The adapter keeps its own records on this object, so leave it writable: freezing it in `open` or `message`, also after an `await`, closes the connection with 1011 and names the cause in the log. Freeze a value inside it instead. Sealing it is fine
- `ws.subscribe(topic)` - receive everything published on the topic. Unlike `platform.subscribe(ws, topic)` it runs no `subscribe` hook, counts toward no subscription cap, grants the client nothing and is missing from `subscriptions` in the `close` hook. A client that subscribes to the topic as well ends only its own subscription when it unsubscribes, except when the call came while your `subscribe` hook was deciding the topic: such a join belongs to the client's subscription
- `ws.unsubscribe(topic)` - leave the topic, however the connection joined it, together with the client's permission to publish or observe there. It runs no `unsubscribe` hook, and the topic is then missing from `subscriptions` in the `close` hook. `platform.unsubscribe(ws, topic)` also ends any kind of join, cancels a subscribe that still waits for its hook, and runs the `unsubscribe` hook unless the connection joined with `ws.subscribe` alone
- `ws.publish(topic, data)` - send to every other subscriber of the topic. It does nothing for a connection that has never subscribed to a topic; use `platform.publish()` there
- `ws.send(data)` - send a message to this connection
- `ws.end(code?, reason?)` - close with a close frame the client reads: `code` must be 1000-1003, 1007-1014 or 3000-4999 (anything else throws a `TypeError`, as does a reason without a code), and a reason over 123 UTF-8 bytes is shortened at a character boundary. Bytes whose `ArrayBuffer` was transferred away count as no reason. `ws.close()` drops the connection with no close frame, so the client reads 1006 and reconnects

Code that has to run on another adapter of the family can keep to the [socket methods they all have](./platform-contract.md#socket-methods-on-every-adapter).

Once the connection has closed, `ws.end()` and `ws.close()` do nothing, so a timer may call them without checking. `ws.send`, `ws.subscribe` and the other methods throw then, except `ws.getUserData()`. That includes the `close` hook: read `subscriptions` from its context there, as `ws.getTopics()` and `ws.isSubscribed()` throw. Send from a timer or after an `await` with `platform.send(ws, topic, event, data)`, which answers `2` on a closed connection:

```js
export function open(ws, { platform }) {
  setTimeout(() => {
    platform.send(ws, "session", "over", null);
    ws.end(4401, "session over");
  }, 60_000);
}
```

A `ws.end()` inside `ws.cork()` closes the connection when the cork is over, and after an `upgrade` hook that waited, one in `open` when `open` returns. Until then `ws.send` answers `2`, `ws.subscribe` answers `false`, and another `ws.end()` or `ws.close()` changes nothing.

Call these methods on `ws` itself: `const { send } = ws; send(data)` throws a `TypeError`.

### Send pings and fragments

`ws.ping(data?)` and `ws.sendFirstFragment`, `ws.sendFragment` and `ws.sendLastFragment` go to uWebSockets.js as they are. It does not check two rules of the protocol, and a client closes the connection when one is broken:

- A ping carries at most 125 bytes.
- Send all fragments of a message in one go, without an `await` or a timer in between. Any other message to that connection, also one published to a topic it is on, must not come before the last fragment. To stream over a longer time, send a message of its own for each part.
