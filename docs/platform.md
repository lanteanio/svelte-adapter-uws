# Platform API (`event.platform`)

[Package overview](../README.md) | [Public entry points](./entry-points.md)

Available in server hooks, load functions, form actions, API routes, and WebSocket hooks (`hooks.ws`).

## `platform.publish(topic, event, data, options?)`

Send a message to all WebSocket clients subscribed to a topic.

Topic and event names must be primitive strings: other values throw `TypeError` without coercion, including when an equivalent string is already cached. Quotes, backslashes, control characters and unpaired surrogates throw `Error` before an envelope is written.

This prevents JSON injection, and frames that are not UTF-8, when names are built from dynamic values like user IDs (`platform.publish(\`user:\${id}\`, ...)`). See [text frames](./platform-contract.md#text-frames) for what the raw socket a hook receives does.

In cluster mode, the message is automatically relayed to all other workers. Pass `{ seq: false, relay: false }` for volatile events (or an externally allocated `{ seq, relay: false }` for ordered streams) to skip the relay when an external pub/sub source (Redis, Postgres LISTEN/NOTIFY, etc.) already delivers to every worker:

```js
// Redis subscriber running on every worker - relay would cause duplicates
sub.on("message", (channel, payload) => {
  platform.publish(channel, "update", JSON.parse(payload), { seq: false, relay: false });
});
```

### Choose a sequence number

A single-worker build and `createTestServer` start at `seq: 1` and count
up per topic. Reconnecting clients can detect gaps and resume.

| Option | Effect |
| --- | --- |
| Omitted or `seq: true` | Use the in-memory counter. |
| `seq: false` or `null` | Skip stamping for transient data or many short-lived topics. This avoids growing the counter map. Use `false` for external-source gap notices. |
| `seq` as a number or bigint | Supply a sequence from a replay backend or another authority. The local counter stays unchanged. |

The wire uses IEEE double precision. Stay within the safe integer range
through `Number.MAX_SAFE_INTEGER` (2^53 - 1). Larger values throw to avoid
collapsing adjacent IDs onto one offset. Keep large IDs in your data and
use a smaller sequence, or subtract a per-topic base. Numeric strings,
objects and other unsupported values throw.

Vite validates sequence options but omits `seq` even for explicit numeric
or bigint values. The plugin cannot retain counters across hot reloads.
Use a built server or `createTestServer` to test resume offsets.

### Publish with several workers

The runtime refuses implicit counters because separate workers cannot
allocate one increasing topic sequence.

- Use `{ seq: false }` for volatile data.
- For ordered delivery, use one authority such as a Redis Stream consumer
  group or database outbox. The authority must deliver to every process
  in order. Pass `{ seq: authoritativeNumber, relay: false }` where your
  subscriber delivers locally.
- If a wrapper handles fan-out, pass the sequence to the wrapper and
  leave `relay` to it. A numeric sequence on the built-in relay is refused.
  Allocation order alone cannot order delivery across workers.

The same rules apply to `publishWire` and every `publishBatched` entry.
For `publishWireBatch`, a numeric sequence on the options is invalid on
every topology, even with one or zero entries. Put the number on each
entry as `{ data, seq }`. The adapter checks the whole group before it
stamps or delivers anything and leaves local counters untouched.

In a cluster use `{ seq: false, relay: false }` on the batch options
and supply the authoritative sequence on each entry.

**Guarantee:** An implicit topic sequence is monotonic only under one runtime
worker. A multi-worker runtime refuses implicit counters and built-in relay of
caller-supplied sequence numbers before delivery.

**Requires:** Use `seq:false` for unordered cluster events, or allocate each
positive sequence and its fan-out through one external authority, and pass
`relay:false` on that fan-out's local delivery (through a wrapper that performs the fan-out, pass the seq without `relay`).

**In the adapter repository**, run `npm exec vitest -- run test/cluster-sequence-policy.test.js test/cluster-sequence-policy-real.test.js`;
the second suite boots real one-worker and two-worker runtimes.

```js
// Skip seq for per-user cursor topics: counter map would grow with users
platform.publish(`cursor:${userId}`, "move", pos, { seq: false });
```

Pass `{ jitterMs }` to de-herd a thundering-herd broadcast: the frame carries a de-herd WINDOW, and each receiving client rolls its own random delay in `[0, jitterMs)` before dispatching, so a broadcast that makes N clients all react ramps across the window instead of spiking at t+0.

The outbound fan-out stays a single native publish - the server stamps the window in milliseconds. The wire range is 0 through 60000. Positive values above 60000, including `Infinity`, clamp to 60000. Omitted, nonnumeric, `NaN`, and non-positive values use immediate delivery and omit `j`.

`jitterMs` applies to `publish`, `batch`, and `publishBatched`; `publishWire` and `publishWireBatch` ignore it. See [external-source delivery gaps](./source-gaps.md) for authoritative reloads after missed changes. An ordinary de-herd broadcast looks like this:

```js
// One reroute event; 50k clients ramp their re-fetch across 5s instead of at once
platform.publish("route:i95-incident", "reroute", detour, { jitterMs: 5000 });
```

```js
// src/routes/todos/+page.server.js
export const actions = {
  create: async ({ request, platform }) => {
    const formData = await request.formData();
    const todo = await db.createTodo(formData.get("text"));

    // Every client subscribed to 'todos' receives this
    platform.publish("todos", "created", todo);

    return { success: true };
  },
};
```

### Many messages in one turn

One turn of the event loop can publish more for a reader than uWebSockets.js
writes together: 32 messages or 16 KiB. The adapter then holds the rest until
the turn is over and sends it at once. A client that announces `batch`, like the
bundled one, gets it in `batch` frames and hands out each event as usual. Any
other client gets a frame for each message.

The order stays as it is, also among `publish`, `send`, subscriptions and
`ws.end()`: whatever you do with a connection, it first gets what is held for
it. A shutdown, `ws.end()` and `ws.close()` lose nothing of it. It is lost when
the code calls `process.exit()` in the same turn, and for a client that has
closed the connection itself.

## `platform.send(ws, topic, event, data, options?)`

Send a message to a single WebSocket connection. Wraps in the same `{ topic, event, data }` envelope as `publish()`. `options.seq` stamps an explicit sequence number on the envelope - the gap-fill channel a resume hook replays history through, so each replayed frame carries the seq the client keys its watermark off instead of an unmarked body.

Number or bigint, validated exactly as the publish lanes' explicit authority; `false`/`null`/absent means no seq (today's frame, byte-identical); `true` throws, because this lane has no counter to draw and gap-fill replays history that is already accounted.

An explicitly-seq'd send stays side-effect-free: no counter advance, no max-seen record, no resume capture. The same option rides `platform.sendWire`, filling the binary frame's seq slot and the JSON fallback identically.

Pass the WebSocket from your `open` or `message` hook as `ws`. A missing socket or a plain object without a send method triggers a warning and returns `2` (DROPPED). A socket that has since closed also returns `2`.

This is useful when you store WebSocket references (e.g. in a `Map`) and need to message specific connections from SvelteKit handlers:

```js run
// src/hooks.ws.js - store connections by user ID
const userSockets = new Map();

export function open(ws, { platform }) {
  const { userId } = ws.getUserData();
  userSockets.set(userId, ws);
}

export function close(ws, { platform }) {
  const { userId } = ws.getUserData();
  userSockets.delete(userId);
}

// Export the map so SvelteKit handlers can access it
export { userSockets };
```

```js
// src/routes/api/dm/+server.js - send to a specific user
import { userSockets } from "../../hooks.ws.js";

export async function POST({ request, platform }) {
  const { targetUserId, message } = await request.json();
  const ws = userSockets.get(targetUserId);
  if (ws) {
    platform.send(ws, "dm", "new-message", { message });
  }
  return new Response("OK");
}
```

You can also reply directly from inside `hooks.ws.js` using `platform.send()` or `ws.send()` with the envelope format:

```js run
// src/hooks.ws.js
export function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  // Using platform.send (recommended):
  platform.send(ws, "echo", "reply", { got: msg });
  // Or using ws.send with manual envelope:
  ws.send(
    JSON.stringify({ topic: "echo", event: "reply", data: { got: msg } }),
  );
}
```

## `platform.sendCoalesced(ws, { key, topic, event, data })`

Keep only the latest pending message for each `(connection, key)` pair.
Any key works, including `undefined`. New keys evict the oldest pending
entry at the distinct-key limit. Replacing a key preserves its position.

| Stage | Behavior |
| --- | --- |
| Before queueing | A non-string topic or event throws `TypeError` without coercion. Quotes, backslashes, controls and unpaired surrogates throw `Error`. The old pending value stays intact. |
| Immediate flush | Serialization errors propagate as they do for `send`. |
| Backpressure | The call records the newest value until drain. If serialization later fails, the adapter drops that value and reports [ADAPTER-ERR-COALESCED-UNSERIALIZABLE](./errors.md#adapter-err-coalesced-unserializable). |
| Nested send from `toJSON` | The send joins the current flush without recursively serializing the same value. A replacement wins. The adapter yields between bounded passes and drops a key that replaces itself on eight consecutive attempts, reporting `RangeError`. |

Register `setOperationalEventSink` from `svelte-adapter-uws/observability`
to receive `ws.send-coalesced.unserializable`. Its attributes include
`errorId`, connection `requestId`, bounded `error` details and process-local
references for `key`, `topic` and `event`. The payload is released.
Error text may still contain application data.

The default sink logs to the console. Throws or rejections from a custom
sink leave the queue running. `createTestServer` calls your `drain` hook.
Vite follows the same queue rules but resumes when `ws` finishes writing
its buffer, without calling `drain`.

Use this for latest-value streams where intermediate values are noise - price ticks, cursor positions, presence state, typing indicators, scroll position. Under load, this is the difference between the client lagging by a thousand stale frames and the client always seeing the most recent value.

If you want a backpressured subscriber to keep eventually receiving the latest value (the queue-and-drain shape), `sendCoalesced` is the right primitive.

If you want backpressured subscribers skipped entirely so the wire stays current for everyone else, use `platform.publish` / `platform.send` instead - those drop on backpressure (see the "Volatile / fire-and-forget delivery" section below). `sendCoalesced` is explicitly drop-the-middle, keep-the-latest; `publish` / `send` are explicitly drop-the-laggard, keep-everyone-else-current.

```js
// src/hooks.ws.js - cursor positions during a collaborative edit
export function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  if (msg.event === "cursor") {
    const { docId, userId } = ws.getUserData();
    // Coalesce per (connection, user) - one pending cursor frame per peer.
    // High-frequency mousemove updates collapse cleanly under backpressure.
    for (const peer of getPeersOf(docId)) {
      platform.sendCoalesced(peer, {
        key: "cursor:" + userId,
        topic: "doc:" + docId,
        event: "cursor",
        data: { userId, x: msg.data.x, y: msg.data.y },
      });
    }
  }
}
```

The [coalesced delivery guide](./coalesced-delivery.md) describes the queue in detail: latest value wins without reordering, serialization waits for the flush, and pumping resumes on drain.

## `platform.relayCoalesced(topic, event, data, coalesceKey?)`

The cluster half of a coalesced topic: carries one latest value to every **other** worker of the process, which re-coalesces it onto its own subscribers of `topic` with `sendCoalesced` under the key `topic + '\0' + (coalesceKey ?? '')`.

Nothing is delivered on the calling worker, so a local `sendCoalesced` loop under that key followed by one `relayCoalesced` reaches every subscriber once; a `publish` in its place would deliver twice on the calling worker. Unsequenced, like `sendCoalesced`.

Without worker threads (single-process, `vite dev`, `createTestServer`) it sends nothing and returns `false`. See [coalesced topics across workers](./coalesced-delivery.md#coalesced-topics-across-workers) for the example, serialization and the relay frame ceiling.

## `platform.sendTo(filter, topic, event, data)`

Pass a synchronous `filter(userData)` function that returns `true` for each connection that should receive the message. A non-function triggers a warning. With no open connections it returns `0`. The return value is the number of connections the message was sent to.

This is simpler than manually maintaining a `Map` of connections - no `hooks.ws.js` needed:

```js run
// src/routes/api/dm/+server.js - send to a specific user
export async function POST({ request, platform }) {
  const { targetUserId, message } = await request.json();
  const count = platform.sendTo(
    (userData) => userData.userId === targetUserId,
    "dm",
    "new-message",
    { message },
  );
  return new Response(count > 0 ? "Sent" : "User offline");
}
```

```js
// Send to all admins
platform.sendTo((userData) => userData.role === "admin", "alerts", "warning", {
  message: "Server load high",
});
```

> **Performance:** `sendTo` iterates every open connection and runs your filter function against each one. It's fine for low-frequency operations like sending a DM or notifying admins, but don't use it in a hot loop. If you're broadcasting to a known group of users, subscribe them to a shared topic and use `platform.publish()` instead - topic-based pub/sub is handled natively by uWS in C++ and doesn't touch the JS event loop.

## `platform.ready`

Whether this worker is ready for traffic: `false` during `init` and the boot warmup, `true` while serving and `false` again once shutdown has begun. The built-in `/readyz` answers from the same state. Read it when you serve that route yourself with `readinessCheckPath: false`, because `init` returns before the warmup has run:

```js
// src/routes/readyz/+server.js
export async function GET({ platform }) {
  const ok = platform.ready && (await databaseAnswers());
  return new Response(null, { status: ok ? 200 : 503 });
}
```

In `vite dev` it is `true` while the WebSocket handler is loaded, or when there
is none.

## `platform.connections`

Number of active WebSocket connections:

```js
// src/routes/api/stats/+server.js
import { json } from "@sveltejs/kit";

export async function GET({ platform }) {
  return json({ online: platform.connections });
}
```

## `platform.subscribers(topic)`

Number of clients subscribed to a specific topic:

```js
export async function GET({ platform, params }) {
  return json({
    viewers: platform.subscribers(`page:${params.id}`),
  });
}
```

## `platform.forEachSubscriber(topic, fn)`

Where `subscribers(topic)` returns a count, `forEachSubscriber(topic, fn)` yields the sockets themselves - it invokes `fn(ws, userData)` once for every connection on this instance subscribed to `topic`. Use it when a single shared `publish` cannot express the fan-out: send each subscriber a different slice (per-viewport cursor culling), skip a back-pressured consumer, or vary the payload per recipient.

```js
// Backpressure-aware per-subscriber cursor fan-out:
platform.forEachSubscriber(`__cursor:${board}`, (ws) => {
  if (platform.bufferedAmount(ws) > maxQueued) return; // skip a slow consumer; it catches up next flush
  platform.send(ws, `__cursor:${board}`, "bulk", sliceFor(ws));
});
```

When several of the picked connections get the same message, prepare it once. `platform.prepareSend(topic, event, data, wire?, options?)` returns a function that sends it to one connection, with the bytes, checks and return codes of `platform.send` (or of `platform.sendWire` when you pass a codec). The data is serialized for the first connection that needs it and not again:

```js
const sendAll = platform.prepareSend(`__cursor:${board}`, "bulk", positions);
platform.forEachSubscriber(`__cursor:${board}`, (ws) => {
  if (platform.bufferedAmount(ws) <= maxQueued) sendAll(ws);
});
```

Use the function within the same synchronous step, leave `data` unchanged until the last send, and prepare again for the next flush. A codec with per-connection `state` still encodes for each connection.

The walk is O(connections) and synchronous, and is paid only by the caller, so reserve it for the topics that genuinely need per-subscriber treatment; the zero-config `publish` path never calls it. Pair it with `platform.send` (closed-WS safe) and `platform.bufferedAmount` inside `fn`.

In clustered mode each instance holds only its own connections, so the walk is per-instance - the same locality the Redis-backed cursor / presence variants rely on.

## `platform.authorizeDelivery(authorize, options?)`

Opt-in recipient policy for revoking access after a connection was admitted.

Every adapter-built frame that carries application data - sends, publishes, batches (once per event), replay, resume flushes, relayed frames, requests and binary wire frames - calls `authorize(ws, { topic, event, data, binary, kind })` for each recipient, and only a literal `true` admits it. Install it once per worker during initialization: a second call throws, and deliveries made before installation were not checked.

```js
// src/hooks.ws.js
import { canReceive } from "#lib/server/access.js";
export function init({ platform }) {
  platform.authorizeDelivery((ws, { topic, kind }) => {
    if (kind === "request" && topic === null) return true;
    return canReceive(ws.getUserData().sessionId, topic); // current state, not the upgrade-time snapshot
  });
}
```

| `kind` | Fields |
| --- | --- |
| `message` | Application message. Binary frames have a topic, `null` event and no `data`. |
| `replay` | The topic being replayed, even for replay-channel frames. |
| `request` | The addressed topic for `platform.requestTopic` or `null` for a direct `platform.request`. |

A synchronous approval delivers at once. A pending promise holds the
frame and queues later frames for that socket in order.

- A refusal closes the connection with `1013`. Reconnection runs admission
  again, so unsubscribe the connection when access changes.
- What is published to a topic goes out only while the recipient is still on it.
  A frame held for a pending decision or a full buffer is dropped once the
  recipient has left, and the policy is not asked about it any more. From a
  grouped delivery (`publishBatched`, `deliverReceivedBatch`) only the events
  of that topic are missing; the others are decided again and arrive one by one.
  Messages addressed to the connection, such as `platform.send`, still go out,
  and so do binary frames of a codec with per-connection state, because the
  frames after them build on it.
- A throw, non-boolean answer or timeout closes it with `1011`.
- `timeoutMs` defaults to `5000` per decision. `maxPendingBytes` limits
  the queue during decisions and backpressure. Its default is
  `websocket.maxBackpressure` (1 MiB).

With this policy, `publish` visits the topic's local subscribers one by one,
costing O(subscribers) in production. createTestServer and `vite dev` visit
every local connection instead. Raw `ws.send` and `ws.publish` calls and bytes already
accepted by the transport are outside the policy.
See [authorization before application delivery](./native-security.md#authorization-before-application-delivery)
for ordering, accounting and diagnostics.

## `platform.observeDelivery(observer)`

Opt-in metering of the application data a worker sends out. The observer is
asked once per event, before the event goes to the topic's subscribers on this
worker, and can refuse it.

```js
// src/hooks.ws.js
import { reserve } from "#lib/server/budget.js";
export function init({ platform }) {
  platform.observeDelivery(({ topic, event, data, recipients }) => {
    const booking = reserve(topic, Buffer.byteLength(JSON.stringify(data ?? null)) * recipients);
    if (!booking) return false; // over budget: not sent to the subscribers on this worker
    return (accepted) => (accepted ? booking.commit() : booking.release());
  });
}
```

- Return `false` to refuse the event, nothing or `true` to let it go out, or a
  function to be told the outcome. That function is called exactly once, before
  the publishing call returns: with `true` once the event has been handed to the
  transport for at least one connection, else with `false`. It may be async; a
  failure is reported and changes nothing for the event.
- For accounting, `true` is an upper bound. A plain `publish` counts as handed
  over as soon as the topic has a subscriber, even when uWS drops the event for
  every one of them because they read too slowly. An event that waits for
  `authorizeDelivery` counts as well.
- It is asked about everything published to a topic, also by plugins and in a
  batch (once per event), and about events from other workers and from
  `deliverReceived`. It is not asked about messages to a single connection
  (`send`, `sendTo`, `sendCoalesced`, `request`, `requestTopic`), about what a
  client catches up on through replay or resume, or when `recipients` would be 0.
- A refused event behaves like one without a subscriber here. `publish` still
  stamps and relays it, and each worker asks its own observer. A game input is
  not stamped.
- A [replay buffer](./plugins.md#replay-ssr-gap) keeps a refused event too. A
  client that resumes later gets it, and the observer is not asked.
- An observer that throws, or answers with anything else such as a promise,
  refuses the event and is [reported](./errors.md#adapter-err-delivery-observer-failed).
- One observer can be installed at a time. `observeDelivery` returns a function
  that removes it. What the observer publishes is asked about as well.

This counts application data, not bytes on the wire. For those use the
[egress ceilings](./tenancy.md#the-egress-charge-law).

## `platform.assertions`

Per-category counter of framework invariant violations. The adapter ships internal hard-asserts at ~30 invariant sites (envelope build, WebSocket lifecycle, subscription bookkeeping, cross-worker IPC payloads, server-initiated request entry shape, sendCoalesced state, a rejection that escapes an SSR, authenticate or admin request, which also closes that request's connection).

When one fires, the counter for that category increments and a structured `[lantean/diagnostic source=svelte-adapter-uws component=runtime.assertion ...]` line is logged.

Most apps will never see a non-empty entry here. A non-zero counter indicates a regression in the framework or a third-party plugin and should be reported as a GitHub issue with the category string and accompanying log context.

```js
export async function GET({ platform }) {
  // Surface the counters in your /healthz or ops dashboard
  const assertions = {};
  for (const [category, count] of platform.assertions) {
    assertions[category] = count;
  }
  return json({ healthy: Object.keys(assertions).length === 0, assertions });
}
```

The returned `Map` is the live module-level instance - read-only, do not mutate. In test mode (`process.env.VITEST` set, or `NODE_ENV === 'test'`) the assert helper additionally throws so test runners surface the failure; in production it logs and counts but does not throw, so a violation inside a uWS callback frame cannot crash the worker.

## `platform.closedWsAborts`

Per-worker count of best-effort uWS operations that aborted because the underlying WebSocket had already closed. Bumped every time `platform.subscribe`, `platform.unsubscribe`, `platform.send`, `platform.sendCoalesced`, `platform.sendTo`, `platform.request`, or `platform.grantPublish` is called on a `ws` whose native handle has been freed - typically because the caller `await`-ed something (auth, loader, subscribe hook) and the client closed during the wait.

These methods are _closed-WS safe_ by contract: they swallow uWS's `Invalid access of closed uWS.WebSocket` exception, return a success-shaped no-op sentinel (`null` for subscribe, `false` for unsubscribe, `2` for send, etc.), and bump this counter. Callers can fire-and-forget without a per-site try/catch.

```js
export async function GET({ platform }) {
  return json({ closedWsAborts: platform.closedWsAborts });
}
```

A non-zero value is normal under client churn (tab close, network blips, mass reconnect waves). A rapidly-growing value under steady load indicates either pathological client behaviour or that the server's async setup path is too long for its connect rate. In clustered mode, sum across workers for cluster-wide visibility.

Monotonic, per-worker, reset only on process restart.

## `platform.introspect()`

A PII-free snapshot of this worker's transport-layer health in one read: `connections`, `closedWsAborts`, the `protection` posture, `maxPayloadLength`, the scalar `pressure` signals (without `topPublishers` - topic names can embed ids), and the `assertions` counters. Counts and enums only - never a topic name, user id, or socket handle. Pure (a fresh plain object each call), so it is safe behind an auth-gated admin route or a scrape interval.

```js
export function GET({ platform }) {
  return json(platform.introspect());
  // { connections: 38, closedWsAborts: 0, protection: 'normal', maxPayloadLength: 1048576,
  //   pressure: { sampledAt: 1754289600123, active: false, reason: 'NONE', value: 0, subscriberRatio: 0, publishRate: 0, memoryMB: 128 },
  //   assertions: {} }
}
```

`svelte-realtime`'s `introspect()` composes this under a `transport` key automatically, so its admin route surfaces the dispatch snapshot and this transport snapshot from one call.

## The reserved `/__realtime/*` admin route

When your WebSocket handler exports an `admin(request)` function - `svelte-realtime`'s auth-gated observability handler is the canonical one - the adapter mounts it at the reserved `/__realtime/*` path, registered **before** the SSR catch-all so admin traffic never hits page routing.

The adapter bridges the uWS request to the framework-agnostic Web `Request` -> `Response` contract the handler speaks and writes the response back; it is pure transport plumbing, so **all** authorization lives in your handler (the adapter never inspects or short-circuits the decision).

A handler that throws, rejects, or returns a non-`Response` yields a generic `500` with no detail leaked. The route is a no-op unless the handler exports `admin`, so existing apps are unaffected.

The prefix is matched on the target **as sent**, while the lanes behind it read the target differently - building the `Request` resolves dot segments, and both the prerendered lookup and SvelteKit's router percent-decode before matching. Where those readings disagree the request is refused with `400` rather than rerouted:

```
GET /__realtime/../reflect          inside the prefix, resolves out of it
GET /foo/../__realtime/introspect   outside the prefix, resolves into it
GET /%5f%5frealtime/introspect      outside the prefix, decodes into it
```

Each is routed as one path and read as another, and rerouting would pick one of those readings on the caller's behalf. So while the route is mounted, an app route inside the prefix is unreachable by the encoded spellings as well as the resolved ones.

That is worth knowing if the reservation is part of a security boundary: a fronting proxy's ACL written against the literal `/__realtime` sees none of these spellings, so the guarantee depends on the adapter refusing them rather than on the proxy. Without an `admin` export there is no mount and no reservation, and the prefix is an ordinary path your own routes can serve.

One spelling stays inside the prefix on every reading and is passed through: an encoded separator, as in `/__realtime/..%2freflect`, reaches your `admin()` handler with the `%2F` intact. Split the pathname on `/` before decoding any segment - as `svelte-realtime`'s `admin()` does - so a decoded `..` can never walk your own routing.

Configure the prefix with `websocket.adminPath`:

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    adminPath: "/__ops", // relocate it (default '/__realtime')
    // adminPath: false    // OR disable the auto-mount entirely
  },
});
```

Set a **string** to relocate the route (defense-in-depth, or to avoid colliding with an app route), or **`false`** to disable the auto-mount entirely - for apps that mount the `admin` handler themselves through a SvelteKit `+server.js` route (with their own middleware), so there is no second adapter-owned mount point.

It must be an absolute path differing from `websocket.path` and `websocket.authPath`, spelled as [every mounted path](./adapter-options.md) is but without escapes, with no other adapter mount at or beneath it; an invalid value fails the build. The `svelte-realtime` admin handler is mount-prefix agnostic, so the path is configured here in one place.

## `platform.pressure` and `platform.onPressure(cb)`

The adapter samples pressure on each worker once per second by default.
Use `baseReason` to tell CPU or memory pressure from high publish rates or
subscriber counts. `reason` includes the protection policy for the completed
window. For example, after a publish burst subsides, `baseReason` can be
`NONE` while `reason` stays `CAPACITY` during recovery. `onPressure` still
fires on changes to `reason`.

`protection` is the live level, just like `platform.protection`. A sample can
change that level for the next admission, so it can already be `elevated`
while `reason` still describes a window that ran at `normal`.

`inflightRequests` counts HTTP requests on this worker from dispatch until
the response ends or the client disconnects. It includes the current request
and open streams, excludes WebSocket upgrades and drops on disconnect even
if the application keeps working. It is live before the first sample and
in Vite and `createTestServer`. In middleware mode Vite counts requests
that reach its middleware. Reading the count imposes no concurrency limit.

There is no built-in ceiling, because only the application knows which requests
share a scarce resource such as a database pool. Refuse them in `handle`:

```js
// src/hooks.server.js
export async function handle({ event, resolve }) {
  if (event.platform?.pressure.inflightRequests > 200 && event.url.pathname.startsWith('/api/reports')) {
    return new Response('Busy, try again', { status: 503, headers: { 'retry-after': '5' } });
  }
  return resolve(event);
}
```

```js
platform.pressure;
// {
//   sampledAt: 1754289600123,     // ms of the last completed sample; null before the first
//   active: false,
//   value: 0,                     // 0..1 saturation scalar (0 idle, 1 saturated)
//   subscriberRatio: 12.4,        // total subscriptions / connections, on this worker
//   publishRate: 240,             // platform.publish() calls/sec, last sample
//   memoryMB: 128,                // process.memoryUsage().rss in MB
//   reason: 'NONE',               // 'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI' | 'CAPACITY'
//   inflightRequests: 3,          // live HTTP requests on this worker
//   baseReason: 'NONE',           // sampled reason before the protection policy
//   protection: 'normal',         // 'normal' | 'elevated' | 'siege'
//   maxBufferedBytes: 0,          // worst per-connection outbound queue seen this tick (vs maxBackpressure)
//   backpressuredConnections: 0   // sampled connections holding a notable (>64 KB) outbound queue
// }
```

`sampledAt` is `null` until the first sample completes. Sampled numeric fields start at `0`, and `0` is a legitimate reading for all of them except `memoryMB`, so this is the one generic way to tell a measurement from the startup placeholder - branch on it before rendering a number or raising an alert, instead of inventing a per-field impossibility rule.

Afterwards it carries the wall-clock time of the most recent completed sample, so `Date.now() - sampledAt` growing past the sample interval means the sampler is wedged - the same condition the `pressure_sample_timestamp_seconds` metric exists to alert on.

In the Vite dev plugin and in `createTestServer` it stays `null` for the process lifetime: neither runs a sampler, so their sampled figures stay at their startup values.

`maxBufferedBytes` and `backpressuredConnections` are the outbound-queue view: `publish` fans out in C++ and drops silently past `maxBackpressure`, so these are how you SEE that shedding.

The sampler reads `getBufferedAmount()` for a bounded sample of connections (up to 1024 per tick, so the cost is fixed even on a large worker); compare `maxBufferedBytes` against `maxBackpressure` (1 MB default) to gauge how close the worst consumer is to being shed, and set `closeOnBackpressureLimit` if you want a chronically wedged consumer dropped instead of shed forever.

`value` folds the worst of the threshold signals and per-connection send-pressure into one number, so `platform.pressure.value > 0.8` is a coarse load gauge when you do not need to branch on the specific `reason`. Reading `platform.pressure` is a property access - safe in hot paths, no I/O. Use it for synchronous shed decisions in request handlers:

```js run
// src/routes/api/heavy-write/+server.js
export async function POST({ platform, request }) {
  if (platform.pressure.reason === "MEMORY") {
    return new Response("Try again shortly", { status: 503 });
  }
  // ... normal write path
}
```

When a flow-controlled client requests a fresh window, it reports its
own backlog. The server does not mirror client permit consumption.
It accepts one report per tick under an active grant, clamps it to 1
and removes it on close. Averaging over live connections limits any
client's contribution to `value` to `1 / N` for N connections.
Only server counters determine `reason`, `active` and admission decisions.

### Size flow-control windows

- A full window has 256 requests. When `heap_used_ratio` passes 0.7,
  the window shrinks to half at the default 0.85 MEMORY threshold and
  to a twentieth near the limit. The worker may grant smaller windows
  while `reason` still reads `NONE`.
- Above 25 subscriptions per connection, the window shrinks proportionally.
  Each peer contributes at most 100 subscriptions to the running mean.
  The worker still uses a heavy peer's own count for that connection.
- A transient PSI, CPU throttling, cgroup or RSS read failure keeps
  the last valid value and sets `platform.pressure.stale` to `true`.
- A window refused because the connection is backed up is sent again once
  the socket drains. One refused because of frames an `authorizeDelivery`
  policy holds is sent again once those frames have gone out.

`platform.onPressure(cb)` fires only on **transitions** (when `reason` changes between samples), not on every tick. Returns an unsubscribe function:

```js run
// src/hooks.ws.js - notify the connected client when pressure state changes
export function open(ws, { platform }) {
  const off = platform.onPressure(({ reason, active }) => {
    platform.send(ws, "__pressure", reason, { active });
  });
  ws.getUserData().__offPressure = off;
}

export function close(ws) {
  ws.getUserData().__offPressure?.();
}
```

**Reason precedence is fixed:** `MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS > NONE`. A worker under multiple stresses reports the most urgent one. Memory wins because the worker is approaching OOM and nothing else matters. `CAPACITY` appears only while the [protection posture](./adapter-options.md#backpressure-and-connection-limits) is `elevated` or `siege`. `CPU_QUOTA` (the container is throttled) and `PSI` (tasks stall on CPU, memory or I/O) appear only on Linux hosts that expose them. Publish rate is next because CPU saturation cascades fastest; subscriber ratio is last because heavy fan-out degrades gracefully.

**Thresholds are configurable per-deployment.** Defaults are conservative - a healthy small app should never trip them in steady state. Override via `WebSocketOptions.pressure`:

```js run
// vite.config.ts - inside sveltekit({ adapter: ... })
import adapter from "svelte-adapter-uws";

export default {
  kit: {
    adapter: adapter({
      websocket: {
        pressure: {
          memoryHeapUsedRatio: 0.9, // default 0.85
          publishRatePerSec: 50000, // default 10000 (aggregate)
          subscriberRatio: false, // disable this signal
          sampleIntervalMs: 500, // default 1000; clamped to >=100
          topicPublishRatePerSec: 10000, // default 5000 (per topic)
          topicPublishBytesPerSec: 5_000_000, // default 10485760 (10 MB/s per topic)
        },
      },
    }),
  },
};
```

Set any individual threshold to `false` to disable that signal. `sampleIntervalMs` is clamped to a minimum of 100 ms.

`memoryHeapUsedRatio` reports the greater of two fractions.

- `heapUsed` divided by `v8.getHeapStatistics().heap_size_limit`.
- Resident memory divided by the cgroup limit when available.

The kernel counts the whole resident set. In a container without
`--max-old-space-size`, V8's default limit can exceed the cgroup limit.

An idle worker reads a few percent and the ratio approaches 1 as the worker approaches whichever out-of-memory death is nearest. It is deliberately not `heapUsed/heapTotal`: V8 keeps the live arena sized to current usage, so that fraction reads 60-90% full on a sleeping server and teaches readers to ignore the signal.

> **Clustering:** `platform.pressure` is per-worker. Each worker samples its own counters and reports its own snapshot. There is no aggregate "cluster pressure" - a hot worker should shed its own load without waiting for the rest of the cluster.

### Per-topic publish-rate detection

Beyond the aggregate `publishRatePerSec` signal, the sampler also tracks **per-topic** publish rates, answers for any one topic through [`platform.pressure.publishRateFor(topic)`](./adapter-options.md#per-topic-publish-rate-pressurepublishratefor), and surfaces the top 5 each tick (`platform.pressure.topPublishRates(limit)` lists more):

```js
platform.pressure.topPublishers;
// [
//   { topic: 'cursor:room-42', messagesPerSec: 8500, bytesPerSec: 1234567 },
//   { topic: 'audit:org-1',    messagesPerSec: 1200, bytesPerSec:  234567 },
//   ...
// ]
```

When a topic crosses `topicPublishRatePerSec` or `topicPublishBytesPerSec` in a sample window, the adapter flags it as a runaway publisher. By default this prints a throttled `console.warn` (one per topic per minute). For programmatic handling, register `platform.onPublishRate(cb)` - doing so suppresses the default warning so you own the surface:

```js
platform.onPublishRate((events) => {
  for (const e of events) {
    metrics.record("runaway_publisher", {
      topic: e.topic,
      msgRate: e.messagesPerSec,
      byteRate: e.bytesPerSec,
    });
  }
});
```

`bytesPerSec` (and the `topicPublishBytesPerSec` threshold it is compared against) counts UTF-16 code units of the JSON envelope - equal to bytes for ASCII envelopes, up to 3x under the UTF-8 wire size for heavily non-ASCII payloads. That unit is deliberate: this is an advisory detection signal, and an exact byte count would add an O(length) encode to every publish.

The [`egress` ceilings](./adapter-options.md#publish-egress-budget-websocketegress), which refuse rather than warn, charge real wire bytes.

The default warning never prints the raw topic. It emits a canonical
`pressure.runaway-publisher` diagnostic with a process-local keyed
`topic.ref` and length metadata, so repeated warnings can be correlated during
one worker lifetime without turning a customer/topic identifier into retained
log data. `platform.pressure.topPublishers` and the
`platform.onPublishRate()` callback remain raw application data; registering
the callback is the explicit opt-in where your own sink, retention, and
classification policy takes responsibility for those values.

The per-topic counter mutates three integer fields in place per `platform.publish()` call and reuses the entry created on that topic's first publish. `topicPublishRatePerSec: false` and `topicPublishBytesPerSec: false` switch off the warning and the callback. The count itself always runs.

## `platform.topic(name)` - scoped helper

Reduces repetition when publishing multiple events to the same topic. Each event goes through the current `platform.publish`, also when a library wraps it later:

```js
// src/routes/todos/+page.server.js
export const actions = {
  create: async ({ request, platform }) => {
    const todos = platform.topic("todos");
    const todo = await db.create(await request.formData());
    todos.created(todo); // shorthand for platform.publish('todos', 'created', todo)
  },

  update: async ({ request, platform }) => {
    const todos = platform.topic("todos");
    const todo = await db.update(await request.formData());
    todos.updated(todo);
  },

  delete: async ({ request, platform }) => {
    const todos = platform.topic("todos");
    const id = (await request.formData()).get("id");
    await db.delete(id);
    todos.deleted({ id });
  },
};
```

The topic helper also has counter methods:

```js
const online = platform.topic("online-users");
online.set(42); // -> { event: 'set', data: 42 }
online.increment(); // -> { event: 'increment', data: 1 }
online.increment(5); // -> { event: 'increment', data: 5 }
online.decrement(); // -> { event: 'decrement', data: 1 }
```

Every scoped method accepts the same publish options as its final argument.

In a multi-worker runtime, for example, use `todos.created(todo, { seq: false })` for a volatile event or `todos.created(todo, { seq, relay: false })` when an external ordered source owns both the sequence and fan-out and your code performs that fan-out (when `todos` comes from a wrapper that performs the fan-out, pass `{ seq }` and leave `relay` to it; see its documentation). Counter spellings take options after the amount: `online.increment(1, { seq: false })`.

## `platform.batch(messages)`

Pass an array of messages, even for one message. Array-like inputs and empty groups still work. Non-array inputs trigger a warning. Each entry must have string `topic` and `event` fields. A missing entry or a non-string topic or event raises a `TypeError` naming its index before the first publish. Name character checks and payload serialization still run per publish. An empty array returns `[]`.

```js
platform.batch([
  { topic: "todos", event: "created", data: todo },
  { topic: `user:${userId}`, event: "activity", data: { action: "create" } },
  { topic: "stats", event: "increment", data: { key: "todos_created" } },
]);
```

Each entry is published with `platform.publish()`. Cross-worker relay is batched automatically, so this is more efficient than three separate `publish()` calls from a relay overhead perspective.

Each entry may also carry `options`, forwarded unchanged to `platform.publish`. Multi-worker callers must make the sequence choice per entry, for example `{ options: { seq: false } }` for volatile events or `{ options: { seq, relay: false } }` under an external ordered fan-out that your code performs (`{ options: { seq } }` when calling a fan-out wrapper's `batch`). The whole list is authority-validated before its first event is delivered.

## `platform.request(ws, event, data, options?)`

Send a request to one connection and await its reply. Use this for server-driven confirmations, capability challenges, or any flow where the server needs an answer from a specific client.

```js
// In a hook on the server
const reply = await platform.request(
  ws,
  "confirm-action",
  { op: "delete" },
  {
    timeoutMs: 5000,
  },
);
if (reply.confirmed) {
  await actuallyDelete();
}
```

The framework picks a fresh `ref`, sends `{type:'request', ref, event, data}`, and the returned Promise resolves with whatever the client's `onRequest` handler returned.

Rejects with `Error('request timed out')` after `timeoutMs` (default `5000`) and with `Error('connection closed')` if the WebSocket closes before a reply arrives - the closed rejection appends whether the frame was never sent (safe to retry after reconnect) or was handed to the transport unanswered (retry only idempotently). In production a timeout of 500 ms or more shares a 250 ms clock with the others and may end up to 250 ms late; `createTestServer` and `vite dev` end it on time. The longest timeout is 2147483647 ms, about 24 days; a larger value counts as that.

The client side opts in by registering a single handler. Module-level `onRequest()` follows an explicit `connect()` after `close()` until its returned cleanup function is called or a newer handler replaces it:

```js
import { onRequest } from "svelte-adapter-uws/client";

onRequest(async (event, data) => {
  if (event === "confirm-action") {
    return { confirmed: confirm(`Are you sure? (${data.op})`) };
  }
  throw new Error("unknown event: " + event);
});
```

Throw or reject from the handler to send an error reply; the server's awaiting Promise rejects with the same message. With no handler installed, request frames are dropped silently and the server times out.

A reply, with the few bytes of its frame, takes at most 8191 bytes. For a larger one the server's Promise rejects with an error such as `The reply has 20011 bytes, the limit is 8191`, and a longer error message is cut. To get more from the page, let its handler send the data to the server, for example through an endpoint, and reply when that is done.

## `platform.publishBatched(messages, options?)`

Publish a list of events in `{type:'batch', events:[...]}` WebSocket
frames when the local subscriber shape permits it.
The method returns `void`. Each message has `topic`, `event`, optional
`data`, optional `coalesceKey`, and per-message `options.relay`, `options.seq`, `options.epoch` and `options.jitterMs`;
call-level `options.compress` opts the resulting frames into compression.

```js
platform.publishBatched([
  { topic: 'org:42:items', event: 'updated', data: a },
  { topic: 'org:42:items', event: 'updated', data: b },
  { topic: 'org:42:audit', event: 'created', data: c, options: { seq: false } }
], { compress: false });
```

Each subscriber receives only events for topics it holds, in surviving call
order. A subscriber with no overlap receives nothing. This applies to both
direct and platform subscriptions, including in `createTestServer`.
The fast path is used
when every interested local subscriber advertised the `batch` capability
and every interested subscriber sees the same event slice (a single topic
always has one slice). Otherwise that worker safely falls back to individual
event envelopes. The bundled client advertises `batch` automatically and
dispatches each contained event through the ordinary per-topic store path.

**Cross-worker contract.** The relay mirrors the origin's own path
selection. When the origin takes the fast path, it sends one
`publish-batched` IPC frame carrying the complete relay-eligible event
list, and every receiving worker reruns capability and subscriber-slice
detection against its own sockets - so a peer may emit local batch
frames or fall back locally. When the origin itself falls back (a
subscriber without the `batch` capability, or interested subscribers
seeing different event slices), each surviving event relays
individually and peers deliver individual event envelopes. An event
with `{ relay: false }` is kept in origin-local delivery and omitted
from the cross-worker list either way.

**Coalescing, order, and sequence.** Events sharing a string `coalesceKey`
collapse before framing; only the latest survives at its latest occurrence,
while unkeyed events never collapse. Each survivor is independently stamped
like `publish()`. `{ seq: false }` omits the stamp; a positive integer stamps
that exact externally authoritative value. In a multi-worker runtime every
survivor must use `seq:false` or an authoritative number with `relay:false`;
the entire surviving batch is validated before any counter or delivery can
occur. `sendCoalesced` remains a separate per-connection queue and produces
separate frames.

**Frame and compression budget.** The server splits batches between events
when the encoded UTF-8 envelope would exceed 1 MiB after any shared fields
are hoisted. An event that cannot fit the wrapper is sent individually.
Keep each event within the receiver's limit. The relay limit still applies
to the whole inter-worker message. Compression defaults to false. `{ compress: true }` applies consistently to the shared-frame fast
path and every individual-frame fallback when WebSocket compression is
configured.

Do not confuse this with `platform.batch(messages)`: that method is a
`publish()` loop, returns one boolean per message, and always produces
individual event frames. Use `publishBatched()` for wire batching.

**Guarantee:** The complete relay-eligible batch crosses workers as one IPC
message, and each receiver independently chooses its local batch or fallback
delivery shape without relaying `relay:false` events.

**Requires:** Clustered ordered events use `seq:false`, or an externally
authoritative positive sequence with `relay:false` on the fan-out's local delivery (through a wrapper that performs the fan-out, pass the seq without `relay`);
every interested socket must advertise `batch` and share the same event slice
for the shared-frame fast path.

**In the adapter repository**, run `npm exec vitest -- run test/publish-batched.test.js test/relay-ring.test.js test/sim-multiworker.test.js test/api-docs-contract.test.js`;
the last suite checks the documented relay contract across two bridged test servers.

### Performance evidence

**Measured:** On the 2026-08-02 local sample, the 50-event/500-subscriber
single-topic shape delivered 1.861M events/s batched versus 323.8K/s through a
`publish()` loop (5.75x). The five-event overlapping-topic shape delivered
1.386M/s versus 680.7K/s (2.04x). The three-event disjoint-topic shape differed
by 0.16%, inside the run-to-run spread.

**Conditions:** Five alternating rounds on a development worktree,
Node 24.13.1, Windows 10.0.26200, AMD Ryzen 9 9950X3D. These are synthetic local
subscribers; mixed views and disjoint topics exercise the fallback and do not
promise the shared-frame gain.

**In the adapter repository**, run `node bench/27-publish-batched-ab.mjs`; command ownership,
output fields, and interpretation limits are in the repository-only
[benchmark index](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/bench/README.md#complete-profile-catalog).

## `platform.deliverReceivedBatch(messages, options?)`

Deliver a batch of events already accepted by another process or external bus
(Redis, Postgres, NATS, Kafka) to local subscribers in one `{type:'batch', events:[...]}`
WebSocket frame per capable subscriber (split at 1 MiB boundaries), **exempt**
from local egress admission and egress charging.

```js
platform.deliverReceivedBatch([
  { topic: 'org:42:items', event: 'updated', data: a, options: { seq: 11, epoch: 7 } },
  { topic: 'org:42:items', event: 'updated', data: b, options: { seq: 12, epoch: 7, jitterMs: 50 } }
]);
```

Like `deliverReceived()`, it never re-relays to sibling workers, never
increments publish-rate stats, and never draws from the local in-memory
sequence counter (`seq: true` throws `TypeError`). Each surviving entry honors
its own `seq`, `epoch`, `jitterMs`, `compress`, and `coalesceKey`, updates
`maxSeenSeq` when `seq` is numeric, captures into active resume buffers, and
enforces `authorizeDelivery`.

Each subscriber receives only the entries for its topics, in order. A peer
that advertised `batch` keeps its own batch frame even when another peer
subscribes to fewer topics or needs individual event frames. A peer without
`batch` receives individual events. The server serializes all surviving
entries before sending any of them, so a throwing payload getter or
`toJSON()` prevents the entire batch from being sent.

Compression defaults to `false`. A batch can use compression only if every
entry in that subscriber's batch opts in, either through its own
`options.compress` or the call-level `options.compress`. Individual events
use their own resolved setting.

## `platform.requestTopic(topic, event, data, options?)`

Broadcast-with-reply: the request/reply analog of `publish`. Sends a request to **every** connection subscribed to `topic` on this instance and resolves with one result per subscriber.

```js
const results = await platform.requestTopic(
  "room:42",
  "ping",
  { at: Date.now() },
  { timeoutMs: 1000 },
);
// [{ ok: true, reply }, { ok: false, error: 'request timed out' }, ...]
const live = results.filter((r) => r.ok).map((r) => r.reply);
```

**Partial success** is the contract: a subscriber that times out, errors, or whose socket closed lands in the array as `{ ok: false, error }` and never fails the whole call. `timeoutMs` (default 5000) is the budget of the whole call: at the deadline it resolves with the replies that have arrived.

Walks this worker's subscriber set - a topic whose subscribers span a cluster is handled per-instance (cross-instance broadcast is the extensions layer's job). `svelte-realtime`'s `live.push({ topic })` / `live.notify({ topic })` aggregate this.

## `platform.grantPublish(ws, topic)` / `revokePublish(ws)` / `publishGrant(ws)` - client-driven relay (the game lane)

By default only your server code publishes to a topic. The **game lane** lets an authorized client publish to the one room it was granted, with the server stamping the ordering seq and fanning out to the room - the wire for a real-time session where every participant emits input (a game, a shared simulation) rather than one server-side author. It is the publish dual of [wire-subscribe authorization](./hooks.md#wire-subscribe-authorization).

`platform.grantPublish(ws, topic)` binds a connection to publish to exactly one `topic` - typically at join, right after your guard authorizes the connection for the room. `revokePublish(ws)` clears it (session end); `publishGrant(ws)` returns the bound topic or `null`.

```js run
// In your join RPC / subscribe gate, once the connection is authorized:
export function subscribe(ws, topic, { platform }) {
  if (topic !== ws.getUserData().room) return false; // not the room of this player
  platform.grantPublish(ws, topic); // the client may now publish to this room
}
```

A client sends `{ type: 'game', event, data, id? }`. The grant supplies
the topic. The server allocates an increasing room sequence and sends
`{ topic, event, data, seq, id? }` to other subscribers. The sender already
has its input. Receivers can match the echoed ID to their predictions.

| Condition | `game-denied` reason |
| --- | --- |
| Present `id` is neither a finite number nor a string | `INVALID` before looking up the grant. The response omits `id`. |
| Missing grant with an absent or valid `id` | `FORBIDDEN` |
| Granted, but `event` is invalid | `INVALID` |
| Granted, but a binary frame has 8,192 bytes or more, or its shapes repeat more than 262,144 letters of property names | `INVALID`, without `id` |

Events must be nonempty strings of up to 256 UTF-16 code units without
quotes, backslashes, control characters or unpaired surrogates.
No capability token is needed. See section 3.10 of [the protocol](../PROTOCOL.md).

`platform.publishGame(senderWs, topic, event, data, id?)` is the same relay from server code: it stamps the room seq and fans out excluding `senderWs` (pass `null` to include everyone - e.g. a server-authored or bot frame), returning `{ seq, delivered }`. On the `svelte-realtime` client the game lane is consumed by the smoothed-entity command channel.

A client on a hot input path can run the lane over the compact `0x03` binary transport instead of JSON (ingress kind `game:1`, PROTOCOL.md section 6.6) - same semantics, opt-in, transparent.

A client frame of this lane has to stay under 8,192 bytes, as JSON and as binary. Split larger data into several frames, or send it as a message of your own to the `message` hook and publish it from there: `platform.publishGame` has no such limit.

The built-in game lane is deliberately **single-home** because both its room sequencer and its sender-excluding subscriber walk live on the socket-owning worker. It remains valid in a clustered process with exactly one I/O worker (the remaining workers may be compute workers).

With more than one I/O worker, `grantPublish` and `publishGame` throw a configuration error and client game frames are denied as `FORBIDDEN`; the adapter never reports success after delivering to only one worker. Configure `websocket.workers.compute` so one I/O worker owns every socket, or route the lane through an external authoritative room sequencer before granting it.

**Guarantee:** The built-in game lane either uses one socket-owning I/O home or
fails closed; it does not claim cluster-wide fan-out from a local subscriber
walk.

**Requires:** Keep exactly one I/O worker, and call the game lane from that
worker: a compute worker owns no sockets, so `grantPublish` and `publishGame`
refuse to run there rather than sequence rooms nobody receives. Alternatively
put an external authoritative room sequencer and fan-out ahead of this
primitive.

**In the adapter repository**, run `npm exec vitest -- run test/game-cluster-policy.test.js test/game-cluster-policy-real.test.js`;
the second suite boots the refused multi-home and the allowed single-home topologies.

## Clocks, ordering and randomness

Use `platform.now()` for timestamps in Unix milliseconds. The production
worker refreshes this value about once a second, so several events can share
a timestamp.

For elapsed time, take two `platform.monotonic()` readings on the same worker
and subtract the first from the second. The difference is in milliseconds
and stays independent of wall-clock adjustments. Each worker sets its own
time origin when it loads.

Call `platform.hlc()` when an event needs an ordering stamp. It returns
`{ wall, logical, nodeId }`. The hybrid logical clock keeps `wall` in Unix
milliseconds. If the clock stalls or moves backward, `wall` holds its previous
value and `logical` increments. When `wall` advances, `logical` resets to zero.
Order local events by `wall` then `logical`. When merging workers, use
`nodeId` as a final tie-breaker. This short worker identifier is stable for
the lifetime of the clock. The stamp alone cannot establish causality
between workers.

`platform.random` provides four methods. `float()` returns a number in
`[0, 1)` and `u32()` returns an unsigned 32-bit integer. Both use
`Math.random()` in production. `uuid()` returns a version 4 UUID string and
`bytes(n)` returns a `Uint8Array` containing `n` random bytes. The production
runtime uses Node's crypto module for these last two methods. A test harness
can supply a controlled clock and seeded random source for reproducible runs.

## `platform.requestId`

A correlation id you can thread through structured logs to follow a single request across server hooks, load functions, and downstream services.

Each request and connection gets its own platform object. Its id stays local
while getters such as `platform.connections` reflect the current server state.
Opening a WebSocket leaves the shared platform and other requests' traces alone.

For HTTP requests, a fresh UUID is generated per request. For WebSocket connections the id is stamped once at upgrade and reused for every hook on that connection (`open`, `subscribe`, `message`, `drain`, `close`). In both cases an inbound `X-Request-ID` header overrides the generated value when present, so callers, gateways, and tracing collectors can supply their own id and have it follow the request through your code.

```js
// src/routes/api/orders/+server.js
export async function POST({ platform, request }) {
  const log = logger.child({ requestId: platform.requestId });
  log.info("order request received");

  const order = await db.create(await request.json());
  platform.publish("orders", "created", order);

  log.info({ orderId: order.id }, "order published");
  return json({ ok: true, requestId: platform.requestId });
}
```

```js
// hooks.ws.js - the same id flows through every WS hook on a connection
export function open(ws, { platform }) {
  logger.info({ requestId: platform.requestId }, "ws open");
}

export function close(ws, { platform, code }) {
  logger.info({ requestId: platform.requestId, code }, "ws close");
}
```

The header value is sanitized before being used: only printable ASCII (no whitespace, no control chars) up to 128 chars is honoured. Anything else is ignored and a fresh UUID is generated instead, so the id is always safe to interpolate into log lines.

Application responses do not receive `X-Request-ID` automatically - emitting it back is normally an app-layer choice.

The adapter does echo the resolved id on the `500` responses it owns (SSR failures, authentication endpoint failures, and WebSocket upgrade-hook failures), so an operator can join an otherwise opaque failure to the correlated server diagnostic. Set it explicitly on successful or application-owned responses if you want callers to see it:

<!-- doc-code: fragment reason="return-statement excerpt from a request handler body" -->
```js
return new Response(body, {
  headers: { "x-request-id": platform.requestId },
});
```

> **Dev-mode note:** in `vite dev`, the dev server generates a fresh UUID per request but does not honour `X-Request-ID` for HTTP traffic (SvelteKit's `emulate.platform()` runs without access to request headers). Production reads the header. Dev-mode WebSocket connections honour the header normally.

## Distributed tracing with `platform.trace`

Tracing is opt-in. Point the top-level adapter option at a server module whose
default or named `tracing` export implements `startSpan(name, options)`:

```js
// Adapter call in vite.config.ts
adapter({
  websocket: true,
  tracing: "./src/lib/server/tracing.js",
});
```

```js
// src/lib/server/tracing.js - OpenTelemetry API adapter
import {
  ROOT_CONTEXT,
  propagation,
  trace,
  SpanKind,
} from "@opentelemetry/api";

const tracer = trace.getTracer("svelte-adapter-uws");
const kinds = {
  server: SpanKind.SERVER,
  consumer: SpanKind.CONSUMER,
  producer: SpanKind.PRODUCER,
  internal: SpanKind.INTERNAL,
};

export const tracing = {
  startSpan(name, { kind, parent, links = [], attributes }) {
    const parentContext = parent
      ? propagation.extract(ROOT_CONTEXT, parent)
      : ROOT_CONTEXT;
    return tracer.startSpan(
      name,
      {
        kind: kinds[kind],
        attributes,
        // A WebSocket message links to the upgrade of its connection.
        links: links.flatMap((link) => {
          const context = trace.getSpanContext(
            propagation.extract(ROOT_CONTEXT, link),
          );
          return context ? [{ context }] : [];
        }),
      },
      parentContext,
    );
  },
};
```

The provider owns SDK/exporter setup. The adapter bundles this module into the
server output. A configured module whose selected export does not implement
`startSpan` fails generated-server startup instead of silently disabling
tracing. The adapter validates W3C `traceparent` and `tracestate` at ingress, and
creates spans for native SSR/static/admin, WebSocket admission/upgrade/message,
and authentication work. It recognizes an OpenTelemetry `Span` directly, or
another object exposing the small `TraceSpan` shape from
`svelte-adapter-uws/observability`. A failed operation gets the status `ERROR`,
see [failures in spans](./observability.md#failures-in-spans).

Inside SvelteKit and WebSocket handlers, `platform.traceContext` is the
validated context for the active operation. `platform.trace.run()` creates a
child operation, `withContext()` restores a received carrier without creating
a span, and `inject()` writes the active context to an outbound `Headers` or
plain object:

```js
const headers = new Headers({ "content-type": "application/json" });
platform.trace.inject(headers);
await fetch(workerUrl, { method: "POST", headers, body });
```

Use `platform.trace.withContext(null, fn)` for carrier-less background work.
It clears inherited context, including the connection fallback, for the callback
and its async descendants. A valid context activates that parent instead.
The caller's context is restored after return, throw, or rejection. This boundary
also works without a provider and in development and testing. Inside it,
`current()` and `platform.traceContext` return null until a new context or span is
activated, and `run()` starts a root operation. Providers must treat a null parent
as a root, as the OpenTelemetry example above does.

The universal observability entry also exports pure
`normalizeTraceContext()`, `extractTraceContext()`, and
`injectTraceContext()` helpers. Invalid or forbidden W3C values are ignored.
When `tracing` is omitted, no provider spans are created and native hot paths
take their direct no-tracer branch.

## Volatile / fire-and-forget delivery

`platform.publish`, `platform.send`, and `platform.publishBatched` are **all volatile under backpressure**.

When a specific subscriber's outbound buffer is over `maxBackpressure` (default 1 MB, configurable in `websocket.maxBackpressure`), uWS skips that subscriber for that frame while continuing to deliver to every non-backpressured subscriber. The skip is per-subscriber and does not queue for retry. There is no separate `volatile: true` flag because the volatile semantic is the default.

This is the right behavior for transient state where stale values are worse than dropped ones - cursor positions, typing indicators, presence pings, telemetry pulses, draft auto-saves. Slow / disconnected / backgrounded subscribers fall behind while everyone else stays current.

State that is not repeated, such as the rows of a table, is wrong on such a client from then on. Once the client takes frames again, the server sends it one [`__realtime.gap` notice](./source-gaps.md#events-skipped-for-a-slow-client) for each application topic it is on. The application has to load them again: listen with `on(topic)` and check `sourceGap`. The stores of the browser client that build up state, such as `crud()`, keep what they have.

```js
// Cursor broadcast: every reader gets the latest position they can keep up
// with; lagging readers silently lose intermediate values, no queue grows.
platform.publish(
  `doc:${docId}:cursors`,
  "move",
  { userId, x, y },
  { seq: false },
);
```

Pair with `{ seq: false }` to opt out of seq stamping for these high-cardinality, replay-uninteresting topics. The seq counter map is per-topic and grows with cardinality, so opting out keeps memory bounded for unbounded-cardinality topic spaces like `cursor:${userId}` or `presence:${sessionId}`.

For the **drop-the-middle, keep-the-latest** shape on a single connection (the value still arrives, just collapsed across intermediate frames), use `platform.sendCoalesced(ws, ...)` instead. That path queues per `(connection, key)` and drains on the next uWS `drain` event rather than dropping. Quick comparison:

| Primitive                                      | Behavior under backpressure                                           |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| `platform.publish` / `send` / `publishBatched` | Skip the backpressured subscriber, deliver to others. No retry.       |
| `platform.sendCoalesced(ws, { key, ... })`     | Queue per `(ws, key)`, latest value wins, drain on next `onWritable`. |

To tune how aggressively backpressured subscribers get skipped, lower `maxBackpressure` in `websocket` options (the smaller the buffer, the sooner uWS starts skipping). The 1 MB default favors keeping the connection alive over shedding load; drop to 64 KB or 256 KB if your workload prefers shedding faster.

For visibility into whether subscribers are actually being skipped at scale, watch `platform.pressure.publishRate` and `platform.pressure.topPublishers` - a topic publishing far above its consumer rate is the canonical signature of a backpressure-shedding workload.
