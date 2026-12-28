# Smooth authority delivery

**Decision:** Use the authority drain result to deliver committed updates,
acknowledgements and one-shot events. Each tick belongs to the application;
[the Smooth overview](./plugins.md#smooth-prediction-and-reconciliation)
describes prediction, pacing and client setup.

## Keep one command id sequence per owner

Use strictly increasing nonnegative safe integer ids for each entity on
its owning socket. `enqueue(key, commands, ws)` skips ids at or below the
last accepted id, including duplicates in a batch. JSON and both binary
command versions share this rule. A command refused by `validateCommand`
does not advance the counter.

Pass the sending socket for client commands so the authority can verify
ownership. Calling `ensure` with a different socket resets the id counter.
Refreshing the same socket, rebinding a binary id or recreating a view on
that socket preserves the counter. Continue the sequence across such
changes. A custom transport must keep the owner's command ids separate from
the per-binding codec state.

## Deliver one completed result

Treat each state returned from `apply` as immutable. Updates to other
viewers compare fields by reference with the previous state. When changing
nested data, return a new object for each changed level. For example, use
`{ ...state, items: [...state.items, item] }` to append an item. Mutating
the existing array can hide the change from other viewers. The owner's
acknowledgement always carries the current values.

Prefer plain data for state. Smooth and CellSnap read the top-level fields
before visiting nested values. For each occurrence of a value, the encoder
keeps the keys or array length it first sees. If a later field needs JSON,
it reuses the values already read, including the result of a custom
`toJSON`. A shared object under two names has two occurrences. Avoid
getters that depend on the order in which other getters run.

**Required action:** Deliver the committed result once, including a partial
result returned with a callback failure, before applying the application's
failure policy. Owner acknowledgements use `sendWire`; updates and events use
`publishWire` with their owner-exclusion and `toAuthor` rules.

By default `authority.drain()` returns fresh arrays and entries you can keep
across ticks. For a synchronous publisher, `authority.drain({ reuse: true })`
returns a read-only `SmoothDrainView` backed by the authority's work arrays.
The next drain, including a default drain, invalidates the view. Copy the
entries you need before queuing work or awaiting another operation. Re-entrant
drains and `SmoothDrainError.partial` always have independent storage.

```js
// Server: the authoritative command processor + the binary codec.
import {
  createSmoothAuthority,
  createSmoothWireCodec,
  SmoothDrainError,
  SMOOTH_TOPIC_PREFIX,
} from "svelte-adapter-uws/plugins/smooth";

const authority = createSmoothAuthority({ apply }); // apply: (state, command, ctx) => state
const codec = createSmoothWireCodec();

// Per tick (the caller owns the cadence). The wire topic is the room name
// behind the reserved smooth prefix - the same topic the client's tap binds.
const wireTopic = SMOOTH_TOPIC_PREFIX + room;
function runTick() {
  let result;
  let failure;
  try {
    result = authority.drain();
  } catch (error) {
    if (!(error instanceof SmoothDrainError)) {
      console.error("Smooth tick failed", error);
      return;
    }
    result = error.partial;
    failure = error;
  }
  const { updates, acks, events, idle } = result;
  for (const u of updates)
    platform.publishWire(
      wireTopic,
      "update",
      { key: u.key, data: u.state },
      codec,
      u.commanded ? { excludeWs: u.ws } : undefined,
    );
  for (const a of acks)
    platform.sendWire(
      a.ws,
      wireTopic,
      "ack",
      { id: a.id, state: a.state, t: Date.now() },
      codec,
    );
  // Discrete one-shot events (ctx.emitEvent): author-excluded by default - the
  // owner drew its own copy optimistically - unless the event opted into toAuthor.
  // The codec declines 'event', so this rides the JSON fallback, which honors excludeWs.
  for (const e of events)
    platform.publishWire(
      wireTopic,
      "event",
      { type: e.type, key: e.key, data: e.data, id: e.id },
      codec,
      !e.commanded || e.opts?.toAuthor ? undefined : { excludeWs: e.ws },
    );
  // Evict each failed entity and its queued work after delivering this tick.
  if (failure) {
    for (const { key } of failure.failures) authority.remove(key);
  }
}
runTick();
```

**Mechanics:** The codec's `canEncode`, also exported as
`canEncodeSmooth(event, data)`, reports the events it declines, so a declined
publish without `excludeWs` goes out as one native JSON publish.

## Tell viewers that an entity has stopped

`drain()` reports an entity only while it changes. Publish its last state
once more, unchanged and with the same exclusions, when it has come to rest:
viewers then hold it there and stop treating the silence as missing frames.
Wait for at least two publications without a change, and for longer than the
pause between its last two changes. An entity whose commands arrive less
often than the ticks also has unchanged ticks while it moves. Without the
repeat, viewers go past the stop by up to `extrapolateMs` before they return
to it, and report the room as stalled after `stallMs`.

The limit is a duration. For example, an entity moving at 600 pixels per
second can appear 48 pixels past its stop when the render time is 80 ms
ahead of the last received sample. After a pause, the first frame can
still show that motion if it runs before the viewer reads the repeat.
Once the repeat arrives, the viewer eases back to the stop over 150 ms.

## Handle callback failures

**Mechanics:** After an `apply` or `onMissing` failure, `drain()` finishes the other
entities, then throws `SmoothDrainError` (`SMOOTH_DRAIN_FAILED`). Its `failures`
list records each entity's first failure in processing order, with its `key`,
`commandId` and original `cause`. Client command IDs are nonnegative, injected
IDs are negative, and `onMissing` uses null. The error also exposes the first
failure's fields. Those fields, `failures` and `partial` are non-enumerable.

**Required action:** Deliver `partial` exactly once through the ordinary update, acknowledgement and
event paths. It includes successful entities on either side of a failure and
any owner or `onMissing` state committed before a failed injection. Its `idle`
is false. The failed batch's state and events are discarded. Its commands remain
queued in order, subject to `queueCap`. Keep `apply` pure and return immutable state.

**Example:** The example calls `authority.remove(key)` after delivery. This drops the failed
entity's state and queued commands, including the retained command that would
fail again. Publish a departure or rejoin the entity with `ensure` and trusted
state if your application needs either. To retry a transient failure, retain
that entity and call `drain()` on a later tick.

**Limits:** An optional synchronous `validateCommand(command)` runs during `enqueue` before
a client command can evict queued work. Return `true` to accept the payload.
Other results and thrown validation errors skip that command. The newest
`queueCap` entries of a batch are considered, and trusted `inject` commands
continue to go directly to the authority.

**Mechanics:** The authority counts drops at `queueCap` per entity and
separately for client and server queues. This includes oversized client
batches, client queue overflow, drain rollback overflow, and server-injected
overflow. An oversized client batch counts each leading entry outside the
retained `queueCap` as an eviction before command validation. `remove` and
`removeWs` clear the per-entity counts.

**Required action:** Read counts with `authority.stats(key)` or the
`clientEvicted` and `serverEvicted` fields on `authority.get(key)`.
Read authority-wide counts with `authority.stats()`.

**Required action:** Pass `onEvict(key, count, reason)` to receive drop
notifications through a callback with contained errors. Pass `metrics` to
emit `smooth_commands_evicted_total{queue}` with `queue` set to
`'client'` or `'server'`.
