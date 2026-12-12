# Coalesced delivery

[Package overview](../README.md)

`platform.sendCoalesced` keeps one pending latest value per `(connection, key)`
on the calling worker. `platform.relayCoalesced` carries a latest value to the
other workers of a clustered process, so a coalesced topic reaches every
subscriber once.

## Per-connection queue

- **Latest value wins.** `set` on an existing key replaces the value but keeps
  the original slot, so coalescing one key never reorders the rest of the queue.
- **Lazy serialization.** `data` is held as-is in the per-connection buffer and
  only `JSON.stringify`'d at flush time. A stream that overwrites the same key
  1000 times before a single drain pays one serialization, not 1000.
- **Auto-resume on drain.** When a send meets backpressure, pumping stops and
  resumes on the next uWS drain event automatically. Until then a call only
  records the newest value for its key: no serialization, no send attempt. No
  manual flow control. Other frames do not wait behind the queue: a `send` or
  `publish` made while it waits can reach the client before a coalesced value
  queued earlier. `createTestServer` and `vite dev` follow the same rules.
- **Bounded reentrancy.** A `toJSON` that queues a newer value for its own key
  replaces the value in its slot, and the newer one is sent. One that does so on
  every serialization is dropped after eight consecutive replacements and
  reported as `ADAPTER-ERR-COALESCED-UNSERIALIZABLE` with a `RangeError`, so
  the queue never serializes it forever.

## Coalesced topics across workers

`sendCoalesced` reaches only the calling worker's connections, and it is never
relayed. `relayCoalesced(topic, event, data, coalesceKey?)` carries the same
latest value to every **other** worker of the process. Each receiving worker
re-coalesces it onto its own subscribers of `topic` with `sendCoalesced` under
the key `topic + '\0' + (coalesceKey ?? '')`, so a newer value for the same key
replaces one still queued behind backpressure there.

Nothing is delivered on the calling worker. Send to the local subscribers with
`sendCoalesced` under that same key, then call `relayCoalesced` once. A
`publish` in its place would deliver the value a second time to the subscribers
the local loop already reached.

```js run
// src/hooks.ws.js - latest cursor per user, on every worker
export function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  if (msg.event !== "cursor") return;
  const { docId, userId } = ws.getUserData();
  const topic = "doc:" + docId;
  const key = topic + "\0" + userId;
  platform.forEachSubscriber(topic, (peer) => {
    platform.sendCoalesced(peer, { key, topic, event: "cursor", data: msg.data });
  });
  platform.relayCoalesced(topic, "cursor", msg.data, userId);
}
```

The value is unsequenced and latest-wins, like `sendCoalesced`: no `seq` is
stamped, and a value a restarting worker never received is not replayed. A
worker with no subscriber for the topic drops the value without parsing it.

Topic and event names are validated in every mode. Without worker threads
(single-process, `vite dev`, `createTestServer` outside the cluster simulator)
there is no sibling to reach: the call sends nothing, does not serialize the
value and returns `false`, so single-process output is unchanged.

On a clustered runtime the value is serialized once by the call, a value with
no JSON form throwing `TypeError`, and the call returns `true` once the value is
queued on the relay. It shares the per-tick relay queue with single
`publish` calls, so the other workers receive it in the order the calling
worker issued it relative to those. `publishBatched` hands its frame to the
relay at once, so a batch issued later in the same tick can reach the other
workers first. `CLUSTER_RELAY_MAX_FRAME_KB` measures the serialized value
together with the topic, event and key; a frame over it, or one whose topic or
event is longer than 65535 UTF-8 bytes, is not relayed and is reported as
`cluster-relay.frame-refused` with lane `coalesced`, as an oversized publish
is with lane `publish`.
