# Connections during a rolling deployment

A fresh page can reach an old server. An old tab can reconnect to a new
server. The bundled client waits for a matching wire revision in the
server's first message before it opens the connection, subscribes, flushes
queued sends or delivers data. Ordinary changes that keep the same wire
format need no reload.

| What the tab sees | What it does |
| --- | --- |
| The server speaks the same revision | Opens and clears the previous failure. |
| The server speaks a newer revision | Tries one full page reload. A cached page that still has the old client keeps retrying with backoff. |
| The server speaks an older revision or sends a welcome without one | Retries with backoff, without a reload. |
| The server stays silent | The connection attempt times out and follows the normal retry policy. |

The browser records the reload in session storage before navigating. The
guard is shared by connections in a tab running the same client revision.
If the tab cannot store it, the client only retries. A reload can discard
unsaved page state. Keep retry limits in mind if you override
`maxReconnectAttempts`. Serve fresh HTML on reload and deploy the client
and server together.

## Showing a notice

Subscribe to `failure` from `svelte-adapter-uws/client`. A wire mismatch
appears as `kind === 'ws-close'` with `class === 'RETRY'` and a
`wireMismatch` object. It carries the positive integer `clientRevision`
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
`wireMismatch` store on the cursor handle. It clears on a matching welcome
or when the handle is destroyed.

## Upgrading from 0.6.0-next.99

That client predates the reload guard. The server recognizes its
unversioned `hello` and closes with code 1008 before negotiating codecs.
The old tab can briefly show `open`, then reports `failed` with a terminal
close. Refresh the page to load the new client. Reconnecting with the same
bundle cannot upgrade it.

Plain WebSocket clients still work without a library handshake. Until
next.99 sends its first hello, the server cannot distinguish it from such
a client. A server open hook can send an initial event and an old tab's open
callback can send before the refusal. Do not rely on the refusal to suppress
that traffic. Keep those initial messages compatible during this upgrade.
The current bundled client sends its version before notifying open listeners.

For custom clients, see [connection setup](../PROTOCOL.md).
