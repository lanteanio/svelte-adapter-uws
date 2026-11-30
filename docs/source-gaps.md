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
sequence number and is not an entry in an external source's replay history.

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
