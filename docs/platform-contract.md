# Platform capability contracts

`svelte-adapter-uws/platform-contract` is a dependency-free entry point for
wrappers and consumers that activate against an adapter platform. Pass the
adapter's contract explicitly; a platform object's method presence does not
identify its adapter.

For `platform.now()`, `platform.monotonic()`, `platform.hlc()` and
`platform.random`, see [Clocks, ordering and randomness](./platform.md#clocks-ordering-and-randomness).

- `PLATFORM_MEMBERS` remains the frozen inventory of all public uWS `Platform`
  names, including inherited and contextual members. `PlatformMember` is its
  TypeScript name union. Symbol-keyed internals and plugin additions are outside
  that inventory.
- `PLATFORM_CONTRACT` declares the production uWS requirements.
- `TEST_PLATFORM_CONTRACT` declares the capabilities of `createTestServer`.
  Its pressure snapshot has no sampler, so it declares no `onPressure` or
  `onPublishRate` subscriptions.
- `definePlatformContract({ schemaVersion: 1, adapter, members })` validates and
  freezes a positive declaration. Each named member has a `kind` and `context`.
  Accepted kinds are `function`, `object`, `string`, `number`, `boolean`, or any
  of those followed by `|null`. `object` means any non-null object, so a
  callable value such as a function-based metrics registry satisfies it;
  `function` requires a callable. Contract fields must be data fields, not
  getters.
- `assertPlatformContract(platform, contract, { context })` validates the
  declaration before inspecting the platform. It throws one `TypeError` listing
  every missing, unreadable or wrong-kind member in deterministic name order.
  Error messages contain names and expected kinds, never platform values or
  getter exception text.
- Both failures carry a stable `code`, exported as constants: a refused
  declaration or options object throws `code: 'INVALID_PLATFORM_CONTRACT'`
  before the platform is read; an incomplete platform throws
  `code: 'PLATFORM_ACTIVATION_FAILED'` with `adapter`, `context` and a frozen
  `failures` list of `{ member, problem: 'missing' | 'unreadable' |
  'wrong-kind', expected }`. Branch on `code`, not on the message.
- A member counts when the platform or an object it inherits from defines it;
  `Object.prototype` and `Function.prototype` members never satisfy a
  requirement. A forwarding Proxy that answers only `has` and `get` counts
  through its `has` trap, except for a member whose name a built-in prototype
  also carries, which must be a real own or inherited property. A declaration `definePlatformContract` returned is not
  validated again, so activation checks cost a walk over the members only.

`context: 'worker'` requires worker members. `context: 'connection'` also
requires connection members. `requestId` is connection-scoped; it is absent on
an unbound worker platform. `traceContext` is a worker member whose live getter
can return `null`, including outside an active trace. Validation reads getters
with their original receiver and never calls methods. It checks top-level
runtime kinds, not nested object shape, method signatures or behavior.
A `metrics` getter only has to be there: the first read of `platform.metrics`
turns the built-in metrics on, so the check does not read it.

## Activating and forwarding

For a uWS platform - the built runtime or the Vite dev plugin, which serves
the same members - pass `PLATFORM_CONTRACT`. For `createTestServer`, pass
`TEST_PLATFORM_CONTRACT`. An alternate adapter supplies its own positive
contract; consumers use that declaration without guessing from absent methods.
A plugin or library that activates against whatever platform it is handed takes
the contract from its caller and defaults to `PLATFORM_CONTRACT`; a test that
runs it under `createTestServer` passes `TEST_PLATFORM_CONTRACT`, because the
production contract requires the sampler subscriptions the test server lacks.
A legacy caller can pass the authoritative contract explicitly even when its
platform object carries no contract association.

The whole `svelte-adapter-uws` namespace of adapter names is reserved. Only its
canonical contracts may use it, and they must carry exactly the member
declarations this copy of the package generated; a reduced or changed
declaration needs its own adapter name, so a caller cannot weaken the uWS
requirements while claiming that contract. The check is per copy: when an
application loads two copies of the adapter at different versions, a contract
from one is refused by the other if their members differ. Activate a platform
against the contract exported by the copy that serves it.

```js
import { assertPlatformContract } from 'svelte-adapter-uws/platform-contract';

export function forwardPlatform(source, contract, context) {
	assertPlatformContract(source, contract, { context });
	const forwarded = {};
	for (const [name, requirement] of Object.entries(contract.members)) {
		if (context === 'worker' && requirement.context === 'connection') continue;
		Object.defineProperty(forwarded, name, {
			enumerable: true,
			get() {
				const value = Reflect.get(source, name, source);
				return typeof value === 'function' ? value.bind(source) : value;
			}
		});
	}
	return { platform: forwarded, contract };
}
```

Carry the explicit contract through each wrapper. Read through the source so
getters stay live and methods retain their original `this`. Do not copy getter
values into a snapshot or fill unsupported methods with no-op stubs. A wrapper
that replaces a method preserves its documented locality, return and failure
semantics. A consumer that needs an optional member can check the declaration
and report that requirement before activating that feature. Indexed members on
the shared `PlatformContract` type may be absent; declarations returned by
`definePlatformContract` retain the exact known keys.

`monotonic()` is part of that observable behavior: it returns milliseconds
anchored to the Unix epoch, the wall-clock time when the runtime loaded in the
worker plus the monotonic time elapsed since, so it is epoch-scale like `now()`
and differs from it only by the wall-clock drift since that moment. An adapter
that declares the member returns the same scale, never milliseconds since its
own start; durations are still the difference of two reads in one worker.
Under a controlled clock, such as the simulator's virtual time, `monotonic()`
returns that clock's values instead.

A wrapper that relays publish-family calls to other instances calls the source
method with its own receiver and passes `onCommit` in the options across every
publish/relay lane (`publish`, `batch`, `publishBatched`, `publishWire`,
`publishWireBatch`, and `relayCoalesced`). The source keeps its validation,
egress admission, return value, and exceptions, and invokes `onCommit`
synchronously only when an entry actually committed (including when local
subscriber count is zero, and never on an egress refusal or validation error).
Calls made while an `authorizeDelivery` policy is deciding defer `onCommit`
until the deferred operation commits, preserving exact issue order across
mixed lanes. Each commit payload includes `relayed: boolean`. A `true` result
confirms admission to the sending worker's relay transport. A full ring can
admit a frame into spill. A closed writer, spill already above the byte ceiling
or at its age deadline, a frame or name refusal, or a failed `postMessage`
reports `false`. Disabled or unavailable worker relay also reports `false`.

The commit of a single event (`publish`, `publishWire`, and an entry's own
`onCommit` in `batch` and `publishBatched`) also has `json`, the JSON text of the
data as it was published. A wrapper that relays the event as JSON puts this text
into its envelope instead of serializing the data again. No `onCommit` runs when
an egress ceiling refuses the publish, so a wrapper that relays it anyway makes
the text itself then.

Peer delivery happens after admission. A later spill overflow or worker exit
can discard admitted frames before siblings receive them. Broker wrappers
that use `platform.processId` to suppress echoes based on admission accept
that risk. See the [broker delivery rules](./tenancy.md#external-bus-egress-configuration).

On the queued publish lanes, including `relayCoalesced`, a commit request
flushes the pending messages in issue order during the call. An accepted ring
flush wakes the reader once. With the ring disabled, each flush submits one
batch through `postMessage`. Requesting a commit result on every queued
publish incurs that flush cost per call. Ordinary queued publishes share a
flush at the end of the tick.

On `publishWireBatch`, a throwing `onCommit` and a delivery exception arrive
together as an `AggregateError`.

When delivering frames received from an external bus to local subscribers,
wrappers call `platform.deliverReceived(topic, event, data, options?)` (or
`platform.deliverReceivedBatch(messages, options?)` to preserve single-frame
wire batching) instead of `platform.publish(..., { relay: false })` or
`platform.publishBatched(...)`. Both are exempt from local egress admission
and egress charge, never re-relay, and never draw the local sequence counter.
They preserve explicit external `seq`, `epoch`, `jitterMs`, `compress`,
resume-buffer capture, and `authorizeDelivery` (`deliverReceived` also supports
optional binary `wire` codecs; `deliverReceivedBatch` supports `coalesceKey`).

## Declaring an alternate adapter

This small example declares only the two members its transport provides. Real
adapter declarations list all supported public members and their contexts.
Omitting a member means it is unsupported; it does not make an incomplete uWS
platform valid under `PLATFORM_CONTRACT`.

```js
import { definePlatformContract } from 'svelte-adapter-uws/platform-contract';

export const contract = definePlatformContract({
	schemaVersion: 1,
	adapter: 'example-adapter',
	members: {
		publish: { kind: 'function', context: 'worker' },
		traceContext: { kind: 'object|null', context: 'worker' }
	}
});
```

## Text frames

A text frame is UTF-8 on the wire, and a peer fails the connection on one that
is not (RFC 6455 section 8.1), so such a frame never delivers a message. Every
adapter in the family applies the same three rules to the frames it writes -
platform sends and publishes, control frames and the wire lanes - on the
production handler, `createTestServer` and Vite dev alike:

1. A string the adapter sends as text is well-formed. Envelopes are JSON, and
   JSON escapes an unpaired surrogate in data (`"\ud800"`), so the receiving
   `JSON.parse` returns the same string the server sent.
2. The adapter never sends bytes as a text frame: codec output goes out as
   binary frames.
3. A topic or event name containing an unpaired surrogate is invalid. The
   calls that put a name into an envelope refuse it like a quote or backslash:
   `publish`, `deliverReceived`, `deliverReceivedBatch`, `send`, `sendTo`, `sendCoalesced`, `relayCoalesced`, `batch`,
   `publishBatched`, `publishWire`, `publishWireBatch`, `sendWire`,
   `sendWireBatch` and the `topic()` helpers. The calls that take a room
   refuse it as a topic: `subscribe` answers `INVALID_TOPIC`, `grantPublish`
   returns `false`, and a client-named topic on the wire is refused as
   `INVALID_TOPIC`. The topic set the adapter's surface can name is therefore
   the same on every runtime. `request(ws, event, data)` and
   `requestTopic(topic, event, data)` carry `event` as JSON-encoded data, not
   as a name, so it may hold any string; `requestTopic` addresses only current
   subscribers, and none can hold such a topic.

The socket object a hook receives keeps the runtime's own `send`, `publish`,
`subscribe` and fragment methods, unchecked: a text frame that is not valid
UTF-8 never delivers a message, so an application that writes to the raw
socket owns what it writes.

## Message text

A runtime that receives text messages as strings has to encode each one for
`data`, which is always an `ArrayBuffer`. A library that wants the text asks first:

```ts
import { messageText } from "svelte-adapter-uws/connection";

// ignoreBOM: a string of the runtime keeps a leading byte order mark too.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
export function message(ws, ctx) {
  const text = messageText(ctx) ?? decoder.decode(ctx.data);
}
```

`text.length` is not the size in bytes: check a limit in bytes with
`Buffer.byteLength(text)`.

An adapter for such a runtime sets `Symbol.for("adapter-uws.ws.message-text")` on
the context it passes to the hook, to `{ owner: context, text }`, and encodes
`data` only when it is read. It sets `text` to `undefined` as soon as `context.data`
has been read or assigned: whoever has the bytes can change them in place, for
example to blank out a number before the library sees the message.
svelte-adapter-uws receives bytes and never sets it.

## Socket methods on every adapter

The `ws` object of a hook is typed as the whole `WebSocket<UserData>` of
uWebSockets.js. The type argument is required; write `WebSocket<unknown>` for
code that does not read the user data. These methods exist on every adapter of
the family, and `PortableWebSocket<UserData>` is the type that has only them.
`platform` and the plugins take a socket of either type:

`cork`, `getUserData`, `send`, `publish`, `subscribe`, `unsubscribe`,
`isSubscribed`, `getBufferedAmount`, `end` and `close`.

```ts
import type { PortableWebSocket } from "svelte-adapter-uws";

export function greet(ws: PortableWebSocket<{ name: string }>) {
  ws.send(JSON.stringify({ hello: ws.getUserData().name }));
}
```

Everything else, such as `ping`, `getTopics`, the `getRemote*` methods and the
fragment calls, belongs to the transport and may be missing or behave
differently elsewhere. For [pings and fragments](./hooks.md#send-pings-and-fragments)
uWebSockets.js has rules of its own.

Extensions and realtime consumers import the same `PlatformContract` type and
validation function. Adapter-specific absences such as batch or request/reply
methods remain absent when its positive declaration omits them. Plugin-added
fields need the plugin's own contract.

The uWS inventory and member kinds are generated from the complete public
`Platform` declaration. Connection scope comes from the members the worker
`TestPlatform` type omits, and the test contract from `TestConnectionPlatform`.
Run `node scripts/generate-platform-contract.js` after changing those types.
Its `--check` mode rejects drift. Native connection tests validate the generated
contract against the running handler, and test-server checks cover both worker
and connection contexts.
