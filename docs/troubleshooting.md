# Troubleshooting

[Package overview](../README.md) | [Public entry points](./entry-points.md)

Start with the [searchable error reference](./errors.md) when you have a
literal code, event name, or message prefix. Its stable IDs map the text to the
cause, recovery action, and owning runtime source without relying on line
numbers.

## TypeScript cannot find declarations for cookie

If a strict import of `WebSocket` reports TS7016 in SvelteKit's declarations,
run `npm ls cookie`. SvelteKit 3.4.1 requests `cookie@^2.0.1`, which ships its
own types. A global override to `cookie@0.7.2` forces the older untyped package
on SvelteKit too. Remove that override and refresh the lockfile. A separate
copy of 0.7.2 for Engine.IO is expected. Keep any SvelteKit 2 override
specific to the app that needs it.

## The built server refuses to start

| Message | What to do |
| --- | --- |
| `no host pin is in place` | Set `ORIGIN` to the public browser origin, including the port if needed. For example, use `ORIGIN=http://localhost:3000 node build` for a local [WebSocket build](./websocket.md#step-4-publish-from-the-server). See [other host pin options](https://svelte-realtime.dev/docs/ecosystem/adapter/troubleshooting#server-refuses-to-start-same-origin-policy-without-host-pin). |
| `Incomplete TLS config` | Set both `SSL_CERT` and `SSL_KEY` to a matching certificate and private key. When a proxy handles TLS, unset both and [configure the public origin](./http.md#behind-a-reverse-proxy-nginx-caddy-etc). |

## Reading fatal, degraded, and recovered diagnostics

Operational failures use one package-attributed line followed by a versioned JSON event:
`[lantean/diagnostic source=svelte-adapter-uws component=<component> event=<event> severity=<severity>] event: problem; effect; recovery; action {"schemaVersion":1,...}`.
The event carries `source`, `severity`, `level`, `event`, `component`, and `attributes` containing
`effect`, `recovery`, `action`, `willRetry`, `host`, `port`, and bounded
`error` fields.

- `runtime.listen.failed` is `fatal`: the process never becomes ready, does not
  retry the bind, and exits with status 1. Resolve the address, permission, or
  port conflict before restarting it.
- `vite.handler.load-failed` and `vite.handler.reload-failed` are degraded
  `error` events. Vite keeps HTTP running. After a reload failure, existing
  WebSocket connections retain the previous handler; after either failure,
  new WebSocket upgrades receive HTTP 500. Fix the module error and save; the
  next handler-graph update retries without a dev-server restart.
- `vite.handler.recovered` is `info`: new upgrades use the current handler and
  `willRetry` returns to `false`. No operator action is required, although a
  client that did not retry its earlier HTTP 500 must reconnect.

## "WebSocket works in production but not in dev"

You need the Vite plugin. Without it, no WebSocket server runs during `npm run dev` and reading the configured WebSocket platform raises a setup error. During prerendering and preview the platform can be undefined. Use `event.platform?.requestId` for optional access in shared hooks.

**vite.config.ts**

```ts
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import uws from "svelte-adapter-uws/vite";

export default {
  plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws()],
};
```

Also make sure `ws` is installed:

```bash
npm install -D ws
```

## "Cannot read properties of undefined (reading 'publish')"

This means `event.platform` is `undefined`. Two possible causes:

**Cause 1: Missing Vite plugin in dev mode**

Same fix as above - add `uws()` to your `vite.config.js`.

**Cause 2: Calling `platform` on the client side**

`event.platform` only exists on the server. If you're calling it in a `+page.svelte` or `+layout.svelte` file, move that code to `+page.server.js` or `+server.js`.

```js
// WRONG - +page.svelte (client-side)
platform.publish("todos", "created", todo);

// RIGHT - +page.server.js (server-side)
export const actions = {
  create: async ({ platform }) => {
    platform.publish("todos", "created", todo);
  },
};
```

## "WebSocket connects but immediately disconnects (and keeps reconnecting)"

Your `upgrade` handler is returning `false`, which rejects the connection with 401. The client store's auto-reconnect then tries again, gets rejected again, and so on.

**To debug**, enable debug mode on the client:

```js run
import { connect } from "svelte-adapter-uws/client";
connect({ debug: true });
```

Then check the browser's Network tab -> WS tab. You'll see the upgrade request and its 401 response.

**Common causes:**

- The session cookie isn't being set (check your login action)
- The cookie name doesn't match (`cookies.session` vs `cookies.session_id`)
- The session expired or is invalid
- `sameSite: 'strict'` can block cookies on cross-origin navigations - try `'lax'` if you're redirecting from an external site

**To stop the retry loop when credentials are permanently invalid**, close the WebSocket with a terminal close code from inside your `open` or `message` handler. The client will not reconnect on these codes:

| Code   | Meaning                     |
| ------ | --------------------------- |
| `1008` | Policy Violation (standard) |
| `4401` | Unauthorized (custom)       |
| `4403` | Forbidden (custom)          |

```js run
// src/hooks.ws.js
export async function open(ws, { platform }) {
  const userData = ws.getUserData();
  if (!userData.userId) {
    ws.end(4401, "Unauthorized"); // client will not retry
    return;
  }
}
```

When the server closes with code `4429`, the client treats it as a rate limit signal and backs off more aggressively before retrying.

## "WebSocket doesn't work with `npm run preview`"

SvelteKit's preview server does not handle WebSocket upgrades. Run the built server locally with its browser origin pinned.

```bash
npm run build
ORIGIN=http://localhost:3000 node build
```

## "Could not load uWebSockets.js"

Check that GitHub is reachable and optional dependencies are enabled.
Reinstall the upstream release with your [package manager](./native-security.md#package-managers).
Build and startup errors include the Node version, ABI, OS, CPU and original
native loader cause.

**On Windows:** The published native binary supports x64, not arm64. Changing
compiler tooling cannot add a missing prebuilt target.

**On Linux:** Use x64 or arm64 with glibc >= 2.38. Alpine/musl is unsupported,
and installing a compiler does not provide a fallback binary.

**On Docker:** Use `node:22-trixie-slim` or another image with glibc >= 2.38.
The HTTPS archive needs no Git client.

```dockerfile
FROM node:22-trixie-slim
```

## "On Windows a request hangs after my app started a child process"

On Windows a process started with `spawn`, `exec` or `fork` inherits the sockets
that are open at that moment. The server can close its end of such a connection,
after the idle timeout for example, but the client is not told until the child
ends. A browser that uses the connection again waits for an answer that never
comes. A child that outlives the server also keeps the port in use.

Start long-running helpers at the top level of `hooks.ws.js`, which runs before
the server listens, or from a separate process. A child that ends quickly holds its connections only for
that long. Linux and containers are not affected.

## "I can't see what's happening with WebSocket messages"

Turn on debug mode. It logs every WebSocket event to the browser console:

```svelte
<script>
  import { connect } from 'svelte-adapter-uws/client';

  // Call this once, anywhere - it's a singleton
  connect({ debug: true });
</script>
```

You'll see output like:

```
[ws] connected
[ws] subscribe -> todos
[ws] <- todos created {"id":1,"text":"Buy milk"}
[ws] disconnected
[ws] resubscribe -> todos
```

## "Messages are arriving but my store isn't updating"

Make sure the topic names match exactly between server and client:

<!-- doc-code: fragment reason="deliberate wrong-usage contrast; redeclares the same binding" -->
```js
// Server
platform.publish("todos", "created", todo); // topic: 'todos'

// Client - must match exactly
const todos = on("todos"); // 'todos' - correct
const todos = on("Todos"); // 'Todos' - WRONG, case sensitive
const todos = on("todo"); // 'todo'  - WRONG, singular vs plural
```

## "How do I see what the message envelope looks like?"

Every message sent through `platform.publish()` or `platform.topic().created()` arrives as JSON with this shape. The envelope is constructed with string concatenation for speed, but `topic` and `event` are validated first - if either contains a quote, backslash, control character or unpaired surrogate, the call throws instead of producing malformed JSON or a frame that is not UTF-8:

```json
{
  "topic": "todos",
  "event": "created",
  "data": { "id": 1, "text": "Buy milk", "done": false },
  "seq": 42
}
```

The `seq` field is a monotonic per-topic sequence number stamped by default on `platform.publish()` in a single-worker built server and `createTestServer`. The Vite development plugin leaves application publish envelopes unsequenced. The first publish to a topic sends `seq: 1`, the next `seq: 2`, and so on; each topic has its own counter.

Reconnecting clients can use the seq to detect dropped frames and resume from where they left off. Pass `{ seq: false }` to skip stamping when you don't care about gap detection or when topic cardinality is unbounded:

```js
// Standard single-worker publish - seq stamped automatically
platform.publish("chat", "message", msg);

// Opt out for ephemeral or high-cardinality topics
platform.publish(`cursor:${userId}`, "move", pos, { seq: false });
```

> **Clustering:** a multi-worker runtime refuses the implicit worker-local counter and refuses numeric seqs carried by the built-in multi-origin relay. Use `{ seq: false }` for volatile events. For recoverable events, allocate a positive seq in one external ordered source: the fan-out code publishes locally on every process with `{ seq, relay: false }`, while a caller publishing through a fan-out wrapper passes only `{ seq }`.

The client store parses this automatically. When you use `on('todos')`, the store value is:

```json
{ "topic": "todos", "event": "created", "data": { "id": 1, "text": "Buy milk", "done": false }, "seq": 42 }
```

When you use `on('todos', 'created')`, you get the payload wrapped in `{ data }`:

```json
{ "data": { "id": 1, "text": "Buy milk", "done": false } }
```

## "Some requests are answered with 503"

The adapter itself never answers a page, a data request or a file with 503. It does so in three places:

| Where | When | In the log |
| --- | --- | --- |
| A WebSocket connection, or a plain request to the WebSocket path | A limit in [`upgradeAdmission`](./adapter-options.md#websocket-options) is reached, the [protection posture](./adapter-options.md#websocket-options) is `siege`, or the shutdown hook runs | [`ADAPTER-ERR-UPGRADE-CAPACITY`](./errors.md#adapter-err-upgrade-capacity) with the reason |
| `readinessCheckPath` | The server starts or [shuts down](./environment.md#graceful-shutdown) | `Ready for traffic` and `shutting down gracefully` |
| A page or an endpoint | Your app answers so, with `error(503)` or a `Response` of its own | What your app writes |

Somebody who opens the WebSocket path in a browser while it is full gets the [waiting room](./adapter-options.md#websocket-options) with status 200 and leaves no line in the log. With `waitingRoom: false` it is a page with status 503, and the line is there.

A page with 503 and no such line comes from something between the browser and the server. Look at the `uWebSockets` response header: an answer without it was not written by the server. A proxy that reuses connections answers 503 or 502 when the server has just closed one that was idle for 10 seconds, or when no server listens for a moment during a restart. A reload then helps. Let your own proxy give up idle connections first, as [these configurations](./proxies.md) do. Visitors can have such a proxy as well, in a company network for example.

## "WebSocket works locally but not behind nginx/Caddy"

Your reverse proxy needs to forward WebSocket upgrade requests. The uWS server expects HTTP/1.1. Its parser rejects HTTP/1.0 before routing (`400 Bad Request` on uWebSockets.js v20.70.0 and newer, `505 HTTP Version Not Supported` on v20.69.0).

Copy the block for [nginx, Caddy, Apache, HAProxy or Traefik](./proxies.md) and
start the app with the command at the top of that page.

If the connection opens and then drops after about a minute, the proxy's idle
timeout is shorter than the server's ping interval. The blocks set it.

## "I want to use a different WebSocket path"

Set it in both the adapter config and the client. The adapter call is the one
you passed to `sveltekit(...)` in `vite.config.ts` (or, on SvelteKit 2.61 and
earlier, the one under `kit.adapter` in `svelte.config.js`):

```js
adapter({
  websocket: {
    path: "/my-ws",
  },
});
```

**Client**

```js run
import { connect } from "svelte-adapter-uws/client";
connect({ path: "/my-ws" });
```

Or if you're using `on()` directly (which auto-connects), call `connect()` first:

```svelte
<script>
  import { connect, on } from 'svelte-adapter-uws/client';

  // Set the path before any on() calls
  connect({ path: '/my-ws' });

  const todos = on('todos');
</script>
```
