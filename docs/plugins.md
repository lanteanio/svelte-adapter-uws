# Plugins

[Package overview](../README.md)

Application imports use the [SvelteKit 3 `#lib` mapping](./installation.md#starting-from-scratch). On SvelteKit 2 you can also use `$lib`.

Opt-in modules that build on top of the adapter's public API. They don't change any core behavior - if you don't import them, they don't exist. Each plugin ships in its own subdirectory under `plugins/` with separate server and client entry points. A plugin of your own that joins or leaves a connection's topics outside the wire protocol should do it through `trackedSubscribe(ws, topic)` / `trackedUnsubscribe(ws, topic)` from `svelte-adapter-uws/subscriptions`, the helpers the bundled plugins use: calling `ws.subscribe` directly receives the same messages but [counts toward no cap and grants nothing](./hooks.md); editing the registry by hand can create `subs.total-mismatch` and, when close releases an uncounted entry, `subs.total-negative`. These helpers record membership without minting an authorization grant: when a server grant must survive a denied wire attempt already awaiting its hook, `await platform.subscribe(ws, topic)` instead; once the application hook allows it, the grant it records survives that denial. For rollback after an admitted loader or setup fails, see [subscription rollback](./subscription-lifecycle.md).

When a join needs the refusal reason rather than a boolean, use `attemptTrackedSubscribe(ws, topic)` from the same entry. It performs the actual native, registry, accounting and shared-cohort attempt once and returns `{ ok: true }` for a successful or already-held join, or `{ ok: false, reason }` with `invalid-topic`, `closed`, `subscription-cap`, or `native-error`. This is not a separate cap or close precheck, so callers do not need private registry symbols or cap constants. `trackedSubscribe(ws, topic)` answers the attempt's `ok` value.

For a plugin subscription that waits for authorization or shared-store setup, use `pendingSubscribe(ws, topic, land)` from the subscriptions entry. Check authorization inside `land` and call its `install()` as the final step. Detaching during the wait cancels installation. Check the returned `live` flag before retaining your plugin state. A function that applications may call in their `subscribe` hook, for the topic the hook decides, passes `{ inHook: true }` as the fourth argument: nothing is opened once that subscribe has been taken back, and the answer is `withdrawn`. When `land` asks the hook with `platform.checkSubscribe(ws, topic)`, pass `runsHook: true`: if the topic is taken away meanwhile, the `unsubscribe` hook then undoes what the `subscribe` hook has set up.

To answer a client's request that needs a topic, such as a snapshot, call `afterServerGrant(ws, topic, serve, tap?)` from the same entry in your message hook. It runs `serve` after a `platform.subscribe` that is still running for the topic, and not at all once the socket has closed. If `serve` subscribes the socket to a topic of your own, name it as `tap`: a page that unsubscribes from it during the wait is not served either. A page of 0.5 asks before it subscribes: when `serve` answers `'FORBIDDEN'`, `serve` runs once more after the page's own subscribe has gone through. It is kept until then, so let it use the topic and not the whole message. It grants nothing, so `serve` checks access itself, and it must never run in a subscribe hook of the same topic, which would wait for itself.

To release per-connection plugin state when a topic is removed or a socket closes, call `observeSubscriptionRemovals(ws, listener)` from the same entry: `listener` receives the removed `topic` string on `platform.unsubscribe`, `trackedUnsubscribe`, `releaseSubscription`, wire unsubscribe, or revoked subscribe unwind, and `null` once on close after accounting has settled. It returns an idempotent stop function (or `null` when closed, settled, or without a registry), and `isSubscriptionSettled(ws)` reports whether a socket is already closed or settled.

A plugin whose own subscribe hook decides a `__name:` namespace calls `registerPluginOwnedPrefix('__name:')` from the same entry once at import time. With `authorizeWireSubscribe` armed, the grant gate then lets that hook run for topics under the prefix, and the hook admits a topic by subscribing the socket with `trackedSubscribe(ws, topic, platform)`, where `platform` is the one the join was given and says whether the page or server code joined (without it, a join counts as the page's only while a subscribe for the topic is waiting for the hook); a topic under the prefix that the connection does not hold when the hook lands is refused in every posture. The prefix must match `__<namespace>:` with a `[A-Za-z][A-Za-z0-9_-]*` namespace and at most 64 characters, and anything else throws. A hook that never admits a topic the gate should decide - a roster join, or one that only denies or answers for its own plugin channels, as the bundled presence and cursor hooks do - is exported through `markSideEffectHooks(hooks, ['subscribe', 'subscribeBatch'])`: it still runs, but exporting it does not count as the application taking over authorization, so the gate keeps refusing ungranted topics. Both helpers write process-wide registered slots, so a plugin package carrying its own copy of the adapter reaches the runtime that owns the connection.

### Option rules

The presence, cursor, replay, rate limit, groups, throttle/debounce, dedup, lock, queue, session, smooth and CRDT factories, plus the webhook admission, retry-budget and breaker factories, read their options the way the adapter reads its own configuration. `null` means not set, so the default applies exactly as for an omitted key. A key the factory does not read logs one warning per distinct set of unknown keys and is otherwise ignored. The warning suggests the closest documented key when one is close. Production browser builds omit spelling suggestions. A known key whose value cannot be honored throws a plain `Error` when the plugin is created: a flag that is not a boolean (`binary: 'false'` would leave binary on), a field list with a non-string entry, a timer interval above 2147483647 ms (Node would fire it every millisecond), or a `meta` that is not a plain object. Plugin option errors identify the option and its expected type. When a refused value or a rate limiter `keyBy` result needs describing, the error names its JavaScript kind. This keeps configuration values and request-derived identities out of these messages.

Required settings still have to be supplied: for example, `ttl: null` cannot configure dedup or session expiry. Smooth channel `initial: null` is application state and remains null. Channel event maps are application schemas, where a null validator deliberately accepts any payload; their event names are not option keys. Middleware takes functions rather than an options object.

The timer ceiling applies to throttle/debounce intervals, CRDT debounce and finite flush delays, CRDT reconciliation, and the flush interval derived from smooth `cmdRate`. CRDT `flushTimeout: Infinity` still explicitly disables its deadline. Dedup/session TTLs and webhook breaker `resetMs` use elapsed-time comparisons rather than scheduled timers and are not restricted by that ceiling.

### Authorization model

Plugin action APIs are **authorization-free primitives**: they do not know roles or ownership, and execute whatever trusted server code passes. Calling `withLock(key, fn)`, `replay.replay(ws, topic, since)`, or `idempotency.handle(key, fn)` is no more an authorization check than calling `Map.set(key, value)` is one. The narrow exception is a client-facing observer handshake: `presence.sync()` and `cursor.snapshot()` consult `platform.checkSubscribe` before installing their private tap, because the built-in `message` hooks feed them a client-named topic. That transport check does not replace your application authorization for mutations or other plugin calls.

Your message handler is the gate. Identity is established at connect time by the [`upgrade()` hook](./authentication.md#authentication) and stashed on the socket via `ws.getUserData()`. Your `message()` handler reads that identity, decides whether the action is allowed, and **only then** invokes the plugin:

```js run
// packed-example: plugin-authorization-lock
// hooks.ws.js
import { createLock } from "svelte-adapter-uws/plugins/lock";

const locks = createLock();

export async function message(ws, { data }) {
  const { topic, action, payload } = JSON.parse(Buffer.from(data).toString());
  const { userId, role } = ws.getUserData() ?? {};

  // 1. Authentication: did upgrade() reject? If not, ws.getUserData() is non-empty.
  if (!userId) return;

  // 2. Authorization: this handler decides. The plugin does not.
  if (action === "reset-counter" && role !== "admin") return;

  // 3. Only now is the plugin invoked. The lock has no idea who the caller is.
  await locks.withLock(`counter:${topic}`, async () => {
    // ... critical section
  });
}
```

Higher-level frameworks built on this adapter (e.g. [`svelte-realtime`](https://github.com/lanteanio/svelte-realtime)) wrap this pattern: `ctx.user` is the same identity object the `upgrade()` hook returned, and the framework's `_guard` / `live.public()` / `// realtime-allow-public` machinery is the authorization layer at the RPC seam. Apart from the observer transport check above, the framework's application authorization lives outside the plugins.

The same pattern applies to every plugin in this section: read identity, decide, then invoke. A plugin that "looks like an auth gate" by virtue of taking a userId-shaped key (e.g. `presence.subscribe(`user:${userId}`)`) is just substituting whatever string the caller hands it - if your handler interpolates `payload.targetUserId` from the wire without checking that the caller owns it, the plugin will happily address a user the caller has no business touching.

### Leave, revocation and held state

The close codes a connection can end with, and the rule for per-user state that outlives a connection (a presence entry, a room seat, an owner role), are exported once from `svelte-adapter-uws/connection`. The bundled plugins read them from there, and so should a plugin or package of your own:

```js
import {
  LEAVE_CLOSE_CODE, // 4410, what the client's close({ leave: true }) sends
  REVOCATION_CLOSE_CODE, // 4403
  REVOCATION_REASONS, // session_revoked, user_banned, tenant_suspended, replaced, policy
  mayHoldAfterClose,
} from "svelte-adapter-uws/connection";

// Revoke a connection the server had admitted: one registered token, nothing else.
export function message(ws, { data, platform }) {
  if (sessionWasRevoked(ws)) ws.end(REVOCATION_CLOSE_CODE, "session_revoked");
}

// Keep a seat across a reload or a network drop, never after a leave or a refusal.
export function close(ws, ctx) {
  if (mayHoldAfterClose(ctx)) holdSeat(ws);
  else releaseSeat(ws);
}
```

`mayHoldAfterClose(ctx)` is true only when `ctx.leave` is not `true` and the code is one a reload, a navigation, a network drop, a server fault or a server restart produces: 1000, 1001, 1005, 1006, 1011, 1012 or 1014. It also holds a native recovery 1013 when the close context includes `recovery: true`. That marker comes from the runtime closing an incomplete resume or a relay gap it could not signal. Every other close ends held state at once: the client's leave (4410, `ctx.leave`), a refusal or revocation (1008, 4401, 4403), a deliberate 1013, 4429, any other application code, and a context without a code. To remove a user at once, close with a refusal or a revocation (1008, 4401 or 4403), after which the client does not reconnect; a deliberate 1013, 4429 and any other code that is not held, such as an application's 4000, end held state too, but the client reconnects after them. `ws.end(1000)` reads as a navigation and `ws.close()` (no close frame, so 1006) as a network drop, and both are held. When the socket has already gone, trusted server code can call `presence.releaseHeld(topic, key)` to end that topic's presence hold immediately. The [presence](#presence) plugin's `grace` window follows exactly this rule, which [PROTOCOL.md section 3.7](../PROTOCOL.md#37-errors) describes for the reference server. To close every socket of an account, see [identity revocation](#identity-revocation).

`REVOCATION_REASONS` is frozen, and `RevocationReason` is its type. A token-shaped reason that is not registered still reaches the client's `revoked` store as sent, and outside production the server warns once without printing it; revoke with a registered token and serve any detail for the user over HTTP. On the client, `connect()` on a connection that ended for good - a 1008, 4401 or 4403 close (a revocation included), a rejected auth preflight, exhausted retries - returns that same failed connection; once the user has signed in again, `close()` and then `connect()` with the same options creates a fresh one, whose `revoked` reads `null`.

### Middleware

Composable message processing pipeline. Chain functions that run on inbound messages before your handler logic. Each middleware receives a context and a `next` function - call `next()` to continue, skip it to stop the chain. `next()` returns a promise for the rest of the chain. Awaiting it is optional: `run()` waits for the whole chain and rejects when a later step fails. A middleware that handles the promise itself, with `try`/`catch` or a timeout, decides how long to wait and what an error means.

#### Setup

```js run
// src/lib/server/pipeline.js
import { createMiddleware } from "svelte-adapter-uws/plugins/middleware";

export const pipeline = createMiddleware(
  // logging
  async (ctx, next) => {
    console.log(`[${ctx.topic}] ${ctx.event}`);
    await next();
  },
  // auth check
  async (ctx, next) => {
    const userId = ctx.ws.getUserData()?.userId;
    if (!userId) return; // stop chain - unauthenticated
    ctx.locals.userId = userId;
    await next();
  },
  // data enrichment
  async (ctx, next) => {
    ctx.data = { ...ctx.data, processedAt: Date.now() };
    await next();
  },
);
```

#### Usage

```js
// src/hooks.ws.js
import { pipeline } from "#lib/server/pipeline.js";

export async function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  const ctx = await pipeline.run(ws, msg, platform);
  if (!ctx) return; // chain was stopped (e.g. auth failed)

  // ctx.locals.userId is available here
  // ctx.data has the enriched data
}
```

#### API

| Method                                | Description                                             |
| ------------------------------------- | ------------------------------------------------------- |
| `pipeline.run(ws, message, platform)` | Execute the chain. Returns context or `null` if stopped |
| `pipeline.use(fn)`                    | Append a middleware at runtime                          |

The context object:

| Field          | Description                                |
| -------------- | ------------------------------------------ |
| `ctx.ws`       | The WebSocket connection                   |
| `ctx.message`  | Original parsed message                    |
| `ctx.topic`    | Message topic (mutable)                    |
| `ctx.event`    | Message event (mutable)                    |
| `ctx.data`     | Message data (mutable)                     |
| `ctx.platform` | Platform reference                         |
| `ctx.locals`   | Scratch space for middleware to share data |

#### Limitations

- **Server-side only.** No client component.
- **No state.** The middleware itself is stateless - it's a pure pipeline. Use `ctx.locals` to pass data between middlewares within a single message.
- **Double `next()` guard.** Calling `next()` twice in the same middleware is a no-op (it returns the promise of the first).
- **`next()` has to be called before the middleware ends.** Once its function has returned, or its promise has settled, the chain is stopped and a later `next()` does nothing.

### Replay (SSR gap)

When you combine SSR with WebSocket live updates, there's a gap between server-side data loading and the moment the client's WebSocket connects. Messages published during that window are lost.

The replay plugin solves this without touching the adapter core. It's opt-in - if you don't import it, it doesn't exist.

> **Authorization:** the replay buffer is identity-blind. It replays whatever messages were captured to whoever asks for them. Your `message()` handler (or your topic-subscribe gate) is the place that decides whether the requesting socket is allowed to see this topic's history. See [Authorization model](#authorization-model).

#### How it works

1. **Server:** publish through a replay buffer instead of `platform.publish()` directly - messages get a sequence number and are stored in a ring buffer
2. **SSR:** pass the current sequence number and its generation to the client via your `load()` function
3. **Client:** `onReplay()` connects, requests missed messages, and switches to live mode once caught up, on every new connection

#### Setup

Create a shared replay instance:

```js run
// src/lib/server/replay.js
import { createReplay } from "svelte-adapter-uws/plugins/replay";

export const replay = createReplay({ size: 500 });
```

Use it when publishing:

```js
// src/routes/chat/+page.server.js
import { replay } from "#lib/server/replay.js";

export async function load() {
  const messages = await db.getRecentMessages();
  return { messages, seq: replay.seq("chat"), epoch: replay.currentEpoch("chat") };
}

export const actions = {
  send: async ({ request, platform }) => {
    const form = await request.formData();
    const msg = await db.createMessage(Object.fromEntries(form));
    const result = replay.publish(platform, "chat", "created", msg);
    if (result.outcome !== "committed") throw result.error;
  },
};
```

Handle replay requests in your WebSocket handler:

```js
// src/hooks.ws.js
import { replay } from "#lib/server/replay.js";

// Authorizes each replay request (waiting for any in-flight subscribe on the
// same topic to settle) and replies with `__replay:{topic}` `denied` on refusal.
export const { message } = replay.hooks;
```

`replay.hooks.message` (and `await replay.handleReplay(ws, topic, sinceSeq, platform, reqId, epoch, event)` inside a custom `message` hook) waits for any in-flight subscribe on `(ws, topic)` to settle, requires confirmed topic membership before and after authorization, and verifies access through `platform.checkSubscribe(ws, topic, { requireGrant: true })`.
On refusal it replies with a terminal `__replay:{topic}` `denied` event (`{ code, reqId? }`) and zero history frames rather than dropping the request silently.
Do not guard `replay.replay()` with a synchronous `if (!ws.isSubscribed(msg.topic)) return;`: `onReplay()` sends `replay` right behind `subscribe`, so an async subscribe hook has not yet installed membership when `replay` arrives and a silent drop leaves the client waiting for `end`.
If you already export a `message` hook, delegate via `if (replay.hooks.message(ws, ctx)) return;` and reserve direct `replay.replay()` calls for trusted server code (such as a `resume` hook) that already established access.
Both `handleReplay()` and `hooks.message` echo the client's `reqId` on `msg`, `end`, and `denied` responses when supplied.

An external replay store uses the same admission helper directly, without extra request fields or custom authorization options:

```js
import { authorizeReplay } from "svelte-adapter-uws/plugins/replay";

export async function message(ws, { msg, platform }) {
  if (msg?.type !== "replay") return;
  await authorizeReplay(ws, msg.topic, platform, msg.reqId, async (reqId, send) => {
    const { events } = await store.read(msg.topic, msg.since, msg.epoch);
    for (const event of events) {
      if (!send("msg", reqId === undefined ? event : { ...event, reqId })) return;
    }
    send("end", reqId === undefined ? null : { reqId });
  });
}
```

`authorizeReplay()` waits for an existing in-flight topic subscription, requires confirmed membership before and after `platform.checkSubscribe(ws, topic, { requireGrant: true })`, and honours unsubscribe cancellation and socket close while waiting. It invokes the store callback only after admission. Refusals send the same `__replay:{topic}` `denied` event and return the same reason as the in-memory buffer, including `RATE_LIMITED` above 64 in-flight replay operations on one connection. The callback receives the sanitized `reqId` for its own `msg` and `end` frames, and a `send(event, data)` to send them with; store errors propagate. The store's read is asynchronous, so the client can unsubscribe, the server can revoke the subscription, or the socket can close while it is in flight. `send` checks confirmed membership before every frame: once the membership admission saw has ended, even if the client subscribed again since, it sends nothing, sends the terminal `denied` event once with the code a connection without the topic gets, and returns `false`, and `authorizeReplay()` resolves to that code. Send history only through `send`, and only until the callback settles; a call after that throws. Production, `createTestServer`, and Vite all apply this same check through their platform objects.

Subscribe on the client with gap-free delivery:

```svelte
<!-- src/routes/chat/+page.svelte -->
<script>
  import { onReplay } from 'svelte-adapter-uws/plugins/replay/client';
  let { data } = $props();

  const messages = onReplay('chat', { since: data.seq, epoch: data.epoch }).scan(
    data.messages,
    (list, { event, data }) => {
      if (event === 'created') return [...list, data];
      return list;
    }
  );
</script>

{#each $messages as msg}
  <p>{msg.text}</p>
{/each}
```

Replay options follow the [option rules](#option-rules).

#### Reconnects

After every reconnect, `onReplay()` asks for what followed the last message it delivered. Live messages that arrive while that replay runs follow it, up to 1000 of them. It needs only `replay.hooks.message`. A [`resume` hook](./hooks.md#session-resume) can stay for other readers, `onReplay()` still delivers each message once. When the buffer no longer covers the gap, or the sequence started again, the store emits `truncated`.

A `.scan()` store that is released and read again, for example in an `{#if}`, keeps what it has and continues after the last message it delivered. Every `.scan()` call makes a list of its own, which starts at `since`, and so do other readers of the store when nobody else reads it.

The position comes from the `seq` of the messages, so publish everything numbered on such a topic through the buffer. Give other events on it, such as a typing indicator, `{ seq: false }`. Without that, `platform.publish()` numbers them apart from the buffer, and when the last message a client saw is one of them, the next outage ends in `truncated`. The buffer recognizes them by their event name, so do not use the names of its own messages. A handler of your own passes the client's `msg.event` on for this check: `replay.handleReplay(ws, msg.topic, msg.since, platform, msg.reqId, msg.epoch, msg.event)`.

#### Server API

```js
import { createReplay, authorizeReplay } from "svelte-adapter-uws/plugins/replay";

const replay = createReplay({
  size: 1000, // max messages per topic (default: 1000)
  maxTopics: 100, // max topics that keep their messages (default: 100)
});

const result = replay.publish(platform, topic, event, data); // one storage and delivery outcome
replay.publish(platform, topic, event, data, { seq }); // the same, numbered by your own seq
replay.seq(topic); // current sequence number
replay.currentEpoch(topic); // generation of the topic's sequence
replay.cachedEpoch(topic); // the same, synchronous on every backend
replay.since(topic, seq); // buffered messages after seq
replay.since(topic, seq, epoch); // the same, or null when epoch is stale or messages are lost
replay.read(topic, seq, epoch); // { events, seq, epoch, complete } in one read
replay.replay(ws, topic, sinceSeq, platform, reqId, epoch, event); // trusted send of missed messages to one client
await replay.handleReplay(ws, topic, sinceSeq, platform, reqId, epoch, event); // authorize (waiting for in-flight subscribe) + replay or send denied
await authorizeReplay(ws, topic, platform, reqId, replayFromExternalStore); // the same admission check for another store
replay.hooks; // { message } hook delegating `{ type: 'replay' }` frames to handleReplay()
replay.clear(); // reset everything
replay.clearTopic(topic); // reset one topic
```

#### More topics than `maxTopics`

When one more topic than `maxTopics` gets its first message, the topic that was idle longest is dropped: it loses its messages and keeps its number and epoch. Its next message takes the next number in the same epoch.

- A client that has seen the last message goes on with live messages, also after a reconnect. It does not load again.
- A client that missed a message gets `truncated`. `read()` answers `complete: false`, and `since()` with an epoch answers `null`.
- `seq()` and `currentEpoch()` go on answering. Such a read does not bring the topic back, the next message does.
- A dropped topic without a message for 24 hours is forgotten: it starts again at 1 in a new epoch. The buffer remembers up to 10,000 dropped topics and forgets the ones dropped first.

Dropped topics do not count towards `maxTopics`. Set it above the number of topics in use at the same time, or clients that miss a message load everything again. The buffer warns once per process when as many dropped topics as `maxTopics`, but at least 10 and at most 100, get a message again within an hour ([`replay.dropped-topics-in-use`](./errors.md#adapter-err-replay-dropped-topics-in-use)). Finished topics that stay quiet give no warning.

#### Sequence generations

Sequence numbers alone cannot tell a restarted sequence from the old one. When a topic is cleared or [forgotten](#more-topics-than-maxtopics), or the process restarts, its sequence starts again at 1, and once it catches up past a client's cursor a plain `since(topic, cursor)` returns a contiguous run from a different history. `currentEpoch(topic)` names the generation: an opaque integer, compared only for equality, that changes whenever the topic's sequence restarts. A cursor is the pair `(seq, epoch)`, read together in the same `load()`:

- `onReplay(topic, { since, epoch })` sends the epoch with every replay request, and `replay.replay(..., reqId, epoch)` answers a stale one with a terminal `rehydrate` marker carrying the current epoch. The store surfaces this as a `truncated` event so applications can reload. A trimmed history in the same generation still ends with `truncated: true`.
- `since(topic, seq, epoch)` returns `null` for a stale epoch, and when the buffer has lost a message after `seq` (the topic had more than `size` messages, or was [dropped](#more-topics-than-maxtopics)). A caller that gap-fills its own protocol from it falls back to a full reload.
- Without an epoch, both behave exactly as before.

You can read an empty topic before the server starts. The worker adopts
the buffer's initial generation before acknowledging subscriptions, so a
cursor taken at sequence zero stays valid across the first publish. Once
the server is running, `since()`, `read()`, `currentEpoch()`, `cachedEpoch()`,
`replay()` and the first numbered frame use the same epoch as the
subscription acknowledgement. If another buffer has already numbered
the topic, replacing its history starts a new generation.

When exposing only `publish`, forward the topic, event, data, sequence and
epoch to the built-in platform in the same call. A wrapper can copy the
options to add settings such as `{ ...options, compress: false }`. When
several servers run in one process, the topic takes the epoch of the first
server that receives the publish. A
standalone publisher in the same process keeps a cursor read before its
first publish. Clearing its history leaves the worker's epoch unchanged.
The worker remembers the last 4,096 topics that such publishers cleared. It
moves an older one to a new epoch, unless a client is subscribed to it, and
a cursor from before is then told to load again. A wrapper that copies the
data or renames the topic counts as a standalone publisher. After
`clearTopic()`, or when another buffer publishes the topic, the next message
starts a new epoch, and a client that has subscribed but received nothing yet
gets no replay of what it misses. Keep cursors with their publisher. A
standalone publisher and a live worker are independent histories, even when
they use the same topic name, but no two of their rows share an epoch and a
number.

Standalone buffers start with independent generations. If two buffers
read the same empty topic before startup, the worker can carry only one
cursor into the first subscription. The first buffer to return an epoch
for that topic takes precedence while the generation is unused. A call to
`since()` returns no epoch, so it cannot claim the topic or displace another
buffer's cursor. Share one buffer per topic between your load function and
your publisher.

Closing and reopening a server in the same worker keeps a buffer's
connection to the worker's epoch authority. An empty cursor remains valid
across that interval unless the topic's generation changes.

A caller that gap-fills its own protocol should use `read(topic, seq, epoch)` instead of `since()`: it returns `{ events, seq, epoch, complete }` from one read, and `complete` is true only when `events` is every message after the cursor in the cursor's generation. Apply the events and hand back `(seq, epoch)` when it is; otherwise reload from the source of truth. An empty `since()` result does not mean nothing was missed - the cursor may be past a restarted counter, or the buffer may have dropped the next message - so `complete` is false for a stale epoch, a malformed cursor or one past `seq` (all with no events), for a missing epoch (with the buffered run, as `since()` returns it, since the cursor cannot prove its generation), and for a buffer that no longer holds the message after the cursor (with what is left).

A restart also mints a fresh `platform.topicEpoch(topic)`. A `resume` hook
that compares the client's `lastSeenEpochs` can request a new snapshot when
the epoch changes (see [Detecting a reset seq space](./hooks.md#detecting-a-reset-seq-space-per-topic-epoch)).

The epoch authority tracks delivered sequences for as long as a buffer holds
or remembers their topic. When that ends through `clear()`, `clearTopic()`
or because a dropped topic is forgotten, the platform moves the topic to a
new epoch and the record is dropped. If a buffer is garbage-collected
without calling `clear()`, the epochs of its remaining topics are retired from the platform so a later buffer
cannot reuse them.

A worker keeps up to 4,096 per-topic epoch overrides, then spills the oldest
1,024 into 65,536 shared bucket counters. A topic that a buffer holds or
remembers, or that has a subscriber on the worker, keeps its epoch, with an
override of its own beyond that limit where it needs one. A single buffer can read any
number of topics on a fresh worker before startup without using override
slots. If several buffers read topics before startup, the worker remembers
up to 4,096 distinct topics and uses overrides for those whose generation
differs from the worker's. When an override spills, other topics in the same
bucket that nobody on the worker holds can need a fresh snapshot on reconnect.

When a buffer runs without a coordinating platform (for example in a
standalone unit test), empty topics share a per-instance token generated from
a keyed permutation of a restart counter, and clearing or forgetting a topic
advances that token. Generations never repeat within an instance, two of them
do not reveal how many topics restarted in between, and a restarted process
matches a cursor from the previous one only by a 2^-32 chance.

#### Topics you number yourself

When the events already carry a sequence from your own source (a database change log, a stream offset), pass it: `replay.publish(platform, topic, event, data, { seq })` stores and stamps that seq instead of the buffer's counter, so a client cursor means the same thing to the buffer and to your source, and a resume can fall back from the buffer to your source without translating offsets.

- The seq is a positive safe integer (a bigint in that range is accepted) and must increase strictly per topic; gaps are fine. On a topic you number, a seq at or below its current one throws a `RangeError` with `code: 'REPLAY_SEQ_NOT_INCREASING'`; a value that is not a positive safe integer, and options other than a plain object with no own key but `seq`, throw a `TypeError`. Omitted options, `null`, `{}` and `{ seq: undefined }` number the topic from the counter. A `TypeError` comes before the mode check below, and the mode check before the increase check. The error classes and codes are the contract; messages name seqs, never the topic or a refused string. Cursors passed to `read()`, `since()` and `replay()` stay numbers, as every seq the buffer reports is.
- Malformed options, sequence refusals, failure to copy the data and failure to resolve the platform method throw before the buffer writes. After the call to `platform.publish()` begins, check the [outcome](#publish-outcomes-and-failure-policy) before deciding whether to reuse a sequence.
- Your numbering is the persistent order of the topic name, like a change-log offset: every seq is above every seq already issued for that name, including after `clearTopic()`, `clear()`, a drop or a process restart. The buffer starts each generation empty and cannot tell a restarted numbering from a continued one, so a cursor from an old numbering would read as complete against a new one. To start a numbering over, publish under a new topic name; `clearTopic()` only drops what the buffer holds.
- The first publish of a topic's generation decides how it is numbered. Publishing without `{ seq }` to a topic you numbered, or with one to a topic the counter numbers, throws an `Error` with `code: 'REPLAY_SEQ_MODE'`. A dropped topic keeps its numbering and its last seq while the buffer remembers it. The buffer forgets that decision when the generation ends, so keep each topic name on one numbering for good: a name the counter numbered earlier, numbered by you now (or the reverse), would hand an old cursor a different history with matching numbers.
- `read(topic, seq, epoch)` on such a topic ignores `epoch`, because the numbers are yours and stay meaningful across buffer generations. `complete` is true when the buffer has lost nothing above the cursor: the cursor is not past `seq`, and is at or above the floor, which is one below the seq of the generation's first message, raised to each seq the ring overwrites after that, and to the last seq when the topic is dropped. A topic with no messages has no numbering yet and answers like any other: incomplete for a cursor without an epoch.
- `replay.replay()` and `since()` keep honouring an epoch you pass, so a client that sends a stale one cold-rehydrates after a generation change, as above. Otherwise `replay.replay()` on a topic the buffer knows marks its end `truncated` for a cursor below the floor or past `seq`, so gaps in your numbering are never reported as lost messages. After a clear or a restart, or once a dropped topic is forgotten, the buffer cannot tell and sends a plain end marker, as before, so pass the epoch to have a restart reported.
- Generations and the transport epoch work exactly as above: a clear, a process restart or a forgotten topic starts a new generation and mints a fresh `platform.topicEpoch(topic)`, so a plain `onReplay()` client that kept an older cursor cold-rehydrates.

Check the installed buffer before passing a source sequence. An older provider can silently ignore the fifth argument. If the flag is absent or false, keep buffer offsets and application offsets separate.

<!-- doc-code: ambient names="replay" -->
```js
const callerSeq = replay.features?.callerSeq === true;
```

The module's frozen `features` record describes instances its own factory creates. A wrapper should advertise `callerSeq` only if it preserves caller numbering and forwards `{ seq }` to a supporting provider. A wrapper that can switch providers should read the active provider's flag for each write.

#### Publish outcomes and failure policy

`replay.publish(platform, topic, event, data, options?)` returns a `ReplayPublishOutcome` for one attempt. Check `result.outcome` even when there are no subscribers. A result object is always truthy. The in-memory buffer returns synchronously. A shared backend may return a Promise, so `await` works with either.

| `outcome` | `persisted` | `broadcasted` | `phase` | Meaning |
|---|---|---|---|---|
| `committed` | `true` | boolean | `complete` | The row committed and the publish attempt completed. False broadcast is still committed. |
| `storage-rejected` | `false` | `false` | `storage` | The backend proved rejection before commit and attempted no fan-out. |
| `degraded` | `false` | boolean | `complete` | An availability-first backend already did its local-only fallback after confirmed storage rejection. |
| `fanout-failed` | `true` | `null` | `fanout` | Storage committed and live delivery failed. Some recipients may already have the event. |
| `retention-failed` | `true` | boolean or `null` | `retention` | The row committed, but retention maintenance failed. Retry maintenance, not the event. |
| `indeterminate` | boolean or `null` | boolean or `null` | `storage`, `retention`, or `fanout` | A lost acknowledgement or partial transport prevents a safe commit/delivery conclusion. |

The result carries `seq` when known, except on `storage-rejected` and `degraded`. A lost storage acknowledgement leaves `persisted: null`. A transport failure can leave `broadcasted: null` even after partial delivery.

When `broadcasted` is a boolean, it reports the platform's answer. A platform can accept a publish before deferred delivery finishes, or return false because there are no recipients or egress was refused. Neither value proves receipt by a client.

The in-memory buffer keeps the JSON form of the data, taken when you publish, like the Redis and Postgres stores. A recovering client gets what the live frame carried, also for a class instance whose `toJSON()` leaves out a field. `since()` and `read()` return this form too: a `Date` comes back as its ISO string and a `Map` as `{}`. Data without a JSON form comes back as `null` in the rare case that its row stays.

The in-memory buffer reports commitment to its volatile ring. If it cannot allocate a ring, it returns `storage-rejected` without attempting delivery. If `platform.publish()` throws, it rolls back the row when possible and reports `indeterminate` with `persisted: false`. A nested publish can keep the row, producing `fanout-failed` instead. A cleared, evicted or overwritten row counts as absent. The original exception is in `error`, including a serialization failure inside the platform (for example a bigint or a throwing `toJSON`). An earlier copy failure throws directly. The buffer never retries automatically.

When the counter rolls back after a possible delivery, the buffer changes the topic epoch. A recipient may already have the rolled-back number. If another event uses that number, the old cursor needs a fresh snapshot. Earlier rows stay in the ring. Caller-assigned sequence numbers must always identify the same application events, including after an uncertain result.

For a **durability-first** caller, accept a committed row and surface any fan-out or retention degradation separately. `fanout-failed` and `retention-failed` are not failed writes: clients can recover a stored row through ordinary per-connection replay. Do not insert the event again and do not use `replay()` as a live-topic retry, which would duplicate it for recipients of a partial fan-out. Treat `degraded` as failing the durability requirement, and reconcile `indeterminate` through a stable application event id or a backend's idempotent-publish operation before any retry. A confirmed `storage-rejected` can be failed or retried through that same idempotency discipline.

For an **availability-first** caller, either enable the backend's local-fanout-on-storage-failure option or perform your own fallback only for `storage-rejected`. Exactly one layer owns that fallback. A direct local fallback uses the platform's unsequenced publish option so it cannot advance a client's replay watermark past rows the store still holds:

<!-- doc-code: ambient names="replay,platform,topic,event,data" -->
```js
const result = await replay.publish(platform, topic, event, data);
if (result.outcome === 'storage-rejected') {
  platform.publish(topic, event, data, { seq: false, relay: false });
} else if (result.outcome !== 'committed') {
  // Report the failure to the application without triggering a retry.
  throw result.error;
}
```

Do not apply that fallback to `indeterminate`, `fanout-failed`, or `retention-failed`; their write committed or may have committed. `committed` with `broadcasted: false` is not a fallback condition either. A backend returning `degraded` has already broadcast locally, however that boolean answered. If the local fallback itself throws, treat the result as `indeterminate` with `broadcasted: null`, not as another fallback opportunity.

Upgrade the caller and provider together. Replace boolean tests with a check of `result.outcome`. The return value changes no stored events or cursors.

#### Client API

```js
import { onReplay } from "svelte-adapter-uws/plugins/replay/client";

// Works exactly like on() but bridges the SSR gap
const store = onReplay("chat", { since: data.seq, epoch: data.epoch });

// .scan() works the same as on().scan()
const messages = onReplay("chat", { since: data.seq, epoch: data.epoch }).scan([], reducer);
```

Each `onReplay()` call generates a unique request ID that is sent with the replay request and matched against the server's responses. This means multiple `onReplay('chat', ...)` instances on the same page (e.g. two components subscribing to the same topic) each receive only their own replay stream and don't see each other's events. Wire `replay.hooks.message` (or pass `msg.reqId` to `replay.handleReplay()` / `replay.replay()`) for this to work. If the server refuses the replay with `__replay:{topic}` `denied`, the store emits `{ topic, event: 'denied', data: { code } }` and stays fail-closed (does not switch to live mode); if a `subscribed` acknowledgement for that topic lands afterward on the same connection (for example after a rate-limited subscribe retry), `onReplay()` reissues the replay request once with a fresh request ID.

**Buffer overflow:** If more than `size` messages were published while the client was not connected and the ring buffer wrapped around, the store emits a synthetic `{ event: 'truncated', data: null }` event after the replayed messages. Check for it in your reducer or subscriber to decide whether to reload all data from the server:

```js
const messages = onReplay("chat", { since: data.seq, epoch: data.epoch }).scan(
  data.messages,
  (list, { event, data }) => {
    if (event === "truncated") return []; // history lost or restarted - reload from server
    if (event === "created") return [...list, data];
    return list;
  },
);
```

#### Limitations

- **In-memory only.** The ring buffer lives in the server process. A restart loses the buffer; a client that passed `epoch` gets a `truncated` event instead of the new process's history. For most apps this is fine - the gap is typically under a second, and a page reload after a server restart gives fresh SSR data anyway.
- **Single-worker only.** In clustered mode, each worker has its own buffer. If the SSR load runs on worker A and the WebSocket connects to worker B, the replay won't have the right messages. If you need replay with clustering, stick to a single worker or use an external store.
- **Buffer overflow.** If more than `size` messages are published to a topic before a client requests replay, the oldest are gone. Size the buffer from your measured publish rate and worst-case SSR-to-connect window.

---

### Dedup (idempotency window)

Within one process, while an entry remains inside its fixed TTL and capacity,
this cache lets a handler suppress a retry carrying the same trusted id. It is
not durable, cluster-coherent, or exactly-once; use a durable shared
idempotency store for payment or other one-shot effects. The in-process form is
suited to bounded retry suppression where those prerequisites are acceptable.

The TTL is the deduplication window: an id is considered "fresh" for `ttl` ms after the first claim. Duplicate claims within the window do NOT extend the TTL (semantics match Redis `SET NX EX`, which is the eventual swap target if you outgrow the in-process variant).

> **Authorization:** dedup keys are whatever the caller passes. If your handler builds the id from a wire field without checking ownership (e.g. `id: payload.clientRequestId`), one user can deliberately collide with another user's id and block their next legitimate request. Derive the dedup key from a trusted identity prefix - e.g. `\`order:${ws.getUserData().userId}:${payload.clientRequestId}\``. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/dedup.js
import { createDedup } from "svelte-adapter-uws/plugins/dedup";

// 5-minute window: a retry within 5 minutes sees the duplicate; after
// the window the same id is treated as a fresh delivery.
export const messages = createDedup({ ttl: 5 * 60 * 1000 });
```

#### Usage

```js
// src/hooks.ws.js
import { messages } from "#lib/server/dedup.js";

export async function message(ws, { data }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  const id = ws.getUserData().userId + ":" + msg.id;
  if (!messages.claim(id)) return; // duplicate in this retained process window
  const order = await loadOrder(msg.orderId).catch((err) => {
    messages.delete(id); // nothing happened yet, so let the retry in
    throw err;
  });
  await sendReceipt(order); // may have been sent when this throws: keep the claim
}
```

Delete the claim only for a failure before the work had any effect. After a timeout of a provider you cannot tell, so keep the claim and settle it with the idempotency key of that provider.

When the client persists one stable id before submission and reuses it on retry,
the first retained claim in that process/window returns `true` and a retry
returns `false`. Restart, cross-worker routing, expiry, or capacity eviction
removes that assurance, as the limitations below spell out.

#### API

| Method             | Description                                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dedup.claim(id)`  | Try to claim `id` as first-sight. Returns `true` if unseen / expired (and records a fresh window). Returns `false` if `id` is currently inside its window. |
| `dedup.has(id)`    | `true` iff `id` was claimed and is still within its window. Lazy-prunes expired ids on access.                                                             |
| `dedup.delete(id)` | Forget `id` explicitly. Returns `true` if the entry was live before deletion, `false` otherwise.                                                           |
| `dedup.size()`     | Current number of retained ids (may include expired ids not yet pruned).                                                                                   |
| `dedup.clear()`    | Forget all ids.                                                                                                                                            |

#### Options

| Option       | Default    | Description                                                                                                                                                                                                                       |
| ------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ttl`        | _required_ | Deduplication window in milliseconds. Must be positive.                                                                                                                                                                           |
| `maxEntries` | `10000`    | Soft cap on retained ids. When the map grows past 110% of this cap, expired entries are pruned in a single pass; if still over cap (every entry is inside its window), the oldest insertion-order entries are evicted regardless. |
| `maxIdLength` | `256`     | Longest id in characters. `claim()`, `has()` and `delete()` throw for a longer one. |

#### Limitations

- **In-memory and per-process.** In cluster mode, each worker has its own dedup cache. If a client retry lands on a different worker than the original, it will not see the duplicate. For cluster-coherent dedup, swap to the Redis variant in `svelte-adapter-uws-extensions`.
- **No persistence.** Restarting the worker forgets all in-flight ids. The window after a restart is effectively zero until clients re-claim. For payment-grade idempotency, back the cache with a durable store.
- **A claim is not released by itself.** `claim()` records the id before the work starts. If the work fails and you do not `delete(id)`, retries are skipped as duplicates until the `ttl` ends.
- **Window-bounded, not exactly-once.** A retry that arrives more than `ttl` after the original is treated as a fresh delivery. Choose `ttl` longer than your worst-case retry latency.
- **Shared capacity under flood.** The pool is one global map across all users, so eviction pressure does not respect key namespaces. A flood of more than 110% of `maxEntries` distinct ids inside one TTL hard-evicts other users' live entries and re-arms their operations: a victim's retry of an already-processed id is treated as first-sight and the side effect double-executes. Key namespacing (e.g. `order:${userId}:${clientRequestId}`) scopes collision resistance, not capacity, so it does NOT mitigate the flood. Size `maxEntries` above your peak claim rate multiplied by `ttl`, and pair with the [rate limiter](#rate-limiting) so a single caller cannot mint distinct ids fast enough to saturate the pool. Hosts handling financial or other one-shot side effects should monitor `dedup.size()` against `maxEntries` and alert on saturation.

---

### Presence

Track who's connected to a topic in real time. Handles multi-tab dedup (same user with two tabs open = one presence entry), broadcasts compact join/leave diffs (microtask-batched so multi-event ticks collapse to one frame), and provides a live store on the client. Anonymous roster keys use `__conn:<number>` and the counter continues across `clear()`. When a selected identity begins with `__conn:`, its roster key gains the prefix `__conn:user:`. The selected identity in its data stays the same.

> **Authorization:** the presence list shows whoever subscribes to the topic - the plugin does not gate topic-subscribe. If a topic should be limited to a subset of users (`team:42` -> only team-42 members), enforce that in your `subscribe` handler or via a [topic gate](./hooks.md#topic-validation). The `select` callback only chooses which fields of `ws.getUserData()` to publish; it does not decide whether the caller is allowed on the topic. See [Authorization model](#authorization-model).

#### Setup

Create a shared presence instance:

```js run
// src/lib/server/presence.js
import { createPresence } from "svelte-adapter-uws/plugins/presence";

export const presence = createPresence({
  key: "id",
  select: (userData) => ({ id: userData.id, name: userData.name }),
  // heartbeat:      30_000 (default) - broadcast every 30s; clients refresh maxAge / re-add aged-out entries
  // maxConnections: 1_000_000 (default) - hard cap on tracked connections
  // maxTopics:      1_000_000 (default) - hard cap on active topic registry
  // maxTopicsPerConnection: 100 (default) - bounds one socket's presence-topic multiplier
  // binary:         true (default) - send compact binary frames to binary-capable clients (presence.protocol:1); false forces JSON for all
  // topicThrottle:  16 (default) - roughly one topic-wide diff per display frame; 0 restores next-tick-only batching
  // maxFieldsBytes: 8192 (default) - per-update() fields size cap; over-cap updates are dropped
  // maxTotalFieldsBytes: 65_536 (default) - cumulative per-user budget for durable update() fields
  // clientUpdateFields: unset (default) - wire presence-update frames accept no fields
  //                   set to an array to allow ONLY those client-controlled fields
});
```

Without `select`, presence publishes only the configured `key` field, and only
when its value is a string or finite number. Names, avatars, roles, profile data,
and every other field require an explicit selector. This is intentionally
fail-closed: applications upgrading from a release that projected extra
`userData` fields must add `select` for every public display field they need.
An explicit selector is an application-owned policy override and is not
redacted by the plugin, so return only values that may cross the wire.

Client-originated `presence-update` frames are also fail-closed. With
`clientUpdateFields` omitted they cannot add durable fields; configure the
allowlist when the browser needs to publish typing, selection, or similar
state. Trusted server calls to `presence.update()` retain their server-side
field rules and do not depend on this wire allowlist.

The registry caps bound internal Maps that grow with topic cardinality (`chat-${userId}` patterns) and connection count. `maxTopicsPerConnection` also composes with `maxTotalFieldsBytes`: at the defaults one socket can retain at most about 6.25 MiB of dynamic fields across its presence entries, rather than multiplying 64 KB by the global one-million-topic limit. A connection that is in 100 rosters still gets the messages of its next topic, but `list()`, `count()` and the other members miss it there until it subscribes to that topic again with room to spare. The server logs this once per process. For a page with more topics on one connection, raise the option, or call `presence.hooks.subscribe` only for topics that show who is there. Registry eviction drops the oldest insertion-order state. In practice eviction is rare because `presence.hooks.close` calls `leave(ws)` automatically on disconnect.

Wire it into your WebSocket hooks:

```js
// src/hooks.ws.js
import { presence } from "#lib/server/presence.js";

export function upgrade({ cookies }) {
  const user = validateSession(cookies.session_id);
  if (!user) return false;
  return { id: user.id, name: user.name };
}

export const { subscribe, unsubscribe, message, close } = presence.hooks;
```

With this `upgrade` hook, grant each regular topic with `platform.subscribe(ws, topic)` or use an application hook as below. The presence hook alone does not authorize ordinary client joins. See [wire-subscribe authorization](./hooks.md#wire-subscribe-authorization).

For authorized joins, `subscribe` requests a [paced presence join](#repeated-joins) for regular topics and sends the current presence snapshot for `__presence:*` topics, `message` answers the client's reconnect/late-join snapshot request (so a reconnecting client re-binds its roster instead of waiting for the next diff), `close` calls `leave()`. Wire `message` in - omitting it leaves board-scoped presence stale across reconnects. If you need custom logic (auth gating, topic filtering), wrap the hook:

```js
export function subscribe(ws, topic, ctx) {
  // This hook decides about every topic, so refuse the ones it does not know.
  const allowed = topic === "room" || (topic === "vip" && ws.getUserData().isVip);
  if (!allowed) return false;
  return presence.hooks.subscribe(ws, topic, ctx);
}

export const { unsubscribe, message, close } = presence.hooks;
```

Return the plugin hook's result. When system topics are wire-subscribable (`allowSystemTopicSubscribe`) and the grant gate is not armed, a client can subscribe to `__presence:<topic>` directly; the hook then runs the same observer check as the snapshot path and resolves to its denial reason (`'INVALID_TOPIC'` for a name that cannot frame a snapshot topic), so a wrapper that drops it would let the refused tap subscription stand.

Presence and cursor snapshots use `platform.checkSubscribe(ws, topic, { requireGrant: true })`. The socket must hold the base topic when the connection needs [server grants](./hooks.md#wire-subscribe-authorization), a prefix gate matches, or the app exports a subscription hook without the observer-check opt-in. The bundled stores retry their snapshots when the base subscribe is acknowledged, including after reconnect. Grant server-managed topics with `platform.subscribe` before requesting their snapshots. A connection that `presence.join` or `cursors.attach` has put in the room needs no more than that: its page may mount the stores before or after the call. It gets the list for as long as it is in the room, and nothing once it has been taken out. A plugin of your own that subscribes connections to `__name:{topic}` with `trackedSubscribe` gets the same with `{ requireGrant: true, tap: '__name:' + topic }`. The call sets `tapOnly` on that object when the channel alone was the reason. Do not keep the connection on the channel any longer then. The hook can deny a held topic, and the adapter checks membership again after an asynchronous decision.

Both `createPresence` and `createCursor` accept `snapshotRateLimit`. Each plugin allows an initial burst of 240 client snapshot requests per socket, refills 40 per second and waits at least 250 ms after a snapshot before it sends the next one for the same topic. A refused request, such as one that arrives before its topic is granted, spends from the burst but starts no wait. A wire subscribe to a tap counts as a snapshot request too, and one that has to wait also holds back the answers for the other topics of its `subscribe-batch`. A reconnect to 100 rooms can load them all at once. A store mounted on an open socket sends up to two requests, so the burst covers at least 120 such stores at a time, and queued requests load at the refill rate. If a store remounts during the cooldown, repeated requests share one pending refresh with the latest state. The last cursor move that a client sends for a topic while its request waits counts once it is let in. Each socket can queue twice the burst in distinct topics, with a minimum of 512 and a maximum of 4096. Further topics are dropped while the queue is full. Unsubscribing the topic or its tap drops its waiting request at once and leaves the others their turn.

Pass `snapshotRateLimit: { cooldownMs: 250, burst: 240, refillPerSec: 40 }` to adjust any of the defaults. A zero cooldown leaves the socket budget in place. Set `snapshotRateLimit: false` to disable both limits. Requests through `hooks.message` and wire subscribes to a tap are paced. Direct server calls to `presence.sync()` and `cursor.snapshot()` remain immediate, so do not answer a client's snapshot frame with them.

A `presence-snapshot` request names the base topic, which must be a string of 1 to 256 UTF-16 code units. The server adds the `__presence:` prefix itself. Names must not start with `__` or contain double quotes, backslashes, C0 control characters or unpaired surrogates. Requests that fail these checks consume no burst token or queue slot. The observer check still enforces `allowNonAsciiTopics` and subscription permissions.

A deployment with public topics can serve unheld observers when it exports no subscription hooks or opts in via `markSideEffectHooks(hooks, names, { observerCheck: true })`. An opted-in hook may return a denial. It must skip joins, tap installation, and other side effects when `ctx.authorizationOnly` is true. The bundled presence and cursor hooks implement this check, so a wrapper must pass the complete context to the plugin hook. A missing `checkSubscribe` method denies observation.

`grace` (default 0) holds a member whose last connection dropped for that many milliseconds before its `leave` goes out. A connection that joins the topic under the same presence key inside the window takes the member back with no leave and no join diff, so a reload or a network blip does not flap everyone's roster. The key is the `key` field of what your `select` returns from the server-side `userData`, so only a connection your `upgrade` hook authenticated as that user can take the member back; no token travels on the wire. Grace applies through `presence.hooks.close` (pass it the whole close context), and only to a close whose code a reload, a navigation, a network drop, a server fault or a server restart produces: 1000, 1001, 1005 (no code), 1006 (no close frame), 1011 (a server fault such as a throwing hook), 1012 or 1014. The native runtime also holds a 1013 with `ctx.recovery === true` when it could not complete a resume or signal a relay gap. Every other close leaves at once: the client's `close({ leave: true })` (4410, `ctx.leave`), a refusal or revocation such as 1008, 4401 or 4403, and any other code the server or the app chose, so a user the server refuses or revokes leaves at once; `ws.end(1000)` and `ws.close()` read as a navigation and a drop and are held (see [leave, revocation and held state](#leave-revocation-and-held-state)). That decision is `mayHoldAfterClose(ctx)` from `svelte-adapter-uws/connection`, the rule for per-user state held across a reconnect; a plugin of your own that holds such state calls it the same way. An explicit `presence.leave()`, an unsubscribe and a connection whose selected data has no key field leave at once too. Held members count against `maxConnections` together with live connections; at the cap the oldest hold sends its leave early. While held, the member still shows in snapshots, heartbeats, `list()` and `count()`, and its transient fields stay as last sent until it returns, which ends them, or leaves. The window is per process: a reconnect that lands on another worker is a fresh join there. `presence.releaseHeld(topic, key)` takes the string key used in the roster. It returns `true` when it removes a hold from this tracker and frees its capacity. It attempts to publish the leave before returning. It returns `false` for a missing key or a member with a live connection. For a deployment-wide removal, invoke it on each tracker that can own the hold.

The result of `select` must have a JSON form. A join whose data holds a BigInt, a cycle or a `toJSON` that throws is refused on its own: `join()` throws a `TypeError` that names the field, the bundled subscribe hook answers `INTERNAL_ERROR`, and the other members are not affected. Convert such values, for example `dbId: String(u.dbId)`.

Presence options follow the [option rules](#option-rules): `binary` must be a boolean, `transient` and `clientUpdateFields` must be arrays of strings, `select` must be a function when given, and `heartbeat`, `topicThrottle` and `grace` stop at the 2147483647 ms timer ceiling.

#### Which request publishes a diff?

For automatic delivery, a presence tracker uses one timer to publish pending changes across its topics. The first change to start that timer supplies the platform and async context for the entire flush. A leave after a reconnect grace period starts in the context of the close. If another member's join has already started the timer, the leave goes out with that join in the join's context, even for a different topic. Use the keys in `joins` and `leaves` to identify the members who changed. The request trace identifies the flush.

Calling `flushDiffs()` yourself publishes pending changes in the caller's context through the tracker's first platform.

#### Repeated joins

Each join sends the roster to the client and announces the member to the room.
`presence.hooks.subscribe` therefore paces joins separately from snapshot requests.
It uses the same `snapshotRateLimit` settings but raises the join token budget to
at least `maxTopicsPerConnection` (default 100). A new page or reconnect can
join all 100 rooms at once with the defaults.

With a nonzero cooldown, each socket can start at most 4,096 distinct joins
before the first cooldown expires, even with more tokens. The queue holds
twice the join burst in distinct topics, with a minimum of 512 and a maximum
of 4,096. When the queue is full, the plugin drops further joins that need
to wait. The base subscription still works, but the client stays out of
that roster until a new join succeeds.

For example, suppose a fresh socket requests as many distinct topics as
`maxTopicsPerConnection` allows at the same instant. With 10,000 topics and
the default pacing, the queued joins run after 250 ms. The plugin does
not retry the 1,808 dropped joins.

| Topics requested | `snapshotRateLimit` | Joined at once | Queued | Dropped |
| ---: | --- | ---: | ---: | ---: |
| 100 | default | 100 | 0 | 0 |
| 10,000 | default | 4,096 | 4,096 | 1,808 |
| 10,000 | `{ cooldownMs: 0 }` | 10,000 | 0 | 0 |
| 10,000 | `false` | 10,000 | 0 | 0 |

A zero cooldown keeps the token budget. `snapshotRateLimit: false` disables
pacing for both snapshots and joins. Neither changes the membership limit.

By default, leaving and rejoining a room within 250 ms of the last join makes
the new join wait at least for the rest of that cooldown. Fields set by
`presenceUpdate` or `presence.update` while it waits appear with the join, up
to one update's limit (`maxFieldsBytes`). Leaving before then cancels the join.
A direct `presence.join()` bypasses pacing. In a custom `subscribe` hook,
refuse unknown topics and call `presence.hooks.subscribe(ws, topic, ctx)`
for the rest.

#### Binary wire mode

Presence uses the **binary wire** by default for clients advertising `presence.protocol:1`. The server encodes each `state`, `diff` or `heartbeat` once for all binary subscribers. Roster entries carry length-prefixed JSON values. Diffs with field-level `updates` use a compact binary object for the changes. The `presence()` store receives the same `{ event, data }` on both transports. Other clients receive JSON, and a frame the codec cannot represent falls back to JSON. Use `createPresence({ binary: false })` to force JSON for everyone. See the cursor plugin for the underlying `platform.publishWire` and `registerWireCodec` APIs.

**Measured:** In the 2026-08-02 live-compression sample, 50-entry presence
state/heartbeat frames were 5.9-6.9% smaller with the shared compressor and
11.9-12.9% smaller with dedicated compressors. A 500-entry heartbeat was
0.8-2.4% smaller. A one-entry diff was 35.6% smaller with the shared compressor
but 5.4% larger with dedicated context takeover, so no blanket reduction is
claimed for every presence frame.

**Conditions:** Live local uWS plus a `ws` client negotiating
permessage-deflate; TCP bytes per frame and the runner's fixed roster corpus, on
Node 24.13.1, Windows 10.0.26200, and an AMD Ryzen 9 9950X3D. Proxy, TLS,
payload, and compression history can change the result.

**In the adapter repository**, run `node bench/ws-compression-ab.mjs` and preserve every mode,
including rows where binary is larger.

Use it on the client:

```svelte
<!-- src/routes/room/+page.svelte -->
<script>
  import { on } from 'svelte-adapter-uws/client';
  import { presence } from 'svelte-adapter-uws/plugins/presence/client';

  const messages = on('room');
  const users = presence('room');
</script>

<aside>
  <h3>{$users.length} online</h3>
  {#each $users as user (user.id)}
    <span>{user.name}</span>
  {/each}
</aside>

<!-- Reading $messages is what joins the room. -->
{#if $messages}<p>{$messages.data.text}</p>{/if}
```

Use `presence.list()` in load functions for SSR:

```js
// +page.server.js
import { presence } from "#lib/server/presence.js";

export async function load() {
  return { users: presence.list("room"), online: presence.count("room") };
}
```

#### Server API

```js
import { createPresence } from "svelte-adapter-uws/plugins/presence";

const presence = createPresence({
  key: "id", // field for multi-tab dedup (default: 'id')
  // Explicit public-field allowlist; omit `select` to publish only a safe key.
  select: (userData) => ({ id: userData.id, name: userData.name }),
  heartbeat: 30_000, // broadcast every 30s (default: 30000; 0 disables it - pair with client maxAge: 0)
});

presence.hooks; // ready-made { subscribe, unsubscribe, close } hooks
presence.join(ws, topic, platform); // add user to topic now, without the limit on repeated joins
presence.leave(ws, platform); // remove from all topics (call from close hook)
presence.releaseHeld(topic, key); // end one local grace-held membership
presence.sync(ws, topic, platform); // send snapshot without joining (for observers)
presence.list(topic); // current user data array
presence.count(topic); // unique user count
presence.flushDiffs(); // drain buffered diff publishes synchronously
presence.clear(); // reset everything (stops heartbeat timer)
```

#### Wire format

The plugin emits three frame types on the `__presence:{topic}` channel:

- `{event: 'state', data: {[key]: meta}}` - full snapshot, sent to a single connection on join or sync.
- `{event: 'diff', data: {joins: {[key]: meta}, leaves: {[key]: meta}}}` - changes, broadcast to all subscribers of the topic.
- `{event: 'heartbeat', data: {[key]: meta}}` - periodic full-roster refresh, broadcast every `heartbeat` ms (30 s default). Carries a `{userKey: data}` map so a client whose entry aged out of its local `maxAge` sweep can re-add it from the heartbeat alone, without waiting for the next `diff`.

Diffs are buffered in a microtask queue: multiple joins / leaves in the same tick collapse into one diff frame. Within a diff, `leaves` are applied first then `joins`, so an update (same key in both) ends with the user present using the new data. If a key cycles join then leave in the same tick, the diff carries only the latest op (`leave` wins).

The Redis-backed variant in the [extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) package emits the same three frame shapes, so the same client bundle works against either backend.

#### Client API

```js run
import { presence } from "svelte-adapter-uws/plugins/presence/client";

const users = presence("room");
// $users = [{ id: '1', name: 'Alice' }, { id: '2', name: 'Bob' }]
```

The client store defaults to a 90 s `maxAge` sweep: entries that haven't been refreshed by a heartbeat or `diff` / `state` inside the window are removed from the local map. With the server's 30 s default heartbeat, still-present users are refreshed three times per window and never flicker; ghost entries left over by silent server-side cleanup (cluster mass-disconnect, ungraceful client close) clear within one sweep window.

One second after the last reader of `presence(topic)` on the page is gone, the client unsubscribes from `__presence:{topic}` and gets no more changes of the list. This does not make the user leave: that follows the subscription to `topic` itself. When the page leaves `topic` and still shows the list, it [asks for the list again](#cursor-ephemeral-state).

For admin / audit views that want unbounded retention ("show every user who ever touched this topic"), opt out with `maxAge: 0`:

```js
const everyoneEver = presence("room", { maxAge: 0 });
```

To customize the window, set `maxAge` and the matching server `heartbeat` together (rule of thumb: heartbeat is one-third of `maxAge` or less, so a still-present user gets at least two refreshes per sweep window). They are one mechanism split across the two sides, which is why `heartbeat: 0` is only half a decision: presence diffs carry no sequence, so the heartbeat is the only thing that re-establishes a roster mid-session. Turn it off and a missed `join` or `leave` diverges silently until the client rejoins - and a client still on the default sweep empties its roster roughly 135 s after the last diff even when nothing was dropped, since the sweep has no counterpart that restores an entry. Complete the opt-out with `maxAge: 0` on every client (`createPresence` warns once when it sees `heartbeat: 0`), and accept that a dropped diff is then permanent:

```js
// Server: heartbeat every 60s
const presence = createPresence({ key: "id", heartbeat: 60_000 });

// Client: entries expire after 180s without a heartbeat refresh
const users = presence("room", { maxAge: 180_000 });
```

#### How multi-tab dedup works

If user "Alice" (key `id: '1'`) has three browser tabs open, `presence.join()` is called three times with the same key. The plugin ref-counts connections per key: Alice appears once in the list. When she closes two tabs, she stays present. Only when the last tab closes does the plugin broadcast a `leave` event.

If Alice's data changes between connections (for example she updates her avatar in one session and opens a fresh tab), `join()` detects the difference and broadcasts an `updated` event so other clients immediately see the new data. The `updated` event has the same shape as `join`: `{ key, data }`.

If no `key` field is found in the selected data (e.g. no auth), each connection is tracked separately.

The dedup key is read from the data the `select` callback returned, so a field the projection drops cannot dedup. The default `select` denylist covers the `key` field too, deliberately: the resolved key is broadcast as the roster key in every frame, so it must never be a secret. Naming a credential-shaped dedup key (`key: 'sessionId'`, `key: 'apiKey'`) logs a warning at startup and falls back to per-connection entries rather than publishing the value. Dedup on a non-secret identifier such as a user id, or pass an explicit `select` that returns the field if it genuinely is one.

#### Field-level updates and transient fields

`presence.update(ws, topic, fields, platform)` sets dynamic fields on the present user as a field-level delta - only fields whose value actually changed are merged into the user and broadcast in the next `diff` under `updates[key]`. A typing toggle sends `{ typing: true }`, not the whole user object. The update applies to the user (per dedup key), so any of a multi-tab user's connections may call it and every observer sees one change. An update where nothing changed is a no-op, and so is one for a connection that is not present on the topic, unless its [join waits](#repeated-joins).

Updates are bounded and identity-safe: a fields blob over `maxFieldsBytes` (default 8 KB, same shape as the cursor plugin's `maxDataBytes`) is dropped, a user's durable fields may not exceed the cumulative `maxTotalFieldsBytes` budget (default 64 KB - durable fields ride every future snapshot and heartbeat), and one connection may hold at most `maxTopicsPerConnection` presence memberships (default 100), which bounds the cross-topic multiplier. Topic-wide diffs are coalesced behind `topicThrottle` (default 16 ms); pass `0` only when the old next-tick latency is worth giving up the default rate bound. Server-reserved field names (the dedup key field, `id`, `role`, `__`-prefixed, `constructor`/`prototype`, credential-shaped names) are stripped so a client cannot overwrite the server-selected identity its peers see. The shared default denylist refuses field names longer than 64 UTF-16 code units before the memo looks them up or the matcher scans them. The identity-key guard compares names after lowercasing and removing everything except ASCII letters and digits. When the configured key has an empty result, such as `key: '用户'`, only its exact spelling is reserved by that rule; unrelated Unicode or punctuation names remain eligible for updates, subject to the other guards. Pass `clientUpdateFields: ['typing', 'selection']` to accept only an explicit allowlist (which is also the escape hatch for deliberately letting clients write a reserved name).

```js
// server
presence.update(ws, "room", { typing: true }, platform);
```

```svelte
<script>
  // client: the field is merged into the existing user object
  import { presence } from 'svelte-adapter-uws/plugins/presence/client';

  const users = presence('room');
</script>

{#each $users as u (u.id)}
  <span>{u.name}{#if u.typing} is typing...{/if}</span>
{/each}
```

A browser can push its own fields directly with `presenceUpdate(topic, fields)` from the presence client - no out-of-band RPC. It sends a `presence-update` frame that the server routes to the same `update()`. The connection must already be present on the topic (subscribed), so a push from a non-member is a silent no-op; whether a field is durable or transient is decided by the server config, not the caller.

```svelte
<script>
  import { presence, presenceUpdate } from 'svelte-adapter-uws/plugins/presence/client';

  const users = presence('doc-1');
  let idle;
  function stop() {
    clearTimeout(idle);
    presenceUpdate('doc-1', { typing: false });
  }
  // Set the typing flag as the user types, and end it 2 s after the last key.
  function onInput() {
    presenceUpdate('doc-1', { typing: true });
    clearTimeout(idle);
    idle = setTimeout(stop, 2000);
  }
</script>

<textarea oninput={onInput} onblur={stop}></textarea>
```

Fields named in the `transient` option belong to the connection that sent them last. A field that is set stays set, so send `false` or `null` when it ends. When that connection leaves the topic and the user still has another one, the server drops the field and everybody receives `null` for it, so a closed tab leaves no stuck indicator. Transient fields are broadcast live and repeated by the heartbeat, which repairs a client that missed a change. They are **excluded from the `state` snapshot and `list()`**: somebody who joins sees one with the next change or heartbeat. Identity fields (from `select`) and durable `update()` fields not listed in `transient` ride the snapshot normally.

```js
const presence = createPresence({
  key: "id",
  select: (ud) => ({ id: ud.id, name: ud.name }),
  transient: ["typing", "selection"], // end with the tab; never in the snapshot
});
```

The wire stays additive: a deployment that never calls `update()` sends the exact `{ joins, leaves }` diff as before, and an old client ignores the `updates` field. (The field-level `updates` map rides the JSON form; pure join/leave diffs keep the binary wire.)

#### Limitations

- **In-memory only.** Same as replay - server restart clears presence. On restart, clients reconnect and re-subscribe, so the list rebuilds within seconds.
- **Single-worker only.** Each worker tracks its own presence and publishes presence diffs and heartbeats locally (`relay: false`), never relaying them across workers. In clustered mode, each client sees only the members connected to its own worker, and one worker's heartbeats or leaves do not overwrite or remove members on another worker. Use Redis-backed presence in `svelte-adapter-uws-extensions` for cluster-wide presence.
- **Requires subscription.** A page must read the topic itself (`$messages` from `on()`, `crud()`, etc.) to be registered as present: that runs the server's `subscribe` hook. A page with `presence('room')` alone never appears in the list, and gets the list only where rooms are public. Once your app exports its own subscribe hook, or `upgrade` without `authorizeWireSubscribe: false`, the connection has to hold `room`. The [upgrade guide](./migrations/0.5-to-0.6.md#hold-the-topic-on-a-page-that-only-watches-a-room) lists the ways.

### Typed channels

Define message schemas per topic so event names and data shapes are validated at publish time. Catches typos and shape mismatches before they reach the wire - instead of silently sending garbage that the client ignores.

> **Authorization:** typed channels validate **shape**, not **identity**. A schema check that the payload has `{id, text, done}` does not prove the caller is allowed to publish on this channel. Gate the publish in your handler before invoking the channel. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/channels.js
import { createChannel } from "svelte-adapter-uws/plugins/channels";

export const todos = createChannel("todos", {
  created: (d) => ({ id: d.id, text: d.text, done: d.done }),
  updated: (d) => ({ id: d.id, text: d.text, done: d.done }),
  deleted: (d) => ({ id: d.id }),
});
```

Each event maps to a validator function. The function receives the raw data and returns the validated (and optionally transformed) output. Throw to reject.

With Zod (or any library that exposes `.parse()`):

```js
import { z } from "zod";
import { createChannel } from "svelte-adapter-uws/plugins/channels";

const Todo = z.object({ id: z.string(), text: z.string(), done: z.boolean() });

export const todos = createChannel("todos", {
  created: Todo,
  updated: Todo,
  deleted: z.object({ id: z.string() }),
});
```

#### Server API

```js
import { todos } from "#lib/server/channels.js";

// In a form action or API route:
export async function POST({ request, platform }) {
  const data = await request.json();
  const todo = await db.save(data);

  todos.publish(platform, "created", todo); // validates, then publishes
  todos.publish(platform, "typo", todo); // throws: channel: unknown event. Check the configured events list.
  todos.publish(platform, "created", {}); // throws: channel: event validation failed. (if the validator rejects)
}
```

| Method                                    | Description                               |
| ----------------------------------------- | ----------------------------------------- |
| `channel.publish(platform, event, data)`  | Validate and broadcast to all subscribers |
| `channel.send(platform, ws, event, data)` | Validate and send to a single connection  |
| `channel.topic`                           | The topic string                          |
| `channel.events`                          | Array of valid event names                |

Validators can strip private fields before publishing. If your validator returns `{ id, text }` but the input had `{ id, text, secret }`, only `id` and `text` reach clients.

#### Client API

The client wrapper is optional - it catches event name typos on the receiving side too.

```svelte
<script>
  import { channel } from 'svelte-adapter-uws/plugins/channels/client';

  const todos = channel('todos', ['created', 'updated', 'deleted']);

  const all     = todos.on();          // all events (same as on('todos'))
  const created = todos.on('created'); // filtered  (same as on('todos', 'created'))
  const typo    = todos.on('craeted'); // throws Error immediately
</script>
```

The `events` array is optional. Without it, `.on()` works exactly like the regular `on()` with the topic pre-filled - no validation, just convenience.

You can still use `crud()`, `lookup()`, `latest()`, etc. directly with the topic string. The client channel is purely additive.

#### Limitations

- **Runtime only.** The validation happens at publish/send time, not at compile time. TypeScript generics give you autocomplete for event names, but data shape checking is runtime.
- **No dependency on Zod.** The plugin accepts any validator function or any object with a `.parse()` method. You bring your own validation library (or use plain functions).

### Throttle/debounce

Per-topic publish rate limiting. Wraps `platform.publish()` to coalesce rapid-fire updates (mouse position, typing indicators, live metrics). Sends the latest value at most once per interval. No timers to manage yourself.

Two modes:

- **`throttle(ms)`** - sends immediately on first call (leading edge), then at most once per interval (trailing edge). Latest value wins within each interval.
- **`debounce(ms)`** - waits until no calls for the full interval, then sends the latest value. Each new call resets the timer.

> **Authorization:** throttle/debounce shape outbound publish rate, nothing else. The plugin does not check who is publishing or whether they are allowed to. Gate the publish in your handler. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/rate-limiters.js
import { throttle, debounce } from "svelte-adapter-uws/plugins/throttle";

export const cursors = throttle(50); // at most once per 50ms per topic
export const search = debounce(300); // wait for 300ms of silence

// Both factories accept an optional second argument with a `maxTopics`
// cap on the active topic registry (default 1_000_000). When the cap is
// reached, the oldest insertion-order topic is flushed (its pending
// value publishes immediately) and dropped before the new topic is
// inserted. `maxTopicLength` (default 256) is the longest topic name:
// publish() throws for a longer one.
export const scores = throttle(50, { maxTopics: 10_000 });
```

#### Usage

```js
// src/hooks.ws.js
import { cursors, search } from "#lib/server/rate-limiters.js";

// One snapshot of everybody goes out per interval, so no user's last
// position is lost to another user's move.
const positions = new Map(); // userId -> { x, y }

export function message(ws, { data, platform }) {
  const { id } = ws.getUserData();
  const msg = JSON.parse(Buffer.from(data).toString());

  if (msg.type === "cursor") {
    positions.set(id, { x: msg.x, y: msg.y });
    cursors.publish(platform, "cursors", "all", Object.fromEntries(positions), { seq: false });
  }

  if (msg.type === "search") {
    // One topic per user: each user's last query is answered, to that user only.
    // Let nobody else subscribe to it.
    search.publish(platform, "search:" + id, "query", { q: msg.q }, { seq: false });
  }
}

export function close(ws, { platform }) {
  if (positions.delete(ws.getUserData().id))
    cursors.publish(platform, "cursors", "all", Object.fromEntries(positions), { seq: false });
}
```

With [several workers](./clustering.md) `{ seq: false }` is required. Without it
`throttle()` throws, and what `debounce()` holds back never goes out. Each worker also has
a `positions` map of its own here, so their lists would replace each other on the page. The
[cursor plugin](#cursor-ephemeral-state) sends shared cursors per user and works with
several workers.

Rate limiting is per-topic. If you call `cursors.publish()` for topics `'room-a'` and `'room-b'`, each topic has its own independent timer.

If `platform.publish()` throws on a timer or when the limiter evicts a topic, the limiter reports [`throttle.publish-failed`](./errors.md#adapter-err-throttle-publish) once through the operational event sink. An immediate publish or explicit `flush()` throws back to the caller.

The limiter stays within `maxTopics` also when a send caused by an eviction publishes to the same limiter again. One publish sends at most 64 evicted values itself, and the others follow within one interval. Only when more than `maxTopics` of them wait (or 10,000, if that is more) are the oldest dropped, which `throttle.publish-failed` reports. That takes code that publishes several new topics from every send.

#### API

| Method                                          | Description                                    |
| ----------------------------------------------- | ---------------------------------------------- |
| `limiter.publish(platform, topic, event, data, options?)` | Publish with rate limiting. `options` go to `platform.publish()` |
| `limiter.flush()`                               | Send all pending immediately, clear all timers |
| `limiter.flush(topic)`                          | Send pending for one topic                     |
| `limiter.cancel()`                              | Discard all pending, clear all timers          |
| `limiter.cancel(topic)`                         | Discard pending for one topic                  |
| `limiter.interval`                              | The configured interval in ms                  |

#### How throttle works

```
t=0    publish({x:0})  --> sends immediately (leading edge)
t=10   publish({x:1})  --> stored (latest)
t=30   publish({x:2})  --> stored (overwrites x:1)
t=50   [timer fires]   --> sends {x:2} (trailing edge)
t=60   publish({x:3})  --> stored
t=100  [timer fires]   --> sends {x:3}
t=150  [timer fires]   --> nothing pending, goes idle
t=200  publish({x:4})  --> sends immediately (new leading edge)
```

#### How debounce works

```
t=0    publish({q:"h"})      --> stored, timer starts
t=80   publish({q:"he"})     --> stored, timer resets
t=160  publish({q:"hel"})    --> stored, timer resets
t=260  [timer fires, 100ms]  --> sends {q:"hel"}
```

#### Limitations

- **Server-side only.** No client component - the client receives messages at the throttled rate naturally.
- **One publisher per topic.** A topic holds one pending value. If several users publish to it, one user's value replaces another's, and a user who stops can stay at an old value on every screen. Publish an aggregate, or give each user a topic.
- **Latest value only.** Intermediate values within an interval are discarded, not queued. If you need every message delivered, don't throttle.
- **One timer per worker.** With several workers each one holds back and sends its own last value, so a page can get a value per worker and interval.
- **Timer-based.** Uses `setTimeout` internally. Precision depends on Node.js event loop load (typically < 1ms drift).

### Rate limiting

Fixed-window rate limiter for inbound WebSocket messages. Protects against spam, abuse, and runaway clients. Supports per-IP, per-connection, or custom key extraction, with optional auto-ban when a bucket is exhausted.

The allowance refills in full at each interval boundary (fixed window, not token bucket): a client can fire a full window of messages at the end of one interval and another full window at the start of the next - up to 2x `points` inside a short seam. If burst smoothness matters, prefer a smaller `points` / `interval` pair with the same average rate (e.g. `points: 5, interval: 500` instead of `points: 10, interval: 1000`).

Different from throttle - throttle shapes **outbound** publish rate, rate limiting protects **inbound** against abuse.

> **Authorization:** rate limiting is anti-abuse, not authorization. A bucket-exhaustion check answers "is this caller flooding?", not "is this caller allowed?". Identity-based access checks (role, ownership, tenant) still live in your handler. The two layers compose: gate auth first, then meter. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/ratelimit.js
import { createRateLimit } from "svelte-adapter-uws/plugins/ratelimit";

export const limiter = createRateLimit({
  points: 10, // 10 messages
  interval: 1000, // per second
  blockDuration: 30000, // auto-ban for 30s when exhausted
});
```

#### Usage

```js
// src/hooks.ws.js
import { limiter } from "#lib/server/ratelimit.js";

export function message(ws, { data, platform }) {
  const { allowed, remaining, resetMs } = limiter.consume(ws);
  if (!allowed) return; // drop the message

  // ... handle message normally
}
```

#### API

| Method                        | Description                                                                                                                                                                                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limiter.consume(ws, cost?)`  | Deduct tokens (cost must be >= 0, defaults to 1), returns `{ allowed, remaining, resetMs }`                                                                                                                                                                                                   |
| `limiter.reset(key)`          | Clear the bucket for a key. The key names a bucket exactly as `consume` names a `keyBy` result: a number is its string form and `null` is the bucket every caller without a key shares (so `ban(null)` bans all of them at once); `undefined` throws, since it is usually a missing field (pass `keyBy(ws) ?? null` for a keyBy result), and so do an object, a function or a symbol (under `budget: 'tenant'` the key is not read) |
| `limiter.ban(key, duration?)` | Manually ban a key for `duration` ms (defaults to `blockDuration`, or 60 000 ms when `duration` is omitted or `undefined`; pass `undefined` before `tenantId` to use the default for a tenant). Any provided `duration` must be a positive finite number within the safe timestamp range (`TypeError` for non-numbers including `null` and strings, `RangeError` for `<= 0`, `NaN`, `Infinity`, or timestamp overflow). A ban leaves the window alone: afterwards a running window keeps its points and refill time, and any other key starts a fresh one. Banning a key the limiter has not seen is an insert, so at `maxBuckets` it evicts another key's bucket - an app that bans ids supplied by the traffic it is defending against therefore lets that traffic force one eviction of another client's rate-limit state per ban |
| `limiter.unban(key)`          | Remove a ban (the window is untouched). Takes `(key, tenantId?)`; extra arguments throw `TypeError` |
| `limiter.clear()`             | Reset all state. `clear(tenantId)` drops only that tenant's buckets; an empty or non-string id throws rather than clearing every tenant                                                                                                                                                   |

`reset`, `ban`, `unban` and `clear` take an optional trailing tenant id when a `tenant` resolver or adapter attribution scopes the buckets, so a tenant's calls touch only that tenant's buckets. Pass the id `consume` scoped the connection with (the `tenant` resolver's answer, or the adapter's attribution), so banning the connection's `keyBy(ws) ?? null` with it hits exactly that connection's bucket; for `reset`, `ban` and `unban`, no id (`null`, `undefined` or an empty string) is the unscoped namespace, any other id must be a string without NUL, and under `budget: 'tenant'` the id is required. `clear()` with no id or `null` clears everything, and `clear('')` throws. Bucket names reported to `onEvict` are not admin keys: a tenant-scoped, NUL-leading, no-key or connection name passed back addresses a different bucket. With `keyBy: 'connection'` no admin key reaches a connection's bucket.

#### Options

| Option           | Default     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `points`         | _required_  | Tokens per interval (positive integer)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `interval`       | _required_  | Refill interval in ms                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `blockDuration`  | `0`         | Auto-ban duration in ms when exhausted (0 = no auto-ban). Windows and bans end on the exact wall clock; `resetMs` can be up to a second too long until two seconds before the end                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `keyBy`          | `'ip'`      | `'ip'`, `'connection'`, or `(ws) => string`. A number (or other primitive) from the function is keyed by its string form, so `42` and `'42'` share a bucket; `undefined` or `null` puts the call in one shared no-key bucket (apart from the strings `'undefined'` and `'null'`); an object, function or symbol is refused on `consume`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tenant`         | -           | `(ws) => id \| null`, an optional per-connection tenant resolver. When set, the bucket key is scoped by the returned id so two tenants sharing an IP, connection or custom key get independent buckets. Return `null`/`undefined` (or an empty string) for an unscoped connection; any other answer must be a string without NUL, or `consume` throws. When omitted, the limiter reads the tenant id the adapter resolved from the handler module's `attribution` export; with neither, the deployment stays byte-identical single-tenant                                                                                                                                             |
| `budget`         | `'principal'` | What one bucket's allowance covers inside a tenant's namespace: `'principal'` gives each resolved key its own bucket; `'tenant'` keys the bucket by the tenant id alone, so all of a tenant's principals draw from one shared allowance. Under `'tenant'`, a connection with no tenant id (no `tenant` resolver and no adapter attribution) throws from `consume` - a shared bucket for every id-less connection would be one global bucket, which is not what the option means                                                                                                            |
| `maxBuckets`     | `1_000_000` | Hard cap on retained buckets. Above 1,000 buckets a sweep of expired entries runs first, at most once per second; the hard cap protects against sustained DDoS where every entry is unexpired. At the cap an insert evicts the least active bucket of a sample, where activity is the allowance drawn across the current window and the one before it. A bucket serving a ban is taken only when every sampled candidate is banned, and then it is the most recently placed ban of that sample - so the oldest ban in the map is never the one evicted, but a newer one can be, since the choice sees a sample rather than the whole map |
| `evictionSample` | `16`        | How many buckets an eviction inspects before choosing its victim. The whole map is inspected when it holds fewer entries than this                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `onEvict`        | -           | `({ key, banned }) => void`, called once per eviction, after the call that triggered it has finished deciding. `key` is the stored bucket name: the key, or `'\0' + tenantId + '\0' + key` when it is tenant-scoped (the tenant id alone under `budget: 'tenant'`). A key starting with a NUL appears with two more NULs in front, the no-key bucket as a lone `'\0'` and a `'connection'` bucket as `'\0\0conn:<n>'`, so no two buckets share a name whatever the keys are. `banned: true` means every sampled candidate was still serving a ban, so enforcement state had to be dropped - alert on it: the cap is too small for the number of bans in flight                                                                                                                                                                                                               |

With `keyBy: 'ip'` (default), the limiter reads `userData.remoteAddress`, `.ip`, or `.address`. With `keyBy: 'connection'`, each WebSocket gets its own bucket. Pass a function for custom grouping (e.g. by user ID or room).

#### IPv6 visitors

With `keyBy: 'ip'` a visitor with IPv6 is counted by network, as in the adapter's built-in limits: a global address by its /64, a 6to4 address by its /48. One home line, phone or server holds all of those addresses, so a limit per address would hold nobody back. IPv4, IPv4-mapped, NAT64, Teredo and link-local addresses keep a budget each. `reset`, `ban` and `unban` apply the same rule, so `ban(address)` bans the network.

- **Many people in one network.** An office or campus often has one /64 and then shares a budget and a ban, as it does behind one IPv4 address. Count signed-in users by their id, or go back to single addresses on a network you trust with `keyBy: (ws) => ws.getUserData().remoteAddress`.
- **One person with many networks.** Some providers hand a customer a /56 or a /48, which the address does not show. Give a login a limit per account as well.
- **Keys you build yourself.** The result of a `keyBy` function is used as it is, and so is text around an address such as `'login:' + address`: an IPv6 visitor gets a new budget with every address. Use a separate limiter with `keyBy: 'ip'` instead.
- **Explicit keys that are not addresses.** On a limiter with `keyBy: 'ip'`, a key that reads like an IPv6 address is cut as well, for example `feed::42` or `aa:bb:cc:dd:ee:ff:00:11`. Pass a `keyBy` function to a limiter that counts such keys.

Rate limit options follow the [option rules](#option-rules); `blockDuration`, `keyBy`, `tenant` and `budget` take their defaults for `null`.

#### Attribution and tenant fair-share

The handler module (the one exporting `upgrade`/`open`/`message`/`close`) may also export `attribution(user)`, where `user` is `ws.getUserData()` - the identity your `upgrade` hook established, never the wire. The adapter resolves it once per connection at open, before your `open` hook, validates each present field (`tenantId`, `principalId`, `entitlement`; each `[a-zA-Z0-9_-]`, at most 64 chars), freezes the result, and stores it for the connection's life; read it anywhere with `attribution(ws)` from `svelte-adapter-uws/connection`. A throwing or invalid resolver refuses the connection at open (close `1008`, one logged [`ADAPTER-ERR-ATTRIBUTION`](./errors.md#adapter-err-attribution) line) rather than silently admitting it unattributed; returning `null` means unattributed and is always fine.

```js run
// src/hooks.ws.js - runs once per connection at open, over the userData
// your upgrade hook returned.
export function attribution(user) {
  return { tenantId: user.orgId, principalId: user.userId };
}
```

The limiter then distinguishes two kinds of scoping. **Namespace** scoping (any tenant source) keeps tenants' buckets and admin ops apart - but a tenant with many principals still gets many buckets. **Budget** scoping (`budget: 'tenant'`) additionally makes all of a tenant's principals draw from one shared allowance, so a tenant cannot outgrow its share by adding connections. Which layer owns the namespace and the budget for every abuse-relevant surface (this plugin, message admission, the Redis limiters, realtime's per-ctx limits, backpressure) is contracted in [docs/tenancy.md](./tenancy.md).

**Eviction is not a reset, and it is not a ban amnesty.** At `maxBuckets` an insert reclaims a slot from the least active bucket of a rotating sample, measured over the current window and the one before it. A bucket serving a ban is taken only when every sampled candidate is banned, and then it is the most recently placed ban of that sample. The rule is sample-local - an eviction inspects `evictionSample` buckets, not the whole map - so read what it guarantees at the far end: the ban placed longest ago is never the victim, and a flood minting identities, which can only add newer bans, cannot clear the oldest ban in the map (that needs an eviction able to compare two entries, so `evictionSample: 1` or a one-bucket cap simply takes the entry it lands on). It is not a promise that a ban always survives. A saturated map has to drop one ban to admit any new key, the one it drops is only the newest of the buckets that eviction walked, and traffic that first fills the map with its own bans can then have a ban placed after those churned out. Every such drop is reported through `onEvict` with `banned: true`, and sizing `maxBuckets` above the number of bans you expect in flight is what actually keeps enforcement intact.

#### Limitations

- **Server-side only.** No client component needed.
- **In-memory.** Each worker keeps its own buckets. A client with several connections can use the configured points once per worker. For a single budget across workers or replicas, use the Redis rate limiter in [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions).
- **Lazy cleanup.** Expired buckets are swept when the internal map exceeds 1000 entries.
- **Fixed-window seam burst.** Refills happen in full at each interval boundary, so up to 2x `points` can pass inside a short seam across a boundary (e.g. 9 accepted messages in ~1s at `points: 5, interval: 1000`). The adapter core's upgrade limiter uses a sliding window to avoid this; this plugin keeps the simpler fixed-window model.

### Cursor (ephemeral state)

Lightweight fire-and-forget broadcasting for transient state - mouse cursors, text selections, drag positions, drawing strokes. Built-in throttle with trailing edge ensures the final position always arrives. Auto-cleanup on disconnect.

> **Authorization:** the cursor plugin broadcasts whatever the caller publishes to whoever is subscribed to the topic. It does not gate topic-subscribe or topic-publish. The `select` callback chooses which fields of the publisher's userData to attach to the broadcast - it does not authorize. If a cursor topic should be limited (e.g. `doc:42` -> only doc-42 collaborators), enforce that in your subscribe/publish handler. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/cursors.js
import { createCursor } from "svelte-adapter-uws/plugins/cursor";

export const cursors = createCursor({
  throttle: 16, // per-cursor: at most one broadcast per 16ms (~60 Hz)
  topicThrottle: 16, // per-topic: coalesce all movers into one frame per 16ms
  select: (userData) => ({
    id: userData.id,
    name: userData.name,
    color: userData.color,
  }),
  // maxConnections: 1_000_000 (default) - hard cap on tracked connections
  // maxTopics:      1_000_000 (default) - hard cap on active topics and per-subscriber viewports
  // maxMovers:      64 (default) - most cursors one topic delivers per tick
});
```

Without `select`, cursor broadcasts attach only an own `id` whose value is a
string or finite number. Names, colors, avatars, roles, and other metadata are
omitted. Add an explicit selector for the public display fields your cursor UI
needs. As with presence, an explicit selector is the application's policy
override and its result is not redacted.

Both `throttle` and `topicThrottle` default to 16 ms (~60 Hz). For a 120 Hz demo, halve them to 8. To disable per-topic coalescing entirely (every broadcast goes straight out), pass `topicThrottle: 0`. The two cap options bound internal Maps that grow with client behaviour; each subscriber also retains at most `maxTopics` viewport rectangles, replacing the oldest on a new report at capacity. Eviction at cap drops the oldest insertion-order entry; for `maxTopics` the dropped topic's pending timers (per-cursor and topic-coalesce) are cleared first.

`topicThrottle` is the bandwidth lever for crowded rooms: rather than fan out one frame per cursor per tick, the server emits one `bulk` array per topic per window carrying every cursor that moved in that window. Bandwidth per peer scales with active-mover count, not with mover-count times per-mover rate.

`maxMovers` (default 64) bounds the other factor of a crowded room's fan-out. Each tick a topic delivers at most that many cursors, so a tick costs at most `maxMovers` positions times the subscriber count, however many sockets move at once. Nothing is dropped past the limit: the extra movers stay queued in arrival order with only their latest position and go out on the following ticks, so in a room of 200 simultaneous movers each cursor updates about every fourth tick instead of every tick. A mover that moves again keeps its place in the queue. `stats().moversDeferred` counts mover-ticks held back (a mover held for three ticks counts three). The bound is per tracker, so per process: each worker running its own tracker bounds its own ticks. Pass `Infinity` to remove the bound; with `topicThrottle: 0` there is no tick, so it does not apply, and an explicit finite `maxMovers` there logs a one-time warning. Backpressure and viewport culling below stay opt-in at every room size: both run a per-subscriber walk that costs more than the shared frame, and culling only helps clients that report a viewport.

Cursor options follow the [option rules](#option-rules): `binary`, `dictionary`, `viewport.enabled` and `backpressure.enabled` must be booleans, `throttle` and `topicThrottle` stop at the 2147483647 ms timer ceiling, and an unknown key inside `viewport` or `backpressure` is named in the warning too.

#### Cutting cursor volume (opt-in reducers)

`topicThrottle` shrinks each frame; three opt-in reducers cut volume further - one at ingest, two at fan-out:

```js
export const cursors = createCursor({
  minMove: 1, // jitter filter: drop a move smaller than 1 unit (here: exact repeats)
  viewport: true, // viewport culling, defaults (shorthand for { enabled: true })
  backpressure: true, // backpressure drop, default 1 MiB cap
  // viewport: { enabled: true, padding: 256, cell: 256 } to tune
  // backpressure: { enabled: true, maxBufferedBytes: 1024 * 1024 } to tune
  // position: (data) => data.at if the coordinates are nested, here in `at`
});
```

All three default off and are independent. `viewport: true` / `backpressure: true` are shorthand for `{ enabled: true }`; setting a tuning key (`padding`, `cell`, `maxBufferedBytes`) without `enabled` throws rather than silently doing nothing.

**Jitter filter (`minMove`)** drops a cursor move at ingest - before it reaches the flush - when it hasn't moved at least `minMove` (Chebyshev distance in `x`, `y` and `z`, in the units `position` returns) or turned at least 0.01 radians (`yaw` or `pitch`) from the **last broadcast** position, so a burst of wobble around a point is never fanned out. When movement then stops, the final resting position goes out once - even if it is within `minMove` of the last broadcast - so a still cursor is never left stranded at a stale point (an exact repeat stays dropped: nothing goes out when the data is unchanged). After a real move that takes `throttle` ms, and after a longer trembling 100 ms of quiet, or twice `throttle` if that is more. It is off by default (`0`); for integer-pixel cursor data `minMove: 1` drops exact-repeat frames at no visual cost, and `2`-`4` suppresses sub-pixel wobble from high-DPI input. Pick the value for your coordinate scale (1 board unit can be many on-screen pixels when zoomed in), which is why there is no default. A dropped frame is still kept as the latest value, so `list()` / `snapshot()` (SSR, late joiners) see the true current position.

**Viewport culling** pairs with the client's `cursor(topic, { viewport })` (see Client usage below). A subscriber that reports its visible region receives only the cursors moving inside it (widened by `padding`, in board units, so a cursor just off-screen is already present when the user pans toward it; the overscan grows with `1 / zoom` when zoomed out). It also gets the first position of a cursor that leaves the region, so nobody stays painted at its edge, and nothing of the way beyond. When the region changes, the subscriber gets the last position of every cursor that moved since the last such frame, at most ten times a second. So people who rest there appear after scrolling, with `maxAge` for that time. While somebody in the room reports a region, `snapshot()` sends the positions that went out last, and a move that still waits for its flush follows with it. A subscriber that never reports a viewport is treated as **whole-board and is never culled** - culling is opt-in per subscriber and can never blank a board. The traffic reduction is the workload's actual in-view subset, so measure it with `cursors.stats().culledEntriesDropped` rather than assuming a multiplier. That number has the positions a subscriber gets after scrolling taken off again. On a big board somebody who scrolls all the time can cost as much as an unculled subscriber. `position` returning `null` (or throwing) opts a single frame out of culling - it is delivered to everyone - so a coordinate-less frame is never culled to nothing.

> **Coordinate space.** The reported viewport rect and your `move()` data must be in the **same** space - the board's. A scroll container reports `{ x: scrollLeft, y: scrollTop, w: clientWidth, h: clientHeight }` (board coordinates), so a `move()` that sends raw `e.clientX/clientY` (screen coordinates) will be culled away as soon as the user scrolls. Send board coordinates: `move('board', { x: e.clientX + board.scrollLeft, y: e.clientY + board.scrollTop })`, or report a screen-space rect if you send screen coordinates. Getting this wrong is the one way culling can hide cursors.

**Backpressure** reads each subscriber's queued bytes (`platform.bufferedAmount`) and skips one whose queue exceeds `maxBufferedBytes` for the current flush. Cursors are latest-value, so a skipped subscriber never gets a backlog: within 100 ms after its queue is short again it gets the last position of everybody who moved meanwhile, also when nobody moves any more. A stalled consumer's write queue can never exceed the cap plus one frame with all cursors of the room. It is independent of culling: enable it alone to get the memory bound without viewport reporting.

Culling and backpressure walk the topic's local subscribers once per production flush. With `CLUSTER_WORKERS` every worker gets all moves and decides for its own connections, so a viewer gets the same on each of them, and `cursors.stats()` counts per worker. Between several servers use the cursor of [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions), which has the same options. Do not let its bus carry the channel of this one (`allowSystemTopics: true` together with `binary: false`): a viewer who scrolls can then get an old position until that cursor moves again. The jitter filter runs at ingest. A viewport-enabled topic stays on shared C++ fan-out until a subscriber reports a viewport. Keep `topicThrottle` above zero (the default) when using culling or backpressure so coalescing can group updates before the walk. With `topicThrottle: 0` each update triggers a separate walk.

**Is it working?** `cursors.stats()` exposes `viewportsReported`, `perSubscriberFlushes`, `bpSkips`, `culledEntriesDropped`, and `jitterDropped` (moves the `minMove` filter dropped at ingest; `0` unless `minMove > 0`). If culling seems to do nothing, read them in order: `viewportsReported === 0` means no client is reporting a viewport (you forgot `cursor(topic, { viewport })`, or the element is unmounted); `viewportsReported > 0` but `culledEntriesDropped` at 0 or less means clients report but nothing is saved - they scroll all the time, or, more often, a coordinate-space mismatch (see above) or a `position` extractor returning `null` for your data shape. `remove` (a cursor leaving) is always broadcast to everyone, so a departing cursor is never stuck on a culled screen.

#### Wire shape

Position frames carry the key and coordinates. Membership frames carry the user's metadata. The in-memory tracker confirms its live members every 30 seconds, including users who are holding still. A confirmation repairs a missed join without changing the last position or its age. If a removal goes missing, the client releases the unconfirmed membership after 90 seconds, on its next 30-second sweep.

| Event     | Payload              | Sent by                                                  |
| --------- | -------------------- | -------------------------------------------------------- |
| `catalog` | `[{key, user}, ...]` | `snapshot()` - initial roster to a single new subscriber |
| `join`    | `{key, user}`        | first `update()` on a (ws, topic) pair                   |
| `update`  | `{key, data}`        | single-mover position frame                              |
| `bulk`    | `[{key, data}, ...]` | multi-mover coalesced position frame                     |
| `remove`  | `{key}`              | Close, explicit removal, capacity eviction or tracker reset |
| `roster`  | `[{key, user}, ...]` | Periodic confirmation of local tracker members           |

The in-memory tracker marks its own join and catalog entries with `renew: true`. These membership frames and the periodic confirmations use JSON. The tracker spreads confirmations across timer callbacks when a worker hosts many rooms or a room needs several roster frames. Each tracker confirms only its own keys. In a multi-worker cluster, each worker's initial `snapshot()` sends a `catalog` containing only that local worker's movers; an observer subscribing after a mover joined on another worker sees that remote mover when its worker's next 30-second `roster` confirmation arrives (and receives live positions once that mover moves). On removal, eviction or `clear()` it releases its local state even if the transport rejects a removal notice. If confirmations stop for 90 seconds (measured by the client's monotonic clock so wall-clock jumps do not expire live members), the observer discards that key and its position on its next 30-second sweep. If the mover is still present, the next confirmation restores its metadata. Its next move or a fresh snapshot restores its position, including on the canvas. A backend using the original join and catalog entries continues to control their lifetime with remove and snapshot events. The cluster-aware [extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) Redis-backed cursor speaks the same wire format, so the same client bundle works against either backend.

#### Binary wire mode

Cursor positions ride a compact **binary wire** by default. An event supported by the negotiated codec is encoded as a binary topic frame. Other events use JSON. This is fully transparent: `cursor()` / `move()` are unchanged, the store still yields `Map<key, { user, data }>`, and the decode happens in the framework before your code sees the event.

The binary wire forms, negotiated per connection by capability:

- **Full-string keys (`cursor.protocol:2`, schema 1).** Every frame carries each cursor's key string. A 221-cursor coalesced `bulk` measured **82.9% smaller** than JSON with a **4.1x faster** decode.
- **Short-id dictionary (`cursor.protocol:3`, schema 2), the default for capable clients.** Each cursor key is announced once, then referenced by a 1-2 byte per-connection id, so the key bytes leave the wire after the first frame and the decoder resolves the id from a cached map - **no per-entry string decode**. For realistic clustered keys this lands a warm `bulk` at **88.7% smaller than JSON** with a **14.6x faster decode than `JSON.parse`** (3.6x the full-string wire's in-process 4.1x). No `JSON.parse` on the cursor receive path at all.
- **Temporally-streamed positions (`cursor.protocol:5`, schema 4), for smoothing clients.** On top of the stamped dictionary wire (`cursor.protocol:4`, schema 3 - see the interpolation section below), each cursor's position is bit-packed against that cursor's _previous_ sample instead of sent as two raw float32s: whole-pixel drift costs a few bits per axis, fractional drift a couple of bytes. The streamed value is the float32-narrowed position, so a client decodes exactly what the float32 wire would have delivered - the precision contract never changes across versions, only the bytes drop. Advertised automatically by smoothing cursor pipelines; the per-cursor stream state is per-connection, cleared by that cursor's `remove`, and reset on reconnect.
- **Positions in space (`cursor.protocol:6`, schema 4), for pages with [`project`](#pointers-in-3d-scenes-project).** Two more operations carry `z`, `yaw` and `pitch` as float32 values beside `x` and `y`.

The decoder accepts only complete frames with finite coordinates. Streamed
positions preserve signed zero. A dropped frame leaves the last accepted
timestamp, key bindings and position history in place.

**Measured:** For the 221-entry in-process-key corpus, the full-string frame was
82.9% smaller than JSON and decoded 4.1x faster. The warm short-id frame was
86.0% smaller and decoded 18.2x faster than JSON. With realistic clustered
keys, the warm short-id frame was 88.7% smaller and decoded 14.6x faster.

**Conditions:** Warmed CPU-only microbenchmark sampled on 2026-08-02 with Node
24.13.1, Windows 10.0.26200, and an AMD Ryzen 9 9950X3D; seven rounds, fixed
entry counts, random numeric positions, decode plus a complete result walk. It
excludes sockets, compression, rendering, and dictionary warm-up.

**In the adapter repository**, run `node bench/micro-wire-decode.mjs`; cite the exact key corpus
and schema row.

- **Capability-gated wire selection.** **Guarantee:** From one publish, the server sends the dictionary form to a connection that advertised `cursor.protocol:3` in its `hello` frame, the full-string form to one that advertised only `cursor.protocol:2`, and the JSON envelope to one that advertised neither; the frame's 1-byte schema version identifies the form, and a frame with an unknown schema version is dropped rather than mis-decoded. **Requires:** The capability handshake on connect; a payload the codec declines rides the JSON fallback. This binds wire-form selection, not application semantics across releases. **In the adapter repository**, run `npm exec vitest -- run test/wire-mode.test.js test/wire-dict.test.js test/wire-codec.test.js`.
- **`binary: false` to disable, `dictionary: false` to keep the full-string wire.** `createCursor({ binary: false })` forces JSON for every client (e.g. to keep DevTools' WS inspector readable). `createCursor({ dictionary: false })` keeps binary but uses the full-string form for everyone, encoded once and fanned out to all subscribers. The dictionary is per-connection stateful, so each capable subscriber's frame is encoded independently; the full-string form encodes once but sends larger warm frames. In an adapter checkout, use `node bench/encode-crossover.mjs` with your subscriber count and key shape to choose between those CPU and byte costs. The wire format is the server's decision; the library reads no URL parameter and a client cannot force its own connection back to JSON.
- **Positions are `float32`, keys are strings.** Fractional positions (e.g. `clientX - getBoundingClientRect().left`) are carried losslessly enough for cursors (sub-0.01 px at screen scale). Cursor `data` that is not exactly `{ x, y }` numeric - extra fields, non-numeric values - transparently falls back to JSON for that frame, so richer cursor payloads keep working.
- **Compact binary `move()` uplink (`cursor.move:1`).** On the client-to-server path, `move(topic, data)` negotiates a bounded per-connection `wire.ingress:1` binding (`cursor.move:1`, target `{ topic }`, up to 16 simultaneous topic bindings) when `data` is a plain `{ x, y }` object with two finite numeric own properties and no extra fields or `toJSON`. Bound moves ride a 16-byte big-endian IEEE 754 `float64` payload inside a `0x03` ingress frame (20 bytes on the wire for small ids/seqs vs ~93-99 bytes JSON for a UUID room), preserving JS numbers bit-for-bit without float32 narrowing. The server decodes each frame back into `{ type: 'cursor', topic, data: { x, y } }` and dispatches it through the application's `message` hook so authorization, rate limits, multiple trackers, and `cursors.hooks.message` confirmed tap membership apply identically to JSON. Richer payloads (extra fields, non-finite numbers, custom prototypes), older servers, refused bindings, and moves awaiting a binding acknowledgment transparently use the JSON `cursor` frame. New topics can reuse a settled binding from a room without a pending move. Sender echo (`hideSelf: false` by default) is unchanged.

Writing your own high-throughput plugin? The same mechanism is available via `platform.publishWire(topic, event, data, wire)` / `platform.sendWire(...)` on the server (where `wire = { capability, schemaVersion, encode(event, data, state?), canEncode?, shared?, state? }` and `encode` returns a `Uint8Array` payload or `null` to fall back to JSON), plus `registerWireCodec(prefix, { capability, capabilities?, sink?, parseTopic?, state?, decode })` from `svelte-adapter-uws/client` on the client. Only stateful codecs use the optional pure predicate `canEncode(event, data)`. Returning `false` promises that `encode` returns `null` for those inputs in every connection state. A declined publish uses one native JSON publish unless `excludeWs` is set. If the predicate throws at the origin, the call fails before the adapter stamps a sequence number.

`schemaVersion`, on the codec or on the state it keeps for a connection, is an integer from 0 through 127. Without one the codec has version 0, and a state whose version is null or undefined uses the codec's. Registering, publishing or sending with any other version throws a `RangeError` before anything goes out, as does the `send` of a client's `bindIngress`. A stateful codec that throws, returns no `Uint8Array` or selects such a version while `publishWire` or `publishWireBatch` encodes for one connection fails for that connection only: it gets this message as JSON and reads JSON for the capability until it reconnects, on `shared` topics as well. The others are served as usual, and the worker reports [`relay.codec.failed`](./errors.md#adapter-err-relay-codec-failed). Earlier versions delivered 128 as 0 and 255 as 127. Pick a free number from 0 through 127 for the server's `encode` and the client's `decode`, or a new `capability` name when the numbers run out.

For a stateless `shared: true` codec, call `platform.registerWireCodec(prefix, wire)` or set `sharedPrefix` (one string) or `sharedPrefixes` (an array of strings) on the codec passed to `platform.registerWireCodec(wire)`. Register before the first subscription so the adapter can put clients in the binary or JSON group as they join. The first publish then avoids scanning every connection. `createCellWireCodec()` already declares `sharedPrefix: CELL_TOPIC_PREFIX` for Smooth cells.

With `excludeWs`, a shared stateless publish checks the remaining subscribers to that topic. If all can read the encoded value and neither relay nor resume needs it, the adapter skips the JSON envelope even on the first send. `publishWireBatch` applies each entry's exclusion before deciding which values need JSON. If only some entries exclude a socket on a new shared topic, the adapter checks the others for a valid JSON form before sending any entry.

Each worker keeps up to 128 distinct nonempty prefixes. The longest matching prefix wins, and registering the same prefix again replaces its capability for new groups. Further distinct prefixes fall back to ordinary enrollment on the first shared publish, as do topics with subscribers who joined before registration. A topic that already has readers in a group keeps its announced capability until they have all left it. A shared publish with a different capability uses JSON for that topic so the existing group never receives bytes from another codec.

For a stateful codec, `platform.publishWireBatch` passes `{ updates }` to `encode` for the `<event>-batch` event. Treat both the array and its payloads as read-only. Subscribers with no exclusions can share the same array, and fallback sends and relays use the original positions to pair entries with sequence numbers. If your encoder groups updates by key, sort a copy such as `updates.slice().sort(compareKeys)`.

On the client, `parseTopic(topic)` runs once per announced wire id and again on the next lookup after the codec registry changes. Its result reaches `decode` as the sixth argument, `parsedTopic`. If parsing throws, the client passes `undefined`. The optional `wire.state` slot gives the codec one object per connection (`onAttach(ws)` / `onDetach(ws, state)`) for a stateful wire like the cursor dictionary; the per-connection `state` is reset on reconnect. A codec marked `sink: true` applies each frame in place inside `decode` (e.g. into a local document replica that drives its own reactive surface) instead of returning a `{ event, data }` store event - its return is ignored and nothing is dispatched, so a frame that mutated local state never also fans out as a store update. When no connected client advertises the binary capability, `publishWire` takes the ordinary single JSON broadcast path used by `publish`. `publishWire` and `publishWireBatch` serialize `data` before they stamp a seq whenever the call needs its JSON form, so a value with no JSON form (a BigInt, a cycle, a `toJSON` that throws) throws `TypeError` with nothing stamped or sent: a stateful codec always needs it, because any connection's `encode` may return `null` during the walk, and a stateless one needs it while a subscriber reads JSON or the frame is relayed or held for a resuming client. While every reader decodes a stateless codec the value is never serialized and can go out as binary, so the same value refuses once a JSON reader joins; convert such values before publishing. A connection that needs the JSON form only after the stamp, for example because its wire-id announcement was dropped under backpressure, does not receive a frame without one, and the runtime reports `wire.json-fallback.unserializable` (see [ADAPTER-ERR-WIRE-FALLBACK-UNSERIALIZABLE](./errors.md#adapter-err-wire-fallback-unserializable)).

#### Server usage

Use the `hooks` helper for zero-config cursor handling. The `message` hook handles `cursor` and `cursor-snapshot` messages automatically, and `close` calls `remove()`. A snapshot first runs `platform.checkSubscribe` for the client-named base topic and, only when allowed, establishes the `__cursor:{topic}` tap. The snapshot asks your `subscribe` hook about the base topic, not about `__cursor:{topic}`, so decide who sees a room's cursors on the topic itself. Later `cursor-viewport` frames require that tap. `cursor` frames require it or `__cursor:__move:{topic}`, which a page gets after the same check when it asks with `feed: false` to move without receiving the frames, as it does for a canvas worker. Both fail closed if membership cannot be queried. When wire authorization is armed or an application authorization hook is exported, establish base-topic membership by wire subscribe or server-side `platform.subscribe` before requesting the snapshot. An unheld snapshot in a public deployment with neither authority skips plugin join hooks.

```js
// src/hooks.ws.js
import { cursors } from "#lib/server/cursors.js";

export function message(ws, ctx) {
  if (cursors.hooks.message(ws, ctx)) return;
  // handle other messages...
}

export const close = cursors.hooks.close;
```

A router that parsed the frame already can pass it on as `cursors.hooks.message(ws, { data: msg, platform })`, as with the presence hook. Hand it every frame your app does not handle itself: the client sends `cursor`, `cursor-snapshot` and `cursor-viewport`.

For custom topic filtering, keep snapshot requests on the [same limits as presence](#presence).

```js
export function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  if (msg.type === "cursor") {
    cursors.update(ws, msg.topic, { x: msg.x, y: msg.y }, platform);
  }
  if (msg.type === "cursor-snapshot") {
    return cursors.hooks.message(ws, { msg, data, platform });
  }
}

export function close(ws, { platform }) {
  cursors.remove(ws, platform);
}
```

To put a connection in a room from trusted server code, such as a "join room" RPC, call `await cursors.attach(ws, topic, platform)`. It validates the name, runs the ordinary `platform.checkSubscribe` a server-side `platform.subscribe` would run, subscribes the connection to `__cursor:{topic}` and sends the snapshot; nothing is subscribed when it throws. The check runs your `subscribe` hook for the topic. That hook may itself call `attach` for the topic it is deciding: it then runs once for the frame and once for the check, and the call inside the second run returns at once. Both runs have to give the same answer, so count against a one-time limit before you call `attach`. When the connection leaves the topic or is taken out of it while the hook runs, the subscribe is refused and its `attach` does nothing. An `attach` from other code stands for itself: take a player out of a room with `platform.unsubscribe`, attach the connection again, and it watches the room's cursors. `attach` throws `TypeError` for a name that is not a string, is empty or longer than `maxTopicLength`, starts with `__`, or contains a quote, backslash, control character or unpaired surrogate; `SubscribeDeniedError` (`code: 'SUBSCRIBE_DENIED'`, `reason` set to the denial, `'RATE_LIMITED'` at the subscription cap) when refused; and `WsClosedError` (`code: 'WS_CLOSED'`) when the socket closed first. Both classes are exported from `svelte-adapter-uws/plugins/cursor` and branded with registered symbols, so `instanceof` also recognizes the same errors from another copy of the module; `code` is stable either way. `cursors.detach(ws, topic)` ends that membership: the connection stops receiving the room and its `cursor` frames for it are dropped, and its own cursor leaves the room with a `remove` event. The same happens when the connection loses the room in another way: an unsubscribe by the client, `platform.unsubscribe`, or a revocation. A page that draws its cursors in a canvas worker holds `__cursor:__move:{topic}` for its moves. Take a user out with `detach` or through the room itself. A detach, or `platform.unsubscribe` of either the room or its tap, that lands while an attach is still waiting on authorization cancels it: the attach throws `SubscribeDeniedError` with `'FORBIDDEN'` and subscribes nothing.

Where the app enables `allowSystemTopicSubscribe`, a client can also wire-subscribe `__cursor:{topic}`. Export or return `cursors.hooks.subscribe` for that: it runs the same observer check as `cursor-snapshot`, installs the tap and sends the snapshot, and resolves to the denial reason (`'INVALID_TOPIC'` for a name `attach` would reject) so a refused subscribe does not stand. It is marked as a side effect, so exporting it does not disarm an armed `authorizeWireSubscribe` gate; a wrapper must return its result.

An app using both plugins exports one subscribe hook that routes each tap channel to its plugin and returns the plugin's answer. Mark the composed hook to keep the grant gate in charge of base topics. It can opt in to observer checks because it forwards the full context and lets the bundled hooks skip their side effects. An armed grant gate still requires confirmed base membership.

```js run
import { markSideEffectHooks } from 'svelte-adapter-uws/subscriptions';

export function createSubscribe(presence, cursors) {
  return markSideEffectHooks({
    subscribe(ws, topic, ctx) {
      if (topic.startsWith('__cursor:')) return cursors.hooks.subscribe(ws, topic, ctx);
      return presence.hooks.subscribe(ws, topic, ctx);
    }
  }, ['subscribe'], { observerCheck: true }).subscribe;
}

// src/hooks.ws.js, with the app's own presence and cursor trackers:
// export const subscribe = createSubscribe(presence, cursors);
```

#### Client usage

Use `svelte-adapter-uws/plugins/cursor/store` when you draw cursors with DOM elements. It exposes the same `cursor()` store, `move()` and `reportViewport()` as the canvas-capable client entry. Canvas apps use `svelte-adapter-uws/plugins/cursor/client`, which loads main-thread rendering and smoothing only when needed.

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';
  import { cursor, move } from 'svelte-adapter-uws/plugins/cursor/store';

  // Cursors reach a page that also reads the topic, here the shapes on it.
  const shapes = crud('canvas');
  const positions = cursor('canvas');

  function onmousemove(e) {
    move('canvas', { x: e.clientX, y: e.clientY });
  }
</script>

<div on:mousemove={onmousemove}>
  {#each $shapes as shape (shape.id)}
    <div class="shape" style="left: {shape.x}px; top: {shape.y}px"></div>
  {/each}
  {#each [...$positions] as [key, { user, data }] (key)}
    <div
      class="cursor-dot"
      style="left: {data.x}px; top: {data.y}px; background: {user.color}"
    >
      {user.name}
    </div>
  {/each}
</div>
```

`move(topic, data)` is the recommended path for sending cursor updates. Calls are coalesced via `requestAnimationFrame` so even a 1000 Hz high-DPI mouse collapses to at most one send per repaint, matching the server-side `topicThrottle` default. Multi-topic callers do not clobber each other. No-op in non-browser environments.

**Leaving a page while the WebSocket stays open.** One second after the last reader of `cursor(topic)` on the page is gone, the client unsubscribes from `__cursor:{topic}`: the server takes the user's cursor off the topic, unless a canvas of the page still shows it, and sends the page no more of it. What counts is reading, in a hidden tab as well: a store that you keep in a module holds the topic only while something reads it. A page that reads the topic again within that second keeps everything. When the last `on(topic)` of the page goes and its lists stay, the server takes the user out of the topic and ends the lists with it, and the page asks for them again at once. It gets them if it may read them without holding `topic`, and otherwise with the next `on(topic)`. Your `unsubscribe` hook sees the `__cursor:` topic. `move()` alone does not subscribe: a page that only moves, on a topic your server attached, has no store that could go, so its cursor stays until `cursors.detach()`, `cursors.remove()` or close. A `move()` after the page is gone keeps the cursor there, so stop a throttle of your own with the page. If your server called `cursors.attach()` or `presence.join()` without subscribing the connection to `topic`, call it again when the page comes back.

**Reporting a viewport (for cursor culling).** Pass a `viewport` source to `cursor(topic, { viewport })` and the store reports the visible region automatically - on scroll, resize, zoom, and even a late-bound element - while subscribed, sending a frame only when the rect actually changes. No manual `onscroll` / `ResizeObserver` wiring.

```svelte
<script>
  import { cursor, move } from 'svelte-adapter-uws/plugins/cursor/client';
  let board;
  // Auto-reports board's visible region; omit `viewport` to see all cursors.
  const cursors = cursor('board', { viewport: () => board });
</script>

<div bind:this={board}
     onpointermove={(e) => move('board', { x: e.clientX + board.scrollLeft, y: e.clientY + board.scrollTop })}>
  {#each [...$cursors] as [key, { user, data }] (key)}
    <div class="cursor" style="left:{data.x}px; top:{data.y}px">{user.name}</div>
  {/each}
</div>
```

Note the `move()` data is in **board coordinates** (`clientX + scrollLeft`), matching the reported rect's space - see the coordinate-space note in [Viewport culling](#cutting-cursor-volume-opt-in-reducers). The `viewport` source can be a scroll-container element, an explicit `{ x, y, w, h, zoom? }` rect (virtualized canvas), or a getter returning either. For an advanced case the lower-level `reportViewport(topic, source)` is also exported.

Reporting is **per-subscriber and opt-in**: a subscriber that never reports a viewport is treated as whole-board and is never culled, so this can never blank a board by accident. The server records the latest rect per `(subscriber, topic)`; turn on [viewport culling](#cutting-cursor-volume-opt-in-reducers) (`viewport: true`) so the server sends each reporter only the cursors inside its rect. On the server, `cursors.hooks.message` handles the `cursor-viewport` frame automatically alongside `cursor` and `cursor-snapshot`; `cursors.viewportFor(ws, topic)` reads the recorded rect (or `null` before a report or after its release on unsubscribe, `detach()`, eviction, `remove()`, `clear()`, or close).

The client store is a `Readable<Map<string, { user, data }>>`. The Map updates when positions or membership change. The store merges user metadata from `catalog`, `join` and `roster` with positions from `update` and `bulk`. A position appears after metadata for its key arrives.

**Which entry is mine?** The store's `self` readable carries this connection's own roster key (`null` until the server assigns one): the server sends it single-target as a `you` event in every snapshot reply and once before the connection's first `join` broadcast on the topic, so it is known as soon as the store syncs - or, for a connection that never snapshots, as soon as it first `move()`s. Compare it against the Map's keys to badge or skip the local user's own cursor:

```svelte
<script>
  const cursors = cursor('board');
  const me = cursors.self;
</script>

{#each [...$cursors] as [key, { user, data }] (key)}
  {#if key !== $me}
    <div class="cursor" style="left:{data.x}px; top:{data.y}px">{user.name}</div>
  {/if}
{/each}
```

**Initial sync and reconnect.** The `cursor(topic)` store sends a `{ type: 'cursor-snapshot', topic }` message on first connect and on reconnect. On a fresh dial with a tracked wire base topic, it waits for the base subscribe acknowledgment before requesting the snapshot. The server answers it in `cursors.hooks.message(ws, ctx)`, which sends a `catalog` event (roster) followed by a `bulk` event (positions) back to the requesting client. Late joiners on a single worker see existing cursors immediately. In a multi-worker cluster using the in-memory tracker, that initial `catalog` contains only the local worker's movers; an observer subscribing after a mover joined on another worker sees that remote mover on that worker's next 30-second `roster` confirmation (or uses the Redis-backed cursor plugin for immediate cross-worker snapshots), and receives its position on its next movement. Call `cursors.hooks.message()` in your message handler as shown in the server example above. A dedicated worker opens its own WebSocket. When the main connection tracks a wire subscription for the base topic, the worker can establish an additional authorized membership on its socket and waits for that socket's subscribe acknowledgment before requesting the snapshot. Automatic mode uses the main connection for a managed-only base topic, and explicit worker mode refuses one. Use `rendering: 'main'` when the canvas should share an existing application grant.

The `cursor()` function accepts an optional second argument with a `maxAge` option (in milliseconds). When set, cursor entries that haven't received a position update within that window are automatically removed. This makes clients self-healing when the server fails to broadcast `remove` events under load. An expired cursor reappears with its user's next position: the sweep removes stale positions only, and keeps the user metadata each cursor is shown with until removal, a new snapshot or expiry of the server's membership confirmation:

```js
const positions = cursor("canvas", { maxAge: 30_000 });
```

#### Accessible cursor composition

A cursor layer never replaces the board's own semantics. Treat visual markers
as supplementary presence: keep the underlying board operable with ordinary
links, buttons, form controls, and focus order, and publish the local cursor
from those same keyboard interactions. The
[complete Svelte composition](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/examples/cursor-accessible.svelte) demonstrates
the contract using the existing `cursor()` store and `move()` function:

- Every collaborator has an application-selected public name plus a
  deterministic shape and color. Shape and text preserve identity when color
  cannot be perceived.
- Visual markers are `aria-hidden`; a visible collaborator roster exposes each
  name, shape, and an application-owned location such as `at Review`. Map raw
  coordinates to meaningful regions for your product rather than reading
  pixel values as user-facing content.
- Remote names are normalized, stripped of control and bidirectional formatting
  characters, and capped by code point before they reach the roster or status
  region. Non-finite coordinates never reach the visual marker's inline style.
- A polite status region summarizes joins and leaves. Do not put continuous
  position updates in an `aria-live` region, and summarize large roster
  changes instead of speaking every name. The roster remains available for
  someone who chooses to inspect current positions without turning pointer
  motion into an announcement stream.
- A visible `Pause remote cursor motion` control removes the animated layer
  while leaving the semantic board and collaborator roster available. Keep
  this application-owned escape hatch even when the browser does not report a
  reduced-motion preference.
- The example's board columns are real buttons. Pointer movement and keyboard
  focus call the same `move()` path, so sharing a position never creates a
  pointer-only way to operate the board.

For the worker-canvas path, mark the canvas `aria-hidden="true"` and enable a
low-rate `mainThreadFeed` to render the same in-view roster beside it. Keep that
feed out of `aria-live`; use it for inspectable state, while a presence roster
can remain the authoritative all-room participant list. Localize the
application-owned name, location, join, and leave strings in the composition.

#### Canvas rendering (worker offload)

At high cursor density the DOM `{#each}` above stops being the bottleneck you can fix: every frame still lands on the main thread, gets parsed there, and re-renders through reactivity. With a reusable WebSocket URL and browser worker support, handing `cursor()` a canvas moves cursor decoding, merging and painting into a dedicated worker. It owns a WebSocket subscribed to the cursor topic and the canvas's transferred drawing surface.

```svelte
<script>
  import { cursor, move } from 'svelte-adapter-uws/plugins/cursor/client';
  let canvas = $state();
  $effect(() => cursor('board:42', { canvas }).mount());

  function share(x, y) {
    move('board:42', { x, y });
  }
</script>

<!-- The painted layer is presentation only: hide it from the accessibility
     tree and expose collaborators through a roster (see the composition
     linked above). Focusable regions share the same publish path as the
     pointer, so keyboard users are visible collaborators too. -->
<canvas bind:this={canvas} class="cursor-layer" aria-hidden="true"></canvas>
<div
  role="button"
  tabindex="0"
  onpointermove={(e) => share(e.clientX, e.clientY)}
  onfocus={(e) => {
    const r = e.currentTarget.getBoundingClientRect();
    share(r.x + r.width / 2, r.y + r.height / 2);
  }}
>
  ...
</div>
```

That is the whole zero-config path. `mount()` returns its teardown, so the `$effect` one-liner is the complete lifecycle; unmounting pauses the pipeline (socket closed, state cleared) and a remount on the same canvas resumes it, same or different topic. The paused worker ends when the browser collects the canvas element, so keep neither the element nor the handle of a canvas that has left the page; `handle.destroy()` ends it at once. `move()` is unchanged - sending stays on the main thread (pointer events only exist there); only receiving and rendering move off it. The page's connection asks the server to take its moves without sending it the room's frames, so `cursors.hooks.message` has to get the `cursor-snapshot` frames of both connections. Others see the user from the first `move()` until a second after the unmount. Browsers without the worker pipeline and connections using `resolveUrl` or WebTransport render from the main connection through the same renderer backends in `auto` mode. So does a canvas whose worker script cannot start, with one console warning: a browser only runs a worker script from the page's own origin, so this is what happens when `kit.paths.assets` points to a CDN, and also when a content security policy forbids the worker. Explicit `worker` mode requires a reusable WebSocket URL and reports a worker that cannot start as an error. Use a fresh canvas when switching from a transferred worker surface to main-thread rendering.

Options can come from state: `$effect(() => cursor('board:42', { canvas, hideSelf, smooth }).mount())` unmounts and mounts again with the new values. A call for the same canvas and topic changes only the options it names: `viewport` at once, a `project` that replaces another one too, and the others from the next mount on. While the cursor is mounted, and for `gpu` and `rendering` once the canvas was used, the other options keep the old value and the console says so. A first `project` also comes too late once a worker has drawn on the canvas: use a new canvas element for it.

What the worker does for you:

- **Decodes off the main thread.** The worker uses the same measured binary codec path documented above, and moves that decode cost off the app's main thread.
- **Renders through a density-aware backend.** Canvas2D below 500 in-view cursors (zero GPU setup for quiet boards), automatic promotion to an instanced WebGL2 renderer at the threshold - one draw call per frame at any count. Crossing back down never thrashes backends.
- **Culls and reports the viewport.** The worker tracks your `viewport` source (or the canvas element itself), paints only the in-view subset, and reports the rect on its own socket so [server-side culling](#cutting-cursor-volume-opt-in-reducers) also shrinks the wire.
- **Reconnects independently.** The cursor socket has its own backoff and liveness check; a cursor-stream hiccup never disturbs your main connection, and vice versa. It does follow the app: `connect().close()` ends the cursor socket too, with `leave` if you passed it, and empties the feed; the next `connect()` starts it again on the same canvas.

Options, all opt-in:

```js
const handle = cursor("board:42", {
  canvas,
  rendering: "auto", // 'auto' | 'main' (forces main thread, adds handle.store) | 'worker' (throws if unsupported)
  gpu: "auto", // 'auto' | 'canvas2d' | 'webgl2' | 'webgpu' (reserved; throws until it ships)
  gpuThreshold: 500, // in-view count where 'auto' promotes to the GPU backend
  smooth: true, // render-in-the-past interpolation for remote cursors (see below)
  mainThreadFeed: { rate: 10 }, // opt-in thinned position feed back to the main thread
  hideSelf: true, // exclude the viewer's own cursor from the canvas (and the feed)
  maxAge: 30_000, // same self-healing sweep as the store
  viewport: () => board, // same sources as the store path; defaults to the canvas element
});
```

`hideSelf` keeps the canvas from painting a trailing echo of the local pointer (the OS cursor already marks it). The filter key is this connection's server-assigned roster key - exposed as `handle.self`, `null` until the first `move()` on the topic triggers the server's single-target `you` event - and it always comes from the main connection: the worker's own socket has a different key and never self-filters from it. Remote cursors are unaffected, and the underlying data (`handle.store`, the plain store) stays complete - `hideSelf` filters pixels, never data.

#### Pointers in 3D scenes (`project`)

A position can have a height or depth `z` and a direction, as the angles `yaw` and `pitch` in radians. Send them with `move()` and tell `cursor()` with `project` how a position becomes a place on the canvas:

```js
// A model viewer with three.js: the canvas for the cursors lies on top of the scene.
const point = new THREE.Vector3();

const handle = cursor("model:42", {
  canvas,
  smooth: true,
  project({ x, y, z = 0 }) {
    point.set(x, y, z).project(camera);
    if (point.z > 1) return null; // behind the camera
    return {
      x: ((point.x + 1) / 2) * canvas.clientWidth,
      y: ((1 - point.y) / 2) * canvas.clientHeight,
    };
  },
});

// Where the pointer meets the model, not where it is on the screen.
function onPointerMove(event) {
  const hit = pick(event);
  if (hit) move("model:42", { x: hit.x, y: hit.y, z: hit.z, yaw: camera.rotation.y });
}
```

Everybody then sees a pointer at the same place of the model, whatever side they look from. With `smooth`, all five values glide, the angles the short way round. `project(position, key)` runs for every cursor in every frame, also when only the camera moves. To draw an arrow in the scene instead of the flat pointer, place it there and return `null`. A later `cursor()` call for the same canvas brings its own `project`. Without a canvas, read the raw values from the store that `cursor(topic)` returns.

**Limits:** `project` needs the main thread, so it cannot be combined with `rendering: 'worker'`. It cannot be combined with `viewport` either, because the server culls by `x` and `y` alone.

**Accessibility:** Say where somebody points in words of your product, for example "Ada points at the left wing". Find the part of the model that the position belongs to when the pointer comes to rest, and show it beside the name in the collaborator list. With `project`, `mainThreadFeed` lists everybody with the whole position, whether the camera sees them or not. Never read out coordinates or angles. The parts of the model need buttons or a list for people who use the keyboard, and choosing one there has to call `move()` with its position as well. The rest is as described in [accessible cursor composition](#accessible-cursor-composition).

**Mechanics:** Such a page announces `cursor.protocol:6` and gets positions in space in binary form. For 64 cursors with all five values that is 1411 bytes a frame instead of 10201 as JSON. Other pages get JSON for them, and so does a connection that received cursors before the page announced it, until it reconnects. Frames with `x` and `y` alone are the same for everybody as before.

#### Smooth remote cursors (`smooth`)

**Decision:** Enable `smooth: true` when remote cursors look steppy at the chosen wire cadence. Smoothing changes rendered pixels, never stored or fed cursor data.

**Why:** Each cursor keeps a short sample history. Every display frame interpolates between samples around a slightly delayed render time, so motion fills the gaps between wire frames and one dropped frame can remain invisible.

**Limits:** Your own pointer is unaffected because the OS draws it. `mainThreadFeed` continues to expose raw wire positions.

**Accessibility:** The canvas renderer watches
`prefers-reduced-motion: reduce` by default. While it matches, smoothing
stops synthesizing intermediate frames and paints only the newest discrete
wire changes. A live preference change takes effect on the existing worker or
main-thread handle. The raw store and `mainThreadFeed` contracts are
unchanged. This automatic baseline complements, but does not replace, an
application-owned pause or hide control.

**Required action:** Choose the latency budget with `interpolationMs`. A larger value tolerates longer delivery gaps but renders remote cursors further behind their newest known position.

**Why:** The `'auto'` default tracks twice the measured update interval. A display-rate stream approaches the 32 ms floor; a coarser stream widens the buffer only as its cadence requires.

**Required action:** Keep `snapSpeedPerSec: 'auto'` unless the application has a trustworthy world-units-per-second ceiling. Use a number above the fastest legitimate flick to add that ceiling, or `0` to disable both automatic and absolute speed checks.

**Why:** `snapGapMs` detects discontinuities that arrive after a delivery gap. It cannot detect a server-driven teleport that arrives on the ordinary cadence, so the speed check prevents that jump from being interpolated across the board.

```js
cursor("board:42", { canvas, smooth: true }); // tuned defaults
cursor("board:42", {
  canvas,
  smooth: {
    interpolationMs: "auto", // or a fixed ms: the render-in-the-past delay
    extrapolateMs: 250, // dead-reckoning cap when the buffer runs dry, then back to the newest position
    snapGapMs: 500, // sample gap snapped (a view re-entry, an idle resume), not smeared
    snapSpeedPerSec: "auto", // jump detection; a number adds a hard ceiling, 0 turns it off
  },
});
```

**Mechanics:** `cursor.protocol:4` stamps position frames with server time. A leading snapshot `time` event seeds a per-socket clock estimate, and the worker or main-thread fallback samples each cursor at estimated server time minus the configured delay.

**Mechanics:** `cursor.protocol:5` bit-packs each position against that cursor's previous sample instead of sending two raw float32 values. Decoded values remain identical to the float32 wire while using fewer bytes.

**Limits:** Old peers keep their negotiated form. Without server timestamps, interpolation uses arrival times and still smooths motion, but network jitter can vary the apparent delay.

**Required action:** Enable `mainThreadFeed` only for a thinned board-coordinate feed such as a leader badge, minimap, or participant count. Apps that need full reactive cursor data beside their canvas should use `rendering: 'main'` and read `handle.store`.

**Mechanics:** `handle.feed` is a `Readable<Map<key, { user, data, colorRGBA }>>` sampled at the requested rate. At 500 in-view cursors, one feed tick measured about 30 microseconds on the benchmark host.

**Required action:** Use `handle.configure({ colorOf, hide })` for display policy. `colorOf(user)` may return a hex string or packed RGBA integer; any other result keeps the deterministic palette. Hidden users disappear from both the canvas and feed.

**Mechanics:** Configuration callbacks run on the main thread against the live roster and rerun as users join. Only resolved per-key results cross to the worker.

**Limits:** One canvas renders one topic, and a transferred surface belongs to its worker for the element's lifetime. `handle.destroy()` is terminal; use the `mount()` teardown for component lifecycles. The worker's `svelte-realtime-cursor` subprotocol lets admission control shed cursor sockets before main connections.

#### Server API

| Method                                      | Description                                                                                                                                                                                  |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cursors.update(ws, topic, data, platform)` | Broadcast position (per-cursor + per-topic throttled). The first call per (ws, topic) sends the mover its own roster key (single-target `you`), then broadcasts `join`.                      |
| `cursors.remove(ws, platform?, topic?)`     | Remove from all topics, or from `topic` only, and broadcast `remove` per topic. With a topic the connection stays in the room, and its next move shows the cursor again                      |
| `cursors.snapshot(ws, topic, platform)`     | Authorize and send current positions to one connection as `time` + `you` + `catalog` + `bulk` (`Promise<void>`; `time` seeds the smoothing clock, `you` is the requester's own roster key)   |
| `cursors.attach(ws, topic, platform)`       | Authorize `topic`, subscribe the connection to `__cursor:{topic}`, and send the initial snapshot (`Promise<void>`)                                                                           |
| `cursors.detach(ws, topic, platform?)`      | Unsubscribe from `__cursor:{topic}`, end frame membership, remove its cursor there, cancel any pending `attach`/`snapshot`, and release that topic's viewport rect                            |
| `cursors.list(topic)`                       | Current positions (for SSR)                                                                                                                                                                  |
| `cursors.viewport(ws, topic, rect)`         | Record a subscriber's viewport rect (called for you by `hooks.message` on a `cursor-viewport` frame)                                                                                         |
| `cursors.viewportFor(ws, topic)`            | The subscriber's last reported rect, or `null` when never reported or after rectangle release (unsubscribe of tap or base topic, `detach()`, eviction, `remove()`, `clear()`, or close)      |
| `cursors.stats()`                           | Scheduler + fan-out health: `flushes`, `driftMeanMs`/`driftMaxMs`, `dirtyTopicsCurrent`, `activeTopicsTotal`, `viewportsReported`, `perSubscriberFlushes`, `bpSkips`, `culledEntriesDropped` |
| `cursors.clear()`                           | Reset all state and timers                                                                                                                                                                   |

#### How throttle works

The cursor plugin uses two layers of throttle:

1. **`throttle`** caps how often a single user broadcasts on a single topic. Leading edge fires the first move immediately; subsequent moves within the window are stored and a trailing timer flushes the latest position at the window boundary.
2. **`topicThrottle`** caps how often a topic emits a frame at all. Every move appends to the topic's dirty set and shares a single tracker-wide timer that fires once per cadence cycle. Multiple movers in the same window coalesce into one `bulk` array; a single mover in the window emits one `update`. There is no synchronous leading-edge fire: every flush goes through the tick, so movers arriving from different sockets (each a separate JS task in production) batch into the same frame regardless of how many task boundaries separate them.

```
throttle: 16, topicThrottle: 16

t=0    A.update({x:0})         --> 'join' A (catalog channel)
                                   position queued in topic dirty set
t=4    B.update({x:0})         --> 'join' B (catalog channel)
                                   position queued in topic dirty set
t=8    A.update({x:5})         --> queued (entry-level throttle says wait until t=16)
t=16   [tick timer fires]      --> 'bulk' [{key:A, data:{x:5}}, {key:B, data:{x:0}}]
```

Latency cost vs. the alternate "fire-the-first-mover-synchronously" design: the first mover on an idle topic waits up to `topicThrottleMs` before its frame leaves. At the default 16 ms (~60 Hz) that's one frame-budget; well below the perceptual floor for cursor. The cost buys cross-socket coalescing - without it, the first mover from each socket fragments out as its own single-cursor `update` because uWS dispatches each WS message as its own JS task and microtasks drain between dispatches.

#### Limitations

- **In-memory.** Cursor positions live in the process. In a native cluster, each worker tracks its own connections and live room updates travel across the relay. When a tracker first records a socket it draws 96 random bits for a 16-character base64url roster key. The socket keeps that key across moves and topics until its tracking state is removed, evicted or cleared. Readmission and worker restarts get fresh keys. Two independently drawn keys match with probability 2^-96. Compare keys as opaque strings. The server authorizes subscriptions separately. The negotiated dictionary sends the string once and uses a short integer on subsequent moves. The older full-string encoding includes all 16 characters on each move. For cross-instance cursor sharing use the Redis-backed variant from the [extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) package.
- **No persistence.** Positions are lost on restart. This is intentional - cursors are ephemeral.

### Smooth (prediction and reconciliation)

**Decision:** Use these primitives for server-authoritative entities whose owners predict input locally: a dragged shape, avatar, or game character. Most apps should use [svelte-realtime](https://github.com/lanteanio/svelte-realtime)'s higher-level `live.smooth()` surface.

**Required action:** Send commands, never client-authored state. Run the same deterministic `apply` on the predicting client and authority, then acknowledge each owner with the resulting server state. To pace catch-up, give `createSmoothAuthority` a positive integer `maxCommandsPerTick`: each caller-driven tick applies at most that many commands per entity, the tail stays queued in order, only applied commands are acknowledged, and `queueCap` drops the oldest overflow. Without it, everything drains; keep the tick cadence bounded. Trusted server injections are never paced.

**Required action:** Use `svelte-adapter-uws/plugins/smooth` with the [authority delivery and callback failure guide](./smooth-authority.md) to route updates, owner acknowledgements and events, and to deliver the committed `SmoothDrainError.partial` result exactly once before handling its cause.

**Mechanics:** Queue drops past `queueCap` are counted per entity for the client and server queues. The counts cover oversized client batches, client queue overflow, drain rollback overflow, and server `inject()` overflow. An oversized client batch counts each leading entry outside the retained `queueCap` as an eviction before command validation. `remove(key)` and `removeWs(ws)` clear the per-entity counts.

**Required action:** Read per-entity counts with `authority.stats(key)` in O(1) or through `clientEvicted` and `serverEvicted` on `authority.get(key)`. Read authority-wide totals and per-entity snapshots with `authority.stats()`.

**Required action:** Pass `onEvict(key, count, reason)` to report drops in your application. A callback that throws or rejects increments `onEvictErrorsTotal`. Pass `metrics`, such as `platform.metrics`, to emit the Prometheus counter `smooth_commands_evicted_total{queue}` with `queue` set to `'client'` or `'server'`.

**Required action:** Check `features.evictionStats` through a namespace import when targeting multiple adapter versions.

```js
// Client: the channel composes prediction, interpolation, and the wire glue.
import { createSmoothChannel } from "svelte-adapter-uws/plugins/smooth/client";

const channel = createSmoothChannel({
  apply,
  initial,
  transport: { sendCommand, sync },
});
channel.onFrame((local, remote) => paint(local, remote));
channel.onEvent((e) => {
  if (e.type === "shot") muzzleFlash(e.data);
}); // origin:'local' optimistically; 'server' for other authors
channel.command({ dx: 4, dy: 0 }); // applied locally this frame, reconciled on ack
```

The default `mode: "push"` schedules frames for `onFrame`. All channels of a page run in one `requestAnimationFrame` callback, so the page renders once per frame; `requestFrame: (run) => ...` puts them into a frame callback of your own. With that consumer attached, `sample()` reads the latest state and the last rendered coordinates, for example for a minimap or a hit test. Before the first paint it uses the current state coordinates. Sampling ignores `monoNow` and reports changes since the previous sample without flushing commands or advancing playback. `sample()`, `stats()` and `shoot()` only read the server clock estimate, so calling them before or between paints leaves the drawn motion unchanged. Treat the map and its values as read-only.

For a canvas or WebGL renderer that already owns a frame loop, pass `mode: "pull"` to `createSmoothChannel`. Call `channel.sample(visitor)` each frame, or use `const frame = channel.sample()` and call `channel.forEachRemote(visitor)` when `frame.changed`. The visitor receives `(key, x, y, state, freshness, glide)`. The channel reuses its frame and local views and passes the original state objects, so treat them as read-only. Copy values you need to retain. The exported types are `SmoothRenderMode`, `SmoothSample`, `SmoothLocalSample`, `SmoothRemoteVisitor`, `SmoothGlideKind` and `SmoothGlideValues`.

Pull mode schedules no frame loop or fallback command timer. Keep sampling even when no redraw is needed, or queued commands will wait. The channel still honors `cmdRate`. In a browser omit the time argument. The timestamp from `requestAnimationFrame` is relative to the browser's time origin, while `sample(monoNow)` expects the channel's epoch-anchored monotonic clock.

**Mechanics:** On every acknowledgement, the client rebases on the server state and replays its unacknowledged command tail. The simulation adopts corrections immediately; rendering hides small corrections and eases larger ones over `smoothTimeMs`.

**Limits:** A correction arriving over `snapGapMs` after the previous acknowledgement snaps instead of easing. `snapSpeedPerSec` also snaps ordinary-cadence local placements: it compares correction speed over `smoothTimeMs` with eight times the peak of the last 32 tick-like command intervals, with only an explicit ceiling before two intervals are measured; sync/reset clears this history and `0` disables it. Snaps clear render offsets but keep unacknowledged replay. Beyond the prediction-window bounds, prediction stops at the last authoritative state and the channel resyncs automatically.

**Required action:** Guard one-shot side effects in `apply` with `ctx.firstTime`, and draw randomness from `ctx.rng`. Use `ctx.key` to attribute authoritative effects to the entity whose command is being applied.

**Why:** Reconciliation replays commands. The first-time guard prevents duplicate effects, while the command-seeded RNG makes the client replay and authority choose the same values. The client's key remains `null` until its first sync announces its identity.

**Limits:** The page knows the numbers of `ctx.rng` before it sends a command, because it has to predict with them. A changed page can send only the commands whose draw it likes. Use them for spread or sparks. Draw dice, loot, damage or cards on the server, outside `apply`, and send the result. With `svelte-realtime`, draw in `onTick`, `onHit` or a `live()` function.

**Required action:** Monitor both `onOverflow(cb)` and `onStall(cb)`. Overflow means the local prediction window stopped receiving acknowledgements; stall means no authority frame arrived for `stallMs` (default 1000) on a still-open socket while a remote entity was moving. A room in which everybody is known to rest is not stalled. That needs numeric `x` and `y`: while an entity without them is in the room, any silence past `stallMs` is reported. A server that repeats unchanged positions on every tick makes them read as rest, so an outage right after such a repeat is not reported.

**Required action:** Read `state[SMOOTH_FRESHNESS]` when the renderer must distinguish `'live'`, `'coasting'`, and `'stale'` remote states. An entity at rest reads `'live'`, one that went quiet while it was moving reads `'stale'`. The same stall state is available synchronously through `channel.stalled` and `stats().stalled`.

**Mechanics:** After a brief reconnect or manual `resync()`, each entity eases from its last drawn position into the rebuilt basis over `resumeEaseMs` (default 150; `0` snaps). A blackout longer than `snapGapMs` snaps, while the refocus of a tab whose socket survived leaves the motion of everybody in the reply as it is. Each reply replaces the roster: earlier updates and removals yield to it, while later ones remain, including a cell-batch removal of a peer first named by the reply. This also holds when the socket delivers the reply and later frames in one read or `sync()` awaits an RPC wrapper. Return the reply object from the client's event to `transport.sync()` directly or by a shallow copy so that order can be retained. A manual or overflow resync always finishes as a full rebuild, even when the page is hidden and shown before the reply arrives.

**Mechanics:** The client tracks receive order privately while a live channel waits for a roster. Apps that import only other plugins can omit this code from their bundles. Replies and application events keep their original keys, including when you copy them with `Object.assign`. If you also copy the `states` array, keep its row objects and the reply’s topic, caller, timestamp and acknowledgement fields. These fields distinguish copied empty rosters even when an older RPC answers last.

**Empty replies:** Keep the original `states` array, or the original reply object if it omits `states`, when channels share an answer, headers repeat, replies can arrive after a timeout, or application events look like sync replies. An empty copy has no row to identify it. The client cannot distinguish identical headers, and it keeps a limited set of headers based on how many syncs overlap. A delayed copy can therefore lose its place when other channels keep syncing.

**Mechanics:** If `wire.state.unpack` calls `resync()` while the channel is restoring a roster after refocus, the channel stops decoding that reply. The replacement request keeps its own incoming updates, even if the decoder throws. Calling `destroy()` from the decoder also releases the topic subscription, including during the first replay of a cached update.

**Mechanics:** A new roster clears earlier cell placements. Until a valid cell update places a peer again, a removal from any cell can remove that peer. A later placement protects it from removals sent to its previous cell. An update on the base topic changes state without changing the placement.

**Mechanics:** While the connection is open, the channel repeats a failed `sync()` on its own, first after about a second and then with growing pauses of up to about 15 seconds. A rejection with the `code` `'FORBIDDEN'`, `'UNAUTHENTICATED'` or `'OUTDATED'` is final until the next connection or an explicit `resync()`.

**Required action:** Show `channel.refused` to the user, or observe it with `channel.onRefused(cb)`. It is `{ code, message }` as soon as the server refuses a `sync()`, for example because the room is full, and `null` again after the next one that works. Refuse with `OUTDATED` when the page was built with another `apply` than the server runs, and ask the user to reload. A `sync()` that got no answer is no refusal: reject it without a `code` or with `TIMEOUT`, `DISCONNECTED` or `CONNECTION_CLOSED`.

**Required action:** Keep `snapSpeedPerSec: 'auto'` unless the application can supply a safe absolute movement ceiling. Use a numeric world-units-per-second ceiling to add that limit, or `0` for pure interpolation.

**Why:** A server-side teleport, respawn, or placement can arrive on the ordinary cadence, so `snapGapMs` does not see it. The speed check detects that jump from neighbouring samples and also applies during dead reckoning and resume easing.

**Required action:** Send discrete effects through `ctx.emitEvent(type, data, opts?)` and consume them with `channel.onEvent`. Keep the authority's fan-out author-excluded by passing the originating `ws` as `excludeWs`.

**Why:** The owner receives the optimistic event with `origin: 'local'`; other clients receive the matching `<commandId>:<ordinal>` event with `origin: 'server'`. Author exclusion prevents the owner from drawing both copies.

**Required action:** Set `opts.toAuthor` when the owner must compare its optimistic event with server adjudication. Preserve author exclusion explicitly in hand-written or cross-instance fan-out, because the channel never suppresses events by key and worker-local exclusion cannot cross a relay.

**Mechanics:** The channel applies remote updates and removes in arrival order and delivers each server event as it arrives. Ordering and single delivery belong to the transport: one connection and the adapter's worker relay keep one origin's frames in order and deliver each once, and a relay between instances must do the same before it republishes (svelte-realtime's cluster drops any broadcast at or below the owning instance's sequence watermark).

**Mechanics:** When frames stop, a remote entity goes on at its last speed for up to `extrapolateMs`, then eases back over 150 ms and rests on its newest received position. A server that sends an entity only while it changes also goes quiet when the entity stops, and a viewer cannot tell the two apart. [Repeating its last state once](./smooth-authority.md#tell-viewers-that-an-entity-has-stopped) ends the extrapolation early and marks the entity as resting.

**Limits:** A remove that never arrives leaves the entity in place, reported `live` by its freshness tag if it was resting and `stale` if it was moving, until the next resync, reconnect or overflow rebuilds the roster from the server. A per-entity expiry would remove an entity that is merely resting.

**Evidence:** The pure cores take time as arguments, so the same code runs in a worker, on the main thread, and under deterministic simulation. Replaying a five-command window measures about 85 ns in `bench/35-smooth-replay-ab.mjs`; steady state allocates only the configured window entries.

#### Height, direction and other gliding fields

`x` and `y` always glide between two updates. Every other field of a state shows its newest value, which looks like steps for a height or a turning head. Name the fields that should glide as well: `'linear'` for a plain number, `'radians'` or `'degrees'` for an angle, which then takes the short way round.

```js
// A 3D scene with x and y on the ground and z upwards. yaw is the heading as
// Math.atan2(dy, dx) gives it: 0 along x, turning towards y.
const channel = createSmoothChannel({
  apply,
  initial: { x: 0, y: 0, z: 0, yaw: 0, name: "" },
  transport: { sendCommand, sync },
  mode: "pull",
  glide: { z: "linear", yaw: "radians" },
});

function place(object, x, y, glide) {
  object.position.set(x, glide.z, y); // three.js has y upwards
  object.rotation.y = -glide.yaw; // y became z, so the turn is mirrored
}

renderer.setAnimationLoop(() => {
  const { local } = channel.sample((key, x, y, state, freshness, glide) => {
    place(avatarOf(key, state.name), x, y, glide);
  });
  place(me, local.x, local.y, local.glide);
  renderer.render(scene, camera);
});
```

The visitor and `frame.local` get the drawn values in one reused `glide` object each. In `onFrame` they are in the states themselves. Nothing changes on the server or on the wire, where such a field is an ordinary part of the state.

**Mechanics:** The fields share samples, delay, coasting and gaps with the position, so somebody who only turns their head is in motion. The local entity glides and is corrected in them, too. A correction in one of them eases even when `computeError` reports nothing, because the default looks at `x` and `y` only. It snaps where the position does: when the entity was placed elsewhere, and after a silence longer than `snapGapMs`. Send these fields as `apply` computes them. A server that rounds them corrects with every acknowledgement and starts the easing again each time.

**Limits:** `x` and `y` alone decide what is a jump, since the other fields have units of their own. A jump is one in every field. When the server changes only the height, for example to put somebody on the floor above, the height glides for one update interval.

**Limits:** A field that is missing or no finite number shows its newest value and does not disturb the others. A drawn angle can lie outside the range that your states use, such as 365 degrees.

#### Binary state and spatial cells

Use the same 0.6 prerelease in the server and client. Smooth and CellSnap
use their existing schema 1 capabilities. Update all workers and browser
assets together when moving from an earlier prerelease.

A Smooth group can include new entities, removals and plain positions
alongside field changes. When an entity introduces a field, other entities
in the group can use its name immediately. The client can reuse existing
numeric streams and applies the group only after reading the complete frame.
A truncated value, a nonfinite coordinate, extra bytes or nonzero padding
leave the previous state and field dictionaries unchanged. The decoder
discards new streams from a rejected group even when another entity
already uses the same field name.
The decoder reuses the field order when a known entity sends the same
fields in the same row of consecutive groups. When a field starts changing
again, the decoder can reuse the new order on the very next update.
For example, a moving entity may send `x` and `y` every tick and add
`hp` for two ticks. The second of those ticks can repeat all three
fields. A repeat needs a nonempty numeric field list.
A rejected change leaves the clock, the previous order and the stream
values available for the next group.
A removal in a group or a standalone frame clears the cached order only
after the full frame passes these checks. Reassigning the entity's ID
also clears the order. Several new entities can take the IDs of entities
absent from the group. The client can keep the other streams in place
even if more rows follow. When a removal left an ID without a state,
the decoder checks that the new state still fits. Inline keys can occupy
space without taking an ID.
If a later row refers to a reassigned ID, the decoder resolves it against
the new assignment. If a displaced entity returns, its first update
supplies a fresh set of fields.

CellSnap decodes each record independently. For repeated layouts with
16 to 96 fields, the decoder can reuse a blank object template. It checks
every field name against the incoming bytes and returns a fresh object.
Only short ASCII names and empty slots are cached. Changing layouts can
fall back to ordinary decoding without a reset or another snapshot.

- Pass `encodeBinary(state)` to `createSmoothWireCodec` or
  `createCellWireCodec` and `decodeBinary(bytes)` to `createSmoothChannel`
  for an application-specific state layout. Return a nonempty `Uint8Array`
  for states you encode, or `null` to use the built-in representation.
  The decoder receives its own copy. With `wire.state`, encode the packed
  value and return that packed shape from the decoder for `unpack`.
  Only use an application encoder when every subscriber has its decoder.
- Publish a `cell-batch` with `{ t, entries }` for one cell and tick.
  Each entry is `{ key, data }` or `{ key, remove: true }`. A removal from
  a previous cell cannot remove an entity that has already moved.
- A discrete event published as `event` on any cell topic reaches
  `channel.onEvent` with `origin: 'server'`. The cell codec sends it as JSON.
  `channel.cellEvents` is `true` on channels that deliver these themselves,
  so a wrapper that reads cell events from the topic store can check it and
  skip its own delivery.
- An entry's string `key` identifies the entity, also when the row holds an
  `entityId` of its own. To send short numeric ids instead, pass
  `numericIds: true` to `createCellWireCodec`. Give each room a
  `createEntityIdRegistry()` and assign ids with `getOrAssign(key)`.
  Send the mapping to every viewer before the first update that uses it,
  including on join and resync. Resolve ids on the channel with
  `resolveEntityKey(id)` so they match the sync roster and the owner's
  key. Unmapped ids use their decimal string. Release departed keys and
  avoid reusing ids while late frames can arrive.
- Frames carry the full timestamp, so `decodeCell(payload, 1)` returns it
  exactly for any clock, a recording included. `fullTimestamp: false` on
  `createCellWireCodec` or `encodeCell` sends its low 16 bits, which saves
  about four bytes a frame. `createSmoothChannel` restores the rest from the
  server clock it estimates from sync. Include `t` in sync replies if the
  room has a clock of its own.
- To decode a short stamp yourself, pass a reference with
  `decodeCell(payload, 1, { refEpochMs })`. It must be within -32768 to
  +32767 milliseconds of the original timestamp. Without a reference the
  result is `null`. One outside that window selects the wrong 65536 ms cycle.
- States and acknowledgements reach the client as `JSON.parse` of
  `JSON.stringify` would return them. Send raw bytes through
  `encodeBinary` and `decodeBinary`.

#### Binary command batches

Use one `createCommandBundler` per ordered `smooth.command:2` binding. The
server entry exports `features.commandV2`, `smoothCommandV2IngressCodec`,
`registerIngress`, the sub-op constants and the low-level codec helpers.

Smooth sends command objects with their field names. The browser bundle
omits the optional encoder for repeated object shapes. It can still read
shape definitions and references sent by a peer.

Grouped updates can change labels and numeric fields together. For known
entities the decoder reuses the active numeric streams and waits for the
entire group before retiring a field. An incomplete group leaves the
previous state intact. Between consecutive groups of the same size, a
repeated numeric update can reuse the stream lookup for its row. Changing
the entity or field list makes the decoder resolve it again.

Cursor and Smooth append up to 16 bytes of packed numbers directly to
the frame. The final byte still uses zeroes for any unused bits.

An owner acknowledgement with one changed text field writes that field
directly into the outgoing frame. The encoder remembers a detached value,
so a short label sliced from a larger string can outlive its source.

```js
import { createCommandBundler } from "svelte-adapter-uws/plugins/smooth/client";

const batch = createCommandBundler({
  send: (bytes, version) => binding.send(version, bytes, { volatile: false }),
  maxBatch: 3,
});
batch.push(10, { dx: 2 });
batch.push(11, { dx: 3 });
batch.push(12, { dx: -1 }); // one frame with three commands
```

`svelte-adapter-uws/plugins/smooth/commands` exports `createCommandBundler`
alone. An app that decides at run time whether it sends binary commands can
load it there with `import()` and keep it out of the first download.

Call `batch.acknowledge(id)` when the owner acknowledgement confirms the
latest sent id on **this binding**. Only then can the next batch use a
relative first id. Earlier acknowledgements cannot confirm a later batch.
If round trips exceed the flush interval, every batch can need a full first
id. Batching still reduces frame count compared with sending each command
separately. A successful `send` commits the local id, but admission can still
drop the frame. Returning `false` drops the batch without requeue and forces
the next send to be absolute.

- `maxBatch` ranges from 1 to 4096 and defaults to 16. Call `flush()` for a
  partial batch or set `flushIntervalMs` to a positive delay from the first
  pending command. The default of 0 disables the timer.
- `absolute: true` always sends a full first id. Use it on unordered or
  unreliable transports. `redundantCommands` (0 to 16, default 0) prepends
  recent sent commands as space permits under the 4096-entry limit. Positive
  values force absolute batches. A repeated id can execute at most once.
- Call `reset()` on rebind, reconnect or fallback to another command path.
  Discard acknowledgements from previous bindings. Call `destroy()` to
  release the timer and queued commands permanently.

On the server, register `smoothCommandV2IngressCodec({ authority })` under
its `kind`. It routes batches to `authority.enqueue(key, commands, ws)` for
a string target or `{ key }`. Supply `resolveKey` for another target shape,
or `onBatch` for a custom route. Use `bind` to authorize targets and check
ownership in custom routes. `sendCenter(x, y)`, `sendCenterClear()` and
`sendAction({ data })` share that binding and call `onCenter`, `onCenterClear`
and `onAction` independently of the batch queue. The application defines the
action and can include an id, coordinates or an angle.

For custom encoders, use `prepareSmoothCommandV2` and commit only accepted
sends. Choose `absolute: true` until the peer confirms the base. See
[section 6.5 of the protocol](../PROTOCOL.md) for all field layouts.

#### Deterministic shared random

**Required action:** Import the generator from its dependency-free universal
entry point when world generation, tests, prediction, and authority must replay
the same draws. Reseed with the same command or simulation seed before
consuming the stream.

```js run
import { createSharedRandom } from "svelte-adapter-uws/plugins/smooth/random";

const rng = createSharedRandom(42);
const spawnX = rng.float();
rng.reseed(42); // the next draw is spawnX again
```

### CRDT documents (replicas, sync, persistence)

You can pass `createCrdtWireCodec()` directly to `platform.publishWire` and `platform.sendWire`. With `{ binary: false }` the factory returns `null`. If you choose the setting at runtime, check the result before passing it on.

An encoder must accept an unknown payload and return `null` for values it cannot encode.

The building blocks for conflict-free shared documents: every participant holds a local replica, concurrent edits merge to the same value everywhere without a transform step, and reconnect/offline recovery is one idempotent state-vector exchange. The high-level surface lives in [svelte-realtime](https://github.com/lanteanio/svelte-realtime)'s `live.doc()` / `live.map()` / `live.array()`; the adapter ships the primitives for apps composing their own wire. Built on [yjs](https://github.com/yjs/yjs) (a regular dependency, loaded only when these subpaths are imported). Only [`applySyncAnswer`](#sync-answers-for-a-document-of-your-own) takes a Yjs document. To everything else on the public surface documents are opaque bytes.

```js
// Server: the per-topic authoritative replica set + the persistence schedule.
import {
  createCrdtAuthority,
  normalizeCrdtAccess,
} from "svelte-adapter-uws/plugins/crdt/replica";
import {
  connectionAcceptsCrdtV2,
  createCrdtWireCodec,
  CRDT_TOPIC_PREFIX,
} from "svelte-adapter-uws/plugins/crdt";

const authority = createCrdtAuthority({
  persist: {
    load: (topic, { signal }) => db.loadSnapshot(topic, { signal }), // once per cold topic; concurrent joins coalesce
    store: (topic, bytes, { signal, deadline, attempt }) =>
      // debounced, compacted, flushed on empty
      db.saveSnapshot(topic, bytes, {
        signal,
        timeout: deadline && deadline - Date.now(),
      }),
  },
});
const codec = createCrdtWireCodec();

// A joiner syncs: reference the replica, answer with exactly what it lacks.
await authority.acquire(topic);
const reply = {
  // diff: the missing structs (full state for a new client), format: how to read them,
  // pieces: only for a document that takes long to build from one update
  ...authority.answerSync(topic, clientStateVector, connectionAcceptsCrdtV2(ws)),
  sv: authority.stateVector(topic), // so the client can upload what the SERVER lacks
  maxUpdateBytes: 262_144, // the limit of the authority: a larger upload comes in parts
};

// Merge a new edit; duplicate or already-held state returns null.
const bytes = authority.applyUpdate(topic, updateBytes);
if (bytes)
  platform.publishWire(
    CRDT_TOPIC_PREFIX + topic,
    "crdt",
    { op: "update", bytes: Array.from(bytes) },
    codec,
    { excludeWs: sender },
  );

// The last leaver: the final store runs before the replica unloads.
authority.release(topic);

// Graceful shutdown: flush, then act on what did NOT land. destroy() discards.
// In the `dispose` hook of hooks.ws, when the last visitors have left.
const flushed = await authority.persistNow(); // bounded by flushTimeout (default 10s)
if (!flushed.ok)
  console.error("crdt documents not persisted", flushed.dirty, flushed.failed);
authority.destroy();
```

`ok` is exactly `flushed.dirty.length === 0`, so an authority configured with no `persist.store` hook reports `ok: false` for any topic holding edits - it has nothing to make them durable with, and the snippet above logs on shutdown for an in-memory-only setup.

`answerSync` sends the whole document in the Yjs v2 update format, `format: 2`, when the client reads it and it is shorter. That is what a first load gets, and an answer that takes back rejected edits. In our measurements a rich text of 300 paragraphs with 5,000 edits went from 659 to 405 KB, sent as base64 in JSON, a board of 200 cards after 5,000 moves from 81 to 62 KB, and a list of 1,000 objects stayed at 105 KB. Every other answer is v1, `format: 1`: a document in which edits wait for others, or with a value in an embed or a format that v2 would change (a key `__proto__`, half of a surrogate pair), and all that an open document still lacks. Live edits and uploads are v1 as well, because one typed character takes 38 bytes instead of 31 on the wire in v2. `authority.diff(topic, stateVector)` always gives v1. Send `format` and `sv` along with `diff`: the channel refuses bytes that do not fit `format`, stays `degraded` and asks again.

Yjs can take seconds to build a large document from one update when many people wrote at the same places. For such a document `answerSync` adds `pieces` to a first load in v1, and the channel builds the document from several updates, in an order that takes a fraction of the time. Send `pieces` along as well. A client that does not know the field ends with the same document.

#### Sync answers for a document of your own

An application that keeps its own `Y.Doc` instead of a channel, in the browser or on the server, brings the answer into it with `applySyncAnswer`:

```js
import * as Y from "yjs";
import { applySyncAnswer } from "svelte-adapter-uws/plugins/crdt/sync";

const doc = new Y.Doc();
applySyncAnswer(doc, reply, "server"); // like Y.applyUpdate, the last argument is the origin
```

It reads `diff` in the `format` of the answer and builds the document from `pieces` where the answer has them, all in one transaction. The bytes can be a `Uint8Array` or the array of numbers that JSON makes of them. An answer without `diff` changes nothing. To copy a document on the server, for a check of your own for example, ask for it without a state vector: `applySyncAnswer(doc, authority.answerSync(topic, null, false))`. The document has to come from the yjs that the adapter uses, so the function throws when two versions of yjs are installed and `doc` is from the other one.

#### The client channel

```js
// Client: the channel owns the local replica and the recovery loop.
import { createCrdtChannel } from "svelte-adapter-uws/plugins/crdt/channel";

const channel = createCrdtChannel({ transport: { sendUpdate, sync, close } });
const cards = channel.map("cards");
cards.onChange((keys) => render(keys));
cards.set("c1", { title: "hello" }); // optimistic until the first sync
```

When you overwrite one map key many times in a transaction, the final value
can be small even if merging its earlier values takes substantial temporary
memory. This is most visible with `gc: false` on a plain `Y.Doc`. The client
channel groups long runs of deleted items before Yjs merges the remaining
groups. If only the last value matters, set it once. Splitting work into
batches also changes which intermediate values observers can see.

Edits before the first sync or while disconnected appear locally right away.
A writable sync uploads them. If the server grants read-only access, the
channel keeps the local view until it receives a complete server snapshot,
then corrects the existing facets and calls their `onChange` handlers before
reporting `synced`. That also happens when write access returns in the
meantime: the rejected edits are never sent, and `readOnly` stays true until
they are gone. An edit of a nested type while the document is read-only is
taken back in the same way. Read nested types from the facet again once
`synced` is reported, the ones from before no longer belong to the document.
Disable editing while `channel.readOnly` is true.

What a client uploads after a sync can be larger than one update may be, for example after an hour without a connection. Name the limits of your server in the sync reply: `maxUpdateBytes` and `maxDocumentBytes` of the authority and `maxFrameBytes`, the `platform.maxPayloadLength`. The channel then sends such an upload in parts. After each part it calls `sync` again, and the `sv` of the reply decides what comes next. So answer a sync after the updates that came before it on the connection; a part that is missing in the reply goes up again a second later, then after 2, 4 and up to 30 seconds, and at once after a reconnect. The channel does not give up, and `degraded` is true from the first part that the server did not take. A part consists of whole transactions, which means that the server, a check of yours and other people only see states that the user had. Edits made meanwhile wait and go along. An edit of somebody else that waits in the document for one that got lost does not hold the parts up: it goes along with the last one. Until the last part is sent `synced` is false, or `degraded` is true if the channel was in sync before. The next sync shows whether the last one arrived as well. For a delete it needs the `diff` for that, so leave an empty one in the reply too. A server that has lost the document gets it back in parts too. Those are cut from the document and not along transactions, so a check of yours can see a state there that nobody had. A part is measured in bytes only: an authority with `maxUpdateStructs` can still refuse one that holds many small edits.

One transaction that is larger than an update, such as a large paste, is cut between its items, and a text or a row of values between two characters or values. So `maxUpdateBytes` limits a message, not an edit. To keep a paste small, check it before the edit, and limit the document with `maxDocumentBytes`. Others see such a transaction arrive in steps. What it deletes goes last: while a large text is replaced, they see the new text grow beside the old one, and if the upload stops halfway, the old one is still there. Only a value under the same key goes when the new one arrives, which for a nested type is before its content. When others edit the same rich text meanwhile, a few characters next to a cut can keep a format too many. The channel does not cut a transaction that `maxDocumentBytes` has no room for, with the old content beside the new, or one with a value that no update can carry. After everything before it has arrived it hands that one to `sendUpdate` as it is, once for a connection, for your refusal. From then on `degraded` is true and later edits stay in the page, until what was too large is changed or deleted there. A value that is larger than a part goes alone, if one update and one message can hold it. A server that has lost the document gets back all but such a value and what refers to it. Without limits in the reply all goes up as one update.

A transport may also supply `ingress`, the bind target of a `crdt.update:1` binary ingress binding, and `canSendBinaryUpdate(byteLength)`: the channel then sends each update the predicate allows as raw bytes over that binding and uses `sendUpdate` while the binding is not live or the predicate refuses. The server side decodes it with `decodeCrdtIngressUpdate` from `svelte-adapter-uws/plugins/crdt`; the decoded `bytes` is a view of the received frame, so copy it before keeping it past the ingress `route` call.

#### CRDT binary client sink

Importing this browser entry advertises `crdt.protocol:1` before the first
hello and installs the binary sink. Register a handler to route each decoded
opaque update to the correct mounted replica; retain the returned unsubscribe
function for component teardown.

```js
import { onCrdtFrame } from "svelte-adapter-uws/plugins/crdt/client";

const off = onCrdtFrame(({ topic, op, bytes }) => {
  replicas.get(topic)?.apply(op, bytes);
});

// on component teardown
off();
```

A collaborative `text` facet additionally exposes **position anchors that survive concurrent edits** - the primitive a selection or cursor highlight needs so it stays on the same characters as other users type around it. `text.anchorRange(start, end)` encodes a `[start, end)` range as opaque bytes; `text.resolveRange(bytes)` maps them back to current `{ start, end }` offsets on any converged replica, after arbitrary concurrent inserts and deletes. The start binds right and the end binds left, so an insert exactly at either edge stays outside the range while one strictly inside extends it. The two offsets may come in either order, such as the anchor and focus of a browser selection. Two equal offsets are a caret: it stays a caret, in front of text that others insert there. Deleting the anchored text collapses the range to a caret at the deletion point, and a malformed or unresolvable blob returns `null`. `anchorRange` is a read (no write access). The bytes are opaque - no CRDT-library type crosses the API - so they ride a presence roster or any side channel; this is what `svelte-realtime`'s `live.multiplayer({ selections: 'crdt' })` is built on.

The properties that make it correct: the merge is commutative and idempotent, so apply order never matters and replaying overlap is a no-op - which collapses every recovery path (reconnect, offline, a frame lost to backpressure) into the same two-way exchange: the client sends its state vector, applies the server's diff, and uploads `encodeStateAsUpdate(localDoc, serverVector)`. The local replica IS the offline queue; there is no frame bookkeeping to lose. A dependency gap after any apply (the fingerprint of a lost frame, whatever dropped it) schedules a debounced resync through the same exchange - and because that detector needs a causally-later update to expose the gap, the healthy channel also runs the exchange on a low-frequency background cadence (`reconcileIntervalMs`, default 30s, `0` disables; finite values above 2147483647 ms are capped at that timer limit), so a lost frame with no successor - the last edit before everyone goes idle - converges within one cadence tick instead of standing until the next reconnect. If the server lacks the missing edit as well, its answer leaves the gap open. The channel then asks again at that cadence only and writes one `client.crdt.gap` warning with the topic to the browser console; an update that fills the gap still heals it at once. If that update is lost on the way to a tab, later edits of the same client make the tab ask again at once, unless they only continue edits that already wait there; then it heals at that cadence. An in-sync exchange uploads nothing and gets an answer without a diff: 234 bytes both ways for a rich text after 5,000 edits. A state vector does not cover deletions, so the channel names them with one more entry once they take more than 32 bytes: a client id made of their hash, with clock 0. Pass the vector on as it is, and send a `diff` of no bytes as such. A server that answers with plain Yjs sends all deletions with each answer. The server re-runs the document guard on each exchange (that is also how a mid-session permission change reaches a connected client), so a guard that queries a database sees roughly one call per mounted client per cadence. Persistence is never on the message path: the authority captures a consistent full-state snapshot and writes it on a debounce/max-wait/compaction schedule, with the final store gating the unload so a dirty replica is never destroyed - and stores for one topic are chained so they can never race each other out of order.

The scheduled path is best-effort - a rejected store retries at the max-wait cadence and the operator watches `onError` - but an explicit `persistNow()` is not, because a caller that awaits it is usually about to exit. It resolves (never rejects) to `{ ok, durable, declined, failed, timedOut, dirty }`, so a shutdown path can tell "every store rejected" from "everything is durable" instead of both looking like success, and it is bounded by `flushTimeout` (default 10000 ms; per call `persistNow(topic?, { timeout })`, `Infinity` to wait indefinitely) so one wedged backend cannot hold the process open until the orchestrator kills it. It waits for the edits made before the call. Later ones are listed in `dirty` as long as they are not stored, so a visitor who keeps typing does not hold it up. `ok` is exactly "nothing is left unconfirmed", so `if (result.ok) authority.destroy()` can never discard bytes - and `destroy()` discards pending edits by contract, so check the flush result before calling it. On expiry the unfinished topics are reported in `timedOut` and their `store` call's `AbortSignal` fires; that write is then abandoned - whatever it eventually answers is discarded, the replica goes back to dirty, and a fresh full-state write is scheduled - so a flush that gave up can never leave unwritten bytes looking stored. It is one rescheduled write, not an unbounded retry loop: if that one also never settles, only the next `persistNow()` recovers the topic - editing does not, because the edit's own write queues behind the wedged one - which is why a deployment that can wedge a write wants a periodic flush, such as `setInterval(() => authority.persistNow(), 60_000)`, and why a shutdown path should act on `dirty` rather than flush and exit. Leave an interval longer than the budget (10 seconds by default), and take a budget longer than your slowest write: a write that is not done when the budget ends is given up. A write that a second, longer-budget `persistNow()` is still waiting on is left running, and the `deadline` it was handed is that longer flush's: the shortest budget in the process decides for nobody but itself.

A store that only has to wait, for example for a lease that another instance holds, rejects with an error that has a numeric `retryAfterMs`. Once nobody references the replica, the write is repeated after that time (at least 100 ms, a little later when many documents wait) instead of `debounceMaxWait`. `persistNow()` repeats it within its budget, the last time shortly before the end:

```js
if (!(await lease.acquire(topic)))
  throw Object.assign(new Error("another instance is saving"), { retryAfterMs: 1000 });
```

Return `false` only when the data is known to be safe elsewhere, because a replica nobody references is unloaded then. A refused lease does not say that: its holder can have missed the last edit. A replica whose store fails stays loaded and is written once the store works again. Two limits apply to a document that is still not stored a minute after the last reference was released. It no longer keeps a process alive that has nothing else to do, and all such documents of a thread take a 128th of the heap limit (encoded) at most, 32 MiB of 4 GB, because lists of small maps need 25 to 47 times that in memory. A document above half of that raises it to twice its own size. Past that the largest ones are dropped with their unsaved edits, never one that is being written: it goes when that write has failed or was given up. `onError` hears of each, without it the server logs `crdt.edits-dropped` with their number, and a later `persistNow()` does not know them any more. A `store` call that never answers counts as being written, so the limit does not cover it: give the call a timeout of its own. To keep more, raise the heap limit (`node --max-old-space-size`). To accept no edits that may get lost, let `persist.load` reject while the storage is away: no further document opens then.

The hooks receive the context they run in: `store(topic, bytes, { signal, deadline, attempt })` and `load(topic, { signal })`. `attempt` counts consecutive writes of the same unstored state that did not confirm - 1 after a durable write, and 1 however fast the edits arrive against a healthy backend - and `signal` also aborts when the topic is erased with `drop()` or the authority is destroyed. Honouring `signal` is optional; a host that ignores it can see the rescheduled write overlap the one it abandoned, so honour it if you want a topic's writes strictly serialized. `deadline` is the epoch-ms reading at which the LAST flush waiting on that write stops waiting (`null` when nothing bounds it), taken when the write is dispatched; a flush that joins a write already in flight cannot widen the reading the host took, so a host that must keep a write alive for whoever is still waiting bounds on `signal` as well. A call cancelled by `drop()` or `destroy()` does not reach `onError` - tearing down is not a persistence fault - while one cancelled by a flush deadline does, and only the flush-deadline case re-dirties the record and reschedules, since an erase or teardown has no record left.

`normalizeCrdtAccess` is the one definition of the `{read, write, comment}` access record both layers share: a boolean widens to all three rights, a partial record defaults missing rights to false. Granting write access trusts the writer with the whole document, including other writers' edits: any writer can overwrite or delete existing items in the shared document regardless of client ID, and Yjs client IDs are not bound to authenticated principals. Applications that require per-user attribution or integrity must enforce it in their own data model. The `comment` right is carried and cached in the access record, while no built-in comment-only update path exists because the server cannot structurally verify that a client update touches only comment metadata without exposing a write bypass.

#### Byte budgets and atomic admission

`createCrdtAuthority` bounds both single updates and total retained document state by default so untrusted peers cannot grow server memory without limit:

- `maxUpdateBytes` (default `Math.min(262_144, maxDocumentBytes)` / up to 256 KiB): hard byte ceiling for a single client update (`source: 'client'`, the default). Oversized `Uint8Array` or `number[]` inputs are refused before copying or decoding.
- `maxDocumentBytes` (default `1_048_576` / 1 MiB, minimum `2`): hard byte ceiling for total retained document state per topic, measuring canonical encoded state PLUS unintegrated Yjs `pendingStructs` and `pendingDs` buffers. No update takes a document past it, and a client update that would take one within a few hundred bytes of it can be refused as well. What an update deletes is taken off first, so a full document can still be cut down.
- `maxClusterUpdateBytes` (default `maxDocumentBytes + maxUpdateBytes`): separate single-update byte ceiling for trusted cluster/relay updates passed with `{ source: 'cluster' }`, still subject to `maxDocumentBytes`. If you set it, leave it well above `maxUpdateBytes`: an instance that refuses what another has accepted holds a different document from then on.
- `maxRootTypes` (default `1_024`, `Infinity` for no limit): root types per document, such as `doc.getText('notes')`. Yjs looks up the name of a root type by walking all of them, for every map key and every other item without neighbours. The authority saves itself that when it encodes a document, but a browser that gets many such items does not. An update past the limit is refused with `ROOT_TYPES_LIMIT_EXCEEDED`, from clients and from the cluster, and `persist.load` rejects a stored document past it. Raise it for an app that keeps one root type per record, or keep the records in one `Y.Map`.
- `maxSubdocuments` (default `1_024`, `Infinity` for no limit): subdocuments (`new Y.Doc()` as a value) in a document. Yjs keeps about 3 KB in memory for each, however few bytes it sends for it. A client update that would add more is refused with `UPDATE_TOO_COMPLEX`. Updates with `{ source: 'cluster' }` are not, and a stored document with more still opens and takes other edits. Raise it for an app that keeps one subdocument per record.
- `maxUpdateStructs` (default `Infinity`): items in a single client update. One past the limit is refused with `UPDATE_TOO_COMPLEX`. A large paste or undo has thousands of items, and `maxUpdateBytes` bounds them already.
- `maxUpdateCopies` (default `268_435_456`, `Infinity` for no limit): array values a browser may copy for a single client update. Numbers, strings and plain objects that one client adds to a `Y.Array` next to each other form one run, and Yjs copies the rest of the run at every place where an update changes it. The authority cuts its own copy of the run in halves first, so tens of thousands of places take it a fraction of a second, and it sends a run that comes with an update in the parts it ends up in. But a browser that has the run already needs about a second for an update at the limit and minutes for the largest one, so an update past the limit is refused with `UPDATE_TOO_COMPLEX`. By default one update can replace 5,000 values scattered over a run of 100,000, every third one of 30,000, or delete every other one of 23,000. Deleting two of every four values of 60,000 is refused: every browser would stand still for four seconds. Replacing or adding many values next to each other is not affected, and neither is an update with up to 16 changes. If your app changes more at once, raise the limit, make the change in several transactions while connected, or store records as `Y.Map`s, which form no runs. Values and deletes that wait for an earlier update count together when they arrive. `{ source: 'cluster' }` and stored documents have no such limit.
- **Typed admission (`admitUpdate`):** Returns `{ ok: true, applied: true, bytes, code: null, documentBytes }` when applied, `{ ok: true, applied: false, bytes: null, code: 'DUPLICATE', documentBytes }` for idempotent duplicates, or `{ ok: false, applied: false, bytes: null, code, limit?, actual?, documentBytes? }` with `code` in `'UPDATE_TOO_LARGE' | 'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX' | 'MALFORMED_UPDATE' | 'UNLOADED' | 'DESTROYED'`. `applyUpdate(topic, bytes, options?)` delegates to `admitUpdate` and returns `Uint8Array | null`. `documentBytes` in a result is what the document holds at most, `documentBytes(topic)` reads the exact size (or `null` when unloaded). The authority merges adjacent deleted items when it encodes the document. After edits that deleted nothing, such as typing or adding a new key, saves and sync replies skip that pass.
- **Structural admission:** an update is decoded and dry-run against the replica before Yjs applies it, so live subscribers and a replica rebuilt from `diff()` cannot end up with different documents. An editor that reconnects uploads everything its replica holds, including what others sent it, so a struct that does not fit never costs the rest of the update. An item whose neighbours are in different lists goes into the list of its left one. An empty struct takes the place of an item whose parent is not a container. A struct that contradicts the replica, because its client used the same ids twice, is left out, and an update with nothing else in it is a `DUPLICATE`. An embed, a format or an older JSON value nested more than 512 levels deep goes in as deleted, because encoding the document could run out of stack. An array or map value that deep makes an update malformed. A client's update that nests containers more than 512 levels deep is refused with `UPDATE_TOO_COMPLEX`, because Yjs deletes a container with a call for each level in it and runs out of stack after one to two thousand. One that waited for a missing update, or comes from another instance, goes in as an empty struct when it would lie deeper, so that nobody else's update is refused for it. A stored document may hold deeper ones, also when it reaches an instance that has nothing of it yet. An update that deletes more than 512 levels of them at once is refused in the same way; delete such a container from the inside, up to 512 levels at a time. `MALFORMED_UPDATE` means that the framing is malformed or that no item of a client's update lands in the list its editor put it into; the editor should then load the document again. `persist.load` and updates with `{ source: 'cluster' }`, which another instance accepted, are refused with it for malformed framing, or if an item still has no place on which all replicas agree after the authority chose new neighbours for it. No update is known that leads to the second.
- **Items with anchors out of order:** a Yjs item names its left and right neighbour. `Y.UndoManager` can restore content between two units that were never next to each other, or in reverse order, and Yjs then places the item differently live and from stored state. Such an item keeps its left anchor and gets the right one of the item holding it, or the reverse if it has no left one. Every instance picks the same pair, and what `Y.UndoManager` restores ends up where the editor that sent it shows it.
- **Replacing a map value:** When one value replaces the current entry of a key, the authority checks the value and the deletion together. A concurrent edit of the same key, a nested container or an update that could release waiting edits still goes through the full check.
- **Map deletes after undo:** an undo can restore several values of one map key as a single item. A map shows the last one, so the others go out as deleted. A later delete can include the preceding deleted values so editors that kept them together can remove the whole item. Broadcast the `bytes` of an applied result, even when they differ from the input. The next stored snapshot includes the resulting state.
- **Many inserts at one place:** Yjs compares a new item with every item between its anchors. A client update gets 16,384 of these comparisons (64 times `maxSamePositionInserts`, default `256`, `Infinity` for no limit), and as many again for items whose place does not follow from the one their writer put there just before. Past the first 16,384, all items of the update get the neighbours at their place as anchors, so that neither the server nor a connected browser has to compare them again while the document stays open. Whoever opens it from its bytes starts anew, see [documents that take long to build](#documents-that-take-long-to-build). An item whose place is not found even so goes directly next to its own anchor, for example a single entry at a place where others added 17,000. If only parked items an update releases cost that much, the update itself stays as it is. Nothing is refused, and the cost of placing an update's items grows with its size, not with the document. The editor that sent a changed update keeps the anchors it chose. It can then show another order than everybody else, at once if a place was not found and otherwise for what somebody else added there meanwhile and sends later. Sending it the `bytes` does not change that, loading the document again does.
- **Updates that arrive out of order:** what refers to content the document does not have yet waits. Once an update fills the gap, the structs it releases go out with it, so a viewer who joined in between gets them too. A long row of structs that wait for each other takes Yjs seconds with every character of the client at its end. The authority therefore keeps them away from its own Yjs, and at most 1,024 structs may wait in a document. An update that has to wait past that is refused with `UPDATE_TOO_COMPLEX`, and what it deletes stays. Deletes for clocks a client has not reached yet wait in the same way, and only about as many may wait as a later edit could afford to have cut (around a thousand by default), so one client cannot pre-place deletes that make another's next edit too complex to apply; a client update past that count is refused with `UPDATE_TOO_COMPLEX` as well. Ask the editor to sync then: its next upload has what was missing. If some of the content in an update fits, that content and the deletes are applied, and the rest is left out until the editor syncs again. Updates with `{ source: 'cluster' }` and stored documents keep more, but past 4,096 `diff()` with a state vector leaves them out until they fit. Without one it returns the whole document, for a store. Send the `bytes` to the sender as well when they are not the ones it sent. Something its update released can have been dropped, and what it adds beside that later would be missing for everybody else. Another client can have parked structs under the ids the sender uses next, and what it types under those is a `DUPLICATE` until its Yjs hears of them and takes a new client id.
- **Deletes over a long list:** when a transaction ends, Yjs merges what it deleted piece by piece and moves everything behind each piece, seconds for a list of a hundred thousand items that was built in small pieces. When more than 1,024 items are to be merged, the authority and the client channel do it in one pass, after observers, undo managers and editor bindings have read the deleted content. Reading `doc.gc` in a `beforeTransaction` callback during format cleanup does not discard the deleted text. The document is the same as with plain Yjs. A `Y.Doc` of your own does not have this.
- **Persistence loads and diffs:** `persist.load` snapshots are validated against `maxDocumentBytes` (both raw length and post-load retained+pending size) and structural integrity before loading; rejected loads leave the topic unloaded and reject `acquire()` with `CrdtAuthorityError` (`code: 'DOCUMENT_TOO_LARGE' | 'ROOT_TYPES_LIMIT_EXCEEDED' | 'UPDATE_TOO_COMPLEX' | 'MALFORMED_UPDATE'`, optional `limit`/`actual`). `diff(topic, stateVector)` bounds and validates `stateVector` and falls back to the canonical full state whenever a differential update would exceed full state or `maxDocumentBytes`. For a small update, the authority can skip encoding the full document when the number of stored Yjs structs already proves the update fits. An empty state vector asks for the whole document, so the authority can send the same bytes it used to check the size. Detect this capability via `features.documentBudget`.

#### Documents that take long to build

Yjs builds a document in another order than the one its updates arrived in, and can compare far more items for that than it did for all of them together. The authority counts the comparisons before it opens a stored document, and before it takes a whole document from another instance into an empty replica. When the order of Yjs takes long, it builds the document in pieces, in an order that follows how the document was made. The result is the same document, byte for byte.

- **What is refused:** a document that takes more than 4,194,304 comparisons in both orders. A made-up one close to that opened in 1.3 seconds on a test server, the counting included. `acquire()` then rejects with `UPDATE_TOO_COMPLEX`, and `admitUpdate` returns it for the document of another instance. Whoever asks for a refused document again is answered at once. An open document is never refused for this: updates go into the document in memory, which is not built again.
- **What to do then:** replace the stored document, or open it with a larger `maxSamePositionInserts`. That raises the limit in proportion, and `Infinity` removes it. A smaller value does not lower it, so a server that is stricter with client updates still opens every document.
- **In a browser:** a page that opens the document builds it as well. With `pieces` in the first [sync answer](#sync-answers-for-a-document-of-your-own) it takes the same short way as the server. A page that already holds a part of the document builds the rest as one update.

Single-edit merge measures ~2us, a 500-edit offline flush applies in ~0.4ms, and full-state compaction at a 100-entry document costs ~51us (`bench/micro-crdt-apply.mjs`).

### Queue (ordered delivery)

Per-key async task queue with configurable concurrency and backpressure. With the default `concurrency: 1`, tasks are processed strictly in order per key - useful for sequential operations like collaborative editing, turn-based games, or transaction sequences. With `concurrency > 1`, dequeue order is preserved but tasks run in parallel, so completion order is not guaranteed.

> **Authorization:** the queue serializes tasks by key; it does not decide who is allowed to enqueue under a given key. If your handler builds the queue key from a wire field without checking ownership (e.g. `key: payload.docId`), an unauthorized client can interleave tasks into another tenant's queue and either DoS the owner with high-priority work or starve their queue with low-priority padding. Derive the queue key from a trusted prefix - e.g. `\`doc:${assertedDocId(ctx, payload.docId)}\``. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/queue.js
import { createQueue } from "svelte-adapter-uws/plugins/queue";

// Sequential processing per key (default concurrency: 1)
export const queue = createQueue({ maxSize: 100 });
```

#### Usage

```js
// src/hooks.ws.js
import { queue } from "#lib/server/queue.js";

export async function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());

  // Messages for the same topic are processed one at a time
  const result = await queue.push(msg.topic, async () => {
    const record = await db.update(msg.data);
    platform.publish(msg.topic, "updated", record);
    return record;
  });
}
```

#### API

| Method                  | Description                                                  |
| ----------------------- | ------------------------------------------------------------ |
| `queue.push(key, task)` | Enqueue a task, returns promise with the task's return value |
| `queue.size(key?)`      | Waiting + running count for a key, or total                  |
| `queue.clear(key?)`     | Cancel waiting tasks (running tasks continue)                |
| `queue.drain(key?)`     | Wait for all tasks to complete                               |
| `queue.stats()`         | Occupancy gauges, peaks, and lifetime totals                 |

#### Options

| Option            | Default     | Description                                                                                                                                                                                                                                                                                                           |
| ----------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `concurrency`     | `1`         | Max concurrent tasks per key                                                                                                                                                                                                                                                                                          |
| `maxSize`         | `1_000_000` | Max waiting tasks per key (rejects with `QUEUE_FULL` when exceeded). Pass `Infinity` to disable the cap (not recommended at uWS scale)                                                                                                                                                                                |
| `maxKeys`         | `1_000_000` | Max keys with live work. A key is live from its first accepted `push()` until it has no waiting and no running task, so draining a key frees its slot. A `push()` for a key that is not live rejects with `QUEUE_TOO_MANY_KEYS`; pushes to already-live keys are unaffected. Pass `Infinity` to disable               |
| `maxPendingTotal` | `1_000_000` | Max waiting tasks summed across all keys. Rejects with `QUEUE_BACKLOG_FULL` regardless of how much room the selected key still has under `maxSize`. Set `maxSize` well below it, or one key can take every place. Pass `Infinity` to disable                                                                                                                                        |
| `maxRunningTotal` | `1_000_000` | Max tasks in flight summed across all keys. A scheduling bound, not an admission bound: work above it waits its turn (and is then subject to `maxPendingTotal`) rather than being rejected. Pass `Infinity` to disable                                                                                                |
| `maxKeyLength`    | `256`       | Reject keys longer than this at `push()` entry                                                                                                                                                                                                                                                                        |
| `onDrop`          | `null`      | Called with `{ key, task, reason }` when a bound rejects a task; `reason` is `'maxSize'`, `'maxKeys'` or `'maxPendingTotal'`. A throw or a rejection from it is contained and counted as `stats().onDropErrorsTotal`, so a broken metrics sink cannot change the shed decision or turn `push()`'s rejection into a synchronous throw |

Different keys are independent - `push('room-a', ...)` and `push('room-b', ...)` run concurrently. Only tasks with the same key are queued.

**Per-key bounds do not bound the queue.** `maxSize` and `concurrency` are per key, so N distinct keys each below `maxSize` still add up to N x maxSize waiting tasks, and N keys each below `concurrency` still start N x concurrency tasks at once. That is the shape a high-cardinality key (`user:${userId}`, `doc:${docId}`) produces under load: queueing is bypassed entirely and arbitrary work launches. The three aggregate bounds are what cap the totals, and **they only do anything once you set them**: at the `1_000_000` defaults none of them binds at any realistic load, so a default queue still starts a task per key exactly as it always did. Treat the defaults as a ceiling that turns an OOM into a typed rejection, and set your real capacity:

```js
export const queue = createQueue({
  concurrency: 4,
  maxSize: 1000, // waiting tasks of one doc, well below maxPendingTotal
  maxKeys: 10_000, // how many docs can be mid-flight
  maxPendingTotal: 50_000, // total backlog you are willing to hold
  maxRunningTotal: 64, // total work you are willing to run at once
});
```

Once `maxRunningTotal` binds, keys are serviced round-robin - one task per key per turn - so a busy key cannot hold every running slot. The waiting places are first come, first served across all keys. Without `maxSize`, one key can take all of them, and a push for any other key is then refused with `QUEUE_BACKLOG_FULL`.

#### Shedding

Rejections carry a typed `err.code` and the bound that tripped, so a handler can shed without parsing messages:

| `err.code`            | Raised when                                                                    |
| --------------------- | ------------------------------------------------------------------------------ |
| `QUEUE_FULL`          | the key's waiting list is at `maxSize` (`err.maxSize`)                         |
| `QUEUE_TOO_MANY_KEYS` | the key is new and `maxKeys` keys are live (`err.maxKeys`)                     |
| `QUEUE_BACKLOG_FULL`  | waiting tasks across all keys are at `maxPendingTotal` (`err.maxPendingTotal`) |
| `QUEUE_CLEARED`       | `clear()` cancelled the task before it ran                                     |

Every one also carries `err.key`.

<!-- doc-code: fragment reason="return-statement excerpt from a request handler body" -->
```js
try {
  await queue.push("doc:" + docId, work);
} catch (err) {
  if (err.code === "QUEUE_BACKLOG_FULL")
    return new Response("busy", { status: 503 });
  throw err;
}
```

#### Observability

`queue.stats()` returns live gauges plus lifetime totals. The peaks are what tell you whether a bound needs raising - a `pendingPeak` that sits at `maxPendingTotal` means you are shedding, a `runningPeak` well under `maxRunningTotal` means the bound is not the constraint. `readyCurrent` is how many keys are queued for a running slot, so a `readyCurrent` that stays high is `maxRunningTotal` holding work back.

```js
queue.stats();
// {
//   keysCurrent: 12, pendingCurrent: 340, runningCurrent: 64, readyCurrent: 8,
//   keysPeak: 91, pendingPeak: 12_004, runningPeak: 64,
//   pushedTotal: 918_233, completedTotal: 917_829, failedTotal: 40,
//   clearedTotal: 0, onDropErrorsTotal: 0,
//   dropped: { maxSize: 0, maxKeys: 0, maxPendingTotal: 320 }
// }
```

#### Limitations

- **Server-side only.** No client component.
- **In-memory.** With several workers each one has its own queue, so tasks of one key can run at the same time on two of them. Not durable across restarts.
- **No cancellation.** Running tasks cannot be aborted. `clear()` only rejects waiting tasks, with `QUEUE_CLEARED`.

### Lock (per-key serialization)

Per-key critical-section primitive. Concurrent `withLock(key, fn)` calls on the same key run one at a time in FIFO order; calls on different keys run in parallel. Use this for atomic read-modify-write on user state, "only one in-flight upgrade per resource," or anywhere two concurrent requests racing the same record would corrupt it.

Backed by a per-key FIFO waiter queue: the holder runs `fn` until it settles, then the next waiter is promoted to head. Errors in one caller's `fn` propagate to that caller and do NOT block subsequent waiters.

> **Authorization:** `withLock(key, fn)` serializes whoever calls it under that key. The plugin does not check whether the caller is allowed to mutate the resource the key represents. If your handler interpolates a wire-supplied key, an attacker can grab a lock on a resource they don't own and stall any legitimate owner trying to acquire it (denial of service) - or worse, race ahead of legitimate write paths if your business logic assumes "I hold the lock therefore I have permission to mutate." Derive the lock key from a trusted prefix - e.g. `\`account:${assertedAccountId(ctx, payload.accountId)}\``. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/locks.js
import { createLock } from "svelte-adapter-uws/plugins/lock";

export const locks = createLock();
// Or with an explicit cap:
// export const locks = createLock({ maxKeys: 100_000 });
```

#### Usage

```js
// src/routes/account/+page.server.js
import { locks } from "#lib/server/locks.js";

export const actions = {
  topUp: async ({ request, locals }) => {
    const amount = Number((await request.formData()).get("amount"));

    // Two concurrent top-ups for the same user must not interleave.
    return locks.withLock("user:" + locals.userId, async () => {
      const user = await db.getUser(locals.userId);
      user.balance += amount;
      await db.saveUser(user);
      return { balance: user.balance };
    });
  },
};
```

The lock holds until `fn` resolves (or rejects); the next waiter in line then runs. Different keys are independent - `withLock('user:1', ...)` and `withLock('user:2', ...)` run in parallel.

#### Bounded wait with `maxWaitMs`

The third argument to `withLock` is an optional `{ maxWaitMs }`. When set, the caller is rejected with a `LOCK_TIMEOUT` error if it does not acquire the lock within `maxWaitMs` milliseconds. The current holder's `fn` is not interrupted; only the waiting caller gives up. Subsequent waiters on the same key are unaffected - they continue in their original order, and a timeout never blocks the queue.

<!-- doc-code: fragment reason="return-statement excerpt from a request handler body" -->
```js
try {
  return await locks.withLock("user:" + userId, work, { maxWaitMs: 5000 });
} catch (err) {
  if (err.code === "LOCK_TIMEOUT" || err.code === "LOCK_QUEUE_FULL") {
    // Surface a 503, retry elsewhere, fall back to a degraded path...
    return new Response("busy", { status: 503 });
  }
  throw err;
}
```

The thrown error carries `code: 'LOCK_TIMEOUT'`, `key` (the contended key), and `maxWaitMs` (the configured wait), so error-handler code can render a useful response without parsing the message string.

`maxWaitMs` can be at most 2147483647 (about 24 days). A larger value rejects; leave the option out to wait without a limit.

`maxWaitMs: 0` fails immediately if any other caller currently holds or is queued ahead of you. Useful for "try-lock" patterns where you want to fall back instead of wait.

#### API

| Method                              | Description                                                                                                                                                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `locks.withLock(key, fn, options?)` | Run `fn` with exclusive access to `key`. Returns the promise `fn` returns. Pass `{ maxWaitMs }` to bound the wait.                                                                                                               |
| `locks.held(key)`                   | `true` iff a lock is currently in flight for `key` (running `fn` or with at least one queued waiter). Observational only - do not branch on it to decide whether to acquire (the answer can change before your `withLock` call). |
| `locks.size()`                      | Number of keys with any in-flight or queued activity.                                                                                                                                                                            |
| `locks.clear()`                     | Drop all in-flight tracking AND reject any pending waiters with a `LOCK_CLEARED` error. Currently-running `fn` calls are not interrupted; they finish normally. Use in tests / teardown.                                         |

#### Options

| Option    | Default     | Description                                                                                                                                                                                                                                                                                             |
| --------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxKeys` | `1_000_000` | Hard cap on the number of distinct keys with any in-flight or queued activity. New-key `withLock` calls reject synchronously with "active key count exceeded" when the registry is at cap; existing keys can still be entered. Protects against unbounded key cardinality on `lock-${userId}` patterns. |
| `maxKeyLength` | `256` | Longest key in characters. `withLock` rejects a longer one. |
| `maxWaitersPerKey` | `1000` | Most callers that can wait for one key. `withLock` rejects the next one with `code: 'LOCK_QUEUE_FULL'`, `key` and `maxWaitersPerKey`. |

#### Limitations

- **Re-entrant calls deadlock.** Calling `locks.withLock(key, ...)` from inside a function already holding `key` queues behind the outer lock and never resolves. Avoid recursive locking; if you need it, derive a sub-key.
- **Single-process only.** In cluster mode, each worker has its own waiter queue. If two requests race the same key on different workers, the lock does not coordinate them. For cluster-coherent locks, use Redis `SET NX` or a database advisory lock.
- **No hold-time bound.** `maxWaitMs` caps how long a caller waits for the lock, but does NOT cap how long the holder retains it. A `fn` that hangs holds the lock until it resolves. Wrap `fn` in a timeout guard if you need to cap hold time.

### Session (in-process store with sliding TTL)

In-process key-value store with sliding TTL: every read or `touch()` extends an entry's lifetime by another full `ttl` window. Designed for the "load on WebSocket upgrade, refresh on activity" pattern - the upgrade handler reads a session by token, and any subsequent message keeps it alive while the user is active.

Use this when your auth layer hands you a token (cookie, header, query param) and you need a place to put the resolved session data without re-querying your database on every message. Pair with the `dedup` plugin if you want once-per-window semantics on side effects.

> **Authorization:** the session store maps tokens to data. Producing the token-to-user binding (your auth layer) and validating the token before lookup (your `upgrade()` hook or middleware) are NOT the plugin's job. If your handler calls `sessions.get(payload.token)` with a wire-supplied token without first confirming the caller owns it, an attacker can lift any active token they happen to know and impersonate its owner. The plugin is a cache; the auth check belongs upstream. See [Authorization model](#authorization-model).

#### Setup

```js run
// src/lib/server/sessions.js
import { createSession } from "svelte-adapter-uws/plugins/session";

// 30-minute sliding window.
export const sessions = createSession({ ttl: 30 * 60 * 1000 });
```

#### Usage

```js
// src/hooks.server.js - populate on login.
import { sessions } from "#lib/server/sessions.js";

export const handle = async ({ event, resolve }) => {
  if (event.url.pathname === "/login" && event.request.method === "POST") {
    const { username, password } = Object.fromEntries(await event.request.formData());
    const user = await db.authenticate(username, password);
    if (user) {
      const token = crypto.randomUUID();
      sessions.set(token, { userId: user.id, role: user.role });
      event.cookies.set("session_id", token, { path: "/", httpOnly: true });
    }
  }
  return resolve(event);
};
```

```js
// src/hooks.ws.js - read on upgrade, refresh on messages.
import { sessions } from "#lib/server/sessions.js";

export function upgrade({ cookies }) {
  const token = cookies.session_id;
  if (!token) return false;
  const session = sessions.get(token); // get() also extends TTL
  if (!session) return false;
  return { token, userId: session.userId, role: session.role };
}

// Behind an upgrade hook, clients get only the topics that something allows.
export function subscribe(ws, topic) {
  return topic === `user:${ws.getUserData().userId}`;
}

export function message(ws) {
  // Runs for messages your app sends from this socket, nothing else
  sessions.touch(ws.getUserData().token);
}
```

Subscribing and receiving do not run the `message` hook. The session of a user who only reads therefore expires while the socket is open, and the next reconnect is refused. To keep the session of every connected user alive, touch the open sockets on a shared interval that is shorter than the `ttl`:

```js
// src/hooks.ws.js - instead of the message hook above.
import { sessions } from "#lib/server/sessions.js";

const connected = new Set();
let timer;

export function init() {
  timer = setInterval(() => {
    for (const ws of connected) sessions.touch(ws.getUserData().token);
  }, 60_000);
}
export function shutdown() {
  clearInterval(timer);
}

export function open(ws) {
  connected.add(ws);
}
export function close(ws) {
  connected.delete(ws);
}
```

Page loads need their own refresh: call `sessions.get(token)` or `sessions.touch(token)` in `src/hooks.server.js`.

#### API

| Method                      | Description                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sessions.get(token)`       | Look up by token. Returns the stored data if present and not expired, else `null`. On a hit, extends TTL (sliding window). Expired entries are removed lazily on access. |
| `sessions.set(token, data)` | Store or replace data for `token`. Resets the TTL.                                                                                                                       |
| `sessions.delete(token)`    | Remove an entry. Returns `true` if the token was present (and not yet expired), `false` otherwise.                                                                       |
| `sessions.touch(token)`     | Extend TTL without reading data. Returns `true` if the entry was present and refreshed, `false` if missing / expired.                                                    |
| `sessions.size()`           | Current number of retained entries (may include expired entries not yet pruned).                                                                                         |
| `sessions.clear()`          | Remove all entries.                                                                                                                                                      |

#### Options

| Option       | Default    | Description                                                                                                                                                                                                      |
| ------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ttl`        | _required_ | Time to live in milliseconds. Each `get` / `touch` / `set` extends an entry's expiry to `Date.now() + ttl`. Must be positive.                                                                                    |
| `maxEntries` | `10000`    | Soft cap on retained entries. When the map grows past 110% of this cap, expired entries are pruned in a single pass; if still over cap after pruning, the entries that went longest without `get`, `set` or `touch` are evicted regardless. |
| `perWorker`  | `false`    | Keep one store in each worker when `CLUSTER_WORKERS` has several of them serve requests, instead of throwing. A sign-in and a `delete` then reach one worker only.                                                                            |

#### Limitations

- **In-memory and per-process.** With several workers each one would have its own store and not see what another one wrote: the login, the WebSocket and the next page can all reach different workers, and a `delete` on one worker leaves the session alive on the others, where every `get` extends it. `createSession` therefore throws when several workers serve requests. It does so when the module with the store is loaded, which for a module that only a route imports is the first request to that route: the server starts and answers every sign-in with `500`. Import the store in `src/hooks.server.js` or `src/hooks.ws.js`, as above, and no worker starts instead. One such worker next to [compute workers](./clustering.md#shared-memory-across-workers-and-compute-workers) is fine. Several servers with one worker each, such as replicas of a container, are not recognized: they start, and a sign-out on one of them leaves the token working on the others. `perWorker: true` keeps one store in each worker, for a cache in front of a store that all workers share; a deleted session then stays on the other workers until its `ttl` runs out unused. Use `createDistributedSession` from [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) or a table of your own.
- **No persistence.** A worker restart forgets all sessions. For long-lived sessions across restarts, store the canonical record in a durable store and use this plugin only as a hot cache, with `perWorker: true` when there are several workers.
- **No pubsub on expiry.** Sessions silently disappear when their TTL elapses. If you need a logout-on-expiry signal to the client, layer your own timer on top.

### Broadcast groups

Named groups with explicit membership, roles, metadata, and lifecycle hooks. Like topics with an admission step: you decide who can join, what role they have, and what happens when the group fills up or closes.

> **Authorization:** the group's `onJoin` hook is **the** place the join decision lives; the plugin itself does not authorize. Returning a role from `onJoin` admits the socket; throwing rejects. If your `onJoin` accepts every caller and only relies on `maxMembers` for backpressure, the group is effectively public - which may be fine, but is your decision, not the plugin's. The "access control" framing above refers to the **mechanism** (membership lookup, roles, slot counts) you can wire up; the policy is yours. See [Authorization model](#authorization-model).

#### Setup

`onJoin` is synchronous. Return `false` for an ordinary policy rejection, return `'member'`, `'admin'`, or `'viewer'` to override the requested role, or return `undefined` to accept it unchanged. It runs before membership, the join broadcast, the native subscription, and the member-list response, so a rejection cannot disclose the roster or leave a hidden subscription behind.

```js run
// src/lib/server/lobby.js
import { createGroup } from "svelte-adapter-uws/plugins/groups";

export const lobby = createGroup("lobby", {
  maxMembers: 50,
  meta: { game: "chess" },
  onJoin: (ws) => {
    const user = ws.getUserData();
    if (!user.canJoinLobby) return false;
    return user.isAdmin ? "admin" : "member";
  },
  onFull: (ws, role) => {
    // optionally notify the rejected client
  },
});
```

#### Server usage

Use the `hooks` helper for ready-made admission and membership wiring. The `subscribe` hook intercepts the internal `__group:lobby` topic, calls `join()`, and blocks the subscription when `onJoin` rejects or the group is full or closed. The registered `__group:` namespace is allowed through the default system-topic guard only to reach this hook; the wire request is not accepted unless `join()` establishes tracked membership. The `unsubscribe` and `close` hooks call `leave()`.

```js
// src/hooks.ws.js
import { lobby } from "#lib/server/lobby.js";

export const { subscribe, unsubscribe, close } = lobby.hooks;
```

The exported `subscribe` function is marked as a plugin side effect, so it does not disarm an enabled server-grant gate for unrelated topics. If your app relies on server-issued grants, keep `websocket.authorizeWireSubscribe: true` in the adapter and repeat `authorizeWireSubscribe: true` in the Vite plugin's separate option bag. You do not need `allowSystemTopicSubscribe`; that broad opt-out exposes every `__` namespace to your authorization hook.

Use `onJoin` for group-specific role selection and admission. If you need a custom wire `subscribe` hook, let it call the hook of the group and return what that answers, and remember that wrapping the plugin hook makes it an application authorization hook: it decides every client-named topic and the server-grant gate deliberately steps aside. Deny every topic your wrapper does not explicitly authorize:

```js
// src/hooks.ws.js
import { lobby } from "#lib/server/lobby.js";

export function subscribe(ws, topic, ctx) {
  if (topic === "__group:lobby") return lobby.hooks.subscribe(ws, topic, ctx);
  return false;
}

export const { unsubscribe, close } = lobby.hooks;
```

If your hook calls `lobby.join()` for the group's own topic instead, pass it `ctx.platform`. It tells the group that the join belongs to the page: a refusal and the page's unsubscribe end it. A join with any other `platform` belongs to your code.

Publish to group members:

```js
// Broadcast to everyone
lobby.publish(platform, "chat", { text: "hello" });

// Broadcast only to admins
lobby.publish(platform, "admin-alert", { msg: "new report" }, "admin");
```

#### Client usage

```svelte
<script>
  import { group } from 'svelte-adapter-uws/plugins/groups/client';

  const lobby = group('lobby');
  const members = lobby.members;
</script>

<p>{$members.length} members</p>
```

The client store exposes two reactive values: the main store for events (`$lobby` - latest message) and `.members` for the live member list. The member list updates automatically on join, leave, and close events - no polling needed.

The first reader of `group('lobby')` subscribes to `__group:lobby`, which joins the group through the `subscribe` hook, and a reconnect joins again. When the last reader goes away, the client unsubscribes and the `unsubscribe` hook leaves the group. A refused join appears in the `denials` store.

A group your server code joins itself, with `lobby.join(ws, platform)` in `open` or in the hook for another topic, stays joined until your code calls `lobby.leave()` or the connection closes: components can mount and unmount `group('lobby')` freely, and no refusal is reported for it. This also holds when the page was in the group first: your join takes the membership over. Pass a role to change the one the member has: `onJoin` decides, the member keeps its place, and the others see a `leave` and a `join`. Let your `subscribe` hook call `lobby.hooks.subscribe` for the group topic there too: it sends the member list again to a component that mounts later. Return what it returns.

A page that subscribes to the group again within 250 ms of its last join or member list gets the answer and the list when that time is over, and nobody hears of the join when it unsubscribes first. This keeps one client from filling the server with member lists. The first subscribe is never held back, and neither is a direct `lobby.join()`, so prefer `onJoin` and the ready-made hook to a join in a hook of your own.

#### Server API

| Method                                        | Description                                                                   |
| --------------------------------------------- | ----------------------------------------------------------------------------- |
| `group.join(ws, platform, role?)`             | Add member, or change its role. Returns `true` or `false` if refused          |
| `group.leave(ws, platform)`                   | Remove member                                                                 |
| `group.publish(platform, event, data, role?)` | Broadcast (optionally filtered by role)                                       |
| `group.send(platform, ws, event, data)`       | Send to one member (throws if not a member)                                   |
| `group.members()`                             | Array of `{ ws, role }`                                                       |
| `group.count()`                               | Member count                                                                  |
| `group.has(ws)`                               | Check membership                                                              |
| `group.close(platform)`                       | Dissolve group, notify everyone                                               |
| `group.name`                                  | Group name (read-only)                                                        |
| `group.maxMembers`                            | Resolved member cap, including the default (read-only)                        |
| `group.meta`                                  | Metadata (get/set)                                                            |
| `group.hooks`                                 | Ready-made `{ subscribe, unsubscribe, close }` admission and membership hooks |

Roles: `'member'` (default), `'admin'`, `'viewer'`.

#### Options

| Option       | Default     | Description                                                           |
| ------------ | ----------- | --------------------------------------------------------------------- |
| `maxMembers` | `1_000_000` | Maximum members. Pass `Infinity` to disable the cap                   |
| `meta`       | `{}`        | Initial metadata (shallow-copied). Must be a plain object             |
| `onJoin`     | -           | Synchronous admission: `(ws, requestedRole) => false \| role \| void` |
| `onLeave`    | -           | `(ws, role) => void`                                                  |
| `onFull`     | -           | `(ws, role) => void`                                                  |
| `onClose`    | -           | `() => void`                                                          |

Group options follow the [option rules](#option-rules).

#### Limitations

- **In-memory.** Group state lives in the process. In cluster mode, each worker manages its own groups independently.
- **No persistence.** Groups are lost on restart. If you need durable rooms, store membership in a database and rebuild on start.
- **Role-filtered publish uses `send()`.** When filtering by role, the plugin iterates members and sends individually instead of using the topic broadcast. Fine for typical group sizes, but O(n) with member count.

---

**Deployment & scaling**

### Identity revocation

Import `createRevocation` from `svelte-adapter-uws/plugins/revocation` and create one registry per application instance. Supply `key: userData => userData.accountKey` using authenticated upgrade data. Use a tenant-scoped string of 1 to 256 UTF-8 bytes when account names repeat across tenants. Return `null` or `undefined` for an anonymous connection. Expose `registry.hooks.close` and call `registry.hooks.open(ws)` before other open work. When it returns `false`, the registry has requested a terminal close and the handler should return immediately. A throwing, asynchronous or invalid selector closes with 4403 and `policy`.

After invalidating the authoritative session, call `registry.revoke(identity)` to request close code 4403 with `session_revoked` on all of that identity's indexed local sockets. To acknowledge the request first, pass `{ keep: ws, reason: 'user_banned' }` and explicitly close the retained socket after answering. Each of the registered `RevocationReason` tokens is accepted. The return value counts successful local close requests. During a kept socket's final reply the application controls which operations it still permits.

To end existing presence holds with that same call, configure `releaseHeld: identity => { for (const topic of roomsFor(identity)) presence.releaseHeld(topic, identity); }` and run the presence close hook before the registry close hook. If an already-revoked socket disconnects with a recoverable code, the registry then releases a hold created during that close. Supply every relevant room and translate the identity if the roster uses a different key. The callback runs synchronously even when zero sockets match. A retained live socket can keep its own membership until its final close.

For `windowMs` (default 60000) after a revocation the registry also refuses connections of that identity whose upgrade was already in flight, because their `upgrade` hook may have read the session just before it ended. A connection whose upgrade starts after `revoke()` is admitted, so a user who signs in again connects at once, and so does a new tab with a session you kept. This relies on your `upgrade` hook reading the authoritative session state on every upgrade. Behind a cache that can still serve an ended session, the ended session gets in again.

The instance stores at most `maxRecent` identities (default 10000), expires entries on use and refreshes the deadline on repeat revocation. If an additional identity cannot fit, previously recorded identities retain their reasons. For a full window from that overflow, every identified connection whose upgrade was in flight at that moment receives 4403 and `policy`. Existing unrelated connections and anonymous opens continue. The registry emits no logs or metrics. Configuration and argument failures carry a bounded `RevocationError.code`. A close or hold-release failure reports `close_failed` or `release_failed` after close attempts, with the refusal of upgrades in flight in place. The entry exports `features.identityRevocation === true`.

#### Limitations

- **Single-worker only.** Under `CLUSTER_WORKERS > 1`, each worker thread evaluates its own in-memory registry. Calling `registry.revoke(identity)` closes only the sockets owned by the calling worker, returns only that worker's closed count, and refuses upgrades in flight on that worker alone; other workers do neither unless notified separately.
- **In-memory and window-bounded.** Process restarts clear the recent revocations. Keep `windowMs` at least as long as `upgradeTimeout` to close the upgrade-to-open race for connections that authenticated just before `revoke()`, and check authoritative session state on every upgrade for revocations that outlive `windowMs` or the worker process.
