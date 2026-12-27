# Connections during a rolling deployment

A fresh page can reach an old server. An old tab can reconnect to a new
server. The bundled client waits for a matching wire revision in the
server's first message before it opens the connection, subscribes, flushes
queued sends or delivers data. Ordinary changes that keep the same wire
format need no reload.

| What the tab sees | What it does |
| --- | --- |
| The server speaks the same revision | Opens and clears the previous failure. |
| The server speaks a newer revision | Reloads the page once. A cached page that still has the old client keeps retrying with backoff. |
| The server speaks an older revision or sends a welcome without one | Retries with backoff, without a reload. |
| A custom server starts with another frame, or sends nothing for a second | Opens and speaks the base JSON protocol. |

A silent server can still send a late first frame. If that frame is an
incompatible welcome, the client closes the connection and counts the
attempt toward its retry limit. A welcome with an extra `topic` field
still undergoes the check. A frame with both `topic` and `event` is a
data event.

The browser records the reload in session storage before navigating, so a
reload that brings back the same client is not repeated. During a rolling
deployment a reload can land on an old replica. The tab works there, and may
reload again when that replica goes away, at most once a minute. All
connections of the tab share this guard. If the tab cannot store it, the
client only retries.

A reload can discard unsaved page state. Keep retry limits in mind if you
override `maxReconnectAttempts`. Serve fresh HTML on reload and deploy the
client and server together.

## Showing a notice

Subscribe to `failure` from `svelte-adapter-uws/client`. A wire mismatch
appears as `kind === 'ws-close'` with `class === 'RETRY'` and a
`wireMismatch` object. It remains available with `class === 'EXHAUSTED'` when the retry limit
is reached. It carries the positive integer `clientRevision`
and a `serverRevision` that is null if the server did not supply a valid
revision. Use those fields to choose your own message. The adapter renders
no UI.

```js
import { failure } from 'svelte-adapter-uws/client';

const unsubscribe = failure.subscribe((cause) => {
	if (cause?.kind === 'ws-close' && cause.wireMismatch) {
		console.info('Waiting for a compatible server', cause.wireMismatch);
	}
});
// Call unsubscribe() when the view is destroyed.
```

A dedicated cursor socket exposes the same revision pair through the
`wireMismatch` store on the cursor handle. It clears when the socket opens on a
matching welcome or as a plain connection, or when the handle is destroyed.

## Rolling back

After a complete rollback no matching server comes back. A page opened on the newer
version keeps retrying, gets no data and does not reload by itself. Only its own
code can ask the visitor to load the page again, so ship the notice with the
first build of the new version.

Read `wireMismatch` as shown above. `serverRevision` is null or lower than
`clientRevision` both after a rollback and while a rolling deployment still has old
replicas. Show the notice when that lasts longer than your deployments take.

SvelteKit's [`updated`](https://svelte.dev/docs/kit/$app-state#updated) turns true
for any other build, also an older one. Set `version.pollInterval` to check regularly. SvelteKit 3
also checks when the tab gets the focus. If your app already asks for a reload on
`updated`, it needs nothing more. `updated` cannot tell a rollback from a
rolling deployment.

## Upgrading from 0.6.0-next.99

That client contains no reload. The server recognizes its `hello` and
closes with code 1008 before negotiating codecs. The old tab briefly shows
`open`, then `failed` with the reason `Incompatible wire revision`, and
stops retrying. Refresh the page to load the new client. Earlier 0.6
prereleases are refused the same way when they loaded the presence or Smooth
client.

An old tab notifies its open listeners before it sends `hello`, so your
`message` hook can still receive what those listeners send, and the tab
receives what your `open` hook sends. Until `hello` the server only sends
the JSON form of an event, which both versions read the same way, so the tab
shows no wrong data. If your own messages changed in the same deployment,
keep those first ones readable for old tabs.

## Custom clients and servers

A plain WebSocket client needs no handshake and no revision. A custom server
for the bundled client either sends no `welcome` or names its `wireRevision`
there. That includes hand-written servers in tests. See
[connection setup](../PROTOCOL.md#2-connection-lifecycle).

If your own client sends a `hello`, remove `seq.epoch:1` from its `caps`: the
server takes such a client for the old bundled one and closes it with 1008.
Numbered events carry `epoch` without it. A client that names `lease` together
with `presence.protocol:1`, `smooth.protocol:1` or `cellsnap.protocol:1` is
closed the same way, because the frames of these codecs changed. Adapt it to
them, then send `"wireRevision": 1` in the `hello`.

If your own client or server sends binary game frames (`game:1` to the server,
`game.fanout:1` to the client), both ends check them strictly:

- The schema version is `1`. Bit 7 of that byte may be set only on a `0x03`
  frame that omits its sequence number after negotiation, never on `0x04`.
- The payload is one value, `[event, data]` or `[event, data, id]`, with no
  bytes after it.
- A frame to the server is smaller than 8,192 bytes, and its shapes repeat at most
  262,144 letters of property names.
- A fan-out frame with a sequence number uses `0x04` and carries `seq` and
  `epoch`. `0x03` is only for fan-out without one.

A frame that breaks one of these rules is dropped without an answer. The
exceptions are a frame to the server over one of these limits and one with a
payload that decodes to something other than such a tuple. The server answers
them with `game-denied`: `INVALID` if the client may publish, `FORBIDDEN` if it
may not. See
[game frames to the server](../PROTOCOL.md#66-client-driven-relay-binary-twin-the-game-lane)
and [game fan-out](../PROTOCOL.md#67-server-driven-relay-binary-twin-the-game-lane-fan-out).
