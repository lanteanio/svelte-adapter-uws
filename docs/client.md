# Client store API

[Package overview](../README.md) | [Public entry points](./entry-points.md)

Import from `svelte-adapter-uws/client`. Everything auto-connects - you don't need to call `connect()` first.

A library that must detect a client capability reads the frozen `features` record through a namespace import, so an older client reads as undefined instead of failing to link: `import * as adapterClient from 'svelte-adapter-uws/client'` and then `adapterClient.features?.sourceGap === true`. Flags are only added, with the behaviour they name, and never removed or set false within a major version.

## `on(topic)` - subscribe to a topic

The main function most users need. Returns a Svelte readable store that updates whenever a message is published to the topic.

> **Important:** The store starts as `null` (no message received yet). Always use `{#if $store}` before accessing properties, or you'll get "Cannot read properties of null".

```svelte
<script>
  import { on } from 'svelte-adapter-uws/client';

  // Full event envelope: { topic, event, data }
  const todos = on('todos');
</script>

<!-- ALWAYS guard with {#if} - $todos is null until the first message arrives -->
{#if $todos}
  <p>{$todos.event}: {JSON.stringify($todos.data)}</p>
{/if}

<!-- WRONG - will crash with "Cannot read properties of null" -->
<!-- <p>{$todos.event}</p> -->
```

## `on(topic, event)` - subscribe to a specific event

Filters to a single event name and wraps the payload in `{ data }` (plus `sourceGap: true` on a complete [external-source gap notice](./source-gaps.md), as on the event `on(topic)` delivers):

```svelte
<script>
  import { on } from 'svelte-adapter-uws/client';

  // Only 'created' events, wrapped in { data }
  const newTodo = on('todos', 'created');
</script>

{#if $newTodo}
  <p>New todo: {$newTodo.data.text}</p>
{/if}
```

## `.scan(initial, reducer)` - accumulate state

Like `Array.reduce` but reactive. Each new event feeds through the reducer:

```svelte
<script>
  import { on } from 'svelte-adapter-uws/client';

  const todos = on('todos').scan([], (list, { event, data }) => {
    if (event === 'created') return [...list, data];
    if (event === 'updated') return list.map(t => t.id === data.id ? data : t);
    if (event === 'deleted') return list.filter(t => t.id !== data.id);
    return list;
  });
</script>

{#each $todos as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```

A [source-gap notice](./source-gaps.md) never reaches the reducer of a whole topic, and `latest()` and `once(topic)` pass it over as well. Read it from `on(topic)` or `on(topic, '__realtime.gap')`.

### With TypeScript

Name the type of the data. Without it `data` is `unknown`, and an empty starting list has no element type.

<!-- doc-code: no-run reason="external-service: reads events from a live adapter server" -->
```ts
import { latest, on, once } from 'svelte-adapter-uws/client';

type Todo = { id: string; text: string };

const newTodo = on<Todo>('todos', 'created');
const todos = on<Todo>('todos').scan<Todo[]>([], (list, { event, data }) => {
  if (event === 'created') return [...list, data];
  if (event === 'updated') return list.map((t) => (t.id === data.id ? data : t));
  if (event === 'deleted') return list.filter((t) => t.id !== data.id);
  return list;
});
const recent = latest<Todo>('todos', 100);
const next = once<Todo>('todos', 'created');
```

`crud()` and `lookup()` read the type from typed starting data, or take it the same way: `crud<Todo>('todos')`. The type is your own statement about what the server publishes. Nothing checks the data against it in the browser.

### The topic's last event

While anything on the page reads a whole topic, the client keeps the topic's last event and hands it to every new reader. A `.scan()` store applies it like a new event, but never the same event twice. The stores below that start from data of their own treat that data as newer:

- `crud()`, `lookup()` and `latest()` skip an event that arrived before their first read when you pass them starting data. Without any, they begin with that event.
- `count()` skips an `increment` or `decrement` that arrived before its first read, and takes a `set`.

This includes an event that arrives while `load()` is still running. A page that must not miss one uses [replay](./plugins.md#replay-ssr-gap).

## `onDerived(topicFn, store)` - reactive topic subscription

Subscribes to a topic derived from a reactive value. When the source store changes, the old topic is released and the new one is subscribed automatically.

```svelte
<script>
  import { page } from '$app/stores';
  import { onDerived } from 'svelte-adapter-uws/client';
  import { derived } from 'svelte/store';

  // Subscribe to a different topic based on the current route
  const roomId = derived(page, ($page) => $page.params.id);
  const messages = onDerived((id) => `room:${id}`, roomId);
</script>

{#if $messages}
  <p>{$messages.event}: {JSON.stringify($messages.data)}</p>
{/if}
```

Without `onDerived`, you'd need to manually watch the source store and call `connect().subscribe()` / `connect().unsubscribe()` yourself when it changes. `onDerived` handles the full lifecycle: subscribes when the first Svelte subscriber arrives, switches topics when the source changes, and unsubscribes from the server when the last Svelte subscriber leaves.

## `crud(topic, initial?, options?)` - live CRUD list

When load data changes, `$derived` seeds a new store. The `lookup` example
below uses the same pattern.

Subscribes to a topic and handles `created`, `updated`, and `deleted` events automatically. A `created` row whose key is already in the list replaces that row:

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  let { data } = $props(); // from +page.server.js load()

  // $todos auto-updates when server publishes created/updated/deleted
  const todos = $derived(crud('todos', data.todos));
</script>

{#each $todos as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```

Options:

- `key` - property to match items by (default: `'id'`; when `maxAge` is set, items whose key is missing or not a string or number, including `initial` items, are skipped)
- `prepend` - add new items to the beginning instead of end (default: `false`)
- `maxAge` - auto-remove entries that haven't been created/updated within this many milliseconds (see [maxAge](#maxage---client-side-entry-expiry) below)

An `updated` event without a key cannot fill an empty slot in the starting list, including `null` and `undefined` entries.

Without `maxAge`, `crud()` compares keys with their type: `"1"` does not match a row whose id is `1`. With `maxAge`, and in `lookup()`, keys are compared as strings. Ids from forms and URLs are always strings.

```js
// Notifications, newest first
const notifications = crud("notifications", [], { prepend: true });

// Items keyed by 'slug' instead of 'id'
const posts = crud("posts", data.posts, { key: "slug" });
```

Pair with `platform.topic()` on the server:

```js
// Server: +page.server.js
export const actions = {
  create: async ({ request, platform }) => {
    const todo = await db.create(await request.formData());
    platform.topic("todos").created(todo); // client sees 'created'
  },
  update: async ({ request, platform }) => {
    const todo = await db.update(await request.formData());
    platform.topic("todos").updated(todo); // client sees 'updated'
  },
  delete: async ({ request, platform }) => {
    const id = (await request.formData()).get("id"); // a string
    await db.delete(id);
    // Send the id in the type the rows use: Number(id) for numeric ids
    platform.topic("todos").deleted({ id }); // client sees 'deleted'
  },
};
```

## `lookup(topic, initial?, options?)` - live keyed object

Like `crud()` but returns a `Record<string, T>` instead of an array. Better for dashboards and fast lookups:

```svelte
<script>
  import { lookup } from 'svelte-adapter-uws/client';

  let { data } = $props();
  const users = $derived(lookup('users', data.users));
</script>

{#if $users[selectedId]}
  <UserCard user={$users[selectedId]} />
{/if}
```

Options:

- `key` - property to match items by (default: `'id'`; items whose key is missing or not a string or number, including `initial` items, are skipped)
- `maxAge` - auto-remove entries that haven't been created/updated within this many milliseconds (see [maxAge](#maxage---client-side-entry-expiry) below)

## `maxAge` - client-side entry expiry

Both `crud()` and `lookup()` accept a `maxAge` option (in milliseconds). When set, entries that haven't received a `created` or `updated` event within that window are automatically removed from the store. Explicit `deleted` events still remove entries immediately.

This is useful for state backed by an external store with TTL (e.g. Redis). If the server fails to broadcast a removal event (mass disconnects, crashes, Redis TTL expiry without keyspace notifications), clients clean up on their own:

```js
// Presence entries expire after 90s without a refresh
const users = lookup("__presence:board", data.users, {
  key: "key",
  maxAge: 90_000,
});

// Sensor readings expire after 30s without an update
const sensors = lookup("sensors", [], { key: "id", maxAge: 30_000 });

// Same option works on crud()
const items = crud("items", data.items, { maxAge: 60_000 });
```

The sweep runs at `maxAge / 2` intervals (minimum 1 second). The timer is cleaned up automatically when the last subscriber unsubscribes.

## `latest(topic, max?, initial?)` - ring buffer

Keeps the last N events. Perfect for chat, activity feeds, notifications:

```svelte
<script>
  import { latest } from 'svelte-adapter-uws/client';

  // Keep the last 100 chat messages
  const messages = latest('chat', 100);
</script>

{#each $messages as msg}
  <p><b>{msg.event}:</b> {msg.data.text}</p>
{/each}
```

## `count(topic, initial?)` - live counter

Handles `set`, `increment`, and `decrement` events:

```svelte
<script>
  import { count } from 'svelte-adapter-uws/client';

  const online = count('online-users');
</script>

<p>{$online} users online</p>
```

Server (from any hook or handler that has `platform`):

<!-- doc-code: ambient names="platform" -->
```js
// In hooks.ws.js - track connected users:
export function open(ws, { platform }) {
  platform.topic("online-users").increment();
}
export function close(ws, { platform }) {
  platform.topic("online-users").decrement();
}

// Or from a SvelteKit handler:
platform.topic("online-users").set(42);
```

> **Heads up:** The increment/decrement pattern above has a subtle race condition - a newly connected client won't see the current count because its `subscribe` message hasn't been processed yet when `open` fires. See [Seeding initial state](./seeding.md#seeding-initial-state) for the fix.

## `once(topic, event?, options?)` - wait for one event

Returns a promise that resolves with the first matching event and then unsubscribes. A pending `once()` follows an explicit `connect()` after `close()` until it resolves or times out:

<!-- doc-code: no-run reason="external-service: awaits events from a live adapter server" -->
```js
import { once } from "svelte-adapter-uws/client";

// Wait for any event on the 'jobs' topic
const anyEvent = await once("jobs");

// Wait for a specific event
const completed = await once("jobs", "completed");

// With a timeout (rejects if no event within 5 seconds)
const completedInTime = await once("jobs", "completed", { timeout: 5000 });

// Timeout without event filter
const anyEventInTime = await once("jobs", { timeout: 5000 });
```

## `status` - connection status

Readable store with the current connection state. Five states drive distinct UI affordances:

- `'connecting'` - establishing a connection (initial attempt or retry)
- `'open'` - connected, live data is flowing
- `'suspended'` - WS is technically open but the tab is in the background; server may close idle backgrounded sockets, so live data is best-effort
- `'disconnected'` - lost connection, will retry automatically
- `'failed'` - terminal: auth denied, max retries exhausted, or `close()` called

```svelte
<script>
  import { status } from 'svelte-adapter-uws/client';
</script>

{#if $status === 'open'}
  <span class="badge green">Live</span>
{:else if $status === 'suspended'}
  <span class="badge muted">Paused (tab in background)</span>
{:else if $status === 'connecting'}
  <span class="badge yellow">Connecting...</span>
{:else if $status === 'disconnected'}
  <span class="badge orange">Reconnecting...</span>
{:else}
  <span class="badge red">Connection failed</span>
{/if}
```

The `'suspended'` overlay flips back to `'open'` automatically when the tab returns to the foreground (assuming the WebSocket survived the hide period; if it did not, the state machine drives `'connecting'` -> `'open'` via the normal reconnect path).

## `failure` - cause of the most recent disconnect

Sibling Readable to `status`. Use the stable `class`, `kind`, `code`, and
`status` fields to select an application-owned message key. Do not render
`diagnosticReason` directly: it can contain HTTP status text, browser
WebSocket close text, or a library fallback, and is neither stable nor
localized. The store stays at `null` while connected, is set when the
connection drops, and is cleared on the next successful `'open'`.

The value is a discriminated union by `kind`:

```ts
type Failure =
  | {
      kind: "ws-close";
      class: "TERMINAL" | "EXHAUSTED" | "THROTTLE" | "RETRY" | "DRAIN";
      code: number;
      diagnosticReason: string;
      reason: string;
    }
  | {
      kind: "auth-preflight";
      class: "AUTH" | "THROTTLE";
      status: number;
      diagnosticReason: string;
      reason: string;
    };
```

`reason` is a deprecated compatibility alias and is always byte-identical to
`diagnosticReason`; new code should use the explicit name only for telemetry,
support details, or debugging. Six `class` values let consumers select
localized UI without parsing either diagnostic string:

- `'TERMINAL'` - server permanently rejected the client (close codes 1008 / 4401 / 4403). The retry loop is stopped; the user must re-authenticate or refresh.

  A server revokes a connection with `ws.end(4403, token)`, the reason being exactly one token (`session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy`) and no free text; the client then also sets the `revoked` store to `{ code: 4403, reason }`, an unknown token included as sent.
- `'EXHAUSTED'` - consecutive retries reached `maxReconnectAttempts`. A successful connection resets the count. Waking a page or going online preserves the retry budget. With `maxReconnectAttempts: 0` the client never opens a second socket, not even for a page restored from the back/forward cache; it reports `EXHAUSTED` instead. Offer a manual retry when it runs out. Throttling increases the delay without spending extra attempts. Each auth preflight and WebSocket opening has a 15-second timeout; there is no overall reconnection deadline, and the default infinite retry budget can keep retrying.
- `'THROTTLE'` - server signalled rate-limiting (close code 4429). Reconnect is still scheduled, jumped ahead in the backoff curve.
- `'RETRY'` - normal transient drop (1006 abnormal closure, network blip, server restart). Reconnect is in progress; usually paired with the `'disconnected'` status.
- `'AUTH'` - the auth preflight (`{ auth: true }`) failed before the WebSocket was opened. The HTTP status is in `status`. A `429` reports `'THROTTLE'` and backs off. Network failures, `407`, `408`, `425` and 5xx responses retry. The next retry waits at least as long as `Retry-After` says, up to 5 minutes, plus a random part of up to a quarter of it. A page that wakes up or comes back online does not wait: it asks once, at once. Other 4xx responses stop retries.
- `'DRAIN'` - the server asked this client to reconnect during a drain or restart. Reconnect uses the server's dispersed schedule.

`failure === null` while `status === 'failed'` is the deliberately-ended state - the user called `close()`, not a transport-level failure.

```svelte
<script>
  import { status, failure } from 'svelte-adapter-uws/client';
</script>

{#if $failure?.class === 'TERMINAL'}
  <p class="error">Session expired. <a href="/login">Sign in again</a></p>
{:else if $failure?.class === 'EXHAUSTED'}
  <p class="error">Connection lost. <button onclick={() => location.reload()}>Reload</button></p>
{:else if $failure?.class === 'THROTTLE'}
  <p class="warn">Server is busy. Retrying shortly...</p>
{:else if $failure?.class === 'AUTH' && $status === 'failed'}
  <p class="error">Could not authenticate (HTTP {$failure.status}). <a href="/login">Sign in</a></p>
{:else if $status === 'disconnected'}
  <span>Reconnecting...</span>
{/if}
```

For cookie sessions, pair the [authenticate hook](./authentication.md) with
`connect({ auth: true })` before using any stores. If the hook rejects an expired
session with HTTP 401, the preflight sets `status` to `'failed'` and exposes
`failure.status === 401`. The app can offer sign-in and call `close()` followed
by `connect({ auth: true })` after the session is restored. A refused WebSocket
upgrade alone can look like a network interruption. Browsers [report both
as 1006](https://websockets.spec.whatwg.org/#feedback-from-the-protocol), so
the client retries that code.

## `ready()` - wait for connection

Returns a promise that resolves when the WebSocket connection is open:

```js run
import { ready } from "svelte-adapter-uws/client";

await ready();
// connection is now open, safe to send messages
```

In SSR (no browser WebSocket and no explicit `url`), `ready()` resolves immediately and is a no-op. In native app environments where `window` doesn't exist but you passed a `url` to `connect()`, `ready()` correctly waits for the connection to open.

`ready()` rejects if the connection is permanently closed before it opens. This happens when the server sends a terminal close code (1008/4401/4403), retries are exhausted, or `close()` is called explicitly. If you call `ready()` in a context where permanent closure is possible, add a `.catch()` handler or use `try/await/catch`.

## `connect(options?)` - power-user API

Use `connect()` for a custom connection, `close()` or `send()`.
Otherwise `on()` and `status` connect automatically.

| After | What happens next |
| --- | --- |
| `close()` | The status becomes `failed` with `failure === null`. Accessors wait for an explicit `connect()` to create a replacement. |
| Server refusal or revocation (1008, 4401, 4403), rejected auth preflight or exhausted retries | `connect()` returns the same failed connection to prevent a reconnect loop. After signing in again, call `close()` and then `connect()` with the same options. The new connection starts with `revoked` set to `null`. |
| `close({ leave: true })` | Code 4410 sets `ctx.leave` in the close hook. Presence drops the member without waiting for `grace`. During backoff there is no socket to carry the code, so closing only stops the reconnect. |

Global topic and diagnostic stores, derived helpers, ingress handles,
module-level `onRequest()` and pending `once()` calls follow the replacement.
Stores from the old connection stay bound to it. A request uses the handler
installed when it arrives. Its result or error goes only to that socket, even
if the replacement reuses the same request reference.

After `welcome`, read `maxPayloadLength` and `serverCaps` for the server's
inbound limit and capabilities. Both are `null` before `welcome` and after
a disconnect. That is the limit for what the page sends.

The other way, the client reads messages up to 1 MiB (1,048,576 bytes), and no
option changes that. It drops a larger one, names its size and topic in the
console and reports `{ topic, event, bytes, limit }` in the `oversized` store.
The stores of that topic keep the value they have. Load long lists in pages
instead of sending them in one message.

### Send a message

- `send(data)` reports whether the open socket accepted the message.
  Serialization and transport errors propagate.
- `sendSerialized(text)` sends a primitive string containing complete JSON
  without parsing or re-encoding it. It returns `true` on acceptance, or
  `false` if there is no open socket, including during SSR. It never queues
  messages. Other types throw `TypeError` and `WebSocket.send` errors propagate.

Neither result confirms server receipt or processing.

`sendQueued(data)` keeps up to 1,000 pending messages in memory and drops the
oldest on overflow. A disconnect during a flush leaves the refused message
ahead of later sends. Frames the socket already accepted are never replayed
from this queue. A stream record that exceeds the size limit is discarded
so the next connection can send the rest.

### Simulate an interruption

`simulateOffline()` pauses socket and auth attempts, retries and browser
reconnect triggers. It preserves subscriptions, listeners, queued messages
and the retry budget. `resumeOnline()` uses the configured URL and a fresh
auth preflight, then restores subscriptions and queued sends.

Both calls are idempotent and inert during SSR without a URL. A permanent
close, server refusal or exhausted retries still end the connection.

### Set connection options

**If you pass custom options** (like a non-default `path`), call `connect()` before any `on()`, `status`, `ready()`, or `once()` calls. Those functions auto-connect with defaults, and the connection is locked once created. A console warning will fire if your options are ignored due to ordering:

```js run
import { connect } from "svelte-adapter-uws/client";

const ws = connect({
  url: "wss://my-app.com/ws", // full URL for cross-origin / native app usage (overrides path)
  path: "/ws", // default: '/ws'
  reconnectInterval: 3000, // default: 3000 ms
  maxReconnectInterval: 300000, // default: 300000 ms
  maxReconnectAttempts: Infinity, // default: Infinity
  wakeJitterMs: 250, // optional, default: 0 (immediate)
  debug: true, // default: false - turn this on to see everything!
});

// With debug: true, you'll see every WebSocket event in the browser console:
//   [ws] connected
//   [ws] subscribe -> todos
//   [ws] <- todos created { id: 1, text: "Buy milk" }
//   [ws] send -> { type: "ping" }
//   [ws] disconnected
//   [ws] queued -> { type: "important" }
//   [ws] resubscribe-batch -> ['todos', 'chat']
//   [ws] flush -> { type: "important" }

// Manual topic management
ws.subscribe("chat");
ws.unsubscribe("chat");

// Send returns true for local admission, false when disconnected
ws.send({ type: "ping" });

// Send with queue (messages queue up while disconnected, flush on reconnect)
ws.sendQueued({ type: "important", data: "..." });

// Permanent disconnect (won't auto-reconnect)
ws.close();
```

Firefox delays repeated WebSocket handshakes after connection failures.
After a failed handshake to the page's own origin, the client in Firefox
checks reachability with a credential-free `HEAD /healthz` on the next
scheduled retry. This includes a root URL with or without the trailing
slash, such as `wss://example.com` and `wss://example.com/`. Any HTTP
response, even a 404, is enough to open the socket. A refused request
follows the usual retry schedule and counts
against `maxReconnectAttempts`. The first stalled request gives way to the
socket after one second. A connection refusal on Windows can take longer
than that. If probes keep timing out, the client counts that second toward
the next retry delay and avoids queuing a handshake on every timeout.
If Firefox reports that the page's Content Security Policy blocks the
check, subsequent retries use the socket directly. The client also skips
the check when `fetch` or `AbortController` is unavailable. For other HTTP
failures, it tries the socket directly on the first retry at least 30 seconds
after a failed handshake or on its last allowed retry, whichever comes first.

The client checks the browser once when creating the connection. The first
connection, other origins, other browsers, custom URL resolvers, auth
preflight and alternate transports keep their usual connection path.

Calling `connect({ debug: true })` includes console reports for overload,
revocation, binary ingress, permanent closure and dropped sends. A page
that imports only the status store omits those reports and the unused
clock helpers. The connection still reports status changes to the store.

## `sessionGeneration()` - tell sessions apart

Returns how often the shared connection was closed with `close()`, starting at 0. Reading it opens no connection, so a library can stamp data it hydrates and later see whether the user signed out in between:

```js run
import { sessionGeneration } from "svelte-adapter-uws/client";

const hydratedIn = sessionGeneration();
// later, before the first subscription
if (sessionGeneration() !== hydratedIn) {
  // close() was called since: this data belongs to the session before
}
```

Reconnects, connections the server ends, a repeated `close()` and the `connect()` after it leave the number unchanged. `svelte-adapter-uws/client/core` exports the same function.

## What a page loads

A bundler keeps only the parts of the client that the application names. Sizes are minified and Brotli-compressed, without Svelte itself, for an application that imports nothing else of the client:

| Import | Size |
|---|---:|
| `status` | 6.5 KB |
| `connectCore` | 9.2 KB |
| `on` | 12.0 KB |
| `connect` | 14.5 KB |
| everything | 17.6 KB |

`connect()` returns a connection that can do everything, so it brings sending, server requests and the authentication and URL options with it. A page that only reads topics needs `on()` and the stores built on it, which open the connection by themselves.

The pages of one application share the code of the connection. When one page uses `connect()`, a page that only shows `status` loads about 4 KB more than in the table, but no topic code.

## The connection opens while the page loads

A page that uses the connection as soon as it starts does not wait for its modules to open it. In a production build with the `uws()` Vite plugin, a short inline script at the top of `%sveltekit.head%` opens the WebSocket while the browser reads the HTML. The client takes that socket over, with everything that has happened on it. This needs no code.

The server decides while it renders the page. `on()`, `connect()`, `status` or a store built on them, used while a component is created, opens the connection in the browser, so the HTML does it already. These pages open nothing early, and connect as soon as their code asks for it:

- a page that only imports the client, or uses it in `onMount()`, an effect or an event handler. Call `connect()` in the component script when every visitor of the page needs the connection.
- a page with `ssr = false` or `csr = false`
- a page that calls `connect()` with `url`, `resolveUrl`, `auth` or a `path` other than `websocket.path`
- every page when the WebSocket handler exports `authenticate`, because such clients ask it before they connect, or when `upgradeAdmission.firstMessageTimeoutMs` is set, because the socket says nothing until the client has loaded

For your server it is the same connection: one upgrade with the same cookies, origin check and limits. The `upgrade` and `open` hooks run earlier, before the page is interactive, and see the cookies that the browser had when the HTML arrived. A cookie that the page's own code sets comes too late for them. A refused socket counts as the client's first attempt, with the usual wait before the next one. If the client never starts, the socket closes after ten seconds or when the page is left.

A message whose topic nobody listens to yet, such as one from the `open` hook, waits for as long as the handshake took. Without the early socket it would not have come sooner. If the server closes the socket before the client is there, the client delivers what it said and opens its own at once, and only a close of that one can be final. What your `open` hook sends then comes twice, as after any reconnect. After 1013, 4429 or a drain notice it waits as usual.

Connection options that only the browser knows, such as a `url` in `src/hooks.client.js`, still win: the client closes the early socket, opens its own, and remembers that in `sessionStorage`. That is one needless upgrade for each tab, so switch the early one off:

```js
adapter({ websocket: { earlyConnection: false } })
```

With SvelteKit's [`csp` option](https://svelte.dev/docs/kit/@sveltejs-kit-vite#csp) the hash of the script is added to `script-src` by itself, also for prerendered pages. A policy that comes from elsewhere, such as a proxy or a header you set, has to allow the script like SvelteKit's own inline script. Where it does not, the browser reports a violation and the client connects as it would without the script.

## RPC-only clients

`connectCore(options)` opens the same shared socket as `connect()`. Use
`send()`, `sendQueued()`, `sendSerialized()` and `onRequest()` without
loading topic stores. The connection exposes status, failure, overload
and revocation stores and a `close()` method.

Import `connectCore` from `svelte-adapter-uws/client/core` to defer topic
code until a view needs it. A later dynamic import of
`svelte-adapter-uws/client` can subscribe on the existing connection.
For a bundle that only uses RPC, either entry works.
See [connection options](./connection-url-provider.md).

A library that answers calls over the shared connection needs neither topics nor options:

```js
import { getCoreConnection, onReservedEvent } from "svelte-adapter-uws/client/core";

const stop = onReservedEvent("__rpc", ({ event, data }) => settle(event, data));
getCoreConnection().send({ type: "rpc", id: "1", method: "ping" });
```

- `getCoreConnection()` returns the shared connection and opens it with default options when there is none. After `close()` it stays closed until `connect()` or `connectCore()`.
- `onReservedEvent(topic, handler)` receives the JSON events of a topic that starts with `__`, single or batched. The server sends these without a subscription. It opens no connection, so register it before or after. The listener stays through reconnects and a later `connect()`, until you call the function it returns. Listeners run in the order they were added, before topic stores see the event. Binary frames and server requests do not reach it.

A framework that knows what its page uses can take the connection in parts, and a bundle keeps only the parts it names:

```js
import { getSendConnection, withManagedTopics } from "svelte-adapter-uws/client/core";

const connection = withManagedTopics(getSendConnection());
const stop = connection.onManaged("todos").subscribe((event) => event && apply(event));
connection.sendQueued({ type: "join", topic: "todos" }); // platform.subscribe(ws, "todos") in the message hook
```

- `getSendConnection()` is `getCoreConnection()` without `onRequest()`, `overloads`, `oversized` and what the server says about itself. Both return the same object, so a page that needs those calls `getCoreConnection()` too.
- `withManagedTopics(connection)` adds `onManaged(topic)`, `events` and `denials` for topics that the server subscribes with `platform.subscribe()`. They send no subscribe frame, so after a reconnect the server has to subscribe them again. The last reader of a topic sends the unsubscribe frame. The events come as JSON: a bundle without `on()` and without a wire codec cannot read binary topic frames and does not ask for them. For a topic that the page subscribes, use `on()`, which adds the rest to the same connection.

## Browser content security policy

Under [CSP Level 3](https://www.w3.org/TR/CSP3/#match-url-to-source-expression),
`connect-src 'self'` covers a matching host and port for `wss:` and, on HTTP
pages, `ws:`. For another origin or a [browser that needs an explicit
scheme](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src),
list the socket origin such as `wss://realtime.example.com` in `connect-src`.
Allow the preflight's HTTP(S) origin there too. For the cursor render worker,
allow its script URL in [`worker-src`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/worker-src).
Use `'self'` for a same-origin script or `blob:` if the build emits a blob URL.
A script on another origin cannot start a worker, whatever the policy says;
cursors are then drawn on the main thread.

## Automatic connection behaviors

The client handles several edge cases automatically, with no configuration required:

**Exponential backoff with proportional jitter**: each reconnect attempt waits longer than the previous one. The jitter is +-25% of the base delay (not a fixed +-500ms), so at high attempt counts thousands of clients are spread over a wide window rather than clustering.

**Page lifecycle**. On `pagehide` or `freeze` the client closes its WebSocket
with code 1000 and pauses retries. It also closes an active WebTransport
session and pauses the cursor worker's dedicated socket. The first
`pageshow`, `resume` or return to visibility restores the connection with
its resume offsets intact, subject to the retry limit.

Recovery on page restore, going online or becoming visible is immediate by
default. Set `wakeJitterMs` to spread reconnects over a random delay from zero
to the configured number of milliseconds, capped at 500. Overlapping wake
events share a single deadline. This leaves the initial connection and
ordinary retry backoff unchanged.

In Firefox, a plain link to a file download also drops the WebSocket with code 1001 right after `beforeunload`; the client reconnects after a short random delay (50 to 250 ms) when the page stays open, while any call already in flight rejects. Add the `download` attribute or `target="_blank"` to download links so Firefox keeps the connection open.

A background page's timers run late or not at all, so whenever the page becomes visible, is unfrozen (`resume`) or comes back online, the client re-arms them against their real deadlines: an overdue reconnect runs now, and an open socket quiet for more than a few seconds is probed at once.

**Suspend detection**: a device sleep freezes the monotonic clock while the wall clock keeps counting, so on wake the client compares the two deltas.

When the gap exceeds 60 seconds and the socket has not delivered a frame in the last few seconds, a still-open socket is not trusted - the server has usually idle-dropped it without the close frame ever arriving - and the client force-reconnects immediately with a session resume, instead of showing frozen data until the silence detector catches up.

A socket that provably survived the sleep (a fresh frame already arrived) is left alone. Checked when the tab becomes visible, when it hides, and on the 30-second detector tick, so a lid-close on a visible tab is caught whichever event fires first.

**Batch resubscription**: on reconnect, all topics are resubscribed in batched `subscribe-batch` messages. Each batch stays under the server's 8 KB control-message ceiling and 256-topic-per-batch cap. For typical apps (under 200 topics with short names) this is a single frame; larger sets are automatically chunked.

**Microtask-batched initial subscribes**: multiple `subscribe(topic)` calls landing in the same microtask coalesce into one `subscribe-batch` wire frame. A page that mounts many topic stores in a tight loop (a multi-stream dashboard, a `svelte-realtime` page initializing 5 stream RPCs) triggers the server's `subscribeBatch` hook ONCE instead of the per-topic `subscribe` hook N times.

Single-topic case stays as a plain `subscribe` frame for the minimal-change wire shape. Same chunking limits as the reconnect path. Topics are still added to the local subscription set synchronously, so a disconnect between the call and the microtask flush loses nothing - the reopen path picks them up.

**Test-code note**: code asserting on the exact wire shape of two same-microtask subscribes seeing two `subscribe` frames now sees one `subscribe-batch` frame; use `.find(m => m.type === 'subscribe-batch' && m.topics.includes(...))` instead.

### Detect a silent socket

Transport pings never reach page scripts. A broken route can leave a
socket reporting open indefinitely. The client advertises `liveness:1`.

1. Once the server confirms the capability, the client chooses a quiet
   period of 30 to 35 seconds per connection. After that much silence it
   sends `{"type":"liveness"}`. The server echoes it.
2. With no incoming frame within 15 seconds, the client drops the socket
   without waiting for a close handshake and reconnects with resume.
3. A late timer, such as in a throttled tab, triggers one more probe.
   If a later check still finds no incoming frame after 15 seconds of
   awake time since that probe, the socket is dropped. Time the device
   spent asleep does not count.
   A probe queued behind other sends gets more time as the queue drains,
   and at most three additional intervals without progress.

Without confirmation, the client checks every 30 seconds and drops a
socket after more than 150 seconds of silence (2.5 times the server's
default idle timeout). When the browser throttles the check, the socket
gets one more check, at least 15 seconds of awake time later.

<a id="origin-validation"></a>

## Cross-origin and native app usage

By default, the client derives the WebSocket URL from `window.location`. If your client runs on a different origin - a mobile app (Svelte Native, React Native), a standalone Node.js script, or any context where the backend lives elsewhere - pass a `url` to connect to it directly:

<!-- doc-code: no-run reason="external-service: opens a live WebSocket connection" -->
```js
import { connect, on } from "svelte-adapter-uws/client";

connect({ url: "wss://my-app.com/ws" });

const todos = on("todos");
```

When `url` is set, `path` is ignored and the `window` check is bypassed, so the client works in environments without a browser DOM. All other features (reconnect, backoff, batch resubscription, topic stores) work the same way. For deployments that admit sockets with single-use URL credentials, pass an async `resolveUrl` provider instead (mutually exclusive with `url`); see [per-attempt connection URL provider](./connection-url-provider.md).

**TypeScript migration.** Replace `interface AppOptions extends ConnectOptions { label: string }` with `type AppOptions = ConnectOptions & { label: string }`. Because `ConnectOptions` is a union, distribute `Omit` and `Pick` across each branch (`type WithoutAuth<T> = T extends unknown ? Omit<T, 'auth'> : never`); see [migrating TypeScript wrappers](./connection-url-provider.md#migrating-typescript-wrappers). When storing options, use `const options = { url, refreshOnUnauthorized: false } satisfies ConnectOptions` to keep the literal `false` type. You can also omit the flag because it defaults to `false`.

> **Note:** Your server's `allowedOrigins` config must include the origin your client connects from (or `'*'` during development). See the [cross-origin and native app usage](#cross-origin-and-native-app-usage) section.
