# Smooth authority delivery

**Decision:** Use the authority drain result to deliver committed updates,
acknowledgements and one-shot events. Each tick belongs to the application;
[the Smooth overview](../README.md#smooth-prediction-and-reconciliation)
describes prediction, pacing and client setup.

## Deliver one completed result

**Required action:** Deliver the committed result once, including a partial
result returned with a callback failure, before applying the application's
failure policy. Owner acknowledgements use `sendWire`; updates and events use
`publishWire` with their owner-exclusion and `toAuthor` rules.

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

## Handle callback failures

`drain()` processes the remaining entities after an `apply` or `onMissing` failure.
It then throws one `SmoothDrainError` with code `SMOOTH_DRAIN_FAILED`. The
`failures` array contains the first failed callback for each affected entity, in
processing order. Each entry has its `key`, `commandId` and exact thrown `cause`.
Client IDs are nonnegative, injected command IDs are negative, and `onMissing`
has a null ID. The error's own `key`, `commandId` and `cause` describe the first
failure. These details and `partial` are non-enumerable.

Deliver `partial` exactly once through the ordinary update, acknowledgement and
event paths. It includes successful entities on either side of a failure and
any owner or `onMissing` state committed before a failed injection. Its `idle`
is false. The failed batch's state and events are discarded. Its commands remain
queued in order, subject to `queueCap`. Keep `apply` pure and return immutable state.

The example calls `authority.remove(key)` after delivery. This drops the failed
entity's state and queued commands, including the retained command that would
fail again. Publish a departure or rejoin the entity with `ensure` and trusted
state if your application needs either. To retry a transient failure, retain
that entity and call `drain()` on a later tick.

An optional synchronous `validateCommand(command)` runs during `enqueue` before
a client command can evict queued work. Return `true` to accept the payload.
Other results and thrown validation errors skip that command. The newest
`queueCap` entries of a batch are considered, and trusted `inject` commands
continue to go directly to the authority.
