# Development lifecycle

## Reload handlers and close sockets

The Vite plugin loads WebSocket hooks through the same server module graph as
HTTP routes. A replacement waits for the old instance's shutdown and the new
instance's initialization before accepting authentication or WebSocket upgrades.
On SvelteKit 3, route and page edits can replace that shared graph too; the
handler is imported again after the SSR runner finishes the reload, so HTTP and
WebSocket code keep sharing one module instance. With `server.hmr` disabled
the handler still follows edits to its module graph, as the routes do. Creating or deleting the
handler file loads or retires the handler without a restart, also when the file
appears before Vite's watcher has finished its initial scan. Per-call hooks
are read live, as production reads them: reassigning an exported message,
open, close, subscribe, unsubscribe, resume, drain or upgrade hook after
evaluation takes effect without another file edit. As in production, whether
the authentication route exists and which egressTenantOf resolver the egress
ceilings use are decided from the exports present when the module evaluates,
before init runs.

Existing sockets close with code 1012. Their synchronous close callbacks run
against the accepting handler and its platform before that instance's shutdown
begins. A client that does not complete its close handshake is terminated after
five seconds, and its close callback runs once with code 1006. Shutdown does not
wait for the promise a close hook returned; `dispose` does, so put the cleanup of
what such a hook uses there.
Frames a retiring socket still sends run no hooks. The new instance initializes
after shutdown finishes or reaches its deadline. During normal operation, the
dev server's `ws` transport transitions `readyState` to `CLOSING` and writes
close frames onto Node's `net.Socket` writable buffer past backpressure rather
than dropping them, matching the backpressure-safe close delivery that the
production runtime and `createTestServer` enforce over `uWebSockets.js`.

## Handle import failures and deleted handlers

An import failure keeps the loaded handler serving the connections it
accepted, while authentication and new upgrades answer 500 until a later save
loads. Deleting the handler file retires it: its sockets close and shutdown
runs. The server then behaves exactly as a fresh start without that file would:
with no configured handler, discovery runs again, so a renamed handler or
another candidate takes over, and with none left upgrades get the default
behaviour and subscription checks allow; a configured handler fails closed
until its file exists again. Creating a candidate with higher precedence than
the discovered one, as `src/hooks.ws.js` has over `src/hooks.ws.ts`, switches
to it, as the build would.

## Retry a failed init

If `init` throws or rejects, authentication and upgrades fail closed. The
plugin calls `shutdown` on that attempt before trying again. After successful
cleanup, the next authentication POST or WebSocket upgrade at least one
second later retries initialization without a file edit. Requests during the
delay receive HTTP 500. Concurrent requests during the retry wait for its
result. Each repeated failure doubles the delay up to 30 seconds. No
background retry runs while the server is idle.

An edit can trigger a reload immediately. A lifecycle timeout or a failed
cleanup requires a module graph change or server restart before another
attempt, because application resources may still be in use. Each attempt gets
a fresh platform, but module state can persist. Keep `init` repeatable and
release partial setup in `shutdown`. Until initialization first succeeds,
failures report `ADAPTER-ERR-VITE-LOAD`. Later failures report
`ADAPTER-ERR-VITE-RELOAD`.

## Keep application properties across reloads

Each instance has its own platform. Built-in methods start fresh after normal
replacement. Init, shutdown, the platforms hooks and requests receive, and
`globalThis.__uws_dev_platform` all reach the same platform object of an
instance, as in production. Whether a custom property carries over depends
on the asynchronous context the write runs in, not on the module its code
lives in. A property written in the context of that instance's init belongs
to the instance and stays behind with its platform when it retires: init
itself and everything it started, its timers, callbacks and promises
included, also when that code is a route's job queue a loop started by init
drains, or a module-scope helper whose first call came from init. So every
init builds its own, and a registry an init creates and appends to holds only
the live instance's entries. Properties written in any other context, by a
request, a hook, module evaluation or the shutdown hook, carry over to the
next platform with their descriptors. The context is tracked with
AsyncLocalStorage, in development only. On Node 22 that keeps async hooks
enabled for the dev process, as SvelteKit's dev server already does for
every request it renders; on Node 24 it adds no hooks. A carried Array, Set,
Map or plain object that grows again before the next init finishes keeps
every earlier instance's entries; the plugin warns once for each such
property, naming it. If handler code adds to it, create it in init, or empty it in shutdown.
Release resources in shutdown. Carried properties assigned again by init
must remain writable and configurable. The prototype is not copied. Use a
WeakSet keyed by the platform to guard a wrapper installed once per instance;
a flag in a retained module or custom property can skip the new built-ins. When
an instance retires without a wrapper its predecessor installed, whether a
reload, a deleted handler file or the dev server closing retires it, the
plugin warns once for that method.
A restarted Vite configuration creates a new plugin with no copied properties.

A property created by init stays on the retiring platform even if another
writer makes it nonconfigurable. The adapter can replace the platform
without deleting that property. If a shutdown hook needs to remove it,
`Reflect.deleteProperty(platform, key)` returns `false` when deletion is
forbidden. If the hook throws, the default development logger prints the
shutdown diagnostic and the original error separately. A custom event sink
receives the diagnostic instead. The replacement can still start.

Use the platform passed to each hook or the current request platform. Timers and
other retained work keep their old platform reference and must stop in shutdown.
A socket is judged by the hooks of the instance that accepted it, also after it
closes, as a production socket is judged by the only hooks there are; a closed
socket receives nothing whatever a check answers. The close hook can still
inspect its `subscriptions` snapshot. Trying to remove one of those topics
with `platform.unsubscribe` after the socket has closed returns `false`,
increments `platform.closedWsAborts` and skips the unsubscribe hook.
On a live socket, a successful removal calls the accepting instance's hook
once, even through a platform retained across a reload. A retired platform's
subscription checks deny every socket its instance did not accept, so they
cannot authorize a new instance's sockets. Connection and authentication
platforms retain their accepting owner; metrics getters retain that owner's
registry. New requests and HTTP routes see the current registry from their
shared module graph. Delivery, wire subscription, and runtime `platform.setMetrics`
registrations installed during init are reset for the next instance.

## Set expectations for init and shutdown deadlines

Development init and shutdown have thirty-second deadlines. A failed init still
receives shutdown so it can release resources acquired before the failure. After
a deadline, the replacement starts with fresh built-ins and no copied custom
state. When a timed-out init settles later, its shutdown cleanup is serialized
on the development lifecycle queue against its abandoned platform: it cannot
overwrite replacement properties through that old reference, does not overlap
another instance's init or shutdown, and a reload that enters the lifecycle
queue after that settlement waits for the late cleanup to finish (or reach its
thirty-second deadline) before initializing the replacement. A replacement
started while the timed-out init is still unsettled still initializes first,
because the adapter cannot cancel application promises or external resource
operations; use I/O deadlines and keep each instance's resources separate.
Writing through globalThis.__uws_dev_platform always reaches the current
instance.

## Understand blocked requests on Vite 5

An earlier plugin can call `Object.preventExtensions(server.moduleGraph)`.
The adapter still tracks invalidations and live saves, including with
`server.hmr: false` and `server.watch.cwd`. Vite's watcher keeps a reference
to the original graph even when a plugin wraps it in a transparent proxy.
For a graph that cannot accept new properties, the
adapter temporarily installs accessors on Vite's module graph prototype
that select the reload hooks for that graph alone. Leave those methods
configurable. The last server using each accessor restores the method on close.
A configurable read-only method or getter on the graph itself also keeps its
original descriptor when the adapter removes its hook. If the adapter's
`configureServer` hook fails, it releases the graph hooks it installed even
when Vite never returns a server to close. A replacement server can reuse
the plugin while the previous server is still reading its configuration.
The previous server skips hook installation when that read finishes.

The adapter handles a circular import that fails during invalidation by
retrying the failed evaluation up to twice. Successful imports no longer
pass through that retry loop. An edit can still interrupt a warm import.

For a plain URL that Vite 5 already knows, the adapter reuses the server
graph entry. Vite still checks the module after resolving the URL, so an
edit can invalidate it while the import is waiting. Query strings, client
requests and per-instance overrides go through Vite's normal resolver.
The adapter also keeps Vite's resolver if a plugin wraps the graph in
a proxy or binds its invalidation method and prevents extensions.
A plugin can redirect an already loaded URL through a module graph
subclass or by replacing a method on the existing graph prototype.
This works both during server setup and in a plugin's post hook, even
when the plugin copies the graph's property descriptors to the subclass
or another graph inherits that copy. A plugin can save the previous
resolver and call it from its replacement, including after an `await`.
On a stock Vite 5 graph the adapter installs its lookup on an intermediate
prototype for that graph alone. It restores Vite's resolver on close,
even if a plugin seals the graph.

On Vite 5, a superseded unfinished import blocks authentication and upgrades
with 503 until it settles. The adapter then reloads current source and discards
the stale result. Vite 5 shares a module that is still evaluating across every
dev server in the process, keyed by its root-relative URL, until it finishes.
An unfinished import of another server, such as the one a restart replaced or
a second root with the same layout, blocks the same way only while it holds
such a module, or its handler file, under a URL this import loads, also when
an edit or a full reload invalidated it while it was still evaluating. A
module it already finished evaluating is not shared, invalidated or not, and
a server that shares no pending URL with it is not blocked. During a handler
reload, HTTP imports addressed by file ID and the WebSocket handler use the
same dependency URL. This also covers an HTTP import that starts at the update
broadcast before the handler loads. A file-ID import that would share a pending
URL with another server waits for that import to settle. An import that
still takes over a module the other server started evaluating after this
check imports its own graph again once that settles: module-scope code of
that handler graph runs a second time then, while init runs once. An import
that never settles requires fixing its module-scope initialization and
restarting the process. A missing or failed configured handler fails closed;
creating the file allows it to load without a restart.
A handler whose import failed is imported again when a file is created, so
creating a missing import it names loads it too; a repeated identical failure
is not reported again.

## Resolve Windows paths

On Windows one directory can be spelled with different letter case or 8.3
short names, and Vite can resolve its root to a spelling SvelteKit does not use
for its routes. The plugin discovers and imports the handler under the root
SvelteKit uses, in development and in the build, and recognizes file events for
the handler and its imports under any spelling, so the handler shares its
modules with the routes. A handler configured outside the root keeps its
configured path.
