# External-source delivery gaps

An external change bridge can miss committed events while reconnecting or
changing leaders. After delivery is re-established, publish the reserved
`__realtime.gap` event separately on each affected application topic:

```js
platform.publish('todos', '__realtime.gap', {
  source: 'database-notify',
  reason: 'reconnected'
}, { seq: false, jitterMs: 5000 });
```

`source` is a non-blank bridge identifier; `reason` is an optional string.
Use identifiers that describe the source rather than a user. The topic is an
exact application topic, not a pattern or a `__` system topic. Omit `reason`
when the source identifier is sufficient. The event allocates no application
sequence number and is not an entry in an external source's replay history. Pass `{ seq: false }` explicitly on every notice. The Vite development plugin omits sequence numbers on all application publishes (default, `seq: true`, and explicit numeric/bigint `seq` alike, because the dev server holds no cross-reload sequence counters so HMR reloads would otherwise reset sequences). On a single-worker built server and `createTestServer`, omitting the option produces a sequenced application event. A multi-worker built server refuses a publish with no sequence choice.

Receivers that implement the signal discard the affected view's saved resume
offsets and load fresh authoritative state. The optional `jitterMs` window
between 0 and 60000 milliseconds spreads those reloads; each client chooses its
own delay. Several notices received before that snapshot request starts can
share one reload. A notice received after it starts needs state captured after
the later notice. A receiver that does not implement the event has no recovery
guarantee from receiving it.

Recognize a notice only after validating its complete payload, topic and
jitter shape, and only when `type`, `seq` and `id` are all absent. A `game` fan-out
with the same event name carries `seq` and remains application data; it must
not trigger a reload. Ignore malformed unsequenced notices.

The browser client does this check on each JSON frame as it arrives, before
the event reaches a store, and marks a complete notice `sourceGap: true`. Read
that mark rather than the event name: the dispatched event drops `type` and
`id` and keeps `seq` and `j` only when they are numbers, so a same-name frame
that carried `type`, `id`, or a `seq` or `j` that is not a number looks like a
notice once dispatched. Binary frames are never marked. Until its replay ends,
`onReplay()` holds the latest notice, including one already in the topic's
store when it subscribed, and delivers it right after the replayed messages,
so the reload it triggers supersedes them.

```js
import { on } from 'svelte-adapter-uws/client';

on('todos').subscribe((event) => {
  if (event?.sourceGap) reloadTodos(event.j);
});
```

`on(topic, '__realtime.gap')` delivers `{ data, sourceGap: true }` for a notice
and `{ data }` for any other event of that name.

The stores that build up state from a whole topic leave a notice out: `latest()`,
`crud()`, `lookup()`, `count()` and the `.scan()` of `on(topic)` and `onReplay()`.
`once(topic)` keeps waiting for an event of the application. To react to a notice,
read `on(topic)`, `on(topic, '__realtime.gap')`, `onDerived()`, `onReplay()` or
the connection's `events`.

A missing mark cannot tell "not a notice" from "a client that predates the
mark". A library that supports both reads the client's `features` record
through a namespace import, which an older client leaves undefined instead of
failing to link (a bundler may warn that the import is undefined), and falls
back to its own handling when the flag is absent:

```js
import * as adapterClient from 'svelte-adapter-uws/client';

const marksNotices = adapterClient.features?.sourceGap === true;
```

`features` is frozen; a flag is added with the behaviour it names and is never
removed or set false within a major version.

## Pages from before an upgrade

A page that was loaded from a 0.5 server stays open during the upgrade, and its
client does not know the notice. It would show it as data, for example as the
value of a `set` store. So the server leaves out a connection whose client
lists what it can do in its `hello` and does not name `relay.resync:1`. Such a
page keeps its data until the next event, as it did with a 0.5 server.

A client of your own that never sends a `hello` gets the notice. One that sends
a `hello` has to list `relay.resync:1` in it.

The prereleases `0.6.0-next.94` to `next.98` name the token without knowing the
notice. Reload a page that is still open on one of them.

## Events skipped for a slow client

The server also sends this notice itself, to a single connection. A client that
stops reading for a while keeps its connection, but events that no longer fit
into its send buffer ([`maxBackpressure`](./adapter-options.md)) are skipped for
it. When it takes frames again it gets one notice for each application topic it
is on, with the source `send-buffer` and the reason `overflow`:

```json
{"topic":"todos","event":"__realtime.gap","data":{"source":"send-buffer","reason":"overflow"},"j":1}
```

uWebSockets.js does not name every event it skips, so the notices cover all of
its topics. No other client, worker or bus sees them. A client that keeps losing
events is told after 10 seconds, then after 20, 40 and so on up to 5 minutes.
Values sent with `platform.sendCoalesced` wait for the client and count as no
loss, except with an [`authorizeDelivery`](./platform.md#platformauthorizedeliveryauthorize-options)
policy, where a refused value can bring the notices too. Only a connection that announced `relay.resync:1` gets these notices; the
browser client does. A listener that uses the data of every event has to check
`sourceGap` first, also in an application without a bus.

## Limits

This is an ephemeral notice, not a durable source generation. To make a later
resume safe for a receiver that was disconnected during the gap, validate the
source generation or reload authoritative state when reconnecting.

The publish uses normal topic subscriptions, recipient authorization and
cluster relay. If it returns false, retain the notification obligation within
the producer's bounded retry and backoff policy; the refusal does not prove
that subscribers were notified. A newly mounted view loads current state
through its ordinary snapshot path.

Only a trusted server source should publish the notice. Client-originated
events still reach the application's message handler, and do not instruct the
adapter to reload any connection. Authorize any client-triggered path that
can publish the notice. The payload's source identifier does not authenticate
its sender, and the replacement snapshot still requires its normal access
checks.

The normative envelope, payload and consumer obligations are in
[PROTOCOL.md section 4.1](../PROTOCOL.md#41-external-source-delivery-gaps).
