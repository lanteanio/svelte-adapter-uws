# Authentication

[Package overview](../README.md) | [Public entry points](./entry-points.md)

The browser sends the applicable cookies to WebSocket authentication, including sessions set by your SvelteKit app with `cookies.set()`. Both paths select the first value of a repeated name.

The adapter's cookie parser for WebSocket `upgrade` and `authenticate` trims only ASCII spaces (`0x20`) and horizontal tabs (`0x09`) from the cookie names and values in the header string it receives (RFC 6265 / RFC 9110 optional whitespace), regardless of which SvelteKit or `cookie` version the application resolves. Non-ASCII or other whitespace such as U+00A0 (non-breaking space) that reaches the parser stays part of the cookie name instead of aliasing onto an unpadded name (such as a `__Host-` session cookie). SvelteKit 2 resolves `cookie` `^0.6.0` by default, which trims with `String.prototype.trim()`, so a cookie name padded with U+00A0 is trimmed on SvelteKit 2 HTTP routes while the WebSocket parser keeps it under its untrimmed name. To apply the same strict space-and-tab trimming on SvelteKit 2 HTTP routes, override `cookie` to `^0.7.2` in your app's `package.json`, or upgrade to SvelteKit 3 (which uses `cookie` 2.x).

SvelteKit 3 routes using `cookie` 2.x preserve surrounding double quotes in a cookie value. WebSocket authentication removes those quotes.

A `__Host-` prefixed session cookie with `Secure`, `Path=/` and no `Domain` attribute keeps the browser's cookie scope on the issuing host. In the native runtime on Linux x64, Windows and macOS, uWebSockets.js cuts every byte from `0x80` up off both ends of a header value before the JavaScript cookie parser runs, white space or not. On Linux arm64 it cuts none of them. The preservation rule above applies to the header string that reaches the parser. Encode a value that a page writes with `document.cookie`, for example with `encodeURIComponent`; `cookies.set()` already does. A cookie with a character above U+00FF, such as a euro sign, reads as its text from `cookies.get()`; the `cookie` header of the `Request` holds that character percent-encoded, in a cookie name too.

Where those bytes are cut, a cookie named U+00A0 followed by `__Host-sid`, which a sibling subdomain can set, reads as `__Host-sid` when it comes first. The native runtime and `createTestServer` drop the first cookie of a `Cookie` line when it has a `__Host-` name that occurs again in the request, so the real cookie is used. If only the look-alike is sent, it is still read as `__Host-sid`: issue a new session ID at login. Do not store a `Partitioned` and an unpartitioned cookie under the same `__Host-` name: the browser sends both, and their order decides which one is read.

Use your account service in `src/lib/server/auth.js`. Here `authenticate`
checks credentials. `createSession` stores a session and returns its ID, and
`deleteSession` removes it. `getSession` returns a user with `id`, `name` and `role`,
or a falsy value for an invalid session. Use string IDs suitable for [topic names](./hooks.md#topic-validation).

This example uses HTTPS and a secure session cookie. The browser sends the
cookie on the upgrade. The hook checks it again and authorizes each topic.

## Step 1: Login sets a cookie (standard SvelteKit)

**src/routes/login/+page.server.js**

```js
import { authenticate, createSession } from "#lib/server/auth.js";

export const actions = {
  default: async ({ request, cookies }) => {
    const form = await request.formData();
    const email = form.get("email");
    const password = form.get("password");

    const user = await authenticate(email, password);
    if (!user) return { error: "Invalid credentials" };

    const sessionId = await createSession(user.id);

    // This cookie is automatically sent on WebSocket upgrade requests
    cookies.set("session", sessionId, {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: true,
      maxAge: 60 * 60 * 24 * 7, // 1 week
    });

    return { success: true };
  },
};
```

**src/routes/login/+page.svelte**

```svelte
<script>
  let { form } = $props();
</script>

<form method="POST">
  <label>Email <input type="email" name="email" required /></label>
  <label>Password <input type="password" name="password" required /></label>
  <button>Sign in</button>
</form>

{#if form?.error}
  <p>{form.error}</p>
{:else if form?.success}
  <a href="/dashboard">Open dashboard</a>
{/if}
```

## Step 2: WebSocket handler reads the same cookie

**src/hooks.ws.js**

```js
import { getSession } from "#lib/server/auth.js";

export async function upgrade({ cookies }) {
  // Same cookie that SvelteKit set during login
  const sessionId = cookies.session;
  if (!sessionId) return false; // -> 401, connection rejected

  const user = await getSession(sessionId);
  if (!user) return false; // -> 401, expired or invalid session

  // Attach user data to the socket - available via ws.getUserData()
  // To refresh the session cookie on connect, use the `authenticate` hook
  // (see "Refreshing session cookies on WebSocket connect" below).
  // `upgradeResponse()` with custom non-cookie headers is also supported:
  // return upgradeResponse({ userId: user.id }, { 'x-session-version': '2' });
  // It throws a TypeError for a header that cannot be written safely - a name
  // outside the RFC 7230 token set or one the handshake writes itself
  // (Connection, Upgrade, Sec-WebSocket-*, Date), a non-string value, or a string
  // outside Node's accepted header class (TAB, printable ASCII, 0x80-0xFF).
  // CR, LF and NUL split or truncate the 101; the other refused controls fail
  // at strict Node-based proxies. The throw takes the hook-error path: 500, no
  // 101. No headers at all is fine: `upgradeResponse(ud, refresh ? h : undefined)`.
  return { userId: user.id, name: user.name, role: user.role };
}

export function subscribe(ws, topic) {
  const { userId, role } = ws.getUserData();
  if (topic === 'admin') return role === 'admin';
  return topic === `user:${userId}`;
}

export function open(ws) {
  const { userId, role } = ws.getUserData();
  ws.subscribe(`user:${userId}`);
  if (role === "admin") ws.subscribe("admin");
}
```

## Step 3: Show the signed-in user's notifications

Read the same session in the dashboard's server load function. Only
the user ID goes to the page. The session cookie stays HTTP-only.

**src/routes/dashboard/+page.server.js**

```js
import { redirect } from '@sveltejs/kit';
import { getSession } from '#lib/server/auth.js';

export async function load({ cookies }) {
  const sessionId = cookies.get('session');
  const user = sessionId && await getSession(sessionId);
  if (!user) redirect(303, '/login');
  return { userId: user.id };
}
```

**src/routes/dashboard/+page.svelte**

```svelte
<script>
  import { on, status } from 'svelte-adapter-uws/client';

  let { data } = $props();
  const notification = $derived(on(`user:${data.userId}`, 'notification'));
</script>

<p>Connection: {$status}</p>
{#if $notification}
  <p>{$notification.data.message}</p>
{/if}
```

## Step 4: Notify a user

This example allows administrators to publish. Check the sender in the
endpoint even when the WebSocket already has an authenticated session.

**src/routes/api/notify/+server.js**

```js
import { error, json } from '@sveltejs/kit';
import { getSession } from '#lib/server/auth.js';

export async function POST({ cookies, request, platform }) {
  const sessionId = cookies.get('session');
  const sender = sessionId && await getSession(sessionId);
  if (sender?.role !== 'admin') error(403);

  const { userId, message } = await request.json();
  if (typeof userId !== 'string' || typeof message !== 'string') error(400);

  // The subscribe hook limits this topic to the recipient's connections.
  platform.publish(`user:${userId}`, 'notification', { message });
  return json({ sent: true });
}
```

## Step 5: Sign out and switch accounts

The user is fixed when the socket opens. Deleting the session or its cookie
neither closes nor changes an open socket, and `crud()`, `latest()` and
`count()` keep their contents over a reconnect. Load a new page after a
sign-out and after a sign-in. A form without `use:enhance` does that.

**src/routes/dashboard/+page.server.js** (add)

```js
import { deleteSession } from '#lib/server/auth.js';

export const actions = {
  logout: async ({ cookies }) => {
    const sessionId = cookies.get('session');
    if (sessionId) await deleteSession(sessionId);
    cookies.delete('session', { path: '/' });
    redirect(303, '/login');
  }
};
```

**src/routes/dashboard/+page.svelte** (add)

```svelte
<form method="POST" action="?/logout">
  <button>Sign out</button>
</form>
```

With `use:enhance` SvelteKit follows the redirect without loading a page.
Close the connection and load the page yourself.

```svelte
<script>
  import { enhance } from '$app/forms';
  import { connect } from 'svelte-adapter-uws/client';
</script>

<form method="POST" action="?/logout" use:enhance={() => ({ result, update }) => {
  if (result.type !== 'redirect') return update();
  connect().close({ leave: true });
  location.replace(result.location);
}}>
  <button>Sign out</button>
</form>
```

If a script signs the user out, for example through a login library, call the
same two lines after it: `connect().close({ leave: true })` and
`location.replace('/login')`.

An enhanced sign-in form calls `location.replace('/dashboard')` once the action
has succeeded. With `leave: true` the presence plugin removes the user at once.
That needs an open connection, during a reconnect the grace period applies. See
[what follows `close()` and `connect()`](./client.md#connectoptions---power-user-api).

Other tabs keep their sockets. To close them, delete the session and then call
`registry.revoke()` of the [revocation plugin](./plugins.md#identity-revocation).
They close with 4403 `session_revoked` and do not reconnect. A new sign-in
connects at once. The call closes every socket of the registry key, so a key
per account also ends the account's other devices. With `CLUSTER_WORKERS` above
1 it reaches only the sockets of the calling worker.

## Why this works

A WebSocket upgrade starts as an HTTP request. The browser includes
applicable cookies even when JavaScript cannot read them. Keep the server's
origin check in place. The `subscribe` hook permits only the signed-in
user's own topic and, for administrators, `admin`.

| What                  | Where                         | Same cookies? |
| --------------------- | ----------------------------- | ------------- |
| Page load             | `+page.server.js` `load()`    | Yes           |
| Form action           | `+page.server.js` `actions`   | Yes           |
| API route             | `+server.js`                  | Yes           |
| Server hook           | `hooks.server.js` `handle()`  | Yes           |
| **WebSocket upgrade** | **`hooks.ws.js` `upgrade()`** | **Yes**       |

## Custom 101 response headers (`svelte-adapter-uws/upgrade-response`)

Use this server-only helper when the WebSocket handshake needs a safe custom
header. Return the result directly from `upgrade`. On a plain object,
`__upgradeResponse` is ordinary user data. The helper validates header names and
values before the 101 response and reserves `Date` for the server.
Prefer the normal `authenticate` HTTP response for `Set-Cookie` behind strict
proxies such as Cloudflare.

```js run
import { upgradeResponse } from "svelte-adapter-uws/upgrade-response";

export function upgrade() {
  return upgradeResponse({ userId: "u-1" }, { "x-session-version": "2" });
}

// Behind an upgrade hook, clients get only the topics that something allows.
export function subscribe(ws, topic) {
  return topic === `user:${ws.getUserData().userId}`;
}
```

## Refreshing session cookies on WebSocket connect

For short-lived sessions you often want to rotate the session cookie every time a client connects.

Attaching `Set-Cookie` to the 101 Switching Protocols response via `upgradeResponse()` is permitted by [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455.html#section-4.2.2), but delivery depends on the client and every intermediary preserving the handshake response headers; verify header delivery through your deployed path if you choose this approach. The adapter emits a build-time warning when it detects this pattern.

The optional `authenticate` hook runs as a normal HTTP POST **before** the WebSocket upgrade. `Set-Cookie` rides on a standard 2xx response and follows the browser's ordinary HTTP cookie rules; the browser then attaches the refreshed cookie to the upgrade request that follows.

**Step 1: add an `authenticate` export to `hooks.ws.js`**

```js
// src/hooks.ws.js
import { getSession, renewSession } from "#lib/server/auth.js";

// Runs as POST /__ws/auth, before the WebSocket upgrade.
// cookies.set() becomes Set-Cookie on a standard 204 response.
export async function authenticate({ cookies }) {
  const session = await getSession(cookies.get("session"));
  if (!session) return false; // -> 401, client does not open the WebSocket

  const renewed = await renewSession(session);
  cookies.set("session", renewed.token, {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 7,
  });
}

// Your existing upgrade() hook stays unchanged - it reads the now-fresh cookie.
export async function upgrade({ cookies }) {
  const session = await getSession(cookies.session);
  if (!session) return false;
  return { userId: session.userId, role: session.role };
}

// So does your subscribe() hook, which decides the topics of each user.
export function subscribe(ws, topic) {
  return topic === `user:${ws.getUserData().userId}`;
}
```

The `authenticate` event exposes the SvelteKit event shape you already know: `{ request, headers, cookies, url, remoteAddress, getClientAddress, platform }`. Return values:

- `undefined` / nothing - success, responds `204 No Content` with any `Set-Cookie` headers from `cookies.set()` (recommended).
- `false` - responds `401 Unauthorized` with any `Set-Cookie` headers from `cookies.set()` and `cookies.delete()`. The client does not open the WebSocket.
- A full `Response` - its status, headers and body are used, and any `cookies.set()` calls are merged in. A network-error response (`Response.error()`) answers `500` without those headers or cookies.

  A bodyless `304` reports a declared `Content-Length` only when its decimal numeric prefix is a non-negative safe integer (`42abc` still reports `42`); otherwise the length is omitted. The same length rule applies to endpoint `304` and `HEAD` responses.

Like SvelteKit, `cookies.set()` and `cookies.delete()` require an explicit
`path`, and a relative `path` is resolved against the request URL before it is
serialized (RFC 6265 clients silently discard a relative `Path` attribute).
They default to `HttpOnly`, `SameSite=Lax`, and `Secure` except on plain
HTTP at `localhost`; pass `false` explicitly only when a cookie must weaken one
of those protections.

**Step 2: opt in from the client**

```js run
import { connect } from "svelte-adapter-uws/client";

// Hit /__ws/auth before every WebSocket connect (including reconnects)
connect({ auth: true });

// Or point at a custom path (e.g. behind a Cloudflare Access rule)
connect({ auth: "/api/ws-auth" });
```

With `auth: true` the client runs `fetch('/__ws/auth', { method: 'POST', credentials: 'include' })` before every `new WebSocket(...)` call, including after automatic reconnects. Concurrent connect attempts share a single in-flight preflight. A `429` backs off. `407`, `408`, `425`, `5xx` and network errors use the normal reconnect backoff. All of them honor `Retry-After`. Other `4xx` responses are terminal (the user is not authenticated).

**Configuration**

- The default auth path is `/__ws/auth`. Override with `adapter({ websocket: { authPath: '/api/ws-auth' } })`. Vite reads this value and `websocket.path` from the adapter, including through a wrapper adapter. If the plugin also names either path, the values must agree. An unreadable fallback SvelteKit configuration stops startup instead of dropping its paths, environment prefix, or body limits.
- The route exists only when `hooks.ws` exports `authenticate`.
  Both production and Vite call the hook without waiting for the body.
  Read `event.request` if the credentials are in the body.

### Body limits and cancellation

The limit is 64 KiB unless `BODY_SIZE_LIMIT` or a `bodyLimits` rule
for the path sets a lower cap. A declared oversize request is refused before the hook.
Every byte counts even if the hook ignores it. An unread body queues
up to 64 KiB before pausing input for at most ten seconds.

| Situation | Outcome |
| --- | --- |
| Body exceeds the cap | The server drains and discards the rest before returning 413. Over HTTP/1.1 it closes after that 413 if more than 8 MiB arrive beyond the cap. |
| The hook ignores the body | The response waits for the remaining input. This includes implicit 204 responses and early refusals. An answer that cannot carry `Connection: close` is dropped with the connection when the remaining data arrives below 16 KiB/s. |
| Client disconnects before the answer is written | `event.request.signal` aborts, with or without a request body. The server cancels any in-progress response read. It cancels late responses unread. |
| Production shutdown stops waiting | The request signal aborts. Pass it to a slow credentials backend to stop pending work. |

### Development and request origins

- Dev mode (Vite plugin) mirrors the production route on the same path: only that exact path, as written, reaches the hook (another spelling, such as `/__WS/AUTH` or `/__ws/auth/x`, goes on to the app), with the target as the client sent it in `event.url`, an empty `?` dropped as production drops it.

  Under `server.https`, where Vite terminates TLS and speaks HTTP/2 (before Vite 7.2, HTTP/1.1 when `server.proxy` is set), a same-origin `Origin` is the `https://` one, as under `SSL_CERT` in production, and over HTTP/2 the hook's `headers` carry no pseudo-headers, with `host` taken from `:authority`.
- The endpoint refuses `Sec-Fetch-Site: cross-site` (CSRF defense). A request with an `Origin` passes only when that origin passes `allowedOrigins`; one without passes under `allowedOrigins: '*'`, with `Sec-Fetch-Site: same-origin`, or, when `Sec-Fetch-Site` is absent, with `x-requested-with: XMLHttpRequest`, which the adapter client always stamps.

  Authentication `OPTIONS` requests receive `405 Method Not Allowed` without CORS approval in production and Vite development, including when Vite enables CORS for other application routes.

  Native (non-browser) clients that need to reach this endpoint without those headers can opt out via `websocket.authPathRequireOrigin: false`. A request that names an `Origin` still has to pass `allowedOrigins`. See [Security configuration](./adapter-options.md#security-configuration).
