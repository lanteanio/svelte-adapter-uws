# Changelog

All notable changes to `svelte-adapter-uws` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- The log says why WebSocket connections are refused with 503, with
  [`ADAPTER-ERR-UPGRADE-CAPACITY`](./docs/errors.md#adapter-err-upgrade-capacity): the first
  refusal of each reason at once, the others of that minute as a number. Until now only a metric,
  a trace or `WS_DEBUG=1` showed them.
- `getSendConnection()` and `withManagedTopics()` in
  `svelte-adapter-uws/client/core` let a framework load only the parts of the
  connection that a page uses. A page whose topics the server subscribes loads
  no code for subscribe frames and for binary topic frames.
- A page that uses the connection as it starts opens the WebSocket while the
  browser reads the HTML, several round trips earlier than before. This needs
  no code; `websocket.earlyConnection: false` switches it off. The `upgrade`
  and `open` hooks of such a page run before it is interactive, so a cookie
  that code of the page sets before it connects comes too late for `upgrade`.
  See [the client guide](./docs/client.md#the-connection-opens-while-the-page-loads).

### Changed

- Under load, a rendered page or an answer of an endpoint takes the server 15 to 35 percent less processor time than in 0.6.0. V8 had put the objects of whole requests where they stay until a full garbage collection. The server now switches that off for its process once it is ready; see [Internal optimizations](./docs/performance.md#internal-optimizations).
- Opening and closing a WebSocket connection takes the server about a quarter less processor time than in 0.6.0, as little as in 0.5, and an open one keeps about 850 bytes less.
- Closed connections are freed by the next short garbage collection. They used to stay until a full one, and a server with many short connections paused for 8 to 14 ms at a time, now for about 1 ms.
- With metrics or tracing on, an answer no longer keeps its request in memory until the next full garbage collection. The same goes for a replayed publish and for the cursor and smooth state of a connection.
- The consistency check of the open connections holds the event loop for a tenth of the time: 0.2 instead of 2.5 ms every 5 seconds for 1,000 connections with 20 topics each.
- The answers to a frame that subscribes to many topics take less work to write.
- `platform.sendTo()` and `platform.adviseReconnect()` go through the open connections in half the time of 0.6.0.

### Fixed

- `assertPlatformContract()` no longer turns the built-in metrics on. Every bus of svelte-adapter-uws-extensions calls it when it starts, so an app with a bus paid for metrics it never asked for: a publish without receivers cost about 70 percent more.
### Changed

- Many messages published in one turn of the event loop reach their readers much
  faster. From the 33rd on, each one used to cost a system call for every reader
  when a hook published them. They now go out together at the end of the turn. A
  client that announces `batch` gets them in `batch` frames, also when they were
  published one by one; the client of this package has always read those. See
  [many messages in one turn](./docs/platform.md#many-messages-in-one-turn).
- A WebSocket message costs the server less work: reading the shared objects that
  count and check every message no longer takes a hash table lookup each time.
- A bundle that subscribes no topic and registers no wire codec no longer asks
  the server for binary topic frames, which it could not read. It gets the same
  events as JSON.
### Fixed

- `checkSimGoldens` from the `/sim` entry is not `ok` if a seed that is missing from the
  corpus fails, and lists it in `newFailures`. It used to count such a seed as added and
  pass. A new seed without a failure still passes.
- The helpers of the `/sim` entry no longer report success in these cases:
  - `replaySim` compares what each client received and the uncaught errors. It used to call
    a run reproduced when only the payload of a message differed.
  - `checkSimGoldens` counts a seed whose replay gave another outcome as drift or as a new
    failure, looks at every run of a seed, and fails on an empty corpus.
  - `runSimSwarm` and `exploreDeliveryConformance` are not `ok` if they ran no seed.
### Changed

- A server starts with about 8 percent less work. The HTML parser that checks the page
  of a waiting room loads only when a limit for upgrades brings one.
- The webhook plugin loads Node's HTTP client with the first delivery, not with its import.
- The lists of open requests and of pages that are being rendered no longer keep finished
  requests in memory until the next full garbage collection.
- The cursor, CRDT, groups, presence, smooth and throttle plugins load with less than
  half the work. They no longer load the code that admits upgrades.
- Node no longer parses the `exports` of the package again for every file it loads.

## [0.6.0] - 2026-12-31

This release line adds SvelteKit 3 support and keeps SvelteKit 2 support.
The adapter installs uWebSockets.js from the upstream archive. You can
remove the direct dependency from a 0.5 app unless you select your own build.

- WebSocket hooks can authorize subscriptions and deliveries. Presence
  and cursors share only the public fields you select beyond the default key.
- Replay tracks each topic's generation alongside its sequence number.
  Deploy matching browser assets and server workers together.
- The platform exposes delivery outcomes, pressure signals and metrics.
  Applications that publish across workers must choose one sequence authority
  for ordered topics.

Read the [0.5 to 0.6 upgrade guide](./docs/migrations/0.5-to-0.6.md)
for changes to defaults and application code. For individual builds,
see the [0.6 prerelease history](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/prereleases.md).

### Security

- Compact game events and commands no longer contain fields that `toJSON()` leaves out, or `{}` for a `Date`.
- The default presence field-name filter refuses names longer than 64 UTF-16 code units
  before looking them up in its cache, so a long client-provided name is not hashed
  for that lookup.
- Connections no longer take all file descriptors of the process. The server used to hang
  then, for everybody and on a full core. Now it closes the connections that are too many,
  and once the process uses more than three quarters of the room, each worker limits
  further connections from a public address according to its own share. See
  [near the limit](./docs/tuning.md#what-happens-near-the-limit), which also has a
  firewall rule.
- A refused WebSocket upgrade closes its connection. It stayed open and kept its
  descriptor, also past `maxConnections`.
- A flood of cursor-lane upgrades can no longer make the server refuse ordinary
  WebSocket connections. With `protection: 'auto'` and a `cursorLane`, the refusals from
  the full cursor sub-budget used to raise the protection posture, which then shed the
  main lane; the cursor lane's documented isolation now holds under the automatic posture
  too. The refusal reason still reports as `cursor_lane`.
- A client can no longer keep another's edits from ever being applied by placing many
  deletes for clocks that client has not created yet. Those deletes used to pile up without
  a limit and make the client's own next edit too complex to apply on every sync; at most
  about a thousand deletes may wait now, as at most 1,024 structs already may. See
  [out-of-order updates](./docs/plugins.md).
- A WebSocket that sends faster than its frames are handled, so that nobody else gets
  an answer, is closed with `4429` once that has lasted 250 ms and more than 8 MiB went
  by. If your app sends imports of that size at once to a slow `message` hook, send them in
  parts and wait for an answer to each. The log names such a connection with
  [`ADAPTER-ERR-LOOP-HELD`](./docs/errors.md#adapter-err-loop-held).
- An HTTP connection that sends requests without waiting for the answers, or a body in
  thousands of tiny chunks, so that nobody else gets an answer, is closed after 25 ms.
  Browsers and proxies wait for each answer and never get there. A script or load test
  with HTTP pipelining can: let it wait for its answers. The log says so with
  [`ADAPTER-ERR-HTTP-LOOP-HELD`](./docs/errors.md#adapter-err-http-loop-held).
- `websocket.authPathRequireOrigin: false` lets in clients that send no `Origin`, as
  documented, and no longer pages of any other site. A request to the auth path that names
  an `Origin` has to pass `allowedOrigins`. If a webview or a page on another site uses the
  endpoint, [list its origin](./docs/migrations/0.5-to-0.6.md#authpathrequireorigin-false-keeps-foreign-pages-out).
- Files, pages and endpoint answers of up to 64 KiB wait for the socket, as larger ones
  do. What a visitor has not read yet used to be kept for the connection without a limit.
  A client that sends several requests on one connection before it has read the answers
  can now be disconnected, also one that reads as fast as it can. Browsers and proxies do
  not do that; a client of your own should wait for each answer.
  See [HTTP pipelining](./docs/architecture.md#http-pipelining).
- The `subscribe` hooks printed in the guides and type comments refuse the topics they
  do not know. Returning nothing admits, and the older examples for presence, seeding
  and the game lane did that for every topic. If you copied one, return `false` at the
  end. See [the hook](./docs/hooks.md#subscribe-acknowledgements).
- A client that may write to a CRDT document could make the authority copy or build it
  again for a small update, which took up to seconds each time, and could store one that
  took minutes to open. The authority now applies every update to the document in memory
  and never copies or builds that again. Before it opens a stored document it counts
  what Yjs would compare, and it builds a slow one in an order that takes a fraction of
  the time, as a page does that opens it. A document that takes too long in every order
  is refused with `UPDATE_TOO_COMPLEX`.
  See [documents that take long to build](./docs/plugins.md#documents-that-take-long-to-build).
- One delete that covers a long list no longer stops the CRDT authority, nor the pages
  that have the document open. A list built of many small pieces was merged piece by piece
  when it was deleted, which costs the square of its length - seconds for a list of a
  hundred thousand items. Such a delete is now merged in one pass over the list, also when
  it deletes a container with the list in it, when the user of the page made it, or when a
  sync brings it. Reading `doc.gc` during format cleanup leaves the deleted text available
  to other observers. A `Y.Doc` of your own, filled with `applySyncAnswer`, still merges
  the way Yjs does.
  See [deletes over a long list](./docs/plugins.md#byte-budgets-and-atomic-admission).
- A client that may write to a CRDT document could keep a worker busy for seconds with
  edits to one map key, and again whenever the document was opened. That work now counts
  against the budget of the update. The value of the key does not change.
- With `protection: 'auto'`, a worker takes new WebSockets again about ten
  seconds after a rush of refused ones has ended. While a pressure signal stayed
  on, such as one connection with many topics, it went on answering `503` to
  everybody with places free. See
  [protection](./docs/adapter-options.md#backpressure-and-connection-limits).
- A page of another site can no longer use up the `upgradeRateLimit` of its
  visitor's address. A WebSocket upgrade that is refused for its `Origin` gets
  `403` and does not count. It used to, so your own page then got `429` for the
  visitor and for everybody else behind that address.
- A `nat64Prefix` that cannot be read, such as one without its length or with
  quotes around it, now refuses every URL and address with `invalid-nat64-prefix`
  in `svelte-adapter-uws/safe-url` and in webhook delivery. It was ignored, so
  a typing error in a prefix of your own network let the metadata address and
  private addresses behind that prefix through. White space around the value is
  ignored, and a blank value still means that the option is not set.
- The [Docker command](./docs/docker.md) for an app behind a proxy publishes the
  port on `127.0.0.1` only. With `-p 3000:3000` and the bridge gateway in
  `TRUSTED_PROXIES`, as printed before, the app believed the `X-Forwarded-For`
  header of visitors who came over IPv6 past the proxy. If you copied that
  command, put `127.0.0.1:` in front of the port.
- The rate limit plugin with `keyBy: 'ip'` counts a visitor with IPv6 by the /64
  network (a 6to4 address by its /48), as the built-in limits do. It counted
  every address, and one line or server has 2^64 of them. An office behind one
  /64 now shares a budget. See
  [IPv6 visitors](./docs/plugins.md#ipv6-visitors) for limits that need another
  key.
- A client can no longer keep the server busy by leaving and joining a large
  presence room in turn. `snapshotRateLimit` now also paces the joins of
  `presence.hooks.subscribe`: a second join of a topic within 250 ms
  [waits for that time](./docs/plugins.md#repeated-joins), and the fields that
  are set for it meanwhile wait with it.
- The groups plugin does the same for a client that keeps subscribing to a
  group: it gets the member list, and the members hear of its joins, at most
  every 250 ms. A `subscribe` hook that calls `group.hooks.subscribe` has to
  return its result, which can now be a promise.
- A `subscribe` hook that calls `platform.checkSubscribe` for the topic it is
  deciding no longer runs itself until the server is out of memory or, without
  `await`, forever. The call answers `RATE_LIMITED` once 4096 are waiting on one
  connection or 16384 started without a pause, until none waits. A hook
  that starts the check in a function of its own and does not await that
  function is not covered. The server
  [names the cause once](./docs/errors.md#adapter-err-subscribe-hook-loop), also
  for a hook that calls `platform.subscribe`. The same holds for a `subscribeBatch`
  hook, which could end the process.
- Every way to publish now reaches exactly the connections that are on the
  topic, however they joined or left it, on all three servers.
  See [the socket methods](./docs/hooks.md).
- Topics, events and plugin keys that an application cuts out of a text message
  with `slice` or `split` no longer keep the whole message in memory. A client
  that sent large messages with new names could fill the heap.
- Concurrent visitors no longer share a render when a directive next to `public`
  is hidden by a character it may not contain, such as a no-break space in front of
  `private`, `no-store` or `s-maxage=0`, or by a missing comma. See
  [request deduplication](./docs/performance.md#ssr-request-deduplication).
- `parse5` 8.1.1 or newer is now required
  ([GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84)).
  Older versions throw on two low surrogates in a row, and a custom waiting-room
  page with such a name was replaced by the default page.
- `adapter({ out })` also refuses the project and working directories and
  their parents when they are written as another path to the same directory,
  such as `\\localhost\C$\app` or a mapped drive.
- `hello.caps` prioritizes built-in and registered-codec tokens, bounds accepted
  tokens and unregistered string cardinality per connection and worker, and
  throttles repeated negotiation so capability accounting stays bounded.
- An `authenticate` hook returning `false` now includes cookies set or deleted by
  the hook on the `401` response in the native runtime and Vite development.
- **BREAKING** WebSocket handlers that export `upgrade` without an application
  `subscribe` or `subscribeBatch` hook now refuse ungranted client subscriptions
  with `FORBIDDEN`. Grant topics with `platform.subscribe`, check them in a hook,
  or set `authorizeWireSubscribe: false` for public topics. The server names
  these choices once, at the first refusal. See the
  [migration guide](./docs/migrations/0.5-to-0.6.md#check-client-subscriptions-behind-a-websocket-upgrade-hook).
- **BREAKING** An `upgrade` hook that answers `null`, `undefined`, `0`, `NaN` or
  `''`, or returns nothing, now refuses the connection with `401`, also when the
  value is the user data of `upgradeResponse()`. These are the answers of a
  session lookup that found nobody, and they used to open the connection. Return
  `{}` to accept a visitor without user data. The server logs the type of such
  an answer, at most once a minute. See the
  [migration guide](./docs/migrations/0.5-to-0.6.md#check-what-your-upgrade-hook-returns).
- **BREAKING** `createSession` from `svelte-adapter-uws/plugins/session` now throws
  when `CLUSTER_WORKERS` has several workers serve requests. Each of
  them kept its own sessions, so a sign-out removed the session on one worker and
  the old token went on working on the others. Use `createDistributedSession` from
  svelte-adapter-uws-extensions, or pass `perWorker: true` for a cache in front of
  a store that all workers share. See the
  [migration guide](./docs/migrations/0.5-to-0.6.md#the-in-memory-session-store-needs-one-worker-or-perworker).
- **BREAKING** Refusing `__cursor:{topic}` in a `subscribe` hook no longer keeps a
  connection out of a topic's cursors, as the type comment of the cursor plugin
  advised. The server asks the hook about the topic itself before it installs the
  cursor channel, so every connection that holds the topic can read its cursors
  and place one. Refuse the topic itself. See the
  [migration guide](./docs/migrations/0.5-to-0.6.md#decide-who-sees-cursors-on-the-topic-itself).
- **BREAKING** A `subscribe` hook that answers with anything but `true`, `null`,
  `undefined`, `false` or a string, such as `403` or `{ allowed: false }`, now
  refuses the topic with `INTERNAL_ERROR`. So does a `subscribeBatch` answer that
  is not a plain object, for the whole batch. Both used to let the client in. See
  the [migration guide](./docs/migrations/0.5-to-0.6.md#check-what-your-subscribe-hooks-return).
- The in-memory replay buffer keeps the JSON form of published data. It kept a
  copy of the object, which sent recovering clients the fields that a class
  instance leaves out in `toJSON()`. `since()` and `read()` now return this form
  as well, so a `Date` is its ISO string. See the
  [migration guide](./docs/migrations/0.5-to-0.6.md#read-replayed-data-in-its-json-form).
- A `subscribeBatch` hook that removed topics from the array it was given and then
  threw no longer grants the topics it had removed.
- A subscription hook that is no longer exported when its answer arrives does not
  admit a topic that needs a server grant. A batch used to admit it, a single
  request did not, and neither always asked the hook it had counted on.
- A cookie named like a `__Host-` cookie but for leading non-ASCII bytes, set by a
  sibling subdomain, is no longer [read in place of the real one](./docs/authentication.md)
  in the native runtime and `createTestServer`.
- Grouped WebSocket deliveries now honor each recipient's subscriptions
  and negotiated frame formats on every worker.
- A webhook delivery to an address the host has no route to, or to a name with
  only IPv6 addresses on a host without IPv6, fails like any other connection
  error. On Node 22 and 24 it ended the server process, and so did a request
  of the application made with `createPinnedLookup`. The lookup now calls back
  after it has returned, as `dns.lookup` does, so code that calls it directly
  has to wait for the callback.
- **BREAKING** A binary game frame (`game:1`) of 8,192 bytes or more that a client sends is
  refused with `game-denied` and `INVALID`. The JSON form always ended at that size. Raw
  bytes in a larger frame could keep the server busy for about 100 ms. Split larger data,
  or send it to your `message` hook and [publish it from there](./docs/migrations/0.5-to-0.6.md#client-game-frames-stay-under-8-kb).
  What the server publishes has no such limit. A frame whose shapes repeat more than
  262,144 letters of property names is refused too.
- **BREAKING** `deliverWebhook` sends nothing when `maxRedirects` or a value of `retry` is
  no usable number, and the error names the option. It used the default instead, so
  `maxRedirects: '0'` followed redirects and `attempts: '1'` sent three requests. Empty
  text and a `retry` that is no object, such as `false`, are refused too; only the
  outcome shows it (`ok: false`, `attempts: 0`). Text that is a number now counts as one, see [the options](./docs/adapter-options.md#sending-a-webhook-deliverwebhook-and-the-delivery-controls).
- **BREAKING** `createPinnedLookup` allows private addresses only with `allowPrivate: true`,
  and `validateRedirectHop` a downgrade to `http:` only with `allowDowngrade: true`. Any
  other value that is not empty did the same, also the text `'false'`.
- `deliverWebhook` closes the response as soon as its status line arrives.
  It used to drain the unused body in the background after the delivery had
  settled, so a receiver that trickled its body kept sockets open beyond any
  concurrency limit of the caller.
- `deliverWebhook` now tears down the socket and fails the attempt promptly
  when a receiver answers `101 Switching Protocols` or closes without an HTTP
  response. Previously, an upgraded reply left the delivery promise unsettled
  past its timeout and held a caller concurrency slot permanently.
- `deliverWebhook` accepts `nat64Prefix` and applies it to the URL, every
  resolved address and every redirect hop. Raw empty or backslash userinfo in
  the URL or in a redirect `Location` is refused before URL parsing drops it.
- Presence and cursor now pace client snapshot requests per socket. A
  remounted store receives one fresh snapshot after the topic cooldown.
  Configure `snapshotRateLimit` on either plugin to tune or disable it. A
  refused request does not hold back the next one. Frames handed to
  `hooks.message` and wire subscribes to a tap are paced, so replace a message
  handler that answers such a frame with `presence.sync()` or `cursors.snapshot()`.
- Presence now ignores snapshot requests for topics over 256 UTF-16 code
  units before they can consume a burst token or delay a valid refresh.
  The limit matches wire subscriptions and needs no configuration.
- A `Response` returned from the `upgrade` hook now refuses the handshake and
  is sent as the answer with its status, headers and body. It used to open the
  connection without any user data. A returned `Error` answers 500 as a thrown
  one does. Production, `vite dev` and `createTestServer` agree.
- The first time a worker enables client subscription authorization, it
  [rechecks subscriptions](./docs/hooks.md#wire-subscribe-authorization)
  accepted while `init` was pending. A client can receive `subscribe-denied`
  with its original reference after `subscribed`. Server grants stay in place.
- `platform.authorizeWireSubscribe('strict')` after the legacy mode now
  [ends subscriptions](./docs/hooks.md#wire-subscribe-authorization) that only
  the application hook had allowed. They used to stay and to count as granted.
- A crafted Yjs update could leave the CRDT authority, its live viewers and a
  document loaded again with different content. Yjs places an item whose
  anchors are out of order differently live and from stored state, and
  `Y.UndoManager` emits such items too. The authority gives them anchors that
  are in order, the same ones on every instance, and applies, stores and fans
  out that update. Stored snapshots load the same way. Broadcast the `bytes`
  of an applied result, not the input.
- A CRDT struct that can never integrate no longer gets another client's
  update refused, whether it is parked in the document or came back in the
  upload of an editor that reconnects. The authority drops it and applies the
  rest. A client update with nothing else in it is still refused. A stored
  document holding such a struct opens without it.
- A crafted CRDT update could give a viewer that was behind other content than
  the document has, for good. The `bytes` of an applied result no longer
  contain what the document held already. Two instances also agree now on an
  item placed between a list and another one that somebody deletes meanwhile.
- Small crafted CRDT updates could keep a worker busy for seconds. The cost of
  placing the items of an update now grows with the update, not with the
  document. An update that takes more than 16,384 comparisons gets the
  neighbours at each item's place as anchors. `maxSamePositionInserts` (256)
  times 64 sets that number. What somebody adds offline, one entry after the
  other at one place, still gets the same order for everybody.
- CRDT updates that make Yjs copy long runs of array values over and over could
  block a worker for minutes or take its process out of memory, also in two
  halves sent to two instances. The authority now cuts such a run in halves
  first. It also no longer moves all later items of a client for each of
  thousands of changes. Browsers still do both, so a client update that
  makes them copy more than `maxUpdateCopies` (268,435,456) values is refused
  with `UPDATE_TOO_COMPLEX`. The
  [CRDT docs](./docs/plugins.md#crdt-documents-replicas-sync-persistence) say
  which edits get there.
- CRDT items of many made-up clients that wait for each other in a row could
  block a server for seconds with every keystroke of the editor at its end,
  also after a restart. The authority keeps what waits away from Yjs now, and
  at most 1,024 items may wait in a document. A client update with more is
  refused with `UPDATE_TOO_COMPLEX`, or applied without them if it has content that
  fits. One that could only delete is refused as well.
  Array values that waited are no longer dropped once they fit, which could
  leave two instances with different documents.
- A 158 KB CRDT update with thousands of formats and embedded types in a nested
  text could block a server for 5 seconds. The authority no longer cleans up
  formatting itself, which could also leave nested text bold on one instance
  and plain on another. Editors clean it up and send that, as for root texts.
- A 32 KB CRDT update for thousands of nested containers could take a server
  process out of memory. The authority builds no change events for its own
  copy of a document any more and recognizes typing without a second scan of
  writer clocks.
- A small crafted CRDT update could leave a document that nobody could join or
  store any more. JSON in it, such as an embed or a format, may be nested 512
  levels deep, as array and map values may. What is deeper goes in as deleted,
  and the rest of the update or stored document stays.
- Updates and parked updates past `maxDocumentBytes` are refused without
  rebuilding the document each time.
- A CRDT document holds at most 1,024 root types by default. Encoding one took
  a step for every root and item, 0.6 s for 1,023 small texts and a map of
  60,000 keys. Now it is one step for each item, and that document takes
  13 ms. Larger updates and stored documents are refused with
  `ROOT_TYPES_LIMIT_EXCEEDED`. Set `maxRootTypes` on `createCrdtAuthority` if
  your app keeps one root type per record.
- A CRDT document takes at most 1,024 subdocuments from clients by default. Yjs
  holds about 3 KB for each and more while it applies an update, so a document
  of 0.9 MB could take a process to 1 GB. Updates that add more are refused
  with `UPDATE_TOO_COMPLEX`; stored documents with more still open. Set
  `maxSubdocuments` on `createCrdtAuthority` if your app keeps one subdocument
  per record.
- A CRDT document that refers to an edit the server never got made every open
  tab sync four times a second for good. A tab now asks once, then at
  `reconcileIntervalMs`, and writes one `client.crdt.gap` warning.
- A CRDT channel could upload edits that the server had rejected when write
  access came back during the correction, and sent edits of nested types while
  read-only. It discards both now.
- A read-only CRDT channel stopped showing remote edits for up to 30 seconds
  after Yjs had cleaned up formatting in its replica.
- CRDT containers nested thousands of levels deep could be added but not
  deleted again. A client's update with more than 512 levels is refused with
  `UPDATE_TOO_COMPLEX`, and so is one that deletes more than 512 at once. One that
  waited for a missing update is left out if it would lie deeper. Delete
  containers that are stored deeper from the inside.
- The reverse proxy run lines in the docs now set `ORIGIN`, `ADDRESS_HEADER`
  and `TRUSTED_PROXIES`. The earlier `HOST_HEADER` line let a visitor choose
  the host name behind an nginx that answers every name, and an `ORIGIN`-only
  line made all visitors share one upgrade rate limit. Keep `HOST_HEADER` for
  apps with several host names, behind a proxy that refuses every other name;
  the [proxy guide](./docs/proxies.md#nginx) shows how. The upgrade rate-limit
  warning now names `TRUSTED_PROXIES` next to `ADDRESS_HEADER`.
- The startup same-origin refusal and the no-`ORIGIN` startup warning now
  recommend `ORIGIN` with `ADDRESS_HEADER` and `TRUSTED_PROXIES` behind a TLS
  proxy, and note that `HOST_HEADER` is only for apps serving several host
  names behind a proxy that refuses every other host name (see
  [docs/proxies.md](./docs/proxies.md)).

### Added

- A local benchmark compares memory during repeated map writes in a plain Yjs document and an offline client channel.
- Maintainers can run the nightly browser and proxy checks against `dev`
  while the default branch still carries 0.5. [Contributing](./CONTRIBUTING.md)
  explains how to enable and remove the temporary workflow.
- The [installation guide](./docs/installation.md#install-without-access-to-github) says
  how to install without access to GitHub, and the [platform guide](./docs/platform.md)
  why HTTP requests in flight have no built-in ceiling and how to set one.
- `svelte-adapter-uws/plugins/smooth/commands` exports `createCommandBundler` alone, to be
  loaded with `import()` by apps that decide at run time whether they send binary commands.
- A CRDT channel sends edits that are too large for one update together in parts when
  the sync reply names `maxUpdateBytes`. Before, a server refused all of them at once, so
  a user could lose everything typed during an outage. One large paste goes up in parts
  too, so `maxUpdateBytes` limits a message and no longer an edit. The parts go on when
  something in the document waits for an edit that got lost. See
  [CRDT documents](./docs/plugins.md#crdt-documents-replicas-sync-persistence).
- `authority.answerSync(topic, stateVector, connectionAcceptsCrdtV2(ws))` answers a first
  CRDT sync in the Yjs v2 format when that is shorter, for apps with their own transport.
  A rich text with 5,000 edits went from 659 to 405 KB. For a document that Yjs takes long
  to build from one update it adds `pieces`, and `createCrdtChannel` then builds it faster.
  See [CRDT documents](./docs/plugins.md#crdt-documents-replicas-sync-persistence).
- `applySyncAnswer(doc, answer, origin)` from `svelte-adapter-uws/plugins/crdt/sync` brings
  such an answer into a `Y.Doc` of your own, in the browser or on the server. See
  [sync answers](./docs/plugins.md#sync-answers-for-a-document-of-your-own).
- Cursors in 3D scenes: positions with `z`, `yaw` and `pitch` glide and travel in binary
  form, and `cursor(topic, { canvas, project })` draws them where the camera of each page
  sees them. See [pointers in 3D scenes](./docs/plugins.md#pointers-in-3d-scenes-project).
- A smooth channel says why the server refused its `sync()`, in `channel.refused` and
  `channel.onRefused(cb)`. A refusal with the code `OUTDATED` is
  [final until the next connection](./docs/plugins.md#smooth-prediction-and-reconciliation).
- `createSmoothChannel({ glide: { z: 'linear', yaw: 'radians' } })` lets named fields
  glide between two updates like `x` and `y`. An angle takes the short way round. See
  [height and direction](./docs/plugins.md#height-direction-and-other-gliding-fields).
- `platform.pressure.topPublishRates(limit)` lists more than the five topics of
  `topPublishers` and gives the highest rate among the topics it leaves out, so the
  lists of several instances can be [added up](./docs/adapter-options.md#per-topic-publish-rate-pressurepublishratefor).
- The server says once per process why a page with `presence()` or `cursor()` alone stays
  empty: its connection asked for the snapshot of a topic it does not hold. The
  [upgrade guide](./docs/migrations/0.5-to-0.6.md#hold-the-topic-on-a-page-that-only-watches-a-room)
  names the ways out for apps that come from 0.5.
- `messageText(context)` in `svelte-adapter-uws/connection` gives a library the text
  of a message on adapters whose runtime receives strings, without the way through
  bytes. See [message text](./docs/platform-contract.md#message-text).
- The commit that `onCommit` of `publish` and `publishWire` receives has `json`, the
  JSON text of the published data. A bus can relay it without serializing the
  data a second time.
- `platform.prepareSend(topic, event, data, wire?, options?)` sends one message to
  the connections you pick and serializes it once for all of them. See
  [walking the subscribers](./docs/platform.md#platformforeachsubscribertopic-fn).
- The `PortableWebSocket` type has only the connection methods that every adapter
  of the family has, and `platform` and the plugins take it. `WebSocket` stays the
  whole type of uWebSockets.js, and both need the type argument. See
  [socket methods on every adapter](./docs/platform-contract.md#socket-methods-on-every-adapter).
- `platform.observeDelivery(observer)` asks once per published event and worker,
  with the topic, the event, the data and the number of local connections. The
  observer can refuse the event there, and learns whether it went out.
  See [metering application data](./docs/platform.md#platformobservedeliveryobserver).
- `hooks.ws` can export `dispose`. It runs once every `close` hook has finished,
  asynchronous ones included, and the last requests are done, so a bus or registry
  they use can be stopped there. See
  [graceful shutdown](./docs/environment.md#graceful-shutdown).
- `getCoreConnection()` and `onReservedEvent()` in `svelte-adapter-uws/client/core`
  let an [RPC-only client](./docs/client.md#rpc-only-clients) receive reserved
  JSON events such as `__rpc` without the topic runtime or the option code.
- `sessionGeneration()` in `svelte-adapter-uws/client` and `client/core` counts
  [explicit `close()` calls](./docs/client.md#sessiongeneration---tell-sessions-apart)
  without opening a connection.
- `platform.ready` is `true` while the worker takes traffic, as `/readyz`
  answers it. A readiness route of your own can wait for the boot warmup with
  it, which runs after `init` has returned.
  Update `svelte-adapter-uws-extensions` in the same step. Handing a platform
  from an older `bus.wrap()` to `bridge.activate()` fails at startup, because
  it does not carry the new member. The error names this update.
- `persist.store` of `createCrdtAuthority` can reject with `retryAfterMs` when it
  only has to wait, for example for a lease. The last edit of a visitor who left is
  then written after that time instead of 10 seconds, and `persistNow()` waits for it,
  so a server that stops does not lose it. See
  [the CRDT docs](./docs/plugins.md#crdt-documents-replicas-sync-persistence).
- `createCrdtAuthority` takes `maxUpdateStructs`, a limit for the items in a
  single client update. A larger one is refused with `UPDATE_TOO_COMPLEX`. Off
  by default.
- Seeded tests compare WebSocket delivery across client capabilities and
  check Smooth, cell and cursor frames against their decoded values.
- Set `wakeJitterMs` on browser connections to spread wake reconnects over
  up to 500 ms. The default still reconnects immediately.
- Client and server now compare their wire revision when they connect, so
  [builds with different formats](./docs/wire-compatibility.md) never read each
  other's data. An older tab reloads its page once. A newer tab retries until
  it reaches a matching server. The failure store names both revisions in
  `wireMismatch`. Tabs running next.99 are closed with code 1008 and need a
  manual refresh. A custom server that sends `welcome` to the bundled client
  must include `"wireRevision":1`, also in tests.

- `pendingSubscribe(ws, topic, land, { inHook, runsHook })` has two options for plugins with
  a function that an application may call in its `subscribe` hook, like `cursors.attach`.
  See [plugins](./docs/plugins.md).
- `afterServerGrant(ws, topic, serve, tap?)` from `svelte-adapter-uws/subscriptions`
  answers a client request once a `platform.subscribe` that is still running for the topic
  has its outcome. It drops the request when the socket closes or unsubscribes from `tap`.
  For plugins that keep their own store.
- Upgrade metrics now include live handshake counts, configured limits
  and recovery after a capacity refusal on the server and in tests.
- `websocket.upgradeAdmission` accepts `maxConnectionsPerIp` and
  `firstMessageTimeoutMs`. Both default to disabled. The built server
  warns once at startup if `maxConnections` leaves worker capacity unlimited,
  and the option and error docs note the `maxConnections * maxBackpressure`
  queued-write memory budget per worker.
- Register typed async cleanup with `onShutdown` from
  `svelte-adapter-uws/shutdown`. It returns a disposer and shares the built
  server's shutdown budget with existing process listeners.
- `platform.pressure.inflightRequests` reports live worker-local HTTP
  requests, including streams, until the response ends or aborts.
- `platform.deliverReceivedBatch(messages, options?)` delivers a received batch
  from an external bus to local subscribers in one batch frame per capable
  subscriber without charging local egress limits, re-relaying, or drawing
  from local sequence counters, while honoring per-entry `seq`, `epoch`,
  `jitterMs`, `compress`, and `coalesceKey`. Each subscriber gets only its
  topics. Legacy clients receive individual events without changing the
  framing for other clients. Payload getters run once before delivery.
- `platform.pressure` exposes `baseReason` before capacity protection and
  the live `protection` level. The effective `reason` and its transition
  callbacks keep their existing behavior.

### Changed

- Loading a module that is already in the Vite 5 development server costs
  less. Imports interrupted by an edit still recover from circular dependencies.
- For repeated server imports of the same URL on Vite 5, the adapter can
  reuse the module graph entry without an extra asynchronous lookup.
  Plugins can still redirect an already loaded URL through a [module
  graph subclass or prototype override](docs/development-lifecycle.md)
  and call the previous resolver from a replacement. A plugin that binds
  the graph's invalidation method and prevents extensions keeps Vite's
  normal URL resolution.
- Closing the Vite 5 server restores the loader and resolver even if a
  later plugin sealed the module graph.
- The Vite `watch.cwd` test now waits for both files to appear in the
  watcher before saving them, so a slow initial scan cannot miss the edit.
- The server logs once per process that a connection has reached `maxTopicsPerConnection`
  (100) of the presence plugin. It gets the messages of further topics, but nobody sees it
  in their rosters, and 0.5 had no such limit. See
  [the default changes](./docs/migrations/0.5-to-0.6.md#default-changes).
- Saving a CRDT document or answering a sync after typing takes less time. The
  server no longer visits every item to merge deletions before writing the bytes.
- On a first sync after an edit, the CRDT authority no longer encodes the whole
  document twice in the same format to answer a client with an empty state vector.
- When a tab is missing a small CRDT edit, the authority can send just that
  edit without encoding the whole document to compare sizes.
- Replacing one ordinary map value in a CRDT document is faster. The authority
  checks the update directly instead of decoding it twice.
- A client update that would take a CRDT document within a few hundred bytes of
  `maxDocumentBytes` can be refused with `DOCUMENT_TOO_LARGE`. These bytes are left to
  what another instance accepted at the same moment. `documentBytes` in a result of
  `admitUpdate` is what the document holds at most, `documentBytes()` the exact size.
- `maxClusterUpdateBytes` of `createCrdtAuthority` defaults to `maxDocumentBytes +
  maxUpdateBytes`, not `maxDocumentBytes`. An update that brings much content and
  deletes it again could be accepted by one instance and refused by the others.
- Binary WebSocket frames with ill-formed UTF-8 are dropped by the server and the
  client, which used to replace the bad bytes with U+FFFD. The connection stays open.
  Only a peer with its own encoder can send such bytes. See [the protocol](PROTOCOL.md#63-primitive-encodings-for-codec-authors).
- The README shows how to replace `@sveltejs/adapter-node`, first for HTTP and then with
  WebSockets on the same port.
- The docs, types and metric help say that `websocket.egress` limits only the
  publishing instance. The Redis buses have no such option and
  [still relay](docs/tenancy.md#external-bus-egress-configuration) a refused publish.
- The upgrade guides say that pages opened on 0.6 have to be loaded again after a
  rollback to 0.5, and how an app can [ask for it](docs/wire-compatibility.md#rolling-back).
- The migration guide says that the deprecated `failure.reason` works until the next
  major version, like every deprecated name.
- The protocol text allows the `gap` marker for every event a server lost on its own way
  to a topic's subscribers, not only for frames relayed between workers. The frame is
  the same.
- The authentication guide shows how to sign out and switch accounts, and the platform
  page names all seven pressure reasons in their order.
- A connection that keeps sending messages over a `messageAdmission` limit gets
  at most one `message-overloaded` notice a second for each reason and scope,
  no longer one for every refused message. The rejection metric still counts
  each of them.
- `platform.sendCoalesced` keeps up to 131,072 keys for a connection that does not
  take them, no longer 1,000,000. Past that the value queued first is dropped, and
  the client gets a [`__realtime.gap` notice](./docs/source-gaps.md#events-skipped-for-a-slow-client).
- `platform.requestTopic` arms one timer for a call, no longer one more for each
  subscriber.
- Rendered pages and JSON of up to 64 KiB are compressed with Brotli quality 2
  instead of 4, which takes less CPU for slightly more bytes. Larger ones, and
  gzip above 8 KiB, are compressed on Node's thread pool, so they no longer
  hold up other requests and WebSocket messages.
- The workers of a cluster share one copy of the static files held in memory. Each
  used to hold its own, up to 64 MiB.
- Transient presence fields such as `typing` stay set over a heartbeat, which used
  to clear them on every screen, and end with the tab that sent them last. An app
  that only ever sends `typing: true` has to [send `false` as well](./docs/plugins.md#field-level-updates-and-transient-fields).
- Throttle, debounce, presence grace, cursor settling and the deadlines of closing
  sockets use one timer for all entries, no longer one for each entry. On the fake
  timers of a test each entry still has its own.
- Rendered pages, endpoints and admin requests take less CPU time and memory:
  `event.request.signal` is the signal of the Request itself and no longer
  follows a second one. It now aborts too when the app kept only the signal.
- `platform.request()` documents that a timeout of 500 ms or more may end up to
  250 ms late in production.
- The cursor client's `move()` no longer reorders its list of recent topics on
  every pointer event.
- Encoding and decoding float64 samples in Smooth and cursor streams no longer
  allocates an object per sample. The bytes on the wire are the same.
- The [authentication guide](./docs/authentication.md) documents that the
  WebSocket cookie parser trims only ASCII space (`0x20`) and horizontal tab
  (`0x09`) from names and values in the header string it receives, regardless
  of the SvelteKit or `cookie` version an application resolves. U+00A0-padded
  names that reach the parser stay distinct from unpadded names even on
  SvelteKit 2 apps using `cookie` 0.6.x (override `cookie` to `^0.7.2` for the
  same behavior on SvelteKit 2 HTTP routes).
- Binary game frames are checked strictly. `game:1` and `game.fanout:1` accept
  only schema version 1 and a single `[event, data]` or `[event, data, id]`
  value with nothing after it, and a fan-out frame with a sequence number must
  use `0x04`. Other frames from custom peers written for an earlier 0.6
  prerelease are dropped, or answered with `game-denied` when the payload
  sent to the server decodes to something else. See
  [wire compatibility](./docs/wire-compatibility.md#custom-clients-and-servers).
- SSR render sharing now requires an unquoted positive integer `delta-seconds`
  value on every `s-maxage` directive and declines sharing whenever any
  `s-maxage` occurrence is zero (`s-maxage=0`), missing, quoted, or invalid,
  both alone and alongside `public` or another positive `s-maxage`. `public`
  alone, `public, max-age=0`, and positive `s-maxage` continue to share one
  in-flight render. Generated builds export `SSR_SHARING_CONTRACT` from
  `handler/ssr-dedup.js` so consumers can distinguish current and older
  generated sharing contracts.
- The Smooth decoder checks the minimum size of an update batch with integer
  arithmetic, even when the frame has an odd number of bytes left. General
  batches build dense result arrays as they decode.
- For heavy WebSocket traffic, consider terminating TLS at a
  [reverse proxy](./docs/proxies.md). Allow enough `websocket.maxBackpressure`
  for a snapshot and the steady stream of updates sent alongside it.
- CellSnap decodes wide records faster by reusing blank templates for
  repeated field names in single and grouped updates. Changed malformed
  layouts enter the ordinary-decoder backoff immediately. The wire format
  is unchanged. This adds 424 Brotli bytes to the Smooth client.

- Traced WebSocket messages start independent spans linked to the upgrade.
  Cluster relays preserve each publish's trace context. Policy-deferred
  operations keep their registration context, including explicit detachment.
  Set `trustTraceparent`
  to `'proxy'` or `'never'` to restrict incoming trace parents. The default
  `'always'` continues to accept valid browser traces.

- The [Vite dashboard](./docs/dev-dashboard.md) allows up to 32 live event
  streams per server. Slow readers skip snapshots while their output drains.
  When the browser sends fetch metadata, the dashboard accepts direct
  navigation and same-origin requests.
- [Forwarded protocols and ports](./docs/http.md#forward-the-public-origin)
  accept literal `http` or `https` in any case and decimal ports from 0 to
  65535. A percent-encoded scheme such as `%68ttps` now answers 400 on SSR
  requests, as the WebSocket origin check already refused it. Hexadecimal
  IPv4-mapped proxy ranges require a prefix of 96 to 128 and refuse startup
  otherwise. Dotted IPv4-mapped addresses still accept IPv4 prefixes.

- Connections using flow control retain the grant count on the server.
  The queue and deadline live only on the client. Built-in capability names
  share storage across sockets while each socket keeps its own set.
- With `authorizeDelivery` installed, a production publish visits the topic's
  subscribers instead of every local connection. The policy sees a copy of
  plain object data taken before serialization, so the frame is not parsed
  again.
- `sendWire` and `sendWireBatch` reuse a frame buffer for synchronous native
  sends with the smooth and cursor codecs. Wrapped transports and deferred
  deliveries still receive their own bytes.
- `platform.metrics` is never `null` and `platform.metricsSnapshot()` always
  resolves to a Prometheus document across production, `createTestServer`, and
  the Vite dev server. When neither `websocket.metrics` nor
  `platform.setMetrics(registry)` is configured, the adapter lazily creates a
  built-in Prometheus-compatible registry on first use and includes custom
  instruments registered on it in `platform.metricsSnapshot()`. Applications
  that never touch metrics pay nothing. Code that previously checked
  `platform.metrics === null` or `await platform.metricsSnapshot() === null`
  to treat metrics as disabled now sees the built-in registry active.
  `websocket.metrics` and `platform.setMetrics(registry)` continue to replace
  the built-in registry (refusing with an error if instruments were already
  registered on the built-in registry).
- The server warns once at startup when `PROXY_PROTOCOL`, `WS_DEBUG`,
  `RESTART_ON_STATE_DIVERGENCE` or `SSL_WATCH` holds anything but `0`, `1`,
  an empty value or the word for its default, such as `PROXY_PROTOCOL=true`
  (still off) or `SSL_WATCH=false` (still on), and when
  `RECONNECT_DISPERSAL_MS` falls back to 5000. The values mean what they
  meant before.
- A response body handed over in several ready chunks is sent complete, with
  `Content-Length` and under the usual compression rules, up to 1 MiB. It
  used to stream uncompressed after the second chunk for requests with
  credentials and for methods other than GET. Requests with credentials stay
  uncompressed unless `compressCredentialedResponses` is on. Bodies that wait
  for a chunk and event streams still start at once.
- With `precompress`, the build also writes zstd (`.zst`) files beside the
  Brotli and gzip ones. Static files, rendered pages and API responses answer
  `Content-Encoding: zstd` to clients that prefer it or do not take Brotli.
  This needs Node 22.15 or 24; older versions keep Brotli and gzip.
- Static files over 4 MiB, and files beyond 64 MiB in total per worker, are
  read from disk on each request instead of being held in memory. Keep the
  build directory in place while the server runs: a file that was replaced
  meanwhile answers `500` until the server restarts, and is named in the log.
- With WebSocket compression on, text frames under 256 bytes and binary
  frames under 512 bytes are sent uncompressed, also with `compress: true`.
- Cursor and Smooth write short sequences of packed numbers without
  allocating a temporary byte view.
- Smooth reuses numeric stream lookups for consecutive updates in the
  same row of a group. Each update still returns its own state object.
- An application loads only the parts of the browser client that it uses.
  Sending, server requests, the stores for overloads, refusals, revocations
  and dropped messages, binary ingress, clock sync and codecs come in only
  with the names that use them, and binary topic frames have a small reader of
  their own. Behaviour, names and the wire stay the same.
- A page that only shows `status` no longer loads the topic code because
  another page of the application uses it. Next to a page with `connect()` it
  loads about 9 KB of the client in a SvelteKit 3 build. That was 12 KB in
  0.6.0-next.99.
- `status`, `on`, `crud` and the client of the CRDT plugin are smaller than in
  0.6.0-next.99. `connect`, the full client and the other plugins are larger,
  because of what is named below the table. A test holds each of these entries to its recorded Brotli size
  plus 2%:

  | Browser entry | 0.6.0-next.99 (B) | Now (B) |
  | --- | ---: | ---: |
  | status | 5800 | 5496 |
  | connect | 12415 | 13178 |
  | connectCore | 7187 | 8205 |
  | on | 11045 | 10566 |
  | crud | 11700 | 11319 |
  | namespace connect + status | 12617 | 13316 |
  | full client | 14806 | 16194 |
  | presence/client | 12009 | 13723 |
  | replay/client | 11831 | 12103 |
  | crdt/client | 6685 | 6665 |
  | crdt/channel | 36845 | 41370 |
  | crdt/sync | not there | 22042 |
  | cursor/client (eager) | 18962 | 22660 |
  | smooth/client | 24761 | 33797 |

  Added since next.99: the client recovers subscriptions and queued sends
  after a page was suspended or slept, and checks the wire revision. Smooth adds compact acknowledgements, numeric and
  cell decoding, and atomic grouped updates. Cursor validates a whole group
  before accepting its dictionary changes. A read-only CRDT channel can
  replace local drafts with the server snapshot. Connections that no
  `connect()` call opened omit five debug notices about overload, revocation,
  binary ingress, permanent closure and dropped sends.

- Smooth reuses numeric streams in groups that also change literal fields.
  A truncated group leaves the previous values and field types intact.
  Acknowledgements with one changed label avoid an intermediate byte copy.

- Smooth reuses numeric field order across grouped updates, reads packed
  numbers a word at a time and sends short integer stops in the existing
  stream when that saves bytes. An incomplete group still rolls back.
- Smooth encodes updates and groups faster again: the fields of a state are
  listed by the engine instead of being collected one by one.
- All Smooth channels of a page run in one `requestAnimationFrame` callback, so
  Svelte renders the page once per frame and not once per channel. `requestFrame`
  on `createSmoothChannel` puts them into a frame callback of your own.
- The Smooth client takes the entries of a batch without building an event for
  each. A cell batch of 32 entities takes 30% less time and a third less memory.
- The Smooth client releases an entity's cached field list on removal
  or dictionary eviction, even if the old streams are still in use. It
  also discards temporary streams and keeps the previous field order
  when it rejects an incomplete group.
- The Smooth client can use the fast group decoder even when an entity
  enters, leaves, returns, sends a plain position or introduces a field.
  Later entries can use the new field name in the same pass. When the
  same entities update the same fields, it reuses their field lists,
  even on the first repeat after an existing field resumes changing.
  Reading numeric changes skips two empty lists. The additional
  decoder changes add 373 Brotli bytes to the Smooth client.
- Several new entities in a Smooth group can reuse IDs from a full
  dictionary without making the client read the earlier entries again.
  This also works for IDs left by removals when the new states fit.
- An installed `setOperationalEventSink` now receives startup, readiness,
  TLS renewal, cluster and shutdown messages as structured `info` events.
  Without a sink the runtime keeps its existing console output.
- CellSnap reuses a bounded scratch buffer and writes structured updates
  directly into each frame. Encoded payloads still own their bytes.
- `replay.publish()` returns a `ReplayPublishOutcome` directly. Replace
  boolean checks with `result.outcome`. A platform throw, including a payload
  serialization failure, returns the original `error` with an uncertain
  delivery result. Only `storage-rejected` permits a local fallback.
- `replay.publishOutcome()` and the `publishOutcome` flag in `features`, both
  new in next.98, are removed. Call `replay.publish()` instead. It returns
  the same outcome.
- Static and prerendered files carry an entity tag computed from their
  content, so unchanged files keep answering `304` across builds.
  `Last-Modified`, `If-Modified-Since` and `If-Unmodified-Since` are off by
  default. Set `staticLastModified: true` to use file dates. After the
  upgrade, clients fetch each mutable file once.
- Replay buffers expose a frozen `features` record. Check
  `replay.features?.callerSeq === true` on the provider handling the write.
- `connect({ retryDenied: ['INTERNAL_ERROR'] })` retries temporary
  subscription failures up to three times. By default only `RATE_LIMITED`
  retries. Permission denials remain final and every denial reaches `denials`.
- The client preserves game input ids. Lease deadlines use a monotonic
  clock. Cursor workers honor drain notices, terminal close codes and
  liveness. Cursor decoding commits only complete frames.
- WebSocket batches split at the 1 MiB boundary. Each event keeps its
  jitter window and order within the batch.
- `createCommandBundler` accepts `send`, `maxBatch`, `flushIntervalMs`,
  `absolute` and `redundantCommands`. Pair it with `smoothCommandV2IngressCodec`.
  Keep command ids increasing across remounts on the same binding.
  The authority ignores duplicate or older ids.
- The Smooth client exposes `mode`, `sample()`, `forEachRemote()`,
  `SmoothRenderMode`, `SmoothRemoteVisitor`, `SmoothLocalSample` and
  `SmoothSample`. With `onFrame` attached, `sample()` reads the current
  view without advancing playback or flushing commands. Prediction can
  reuse an acknowledged command slot.

- Smooth updates, acknowledgements and cell batches support application
  state bytes. An acknowledgement sends only the fields that changed. Cell
  updates can share a timestamp. `createCellWireCodec` accepts
  `numericIds: true` to send entity ids in place of keys and
  `fullTimestamp: false` for two-byte timestamps. Upgrade clients and
  servers together when moving from an earlier 0.6 prerelease.
- A Smooth command binding uses an absolute first id until the preceding
  command batch is acknowledged. Use `sendAction` and `onAction` for the
  application-defined action on the version 2 command binding.
- The `Shoot` names that this action had in next.98 and next.99 are removed.
  The wire bytes are unchanged. Three uses fail without an error: an
  `onShoot` handler logs one warning and is never called, `msg.op === 'shoot'`
  no longer matches a decoded command, and the old constants read through
  `import * as` are `undefined`. Replace every name:
  - `onShoot` with `onAction`, `sendShoot` with `sendAction`
  - `op: 'shoot'` with `op: 'action'`, when encoding and on decoded commands
  - `encodeSmoothShootV2` with `encodeSmoothActionV2`
  - `CMD_OP_SHOOT` with `CMD_OP_ACTION`, in `plugins/smooth` and
    `plugins/smooth/client`
  - `CMD_SHOOT_FLAG_ID`, `_XY`, `_ANGLE` and `_DATA` with `CMD_ACTION_FLAG_*`
  - the types `SmoothCommandV2ShootMessage` and `SmoothCommandV2ShootOptions`
    with `SmoothCommandV2ActionMessage` and `SmoothCommandV2ActionOptions`
- A smooth channel sends commands only after the first sync of an open
  connection. Until then it keeps the newest 256, and `resync()` does nothing.
- Smooth push consumers own frame advancement while attached. Use pull mode
  to drive sampling from your own frame loop. The authority's opt-in
  `drain({ reuse: true })` lends a read-only view until the next drain.
  Copy entries you retain. Ordinary drains still return detached results.
- Reliable binary CRDT updates use `crdt.update:1`. The client transport
  can provide `ingress` and `canSendBinaryUpdate`. Pending edits are
  accounted for separately so unrelated changes can proceed without
  rebuilding the integrated document.
- Presence shares field updates across subscribers using opcode 4 in
  schema 1. Use `PRESENCE_CAPABILITY` and `PRESENCE_SCHEMA_VERSION` in
  place of the earlier prerelease's version 2 constants.
  `createPresenceWireCodec()` has no `state` any more.
- Logical subscriptions are indexed by topic. The server groups eligible
  writes to one socket and reuses the connection data read on ingress.
  Cluster relays copy pending data in blocks and drain contiguous frames.

- An in-memory replay requested with a stale epoch ends with `rehydrate`
  and the current epoch. Reads before the first publish retain the epoch
  returned by replay. The `onReplay` store keeps its `truncated` signal.

- The application upgrade guide covers installing all three 0.6 packages
  together, checking the native dependency and restoring a previous build.
  The README links directly to the packaged operations guide.

- Concurrent requests sharing one public render also share the compressed
  bytes for each negotiated encoding. Each request keeps its own headers.
- Programmatic subscriptions take effect before the returned promise
  settles when no hook, prefix check or pending grant delays the join.

- In Vite development, a failed initial handler load reports a load error.
  Another request can retry after cleanup and a short backoff.
- Stateless codecs with `shared: true` can register topic prefixes through
  `registerWireCodec(prefix, wire)`, `sharedPrefix` or `sharedPrefixes`.
  The longest of up to 128 prefixes per worker wins. Late registration
  preserves existing subscribers. Conflicting capabilities fall back to JSON.
- Treat the updates and payloads passed to batch encoders as read-only.
  Subscribers can now share those inputs.

- Numbered live messages carry their replay generation in JSON and binary
  without a separate handshake. Upgrade clients and servers together.

- The envelope prefix cache holds up to 8,192 topic and event pairs.
  At capacity a busy new room can enter before the next sweep. A pair whose
  topic and event exceed 512 characters together is not cached. Raw socket
  publishes reuse the original publish function captured on the connection.

- A stateful codec that declines a publish can use native JSON fan-out.
  This path reports the native result to `publishOutcomeHook`. Client
  topic metadata is refreshed when the codec registry changes.
- The provisional datagram specification defines redundant command batches
  and self-contained acknowledgements. Each acknowledgement identifies the
  last command applied to the sent state. This is a specification change only.
- Shared binary egress charges count the encoded topic id. When a stateless
  publish skips JSON, topic rates use the binary frame charge once per
  message. Ordinary JSON rates still use UTF-16 code units.
- Smooth updates skip the removal scan when every visible field survives.
  Compact strings and numeric streams use fewer intermediate allocations.
- The Vite plugin builds tracing, waiting room and primary initialization
  modules with the server. Without the plugin, builds explain how to add
  it if esbuild is unavailable.
- `vite` is an optional peer dependency (5 to 8), which the types in
  `svelte-adapter-uws/vite` need under strict pnpm and Yarn Plug'n'Play.
  Without the Vite plugin, a build that bundles server modules loads
  `esbuild` and `vite` from the application when the adapter cannot reach
  them, and falls back to `process.env` for the environment when the
  application has no `vite`.
- Installing the adapter no longer runs a native check or requires pnpm
  build script approval. Client-only projects and builds that select another
  adapter need no opt-out. The adapter and generated server report missing
  or incompatible binaries at build time and startup with recovery steps.
- The adapter now installs uWebSockets.js from GitHub (v20.72.0 by default).
  Applications can select their own compatible version. An entry for it that
  is left in your `package.json` counts, which next.98 and next.99 ignored:
  remove it or use v20.69.0 or newer. The start warns about an
  older one, which can stall large downloads. Unlike next.98 and next.99, a
  fresh server install needs GitHub access. Use svelte-adapter-ws if your
  network blocks GitHub.
- Moving to uWebSockets.js 20.72 changes how the native HTTP parser handles
  malformed requests and streaming:
  - **Malformed `Host` headers**: an empty `Host` or one containing a space,
    control character, `,`, `@`, `/`, `?`, or `#` is now refused on every
    route (built assets, prerendered pages, probes, the waiting-room holding
    page, WebSocket handshakes, and deployments using `ORIGIN` or
    `HOST_HEADER`) with the library's HTML `400 Bad Request` page and a closed
    connection, without draining a request body. Hosts containing a backslash,
    a malformed `%`, or an invalid port still receive the adapter's own `400`
    on header-reading lanes.
  - **Ambiguous framing across all routes**: empty or non-chunked
    `Transfer-Encoding`, `Transfer-Encoding` alongside `Content-Length`, an
    empty `Content-Length`, or two `Content-Length` headers with different
    values now receive the library's HTML `400` page and a closed connection
    on SSR, admin (replacing the JSON `{"error":"bad request"}` body),
    authentication, WebSocket handshakes, built assets, prerendered pages,
    health probes, and the waiting-room holding page and admission poll.
    Non-empty non-chunked `Transfer-Encoding` is intercepted by the route
    framing guard before serving (never flushing `200`), whereas for empty
    `Transfer-Encoding`, empty `Content-Length`, and differing repeated
    `Content-Length` on non-reading serving lanes whose response exceeds the
    16 KiB cork buffer, the handler flushes the `200` before the parser
    appends the native `400` page and closes the connection; pipelined
    followers never run. An identical repeated `Content-Length` is still served
    on non-reading lanes.
  - **HTTP/1.0 and oversized headers**: HTTP/1.0 requests now return `400`
    instead of `505`, and header blocks over the limit or over 100 headers
    return `400` instead of `431`. A header line with an empty name, which next.99
    served, now returns `400` as well. Operators alerting on
    `505` (such as nginx before 1.29.7 with its default `proxy_http_version 1.0`,
    or HAProxy's default `option httpchk`) should watch for `400`.
  - **Raw target bytes and `OPTIONS *`**: raw target bytes outside visible
    ASCII (`0x21`-`0x7E`) now receive the native HTML `400` page and a closed
    connection without draining the body. `OPTIONS *` now reaches the adapter
    and receives the adapter's `400 Bad Request` (keep-alive, body drained up
    to 8 MiB) instead of `505` on both the built runtime and `createTestServer`.
  - **Metrics and tracing visibility**: requests rejected by the native parser
    before the adapter runs (malformed `Host`, `Transfer-Encoding` beside
    `Content-Length`, HTTP/1.0, oversized headers, raw target bytes) do not
    increment `http_requests_total`, `http_request_duration_seconds`, or
    `upgrade_rejected_total` and produce no traces or `WS_DEBUG` logs.
    Post-handler framing refusals count as `http_requests_total{outcome="aborted"}`
    on header-reading refusing lanes and for non-empty non-chunked
    `Transfer-Encoding` on every route, and as `outcome="ok"` on built-asset,
    prerendered, probe, and holding-page lanes for empty `Transfer-Encoding`,
    empty `Content-Length`, and differing repeated `Content-Length`.
  - **Dedicated WebSocket compressors and chunked responses**: configured
    `DEDICATED_COMPRESSOR_*` sizes above 3 KB are now honored (20.69 ran all
    dedicated compressors at 3 KB, so higher sizes now use the documented
    per-connection memory and compression window), and chunked HTTP responses
    now flush each chunk complete with its trailing CRLF.
- Documentation tests compile the examples directly from Markdown and run the
  marked examples against the packed package. On Windows they use the system
  tar executable under both PowerShell and Git Bash.
- The adapter reports its own supported versions and wire revision. Test
  local package combinations with `npm run siblings` in the consuming project.
- Metric label tests follow instrument registrations. Frame-copy tests check
  data flow and prototype writes without requiring source hashes.

### Fixed

- The delivery-scope source audit now distinguishes a one-call startup wrapper
  from a callback that can repeat within one operation.
- The presence checks now verify both leaves when a delayed departure
  shares a publish timer with another member's join.
- Vite 5 now respects a plugin's redirect of an already loaded server module
  when it copies the graph's property descriptors to a subclass.
- Vite 5 starts and reloads WebSocket handlers when an earlier plugin
  prevents extensions on the module graph, including through a transparent
  proxy. If server configuration fails, the adapter releases its shared
  hooks before reporting the error. A replaced server cannot reinstall
  them when an earlier configuration read finishes.
  [Development lifecycle](./docs/development-lifecycle.md#understand-blocked-requests-on-vite-5)
  explains how the adapter tracks interrupted imports in this case.
- Strict TypeScript imports of `WebSocket` in the development checkout now
  use SvelteKit 3's typed `cookie` dependency. The root override had forced
  the untyped 0.7 release on SvelteKit.
- Documentation examples that use namespace imports now fail the code check if
  a member appears only in comments, in types or in another module.
- The [presence guide](./docs/plugins.md#repeated-joins) and option reference now
  explain which joins wait or drop when a page requests more than 4,096 rooms
  at once. The default 100 rooms still fit in one burst.
- The Vite lifecycle check now verifies that each live socket runs its own
  unsubscribe hook and that a delayed close hook cannot remove a topic again.
- The cursor handle tests close their last shared connection so its
  activity timer cannot start a reconnect in another suite.
- The Smooth socket tests close their clients before another test can
  inherit a reconnect. The roster checks pause only their own socket.
- The Vite lifecycle check now verifies the original shutdown error when
  another writer makes a handler property nonconfigurable. It also checks
  that the replacement shuts down cleanly.
- Browser tests now verify video byte ranges even when the browser cannot decode the WebM fixture.
- Browser tests now report each server's startup stage and wait for the
  production initialization hook. A slow Vite import on a busy Windows
  machine can take longer than the previous 30-second startup limit.
- The multipart upload test now allows for server startup and 600 edits on a busy machine and checks every intermediate document.
- The direct TLS upload test now checks each unread request queue and the server's
  memory after the first read pass. A Windows client on the same machine can send a
  whole upload in that pass, before a pause can take effect.
- A Smooth channel keeps peers that arrive during a live resync and keeps later
  departures removed. The sync roster no longer replaces those newer changes,
  whether the channel rebuilds after `resync()` or resumes on a surviving socket.
- A live Smooth resync now applies the socket's actual receive order: updates
  and removals before the reply yield to its roster, even through an awaited
  RPC reply. Tracking the order leaves application events and sync replies
  unchanged, including their own keys when copied with `Object.assign`.
  A status event with the same fields as an empty RPC roster no longer
  changes which peer updates survive a copy of that roster.
  An older request that answers last no longer changes the order of a
  copied empty roster with a distinct reply header.
  The client builds the interpolation batch in the same pass that decodes
  the roster and leaves out rows superseded by later frames.
  A decoder that starts a fresh sync during refocus no longer loses updates
  for that request. Destroying the channel from the decoder stops the
  current roster and releases the subscription even during its first replay.
  Browser builds that omit Smooth can drop the roster tracking code.
- A cell-batch departure buffered behind a live Smooth sync reply now removes
  a peer first named by that reply or placed in another cell before it.
  A newer placement still protects a peer from a stale departure. Other
  updates in the same batch still reach the channel.
- Firefox recovers from longer outages without repeatedly queuing
  WebSocket handshakes while the server is unreachable. The client
  checks the same origin over HTTP only after a failed handshake, including
  when a full WebSocket URL omits the trailing slash.
  Slow connection refusals on Windows no longer trigger a WebSocket
  attempt on every HTTP timeout. When Firefox reports that the page
  blocks the check or the browser lacks the HTTP APIs it needs, the
  client continues with ordinary WebSocket retries. Other browsers skip
  the reachability checks without repeating browser detection on each retry.
- Test runs in containers with limited memory build fewer fixture variants
  at once. Three cold builds could exhaust a 2 GiB container.
- The waiting-room browser tests build their own copies of both servers.
  Rebuilding the same fixtures with Vitest no longer removes their entry
  files. The browser launchers also handle a literal `#` in a directory name.
- The second and every later renewal of a certificate while the server runs no longer crashes
  it. HTTP connections opened since the first renewal used memory that uWebSockets.js frees
  with the old certificate. The server now closes them first, and waits up to 10 seconds
  for open answers. WebSockets stay connected. See
  [certificate renewal](./docs/environment.md#rotate-tls-certificates).
- The cross-repository check has two hours to run all three unit suites
  in sequence. The previous hour could expire before the last suite finished.
- The external link check spaces requests to each site and fails if HTTP 429 leaves a link unchecked.
- A page still open from 0.5 no longer shows a [gap notice](./docs/source-gaps.md#pages-from-before-an-upgrade)
  as data. After a short interruption of Redis a flag turned into an object and a list
  got a foreign row, until the page was loaded again. A client of your own that sends a
  `hello` now has to list `relay.resync:1` in it to get these notices.
- The cursor cluster test checks the paused viewer's queue before moving
  and verifies that the viewer catches up after two skipped moves. Windows
  can accept the first write even while the viewer has stopped reading.
- `crud()` no longer fills empty slots in the starting list when an `updated`
  event has no key.
- TypeScript accepts the codec of `createCrdtWireCodec()` in `platform.publishWire` and
  `platform.sendWire` without a non-null assertion. A call with `binary: false`
  returns `null`, and a boolean chosen at runtime still requires a check.
- `crud()` no longer loses rows when its starting data has an empty slot, `null` or
  `undefined` in it.
- A cursor tracker with `viewport` or `backpressure` that is no longer used leaves nothing
  behind. Without `CLUSTER_WORKERS` each one left a small entry until the process ended.
- The cursor test checks snapshots both before and after a queued move
  goes out. Opening a connection can take longer than the flush interval.
- `SIGTERM` and `SIGINT` stop a server while the `init` hook of `hooks.ws` never finishes. It used
  to stay until it was killed, a cluster until `SHUTDOWN_TIMEOUT`. Now `init` gets up to 5 seconds,
  then the server stops with exit code 0 and leaves out the `shutdown` and `dispose` hooks. A
  migration in `init` can ask for more time. See
  [a stop while `init` runs](./docs/environment.md#a-stop-while-init-runs).
- A graceful stop waits for the rest of answers of up to 64 KiB too. A visitor on a
  slow line got them cut off, while larger ones arrived whole.
- On Windows, a visitor who has not read an answer yet still gets it after the server has
  stopped. Without `CLUSTER_WORKERS` the server left its connections open when it
  exited, and Windows resets those, which throws away what was not read.
- `http_requests_total` and `http_request_duration_seconds` count files, pages and
  endpoint answers over 64 KiB and streams with a `Content-Length`. Only the ones a
  visitor broke off were counted, so error shares read too high.
- The queue example that sets `maxPendingTotal` also sets `maxSize`. Without it one key
  could take every waiting place, and pushes for all other keys were refused.
- The smooth authority guide explains how the first frame after a pause
  can show motion past a stop while the last repeated position awaits delivery.
- The guide for `ctx.rng` in smooth entities says that the page knows its numbers in
  advance. With `svelte-realtime`, draw dice, loot or damage on the server in
  `onTick`, `onHit` or a `live()` function.
- A page that shows cursors or members only after the server has put it in the room with
  `cursors.attach` or `presence.join` sees the people at once. It saw nobody for up to
  30 seconds. `platform.checkSubscribe` takes the channel of a plugin as `tap`.
- A page still open on 0.5 gets the cursor list and the presence list again when it reconnects
  to a 0.6 server that accepts its subscribe to the topic. It asks before it subscribes and
  got no answer, so every person was there with an old cursor and a new one.
- A page that unsubscribes from a topic no longer ends a join that the server made with
  `ws.subscribe(topic)`. Without a `subscribe` hook the page got no events of that topic
  any more until it connected again. End it with `ws.unsubscribe` or `platform.unsubscribe`,
  see the [migration guide](./docs/migrations/0.5-to-0.6.md#end-topics-that-server-code-joined).
  A join your `subscribe` or `subscribeBatch` hook makes for its topic still ends with the page.
- A CRDT document that stays open for long no longer counts bytes toward
  `maxDocumentBytes` that are not in its stored form. Edits that fit were refused.
- An open CRDT document no longer sends all its deletions both ways with every background
  sync. For a rich text after 5,000 edits that is 234 bytes instead of 11 KB, every 30
  seconds and for each tab.
- `denials` and the browser console no longer report the refusal of a subscribe that
  the page released before the answer came. A visitor who left a room and came back
  while the first request still waited was shown an error, although they got in.
- A `subscribe` hook may call `cursors.attach()` for the topic it is deciding.
  `attach` runs that hook to check the topic, so the hook ran itself about 2,000
  times for one subscribe, filled the log and refused the topic with
  `INTERNAL_ERROR`. It now runs once for the subscribe and once for the check.
- The members of a group no longer keep an entry for a visitor who left while the
  `subscribe` hook still waited, or whose connection may hold no further topic.
- `postureExport` no longer deletes a file or link that is already at its path. The
  servers built with 0.6.0-next.87 to 0.6.0-next.99 did that at each start and stop; 0.5
  has no such option. Only a socket that no process serves any more is replaced. When
  another server listens there, the new one leaves it alone and takes the path over once
  that server stops. See [adapter options](./docs/adapter-options.md).
- The client no longer reconnects without a pause when `maxReconnectInterval` or the delay
  a draining server asked for is above 24.8 days, the longest a browser timer can wait. It
  now waits that long.
- Browser tests now check cursor motion on the main thread when the browser cannot transfer a canvas to a worker.
- The canvas reuse test now waits for the first cursor to paint before removing the canvas.
- The canvas fallback of the cursor plugin no longer fills the cursor list again when the
  `viewport` getter took the canvas down, and a cursor worker sends its first viewport at
  once.
- With no reconnect attempt left, `failure` keeps the reason of a server that has just
  closed the connection, for example code 4401. When the network or the tab came back
  before the close event, it said `EXHAUSTED` without a code.
- `decodeBinary` of a smooth channel with cells is no longer called for the last entity of a
  frame that has bytes left over. Such a frame was already dropped afterwards.
- A replay buffer whose first row was sent before the publish threw no longer gives a later
  row the same epoch and number, when another row was published during that call. A client
  with the first row was told that it had everything. The same holds when the buffer
  publishes through a wrapper that copies the data or renames the topic, after a page load
  has read the epoch, and a cleared topic of such a wrapper is no longer called complete.
  The server moves a cleared topic of such a wrapper to a new epoch when more than 4,096
  others were cleared after it and no client is subscribed to it.
- `createRateLimit` no longer refuses or bans clients that stay below the limit. Short
  windows could last up to a second too long: 10 messages per second banned a client that
  sent 8. Outside a ban `resetMs` is never above `interval`.
- Smoothed entities and cursors are no longer drawn later after a pause in which nobody
  moved. The pause used to count as an interval between two updates.
- A WebTransport server that accepts the stream and never sends `welcome` now gets
  a close record with code `1002` after ten seconds, and the client connects again.
  It used to see the session end after 15 seconds, without a code.
- `ws.end(code, reason)` with bytes whose `ArrayBuffer` was transferred away closes
  with the code alone. It threw and left the connection open.
- Topics, events and coalescing keys that begin with U+FEFF keep it on the way to the
  other workers, so their subscribers there get the message.
- Binary presence frames with bytes after the last roster are dropped, like those
  of the other plugins.
- CRDT documents whose store keeps failing no longer fill the memory. A minute after the
  last visitor left they take [a 128th of the heap limit](./docs/plugins.md#crdt-documents-replicas-sync-persistence)
  at most, past that the largest are dropped and reported. They also no longer keep a
  process alive that has nothing else to do. A store that never answers needs a timeout
  of its own.
- A CRDT document that is edited while its store hangs no longer queues a full copy for
  each save, about 1 GB an hour for a document of 0.9 MB. Only the newest state waits.
- `persistNow()` of `createCrdtAuthority` lists a topic in `dirty` while a newer write of
  it is under way. It answered `ok: true` without the newest edits.
- A smooth channel draws the others as late for a user who moves as for one who only
  watches: twice the interval between position updates. Acknowledgements of the user's own
  commands used to count as well and shortened the delay to 32 ms, which made the others
  jump. Set `interpolationMs` to choose a shorter delay.
- The `init` and `shutdown` examples in the type comments run as they stand. They called
  two functions that `svelte-realtime` does not have, and the server did not start.
- The [upgrade guide](./docs/migrations/0.5-to-0.6.md) also names the home page rendered at
  every start, the requests that the new HTTP parser refuses, the shorter errors of
  channels, queues and locks, and what a page left open on 0.5 does.
- The client guide shows how to type a topic, as in `on<Todo>('todos')`. Two of its first
  examples fail in a strict TypeScript component.
- A presence member keeps receiving joins and leaves when its own subscribe to
  `__presence:{topic}` is refused, and gets them back with its next subscribe after
  `platform.unsubscribe` took a waiting one away. It stayed listed without them. A page
  that is let into that channel just after it left presence is no longer refused.
- A room revoked at the moment its presence or cursor snapshot request was allowed no
  longer leaves the presence channel open, nor sends the cursor list.
- A caret stored with `anchorRange(5, 5)` of a collaborative text stays a caret when others
  type there. It came back as a selection of their text. Offsets given backwards resolve
  like the same range forwards.
- An `async` callback that rejects no longer ends the server process: `onCommit` of every
  publish method, `onPressure` and `onPublishRate`, the groups callbacks, `onEvict` of the
  rate limiter and the smooth authority, `onDrop` of the queue and `onError` of the CRDT
  authority. It is reported or counted like a throw. So is one from `attribution` or from
  the filter of `sendTo` or `adviseReconnect`, which must be synchronous. `runSimSwarm()`
  waits for `onResult`.
- A client that asks for a topic while `platform.subscribe(ws, topic)` still waits for a
  subscribe hook gets the outcome of that call. It was refused with `FORBIDDEN` for good,
  so a page behind an `upgrade` hook could miss a topic granted in `open`. A presence or
  cursor snapshot request waits the same way.
- `vite dev` handles an application message before an unsubscribe that was sent after it,
  as the built server does.
- `latest()`, the `.scan()` of a whole topic and of `onReplay()`, and `once(topic)` leave
  out source-gap notices. After a short Redis interruption a chat list showed an empty
  row. A reducer on a 0.6 prerelease that read `event.sourceGap` moves that to `on(topic)`.
- `runSim()` with one worker gives the same frames for the same seed on every run in one
  process, also when the handler publishes through a replay buffer. The second run found
  the topic used by the first and sent other frames.
- After `platform.bumpTopicEpoch()`, a replay buffer that publishes through a wrapper
  with only `publish` agrees with the server again at the next publish, as it does
  through the platform. Later subscribers of the topic were sent to a full reload.
- The `message` hook in the README passes `svelte-check` in a new TypeScript app.
- After a `publish` wrapper given to `replay.publish()` has thrown, the buffer and the
  server name the same new epoch. Clients that subscribed later were sent to a full
  reload until the topic was cleared.
- When the in-memory session store is over `maxEntries`, it evicts the session that went
  unused longest. It evicted the oldest one, also while its user was active. `drain()`
  of the queue plugin works without its object, as in `const { drain } = queue`.
- A message on a topic that the replay buffer had dropped past `maxTopics` no longer makes
  every page showing the topic load its whole list again. The topic
  [keeps its number and epoch](./docs/plugins.md#more-topics-than-maxtopics) for 24 hours and
  goes on from there. Only a client that missed a message loads again. A topic numbered with
  `{ seq }` refuses lower numbers during that time. The buffer warns once when dropped topics
  keep getting messages, because `maxTopics` is then too small.
- `replay.since(topic, seq, epoch)` answers `null` when the buffer has lost a message after
  `seq`, also because the topic had more than `size` messages. It returned the rest without
  a sign. Without an epoch it answers as before.
- With `createTestServer`, replay recovery works on every server of a test file. From
  the second one on, a client lost its first recovery when a server before it had
  used the topic with another buffer.
- Tracing shows failures. A span whose operation threw and an HTTP span with a 5xx
  answer get the error status, and HTTP spans carry `http.response.status_code`. A
  page request no longer writes a second, empty `adapter.http.prerendered` span. The
  [OpenTelemetry recipe](./docs/platform.md#distributed-tracing-with-platformtrace)
  links messages to their connection.
- A shutdown answers nearly all requests that arrive while the server stops listening.
  Those connections were reset, and a proxy without a health check, such as the free
  nginx, turned a form into a 502. A stop takes 20 ms longer, on an overloaded
  server up to 2 seconds, but at most a quarter of `SHUTDOWN_TIMEOUT`.
- A request whose body ends while the server shuts down gets its answer. The server
  waited for the body, then closed the connection before the answer had left.
- A connection that the adapter itself refuses after an `upgrade` hook that waited,
  for example because `attribution` threw, now ends at once. The client saw the
  close frame, but the connection stayed open for up to ten seconds.
- A client learns at once that `ws.end()` inside a `ws.cork()` ended its connection,
  also from a timer or after an `await`. It could take 16 seconds. The `close` hook
  then runs when the cork is over.
- A client learns at once that the `open` hook ended its connection, with code and
  reason. After an `upgrade` hook that waited for something, browsers heard of it
  two seconds late. The `close` hook then runs after the `open` hook.
- A container that runs `node build` as its first process with `CLUSTER_WORKERS` is
  restarted when a worker hangs or has used up its restarts. The server could not
  kill itself there and went on with connections that hang. See
  [Deploying with Docker](./docs/docker.md).
- Six alerts of the shipped Prometheus rules fire at the first event of their
  counter, not only at the second: state divergence, relay quarantine, refused
  relay frames, both assertion alerts and resource growth. In a cluster the counts
  of a worker that ends itself survive, so a fatal assertion is visible. Copy
  [`rules.yml`](./examples/observability/rules.yml) again; it now needs Prometheus
  2.42 or newer.
- With three or more workers, or after a worker has ended, the `_sum` values and
  fractional counters of `platform.metricsSnapshot()` no longer fall by a rounding
  error, which Prometheus read as a restart and showed as a peak.
- A page that catches up through the `resume` hook no longer gets the same messages
  again at the next interruption, and no longer loses messages later on. The client
  counts replayed messages once the server has answered. A `subscribed` answer may
  leave out its epoch.
- A client no longer misses events after a reconnect when two replay buffers of one
  topic publish at the same time and one of them could not move the platform to a
  new epoch, or when they come from two copies of the package in one process.
- The docs say that `droppedFrames`, `droppedBytes` and the `ws_dropped_*` metrics
  are lower bounds. uWebSockets.js names only the first of several small events
  it skips for a connection in one turn.
- A client that stopped reading for a moment and missed events is told so once it
  reads again, with a `__realtime.gap` notice for each of its topics. Its page
  kept the old rows until they changed again. See
  [slow clients](./docs/source-gaps.md#events-skipped-for-a-slow-client).
- `platform.request` and `platform.requestTopic` wait for the answers with a
  `timeoutMs` above 2147483647 in `createTestServer` and `vite dev`. They timed
  out at once. `Infinity` now waits on the built server as well.
- `ws.isSubscribed()` and `ws.getTopics()` throw in the `close` hook on every
  server and say to read `ctx.subscriptions`. In development `getTopics()`
  answered there, and in `runSim` both answered as if the connection had left
  every topic.
- `platform.grantPublish` returns `false` and counts in `platform.closedWsAborts`
  when the connection has closed or is closing, as documented. It used to return
  `true` and bind the room to nobody.
- An `open` or `message` hook that freezes `ws.getUserData()`
  gets its connection closed with 1011 and an error that names the cause. It
  used to end the process when that connection closed. Shared topic ids are
  released in any case. See [the socket methods](./docs/hooks.md).
- A `shared: true` codec registered for the prefix of another one no longer
  sends its frames to clients that asked for the earlier capability. A topic
  with readers stays with their codec, and other capabilities get JSON there.
- A delivery policy on the built server sees a `JSON.rawJSON()` value inside a
  payload as the value the client reads, no longer as `{ rawJSON: '...' }`.
- The guide to [omit the uWebSockets response header](./docs/http.md#omitting-the-uwebsockets-response-header)
  has a build script that works and a check for the WebSocket handshake.
- With `SSL_CERT`, an endpoint that answers while a large upload still arrives, such
  as `new Response(request.body)`, no longer breaks nearly every connection. See
  [HTTPS](./docs/http.md#quick-start-https) for when to use a proxy.
- A replayed run of messages, the cursor snapshot and a `sendWireBatch()` that
  falls back to JSON reach the client in far fewer socket writes when they are
  sent after an `await`, for example once an asynchronous `subscribe` hook has
  answered.
- The answer to a request with `Connection: close` now carries that header too.
  Clients that pool connections used to put the closed one back and lose the
  next request.
- Static files with 31 more endings are sent with their own type instead of
  `application/octet-stream`, among them `.mov`, `.m4a`, `.mpg`, `.jxl`, `.rss`,
  `.atom`, `.geojson`, `.gpx`, `.tsv` and `.log`. A link to a
  log or an audio file opens it now; browsers used to download it.
- The 500 for a `Response` that was already sent or read now carries
  `X-Request-ID` and is reported as `runtime.ssr.failed`, like other failures.
- The build error for a `staticHeaders` value with a character above U+00FF, such
  as the euro sign, names that character instead of control characters.
- A route's response with a `Content-Range` in bytes is no longer compressed,
  whatever its status, so the range still counts the bytes that are sent.
- A WebSocket upgrade that arrives while the `shutdown` hook runs, or is still
  waiting for the `upgrade` hook then, now gets `503` with a varying
  `Retry-After`. The server used to open it and close it again with 1001.
  `upgrade_rejected_total` counts these under the new reason `shutdown`.
- A certificate or key that is replaced by a named pipe while the server runs no longer
  stops the server. It keeps the old certificate and logs one warning until regular
  files are back.
- A renewed TLS certificate is served within about a minute when its key arrives
  later in another folder, when `SSL_CERT` or `SSL_KEY` is a link into another
  folder, and when the folder cannot be watched. The server used to keep the old
  certificate until a restart. See [rotating certificates](./docs/environment.md#rotate-tls-certificates).
- A request head may have 16,384 bytes instead of 4,096, as in Node. A login that
  splits its session over two cookies used to lock the signed-in visitor out. Set
  [`UWS_HTTP_MAX_HEADERS_SIZE`](./docs/environment.md#request-head-size) for another limit.
- A cookie or header with a character above U+00FF, such as a euro sign or a
  Polish letter, no longer makes every page answer `400`. `cookies.get()` returns
  the [text of such a cookie](./docs/authentication.md).
- Stack traces of a deployed build name the files and lines of the app. They
  used to end at intermediate files that exist only where the app was built.
  The maps in the build now contain the source text of your server code. Do not
  serve or publish the build folder. See
  [stack traces](./docs/development.md#stack-traces).
- `status` reports `disconnected` again when a page wakes while its socket is still
  closing. It went straight from `open` to `connecting`.
- A page that wakes while its old socket is still closing also stops that socket's
  handshake timer. It could run on for up to 15 seconds.
- The WebTransport client announces `liveness:1` like the WebSocket client. A page
  on which nothing happens no longer reconnects every three minutes, and clock sync
  works there. PROTOCOL.md 15.4 now recommends it.
- The auth preflight retries after 407, 408 and 425, which stopped the client for
  good, and waits for `Retry-After` on every status it retries. Up to a quarter of
  that time is added at random, so that clients do not return all at once.
- A dead connection is noticed in time after the computer's clock was set back, and
  the `maxAge` of `crud()`, `lookup()` and `presence()` no longer depends on it.
- On a page that shows cursors only with `cursor(topic, { canvas })`, other users see
  the user's own `move()`. In worker mode the server used to drop every one.
- An event published while an async `resume` hook runs reaches the client also when
  server code subscribes the connection to the topic in the meantime.
- `onReplay()` delivers a message that is published while the server's replay runs,
  and emits `truncated` when its last message came from `platform.publish()`, which
  numbers apart from the buffer. Custom handlers pass `msg.event` as the last argument.
- The WebTransport client sends `hello` as soon as its stream is open. It used to
  wait for `welcome`, which never came where the browser announces a stream only
  with its first data, as Safari does. PROTOCOL.md 15.3 now requires it.
- `cursors.hooks.message()` takes a parsed frame in `data`, as the presence hook does.
  It used to drop it without a word.
- A user who leaves a page while the WebSocket stays open takes their cursor along,
  and the page's cursor and presence traffic ends a second after the last reader of
  the topic is gone. `cursors.detach()` removes the cursor too, and
  `cursors.remove()` takes a topic.
- A canvas cursor follows `connect().close()` and the next `connect()`. Its worker
  used to keep a socket open as the user who had signed out.
- A client reply above 8191 bytes rejects `platform.request()` at once with its size
  and the limit. The request used to wait for its timeout.
- The browser client no longer drops a message above 1 MiB in silence. The console
  names size and topic and the new `oversized` store reports it. The server logs
  `wire.message.oversized`.
- `group()` from `plugins/groups/client` joins its group and leaves it with the
  last reader. A group that server code joined stays joined. `group.join()` with
  another role changes the member's role, `trackedSubscribe()` takes a `platform`.
- The development dashboard no longer shows zeros for publish rate, memory,
  backpressure, dropped frames and egress, or a "no pressure" badge. Only the
  built server measures these, as `platform.pressure`, and the page says so.
- `vite build --watch` on SvelteKit 2 no longer stops at the first rebuild.
- The health and readiness probes answer with `Cache-Control: no-store`.
- `WS_DEBUG` lines name a session by a keyed reference, `sessionRef`. They used
  to print the session id, also the one a client sent in its `resume` frame.
- A WebSocket handler built without the `uws()` Vite plugin gets `$env/static`
  values of the mode given to `vite build --mode`. It always got the ones of
  `.env.production`.
- The Vite dev server reads `websocket.authorizeWireSubscribe` from the adapter
  options. An app that set it only there developed without the subscription
  check its build enforces, and was told to set the option it had set. A
  different value on `uws()` still wins in development and prints a warning.
  `true` or `'strict'` on `uws()` alone prints one too, because the build does
  not read it.
- The one-time warning about clients that all share the address of a proxy also
  appears when `upgradeAdmission.maxConnectionsPerIp` refuses such a client.
- A route that returns a `Response` whose body was already sent or read now
  answers `500` with the "already read" message. One kept from an earlier
  request used to answer an empty `200`, and one the route had started to read
  itself sent only the rest. A `Response` without content can still be returned
  any number of times.
- `SSL_CERT` and `SSL_KEY` can name a pipe again, as with shell process
  substitution. The startup check used to read the pipe empty. A named pipe
  made with `mkfifo` stops the start with an error instead of hanging it.
- A key or certificate pasted into `SSL_KEY` or `SSL_CERT` as text instead of a
  file path is no longer printed when startup refuses it. If this happened to
  you, treat the key in the deploy log as leaked and replace it.
- A middleware that calls `next()` without awaiting it no longer makes
  `pipeline.run()` answer `null` while a later one is still working, and an error
  in a later one rejects `run()` instead of ending the process. A `next()` called
  after its middleware has ended no longer runs the rest of the chain.
- After `registry.revoke()` a user can connect again at once with a new session. So
  can a session that your `upgrade` hook still accepts: end it in your store first. The
  registry refused every connection of the identity for a minute with a final 4403,
  and now only those whose upgrade was in flight. `upgradeStartedAt(ws)` from
  `svelte-adapter-uws/connection` gives the instant it compares.
- `throttle()` and `debounce()` stay within `maxTopics` when the send of an evicted
  value publishes to the same limiter. They kept one topic too many each time. One
  publish sends at most 64 evicted values, and the others follow within an interval.
- `onReplay()` fills the gap of [every reconnect](./docs/plugins.md#reconnects),
  or emits `truncated`. After its first replay it used to lose what was
  published while the connection was down. A `.scan()` that is released and
  read again continues after its last message instead of adding everything again.
- An app that imports `src/runtime/utils/upgrade-admission.js` by path and
  type-checks with `checkJs` no longer sees type errors from the adapter.
- The delivery queue model in `svelte-adapter-uws/sim` reported close code 1011
  where the runtime closes with the application's code: when a graceful end and
  a later policy decision run out at the same instant.
- `deliverWebhook()` refuses an idempotency key with a character no HTTP header can
  carry before it sends anything. Such a key used up the retries and could open the
  circuit breaker of a healthy endpoint.
- `withLock()` rejects a `maxWaitMs` above 2147483647, and `deliverWebhook()` sends
  nothing with a `timeoutMs` or `callbackTimeoutMs` outside 1 to 2147483647 and
  says so in the outcome. These values, `Infinity` among them, ran out after 1 ms.
- `platform.metricsSnapshot()` contains the counters of plugins in Vite dev, as it
  does on a built server. After a registry was replaced, plugins of the old one no
  longer count into the snapshot.
- With several servers in one process, `replay.publish()` through a bound or
  forwarding `publish` takes the epoch of the server that receives the row. It took
  the epoch of the newest one, so clients of the others missed the replay.
- When the `resume` hook throws, for example because its store is away, the
  client gets `truncated` for each topic it asked for and can load it again. It
  used to be subscribed as if it had missed nothing.
- A device that slept while the connection was down keeps the socket it opens
  afterwards. When that socket was quiet, the client dropped it once more within
  30 seconds.
- `crud()` replaces a row when a `created` event repeats its key, so a list no
  longer holds it twice. `crud()`, `lookup()` and `latest()` with starting data,
  and `count()`, no longer apply [an event from before their first read](./docs/client.md#the-topics-last-event),
  and no store applies the topic's last event twice.
- Under `vite dev` the socket in a hook and `platform.subscribers()` answer as in
  production. In the `close` hook the leaving connection is no longer counted,
  `ws.publish()` does nothing before the first subscription, and the methods of a
  closed socket throw, except `end()` and `close()`.
- Under `vite dev` a message that arrives together with a `subscribe` no longer
  runs its hook before the subscription exists.
- The `upgrade` hook gets `traceContext` under `vite dev` and `createTestServer`
  too, `null` without one. An `upgrade` that returns `remoteAddress: undefined`
  keeps the client address under `vite dev`.
- A runtime set with `setRuntimeEnv` also drives the chaos mode, the warmup deadline
  and the animation frames of the cursor and smooth clients.
- `vite dev` and `createTestServer` print the error a WebSocket hook threw, with its
  stack, after the error ID. A failed delayed publish of `throttle()` or
  `debounce()` gives a sink the name, code and message of the error.
- A WebSocket handler whose import creates a file and then throws is no longer
  imported without end under `vite dev`.
- With Vite 8, a file saved while only an HTTP route was importing it no longer
  leaves the WebSocket handler on the old revision under `vite dev`.
- On SvelteKit 2, a WebSocket handler that is deleted and created again under
  `vite dev` no longer comes back with its old code when HMR is off or a plugin
  has a slow `hotUpdate` hook.
- `adapter({ out })` refuses `src`, `static`, `.git`, `node_modules` and
  `.svelte-kit` instead of clearing them. On a Windows drive without a native
  `realpath`, such as some RAM disks, a second build no longer stops with `EISDIR`.
- A `hooks.ws` file bundled without the Vite plugin gets the names from `$env/*`
  that a route gets when `kit.env.privatePrefix` is set. It got every other name
  as well.
- The error for a uWebSockets.js that does not load no longer offers an install where
  it cannot help. An old glibc, musl, a Node version or CPU without a binary, and Bun
  each get the step that does.
- Saving a file shortly after the Vite dev server has started no longer leaves
  every route without an answer, or with a 500 on Vite 5, until the next restart.
- Saving a file while the Vite dev server loads the WebSocket handler for the
  first time no longer leaves HTTP routes and a framework that had already
  imported the module on two instances of the same modules. On Vite 6 this also
  happened when a plugin invalidated a module and imported it right away.
- The `cursor(topic)` and `presence(topic)` lists of a page go on when its last
  `on(topic)` closes. They used to stand still, and its own cursor moves were lost,
  until the page was loaded again.
- `snapshotRateLimit` also covers wire subscribes to `__presence:*` and
  `__cursor:*`, which used to get a snapshot each time. Unsubscribing a topic
  drops its waiting request at once instead of letting it use up the next slot.
- Sent cursor positions are freed by the next small garbage collection. A topic
  with few movers used to keep nearly all of them until a major one.
- With `viewport` or `backpressure`, somebody who leaves while positions are being
  sent, for example because a delivery callback ends the connection, no longer
  stays on the screen of some viewers. With `topicThrottle: 0`, a move that such a
  callback makes goes through viewport culling and the buffer limit too, after the
  move that caused it. It used to go to everybody at once.
- `driftMeanMs` and `driftMaxMs` of `cursors.stats()` say how late the flush timer
  runs. They used to count every pause between two moves as well, so a quiet
  board looked like an overloaded server.
- `minMove` filters a trembling hand on screens of 60 Hz and less too. Nearly every
  one of its moves used to go out there. After a longer trembling, the place
  where it rests goes out after 100 ms of quiet, or twice `throttle` if that is more.
- With `minMove`, a cursor that returns to the same position after a frame without
  coordinates is sent again once it rests. Observers used to keep the old frame.
- `minMove` also counts `z`, and a change of `yaw` or `pitch` by 0.01 radians. A
  pointer that moved only in depth, only turned or changed another field stayed
  as it was for everybody else.
- With `minMove`, a cursor frame for which `position()` returns `undefined` goes
  to everybody, as with `null`. It used to close the sender's connection.
- One user whose presence `select` returned a BigInt or a cycle no longer blocks
  everybody else's joins, diffs and heartbeats. Only [that join is refused](./docs/plugins.md#presence),
  with a `TypeError` that names the field.
- A room refused with `RATE_LIMITED` on a connection's last subscription no longer
  leaves the user in the presence roster. The `unsubscribe` hook now runs for a
  topic that the subscribe hook admitted and the adapter refused for capacity.
- A user who leaves a topic while an async `subscribe` hook is still checking it, or
  is removed from it with `platform.unsubscribe`, no longer stays in the presence
  roster and its channel when the hook joins them afterwards, and gets none of the
  cursors that the hook attaches afterwards. That holds as well when
  the hook then refuses or throws, and while more subscribes of theirs are waiting for
  an answer. The `unsubscribe` hook runs again for such a topic. Cursors that other
  server code attaches after the removal stay.
- Restarting many topics no longer changes the epoch of a topic that has
  subscribers or a live replay ring. Past 4,096 per-topic epochs, a client on
  such a topic could stop recording its offset and lose the messages of its
  next disconnect without a notice.
- A flow-control window refused because an `authorizeDelivery` policy holds
  frames is sent again once there is room for it, also while new frames keep
  arriving. Without a drain event the client could keep its queued sends
  indefinitely. The Vite dev server now also sends a window again that a full
  socket refused.
- A smoothed remote entity or cursor that stops now comes to rest on its last
  received position. It used to stay up to `extrapolateMs` of travel past it.
- `stalled` and the `'stale'` freshness are for entities that were moving when
  the frames stopped. An entity known only from the join, or whose server
  [repeats its last state once](./docs/smooth-authority.md#tell-viewers-that-an-entity-has-stopped)
  when it stops, reads `'live'`, so a room in which nobody moves is no outage.
  States without numeric `x` and `y` are still reported after any silence.
- A smooth channel whose join was refused or lost asks again on its own with
  growing pauses. A viewer without input used to see an empty room until the
  next reconnect. `FORBIDDEN` and `UNAUTHENTICATED` are not repeated.
- A smooth channel that comes back from a hidden tab drops the entities that are no
  longer in the room or in range. They used to stay on screen when their
  removal had been lost.
- `frame.changed` of a smooth channel stays `true` while entities are moving, also
  after a frame whose `forEachRemote()` was left out. It turned `false`, and
  the entities stood still until the next message.
- `cursor(topic, { canvas })` takes over changed options such as `hideSelf`,
  `smooth`, `maxAge` and `mainThreadFeed` on the next mount. They used to be
  ignored until the canvas element was replaced. It warns when it cannot.
- With `CLUSTER_WORKERS`, cursor moves reach the viewers on every worker also when
  somebody reports a visible part, or with `backpressure`. They used to reach only
  those on the mover's own worker, and everybody else kept the old position.
- Somebody who opens a page no longer sees a cursor jump back for a moment. The
  first positions could be newer than the ones the server sent next.
- With `viewport` or `backpressure`, a cursor plugin viewer no longer [keeps
  cursors where nobody is](./docs/plugins.md#cutting-cursor-volume-opt-in-reducers).
  It gets the first position of somebody who leaves its visible part, and after
  scrolling, or once its full buffer is free, the last positions it missed.
- Canvas cursors are drawn on the main thread when the render worker cannot
  start, for example with the app's files on a CDN (`kit.paths.assets`) or a
  strict `worker-src`. The canvas used to stay blank. With `rendering: 'worker'`
  it is an error that names the reason.
- The render worker of a canvas cursor ends once its canvas has left the page
  and is garbage collected. Every visit to such a page used to leave one
  paused worker behind until the tab was closed.
- The viewport loop of a cursor store or canvas ends when its own `viewport`
  getter unmounts it, and in a browser without `cancelAnimationFrame`. It could
  go on and report a viewport for a topic nobody held.
- A cursor throttle or settle timer whose frame fails keeps delivering the
  updates that follow.
- Cursor updates made while another cursor frame is being published are no
  longer dropped by `topicThrottle`, and `minMove` compares with the newest
  position that was sent, also when a send fails.
- `platform.checkSubscribe(ws, topic, { requireGrant: true })` answers
  `FORBIDDEN` for a socket that has closed, before the `subscribe` hook runs
  and again after it, and counts it in `platform.closedWsAborts`. A closed
  socket that had held the topic was still allowed.
- Server modules bundled without the Vite plugin read `$env/static/*` from
  `kit.env.dir`. They always used the working directory.
- `uws({ devSkipOriginCheck: 'false' })` now fails at startup. Any value other
  than `true` or `false` was read by truthiness, so this string switched the
  development Origin and Host checks off.
- Excluding a closed socket from `publishWire`, `publishWireBatch` or
  `publishGame` no longer lets the topic pass its `egress` delivery ceiling.
  `createTestServer` did the same for a socket excluded in its own close hook.
- The `egress` byte ceilings charge `publishWire` with a codec for the frames
  each reader is sent, JSON or binary.
- Clients joined with `ws.subscribe` now count against the `egress` ceilings of
  the built server, as they did in `createTestServer` and `vite dev`.
- `ws.end()` and `ws.close()` do nothing on a connection that has already closed.
  They threw, and from a timer that ended the server process.
- Events from `platform.topic(name)` go through a `platform.publish` that a
  library replaced, so they also run effects and reach a Redis bus.
- With several workers, `publishBatched` no longer overtakes a `publish`,
  `batch` or `relayCoalesced` made before it. Clients on the other workers kept
  the older value.
- The relay keeps its `setImmediate` referenced so a quiet worker flushes events
  published from a timer or an immediate callback. Those events used to wait
  up to a second for the next timer.
- When the network drops before the server's `welcome` arrives, the client
  reconnects on `online` even while the old socket is still closing. It used to
  report `open` on that socket and never dialed again.
- Visitors on a slow line get large files, pages and streams in full. The server
  no longer closes a response while its socket is full, unless the socket has not
  taken anything for 60 seconds. The end of a large chunk is sent at once.
- A streamed response is no longer cut off about ten seconds after a chunk that
  did not fit into the socket, although the visitor had read everything. It could
  happen when the application paused, or wrote only a little, after that chunk. A
  response with a `Content-Length` could keep up to 16 KB back until the next chunk.
  Nor is it when the visitor stops reading at that point for a while.
- A streamed response fails when the application detaches the buffer of a chunk
  before it was sent. Without a declared length the chunk was left out silently.
- `staticHeaders` reserves `transfer-encoding` so static response framing
  remains under server control, and fails the build on non-plain header
  containers such as `Map`, `Headers`, `Set` or arrays instead of silently
  omitting every configured header.
- A failed WebSocket setup now releases connection capacity even when
  `attribution` freezes the socket's user data. Simulated clients closed
  during setup keep their close code and can no longer send.
- Opening a WebSocket or handling an HTTP request no longer adds a read-only
  trace property to the shared platform. Each socket keeps its own trace context.
- Reading a Smooth channel through `sample()`, `stats()`, `shoot()`, `now()`, or
  short-timestamp cell decoding before the first paint no longer initializes
  or advances the server-clock estimator, so passive observers leave first
  paint and subsequent interpolation identical to an unobserved channel.
  `clockOffset` stays `null` until a painted frame applies one, and `now()`
  does not run backwards when the estimate falls a little.
- An explicit Smooth `resync()` interrupted by page hide/show or requested
  while a soft refocus sync is in flight now stays on the fresh rebuild path
  and drops removed entities once the fresh catalog arrives, instead of
  downgrading to an in-place soft sync.
- `platform.requestTopic` resolves at `timeoutMs` with the replies that have
  arrived. A silent subscriber could hold them back for up to 250 ms more, too
  late for the deadline of a cluster-wide request.
- Calling a socket method without its socket, such as
  `const { send } = ws; send('x')`, throws a `TypeError` on every server. In
  production it used to abort the whole process, and `vite dev` accepted it.
- `ratelimit.ban()` on a key the limiter has not seen, or has forgotten, no
  longer blocks it beyond the ban until a full `interval` has passed. A window
  that is still running keeps its points and refill time.
- Messages of 16 KiB or more that are sent from the `drain` hook, or by
  `platform.sendCoalesced` when a slow client catches up, no longer stop a
  connection that holds no topic. The hook runs right after the drain event
  instead of inside it.
- A worker that is shutting down refuses cluster relays once its relay is
  closed. It used to queue them and schedule another flush.
- The rate limiter's expired-bucket sweep cooldown now runs on the monotonic
  clock, so backward wall-clock steps do not reset the cooldown or trigger a
  full-map sweep on every `consume()`.
- WebSocket option validation requires booleans for `allowSystemTopicSubscribe`,
  `allowNonAsciiTopics`, `authPathRequireOrigin`,
  `compressCredentialedResponses`, `unsafeSameOriginWithoutHostPin`, and
  `adminAuthAcknowledged` across the build, the `uws()` Vite plugin, and
  `createTestServer`. A string such as `'true'`, a number or `null` was ignored
  without a message and is refused now. Convert environment variables to
  booleans first, and leave an option out for its default.
- Contributor and Svelte 4 setup checks accept equivalent npm command spellings.
  The fixture check distinguishes executable steps from comments and prose.
- The transport guide points to the built Bun adapter checks for repeated
  identity headers. The uWS suite no longer starts a separate Bun server.
- Shared SSR responses use the status and headers captured when the
  body ends. Each caller still negotiates compression independently.
- Writing one map key of a shared document again and again, as dragging a card
  does, no longer copies the document on the server from the tenth write on.
- The CRDT authority accepts every update `Y.UndoManager` emits. It refused
  some that restore list items or several values of one map key, and then held
  back every later edit of that editor.
- `npm run test:proxies` now resolves the built app's adapter on Docker
  Desktop for Windows and updates Traefik's watched file from Linux so
  the live reload reaches the running proxy.
- Late incompatible welcomes preserve backoff on both sockets and count
  toward the main connection's retry limit. A matching cursor welcome
  restores the tab's reload guard. An extra `topic` on a welcome no longer
  bypasses the wire-revision check.
- Smooth updates, acknowledgements and CellSnap frames keep the original
  keys, array lengths and getter results when a later field requires JSON.
  Update deltas remember the literals actually sent even when another
  getter changes or deletes a field.

- After a registry replacement, the old built-in registry refuses new
  counters, gauges and histograms. Read `platform.metrics` again to register
  them on the active registry. The built-in registry also reserves the
  `_bucket`, `_count` and `_sum` sample names of adapter histograms.
- The hosted browser tests use Ubuntu 24.04 so Playwright can install
  Chromium, Firefox and WebKit. The scheduled run also selects Edge.
- SSR compression recognizes mixed-case media types and preserves the
  original Content-Type header.
- With the WebSocket endpoint at `/`, an unparseable request path passes
  through to Vite without a URL parsing exception.
- Throttle and debounce now report failed deferred publishes once per update
  through the operational event sink.
- A throttled topic keeps its cadence after a trailing publish throws, and
  `flush()` sends the remaining topics before it rethrows the first error.
  Cancelling a topic from inside its own publish leaves no cooldown timer.
- After `lock.clear()`, a holder that started before the clear no longer
  releases the key held by a later caller, so callers that arrive afterwards
  still wait their turn. A waiter that times out leaves the queue at once and
  frees its place under `maxWaitersPerKey`.
- With more than 1,000 buckets, the rate limiter now sweeps expired buckets at
  most once per `interval` (between 1 s and 60 s) instead of on every
  `consume()`, which walked the whole map each time. At `maxBuckets` it
  sweeps at most once per second before evicting a live bucket.
- Read-only CRDT mounts now discard unaccepted edits after a complete sync.
  Existing map, array and text observers see the corrected server state.
- Cursor and Smooth now discard incomplete updates and unexpected trailing
  data without advancing the connection's dictionaries or numeric streams.
  Streamed cursor positions also preserve negative zero.
- Graceful shutdown now waits for static downloads and replies that still
  need to read a request body. Ordinary HTTP responses starting during
  shutdown signal `Connection: close` so clients can reconnect elsewhere.
- Smooth rebuilds the remote roster when a hidden tab reconnects. A tab
  that keeps its socket can still resume playback in place.
- A Smooth channel on a `cells: true` topic now delivers discrete events
  published on its cell topics to `onEvent`. The new `cellEvents` property
  is `true`, so a wrapper that delivered them itself can stop doing so.
- A background tab whose timers the browser throttles now drops a dead
  socket and reconnects. A late liveness check sends one more probe and
  the silence check waits one more interval, where both used to postpone
  the decision for as long as the tab stayed in the background.
- A client that held a flow-control lease no longer stops sending
  subscribes after it reconnects to a server without one. The lease, its
  queue and the degraded signal reset with every new socket.
- A frozen page releases its connection and cursor worker socket and resumes
  with its subscriptions, replay offsets and remaining retries intact.
- A page with a cursor canvas can enter the back/forward cache. On
  `pagehide` the cursor worker closes its socket with code 1000 and keeps
  its canvas; after `pageshow` it reconnects once the main connection is
  open. A worker socket still opening after 15 seconds is closed and
  retried. Unmounting a topic's cursor store or canvas releases the
  identity capture `move()` holds for it, and `move()` holds at most 64,
  so moving through many rooms no longer accumulates listeners.
- `maxReconnectAttempts: 0` now also holds when a page returns from the
  back/forward cache or the browser reports it is online or visible again:
  the connection fails with `EXHAUSTED` instead of opening a second socket
  on the same URL. These events no longer reset a finite retry count either.
- In Firefox a link to a file download closes the page's WebSocket. The
  client now reconnects within 250 ms if the page stays open, where it used
  to wait for its ordinary retry delay.
- Async request results and errors stay on their original socket. A
  disconnect during a queued send preserves the unsent messages in order.
  A direct `sendQueued` error still reaches the caller while nested sends
  continue in order. Oversized stream records no longer block the queue.
- Calling a store unsubscribe function more than once leaves other readers
  subscribed. Topic, event, scan, timed collection, cursor, presence, group
  and replay stores now release each reader once.
- A hook that reads `event.platform?.requestId` no longer fails
  `vite build` while prerendering, or `vite preview`, when the Vite plugin is
  missing. The dev server still explains how to add it.
- Text such as `"false"` now fails validation for `precompress` and
  `websocket` instead of turning them on. Every other value keeps its
  meaning: `null`, `''` and `0` are off, `1` and `"true"` are on.
- Byte ranges now work for hashed files under `/_app/immutable/`, so players
  can seek through imported audio and video. Static files accept any case
  for the `bytes` unit and clamp large end offsets and suffix lengths to the
  file. The parser distinguishes a reversed range from a start past the end
  even for very large offsets. Multiple, malformed and unsatisfiable ranges
  still return the full file for immutable assets.
- A download of a static file resumes with the `ETag` it was served with. The
  uncompressed file now has a strong `ETag` instead of a weak one.
- A custom codec with a `schemaVersion` outside 0 through 127 is refused with a
  `RangeError`. Its frames reached the client decoder as another version, 128
  as 0. [Pick a free number](./docs/plugins.md#binary-wire-mode-1) for both sides.
- A connection that leaves a topic gets nothing more that `authorizeDelivery`
  was still holding for it, also from a grouped delivery. See
  [the delivery policy](./docs/platform.md#platformauthorizedeliveryauthorize-options).
- A stateful codec that fails to encode for one connection no longer ends
  `publishWire` or `publishWireBatch` for the connections after it and for the
  other workers. That connection gets JSON, as it does for a relayed message.
- A connection that falls back to JSON for a codec now also gets JSON on the
  `shared` topics it was already reading in binary.
- Smooth updates preserve dates, boxed primitives and custom `toJSON`
  results even inside nested state. The serializer sees the same property
  name in single updates, groups and JSON messages.
- Presence uses JSON for fields and roster keys containing unpaired
  surrogates, preserving distinct keys and the original text.
- Cell updates and Smooth acknowledgements preserve unpaired surrogates
  in nested text and field names, including in mixed cell batches.
- A nested Smooth `drain()` skips entities already being processed and
  keeps each command's random sequence intact.
- Smooth reads state fields once before encoding and keeps the original
  state as its baseline. Nested sends use the latest dictionary, and new
  numeric fields use literals while all stream slots are occupied.
- Smooth applies large cell groups delivered as JSON when they exceed
  the binary limit of 65,536 entries.
- Replay buffers track delivered generations on the epoch authority until a
  topic is cleared, forgotten or collected, keeping live topics and cold
  subscribers aligned with the platform epoch across sustained topic churn
  while rejecting old cursors after replacement.
- `instanceof WebhookCircuitOpenError` recognizes errors from separately
  loaded copies of the webhook breaker. The error code remains
  `WEBHOOK_CIRCUIT_OPEN`.
- Reading an empty replay topic (`since()`, `read()`, `currentEpoch()`,
  `cachedEpoch()`) keeps a sequence-zero cursor valid even when the read
  happens before server startup or between server runs in the same worker.
  A second buffer's `since()` call leaves that cursor intact. Subscribe
  acknowledgements, empty reads and the first live frame agree on one
  generation, including when a wrapper forwards `publish` and its options
  to the built-in platform. Subscribers that joined before or after the
  read can recover missed messages on reconnect.
- A set of unrecognized `uws()` options is reported once per process, also when
  a SvelteKit build evaluates the Vite config several times.
- `createTestServer` warns about misspelled options and hook names. It also
  reports bad hooks, numeric ports, options that are not an object and unused
  production settings without preventing a test server from starting. Bind
  errors include the requested address and port and preserve the original
  error as `cause`.
- A socket excluded from `publishWire` or `publishWireBatch` also skips that
  event during resume. Per-entry exclusions override the batch default.
- `platform.batch` checks each topic and event before publishing. Array-like
  input still works with a warning. A missing socket returns `2` (DROPPED),
  and an invalid `sendTo` filter with no peers returns zero. Each method
  warns once about an invalid argument.
- Smooth command frames keep the configured `maxBatch` limit even when
  a send callback queues more commands.
- Smooth acknowledgements for arrays, primitives and null now use the
  native frame buffer, including when a large value needs JSON encoding.
- Cell updates and Smooth acknowledgements honor custom `toJSON` methods
  and their enclosing keys, nested dates and boxed primitives, including
  in mixed cell batches. The encoder reads each compact coordinate
  once. Compact values keep valid counts when getters
  change object fields or shorten arrays.
  A `toJSON` function with a `call` property of its own no longer turns the
  whole frame into JSON.
- Smooth removes a synchronized entity on its first cell removal and
  ignores a previous cell's removal after a move. JSON cell groups also
  update the channel when the server skips binary encoding.
- Stateful wire updates can defer JSON envelope assembly until a reader
  needs it. Values that can fail serialization still run before the first
  sequence number is assigned. Smooth update batches reuse native frame
  storage on synchronous sends.
- A shared stateless wire codec can skip JSON on its first publish when all
  subscribers accept the binary announcement. A client that needs JSON
  still causes serialization before any data frame is stamped.
- With `excludeWs`, shared stateless publishes now skip the JSON envelope
  when the sender is the only JSON reader or all JSON readers subscribe to
  other topics. This also applies to individual entries in `publishWireBatch`.
- Safe URL checks classify Azure WireServer (`168.63.129.16`) and its
  mapped IPv6 forms as cloud metadata, including in DNS results.
- Decimal proxy ports compare without leading zeros. Dynamic compression
  respects `Cache-Control: no-transform`. A `Set-Cookie` response header
  still allows compression under the usual size and request limits.
- A replacement replay buffer rejects cursors from an earlier history even
  after thousands of unrelated topics have been published. A bounded record
  of older generations can conservatively request a fresh snapshot.
- A refused welcome releases the connection permit before application
  hooks run. A throwing close callback no longer strands a client socket.
  Typed metric consumers can use the Smooth source.
- Recovery stops when the socket closes, including in Vite and the test
  server. An upgrade failure after a response starts no longer writes a
  second status. Simulated draining cannot reopen a closed test server.
- Game delivery counts exclude dropped sends. A reconnecting sender no
  longer receives its own excluded events. Binary sends check topic and
  event names before running a codec.
- Cluster relays forward complete frames together and preserve queued
  bytes when a sender reuses a Buffer.
- TypeScript accepts async `open`, `message`, `drain` and `close` handlers
  on both the server and `createTestServer`. Existing synchronous callbacks
  keep their return types. Hook scheduling is unchanged.
- TLS startup identifies the setting and path for unreadable files, invalid
  PEM data, and mismatched certificates and keys before opening a listener.
- Public cursor and smooth encoders ignore extra arguments. Their internal
  send buffers stay private to native delivery.
- The ecosystem upgrade guide links directly to the 0.6 migration instructions
  for extensions and svelte-realtime.
- Coalesced relay refusals now count under `lane="coalesced"` of
  `relay_frame_refused_total`, no longer under `lane="publish"`.
  A refused frame does not establish local subscriber delivery.
- A cluster worker that exits before it can be asked for its metrics keeps
  its last counter and histogram totals in the scrape. Its counters used to
  drop for one scrape, which Prometheus reads as a reset. A worker that
  answers and then exits during a scrape is no longer counted in
  `metrics_snapshot_workers_reporting`.
- Invalid compression limits and cluster worker counts report bounds and
  types without including the rejected setting.
- Browser tests build each fixture before starting the server readiness timer.
- Smooth clients wait for sync before sending input, including after a
  reconnect or resync. They keep the newest 256 unsent commands in order.
- Yarn Plug'n'Play builds resolve tracing providers in the generated server
  and load the HTML parser from the adapter's own dependencies.
- The root entry exports only the adapter factory at runtime. Internal build
  helpers have been removed from the public declarations.
- Builds suppress the empty chunk warning for the built-in WebSocket handler
  placeholder. Warnings for application modules remain visible.
- The WebSocket quick start sets the local origin. Setup guidance covers
  Node requirements, Kit configuration and Vite options. The reference now
  explains message admission, asynchronous subscribe decisions, clocks,
  random sources, state hash intervals and the envelope cache limit.
- Verification scripts work in checkouts reached through a directory link.
- Binary strings and object keys preserve an initial U+FEFF, so distinct keys
  survive decoding. The protocol guide clarifies prerelease compatibility.
- The default upstream parser refuses ambiguous request framing (empty
  `Transfer-Encoding`, `Transfer-Encoding` beside `Content-Length`, empty
  `Content-Length`, and differing repeated `Content-Length`) on static assets,
  prerendered pages, health probes, and the waiting-room holding page and
  admission poll without a JavaScript header walk, while non-empty non-chunked
  `Transfer-Encoding` continues to be intercepted by the route framing guard
  before serving. Identical repeated `Content-Length` values remain served on
  those non-reading lanes.
- The migration guide imports `WS_SUBSCRIPTIONS` from the public testing entry.
  Installation guidance explains peer ranges, and the testing guide identifies
  commands that need a repository checkout.
- Builds refuse an empty `out` path, the project and working directories and their parents
  before clearing output. Relative paths still resolve from the working directory.
- The upgrade response brand is private in TypeScript. Client types reject
  simultaneous `url` and `resolveUrl` and require a provider to enable
  `refreshOnUnauthorized`. Use an intersection type to extend the
  `ConnectOptions` union. The [migration examples](docs/connection-url-provider.md#migrating-typescript-wrappers)
  cover classes, option builders and wrappers with `Omit` or `Pick`.
- Page requests and authentication accept mixed-case HTTP and HTTPS schemes
  from a configured proxy header, just like WebSocket upgrades.
- Startup errors for a missing host pin and an incomplete TLS pair now
  include stable IDs in the [error reference](docs/errors.md).
- CRDT updates compare root objects directly when resolving list edits.
  This keeps work per edit independent of the number of roots. Repeated
  large duplicates can skip decoding after the first no-op, also when
  several of them alternate. Each authority keeps the eight most recently
  used such updates, up to 256 KiB each and 1 MiB in total, and `destroy()`
  releases them.
- A slow client that leaves a topic stays connected when its wire id
  retirement is refused. The retirement goes out once the client catches
  up. Releasing a subscription through
  a plugin now trims unused topic ids too. When a pending delivery policy
  would hold a new shared topic id, the reader joins its JSON channel so
  the first update remains readable.
- An app without `upgrade`, without a subscription hook that decides and
  without `authorizeWireSubscribe` now says once at start that any client can
  subscribe to any topic. Vite says so without a handler file too. Such an app
  still admits the same subscriptions. Check access in `subscribeBatch` if you
  export it, otherwise in `subscribe`, or set the option.
  `authorizeWireSubscribe: false` states that every topic is public and
  prints nothing ([Wire-subscribe authorization](docs/hooks.md#wire-subscribe-authorization)).
- The [Compose and systemd examples](./docs/deployment.md) set `ORIGIN`,
  `ADDRESS_HEADER` and `TRUSTED_PROXIES`. Without them an app that has no `upgrade`
  hook did not start, and any other refused WebSockets and forms behind a TLS proxy.
  The unit no longer runs the app as `root`. Compose opens a port for each copy on
  `127.0.0.1`, and its file is no longer meant for Docker Swarm: keep the file you
  have there and add those three settings to it.
- The [OS tuning page](./docs/tuning.md) no longer names kernel settings that do not
  exist or change nothing for the server, and says which file limit counts and where to
  raise it. The Docker block it printed could lower that limit.
- The [deployment page](./docs/deployment.md) says how to start the server so that a
  stop runs the whole shutdown. `npm start` often loses the stop signal, and PM2 kills
  the process after 1.6 seconds unless `--kill-timeout` is set.
- The [Docker command with TLS](./docs/docker.md) passes the stop signal on to the
  server. It kept it in the shell, so every `docker stop` killed the app after ten
  seconds without its shutdown.
- The [proxy configurations](./docs/proxies.md) keep forms that arrive while the app
  hangs for some seconds, and nginx and Apache no longer answer 502 for a page with
  a long `Link` header.
- The proxy page has configurations for [several servers](./docs/proxies.md#several-servers)
  behind nginx, HAProxy, Caddy or Traefik. The site stays up while you restart one
  server after the other. Behind nginx a form can still get lost in rare cases.
- The [webhook docs](./docs/adapter-options.md#verifying-a-received-webhook-svelte-adapter-uwspluginswebhooks)
  show how to recognize a delivery that was already handled. They suggested the
  `x-webhook-signature` header, which a copy can change and still pass the check.
- The docs say what each worker keeps for itself with
  [`CLUSTER_WORKERS`](./docs/clustering.md#websocket--clustering), and that
  `throttle()` and `debounce()` need `{ seq: false }` there.

## [0.5.12] - 2026-10-23

### Fixed

- A response body that fails after the response has started, such as a proxied `fetch()` whose upstream resets mid-download, no longer stops the server. The connection is closed instead of the body being ended cleanly, so the client sees an incomplete response rather than a cut download that looks complete, and the error is logged as `SSR error:`.
- A route that cancels `request.body` while the client is still uploading no longer stops the server when more of the body arrives.
- A request to the WebSocket `authenticate` endpoint whose `Host` cannot form a URL no longer stops the server when `ORIGIN` is unset. It is answered `400 Bad Request`.
- Without `ORIGIN`, the production server answers `400 Bad Request` to a request SvelteKit renders, or one that passes the `authenticate` endpoint's origin check, whose `Host` header or `HOST_HEADER`, `PORT_HEADER` or `PROTOCOL_HEADER` value is not what it names (a host name, IPv4 address or bracketed IPv6 address with an optional port, a port number, `http` or `https`). A `Host` carrying a path, such as `example.com/admin`, was put in front of the path SvelteKit routed, so a proxy rule that judges the request path could be passed by a route it would have refused. A refused proxy header logs one warning naming its setting. A `Host` that cannot form a URL is answered 400 instead of 500.
- A WebSocket upgrade from a page served on a port that begins with the scheme's default, such as 8080 or 8000 over http or 4433 over https, or on an IPv6 address with a group that does, such as `[2001:db8::80]`, passes the same-origin check. It was refused with 403, because the default port was cut out of the middle of the Host. The same-origin check also refuses a `Host` that is not a host and optional port.
- An anonymous request (no `Cookie` or `Authorization` header) to a Server-Sent-Events endpoint receives its events. It received nothing before, and every later anonymous request to the same URL waited behind it.
- A large anonymous download is no longer read into memory whole before any of it is sent. The server reads at most 512 KB of an anonymous response, plus the chunk that crosses that mark, before it starts streaming it.
- A streamed response sends its headers and first chunk as soon as that chunk exists, so a page that streams a `load` promise shows its shell before the promise settles.
- When the client goes away, the response body is cancelled and its source's `cancel()` runs, including a body the endpoint returned after the client left and one still waiting for its next chunk.
- A client that stops sending a request body no longer leaves `request.formData()`, `request.json()` or a similar read pending forever, on routes and in the `authenticate` hook. The read rejects with `Error: Request aborted`, and graceful shutdown no longer waits for such a request.
- HEAD responses carry no body. On a keep-alive connection the client read it as the start of the next response. This covers SvelteKit 2 pages and endpoints and the server's own 400, 405 and 500 answers. A HEAD reports the `Content-Length` the response declares, or none, and is never compressed, so its length can differ from the compressed GET's.
- A `Response` that carries its own `Transfer-Encoding` or `Date` header, as a proxied `fetch()` Response does, no longer has it sent beside the server's own. An anonymous one went out with both `Transfer-Encoding: chunked` and `Content-Length`. The same applies to a Response returned from `authenticate`.
- A 204 response carries no `Content-Length`, including the default 204 from `authenticate`. A bodyless 304 reports a length only when the app declares one. Any other bodyless response reports `Content-Length: 0`, even when it declared a length the client would have waited for.
- A network-error `Response` (`Response.error()`, status 0) is answered `500 Internal Server Error` instead of an invalid `HTTP/1.1 0` status line.

### Changed

- A HEAD request no longer reads the response body: the body is cancelled unread, as when the client goes away early. A `ReadableStream` source must stop enqueueing once its `cancel()` runs; one that keeps enqueueing from a timer throws there and stops the process. See [Streamed response bodies](./docs/performance.md#streamed-response-bodies).
- Request deduplication covers anonymous GET requests only. Concurrent HEAD requests each render.
- An anonymous GET response is shared between concurrent requests only when its whole body is ready at once and is at most 512 KB. A body that waits on I/O (a page streaming a `load` promise, a file stream, a proxied `fetch()` body), an event stream, or a larger body streams to the request that rendered it, and the requests that waited render their own. These bodies go out chunked and without dynamic compression, where 0.5.11 buffered them whole and sent them compressed with a `Content-Length`.

## [0.5.11] - 2026-10-20

### Added

- SvelteKit 3 support on the stable 0.5 line, including projects configured entirely in `vite.config.js`. SvelteKit 2 and Svelte 4 remain supported.
- Reproducible release archives with source identity checks and trusted npm publication.

### Changed

- Update the development and test dependencies past their published security advisories, apart from the last Svelte 4 and Vite 5 releases, and the esbuild release Vite 5 requires, that the Svelte 4 compatibility fixture tests against. The dependencies installed with the package are unchanged.

### Fixed

- Initialize SvelteKit before evaluating the WebSocket handler and, on SvelteKit 3, generated server entries, so module-scope environment reads receive initialized values.
- Load development WebSocket handlers through the SvelteKit 3 SSR environment so HTTP routes and WebSocket handlers share one module graph, including after route-only hot reloads.
- Bundle SvelteKit 3 instrumentation environment initialization for the single-process production entrypoint.
- Run the WebSocket handler's `init` hook in acceptor-mode cluster workers, which never called it, and finish it before the worker registers to receive connections. Acceptor mode is the default cluster mode outside Linux.
- Await WebSocket handler shutdown and initialization during development reloads, keep pending requests attached to the newest available handler, and discard stale module loads before they can replace it. Vite 5 returns 503 while a superseded load is pending, then reloads the current source after it settles. An import that never settles requires restarting the dev process. Preserve the shared HTTP/WebSocket module graph on Kit 2 and platform properties assigned during initialization.
- Give each development handler instance its own platform object with fresh built-in methods, so wrappers installed on them never stack across reloads, and copy custom platform properties, including shutdown restores and deletions, to the next platform. Reset the development platform after a lifecycle deadline so late property writes stay with the expired instance.
- Select the SvelteKit 3 development module graph independently of the configured adapter. Provide configuration instructions when handler builds lack esbuild on either Kit version or use unsupported Kit 3 fallback virtual imports.
- Preserve shutdown-before-init ordering during in-process development server restarts, including reused plugin instances, bound development lifecycle hooks to 30 seconds, and reject upgrades or streamed authentication responses from superseded handlers. Reload Kit 3 handlers when a missing dependency is created, and support handler reloads on Vite 5.0. With HMR, load a WebSocket handler file created while the dev server runs, also at a configured `handler` path, and retire the handler when its file is deleted, which Vite 5 kept live.
- Allow promises in the TypeScript declarations for subscription hooks and document asynchronous authorization.
- Deny development `platform.subscribe` and `platform.checkSubscribe` calls for sockets no handler owns when they go through a retired handler's platform, connections or authentication requests, or once a handler file has been found or configured but no handler instance is live, including before the first handler loads and after the file is deleted. Explain locked platform property errors on the next reload.
- Keep the development server running when a client resets its connection during a WebSocket upgrade, whether the upgrade is waiting for the handler or its `upgrade` hook or has just been refused.
- Ignore a development WebSocket upgrade request whose target does not parse as a URL, such as `//`, instead of stopping the dev server.

## [0.5.10] - 2026-10-09

### Fixed

- **`upgradeResponse()` headers no longer turn the WebSocket handshake into a `200 OK`.** With any response header returned from the `upgrade` hook, `files/handler.js` and `testing.js` wrote the headers inside `res.cork()` before `res.upgrade()`. uWebSockets.js writes an implicit `HTTP/1.1 200 OK` status line on the first `writeHeader()` and keeps the first status it wrote, so the `101 Switching Protocols` that `res.upgrade()` writes afterwards was dropped. Browsers refused the handshake (`Error during WebSocket handshake: Unexpected response code: 200`) while the server still ran `open()` for the socket, which then closed with 1006. The Vite dev server never takes this path, so it only showed in production builds. The status is now written before the first header on both surfaces; `res.upgrade()` tolerates the pre-written 101 and appends `Sec-WebSocket-Accept` to it. Pinned in `test/upgrade-response-handshake.test.js` against a real uWebSockets.js server: the raw status line is `101`, the header is present, an array value writes one line per element, and a hook without headers is unchanged. `test/e2e/prod.spec.js` reads the status line off the built production server the same way, and both e2e projects drive a throwing `open`, `message` (on both of the production handler's delegation paths), `close` and `unsubscribe` hook against the built production server and the Vite dev server: the client reads 1011 where the hook closes, a bystander keeps receiving, and the next connection or subscribe is served. The README note on refreshing session cookies, the build-time, runtime and dev warnings for `Set-Cookie` on the 101, and the JSDoc on `upgradeResponse()`, `authenticate` and `connect({ auth })` described this symptom (`open` fires, then the socket closes with 1006) as a rejection by named edge proxies; they now state what a cookie on the 101 depends on, every proxy in the path forwarding the 101 unchanged, and keep the `authenticate` hook as the robust route.

- **A WebSocket hook that throws or rejects no longer exits the process.** The `open`, `message`, `drain`, `close` and `unsubscribe` hooks were called from the transport callback without a catch and without handling a returned promise. A synchronous throw out of a uWebSockets.js callback is an `uncaughtException`, and a rejected promise from an `async` hook is an unhandled rejection; under Node's default policy either one terminated the whole server. (On `createTestServer` and the Vite dev server a synchronous throw from the `unsubscribe` hook was the one exception: the control-frame parse guard swallowed it and then forwarded the unsubscribe frame to `message` as raw bytes; it is now logged and not forwarded, as on the production handler.) The common shape is an `async open` that awaits something while the client hangs up, then touches the socket and gets `Invalid access of closed uWS.WebSocket`: one impatient client restarted the server for everybody. Every hook call on the three surfaces (production handler, `createTestServer`, Vite dev) now runs inside one boundary, `runHook` and `runUnsubscribeHook` in `files/utils.js`: the failure is logged once as `[ws] <hook> hook threw:` with the error; `open`, `message` and `drain` failures close only that connection with code 1011; `close` and `unsubscribe` failures are logged and the adapter's own teardown still runs. The hook is called as a method of the module or object that holds it and is still not awaited, so healthy hooks, their `this` and their timing are unchanged, and a present export that is not a function is reported instead of crashing. The hook types in `index.d.ts` now say `void | Promise<void>`. Pinned in `test/hook-boundary.test.js`: unit cases on the boundary with a fake socket, and real-server cases where a throwing `open`, a rejecting `async open` after the client has gone, a throwing and a rejecting `message`, a throwing `close` and a rejecting `unsubscribe` each cost at most their own connection, a bystander keeps receiving, and the next connection is served.

## [0.5.9] - 2026-10-02

### Fixed

- **A streamed response is no longer cut off after the first backpressure event: `uWebSockets.js` pinned to v20.69.0 (was v20.67.0).** Under v20.67.0 the chunk writer's writable wakeup was lost after the first time the socket buffer filled, so it waited out its drain deadline and closed the socket on a body cut at a buffer boundary. Backpressure is a socket-buffer event, not a slow-client one: on a real link any streamed body past a few hundred kilobytes reaches it at any client speed. A request carrying a cookie or an `Authorization` header takes the streaming write, so downloads and exports for logged-in users were the ones cut. v20.69.0 carries the upstream fix and is the build the 0.6 line already uses; the adapter's write path is unchanged. Upgrading the adapter moves the pin; an app that installs `uWebSockets.js` itself should move to `uNetworking/uWebSockets.js#v20.69.0` too. The install hints in the README and in the "could not load uWebSockets.js" errors name that version now (they still named v20.60.0). `test/e2e/prod.spec.js` streams 16 MiB through the built server to a slowly reading client and requires every byte; it fails on v20.67.0.

- **`TRACE`, `TRACK` and `CONNECT` are answered `405 Method Not Allowed` with an `Allow` header instead of `500`.** The fetch specification forbids these methods, so building the request for SvelteKit threw, and each probe answered 500 and logged an SSR error. They are now refused before the request is built. Every other method is handled as before. Pinned in `test/e2e/prod.spec.js` over a raw socket.

## [0.5.8] - 2026-05-23

### Fixed

- **`plugins/presence/server.js` mass-join fragmentation: `bufferDiff` deferred via `setTimeout(0)` instead of `queueMicrotask`.** Mirror surface to the same bug class the 0.5.6 cursor always-tick rewrite fixed for `broadcast` / `enqueueInbound`. The `queueMicrotask`-deferred flush assumed co-arriving `join` / `leave` ops share a JS task so they would all collapse into one diff per topic per iteration. They don't share a task: uWS dispatches each WS message as its own JS task and N-API drains microtasks at the C++/JS boundary between tasks, so the deferred flush ran BEFORE the next socket's handler and every per-message `bufferDiff` produced its own one-entry diff. The in-memory presence plugin shares the wire shape and the structural bug with the extensions-side `redis/presence.js`, so the same fix applies to both. Post-fix, `bufferDiff` arms a tracker-wide `setTimeout(() => flushDiffs(platform), 0)` on the first dirty entry; subsequent entries in the same iteration accumulate into `pendingDiffs` until the timer fires. `setTimeout(0)` lands in libuv's timers phase, which fires only after the poll phase has dispatched every ready socket message in the current iteration. `diffFlushTimer` handle stored so `clear()` can cancel a pending flush. New cross-task-boundary regression test drives 50 unique joiners across `await Promise.resolve()` boundaries (the exact dispatch shape uWS produces) and asserts they all coalesce into one diff per topic. `flushDiffs()` accessor is unchanged in shape - tests still drain synchronously.

- **`files/handler.js batchRelay`: same `queueMicrotask` -> `setTimeout(0)` swap for the cross-worker postMessage batching.** Each WS-dispatched publish in a multi-process deployment relays through this batch into one structured-clone postMessage to the parent process. Under per-WS dispatch the microtask-deferred flush fired between handlers, so N publishes from N socket handlers became N structured-clones instead of one batched message. Same structural fix: timer handle in `relayTimer`, armed on first entry, drains at the next tick.

## [0.5.7] - 2026-05-23

### Changed

- **Presence wire events renamed: `presence_state` -> `state`, `presence_diff` -> `diff`.** Breaking for hand-rolled clients that decode the `__presence:{topic}` channel directly; the bundled `presence()` Svelte store is updated in lockstep and unaffected. Every other plugin already uses bare single-word event names scoped to their own `__plugin:` topic (cursor's `catalog`/`join`/`update`/`bulk`/`remove`, groups' `join`/`leave`/`close`, replay's `truncated`), so the rename brings presence in line. Topic prefix already namespaces the channel; event names don't need a second prefix. Tests, JSDoc, `.d.ts` types, README wire-format section, and 0.4-to-0.5 MIGRATION decoder snippet all updated. The extensions package's `redis/presence.js` carries the same rename, so cluster and single-instance backends speak one wire shape; Prometheus metric names (`presence_diff_frames_total`, `presence_diff_coalesced_total`) are unchanged - those are Prometheus-side identifiers, not wire events.

## [0.5.6] - 2026-05-23

### Fixed

- **`plugins/cursor/server.js`: leading-edge synchronous fire path removed; every broadcast now goes through the scheduler tick. Supersedes the 0.5.5 `queueMicrotask` defer, which didn't fix the production fragmentation.** The 0.5.5 fix assumed co-arriving cursors share a single JS task (so a microtask-deferred flush could batch them). In production they don't: uWS dispatches each WS message as its own JS task and N-API drains microtasks at the C++ <-> JS boundary between tasks. A `queueMicrotask`-deferred flush therefore runs BEFORE the next socket's message handler - cross-socket coalescing window is zero. Demo-side smoothness probe on 0.5.5 against the same 1000-cursor load profile still showed ~99% single-cursor UPDATE / ~1% BULK (the pre-fix shape: 3356 UPDATEs vs 12 BULKs in 30 s). The bench shipped with 0.5.5 (`bench/micro-cursor-microtask-defer.mjs`) was misleading because its driver ran all broadcasts in one synchronous loop - the input shape that the microtask defer happens to handle correctly, not the input shape production has.

  **The real fix: always-tick.** Drop the leading-edge fire entirely. Every broadcast appends to `state.dirty`, adds the topic to `dirtyTopics`, and arms the tracker-wide tick timer at `delay = elapsed >= topicThrottleMs ? 0 : topicThrottleMs - elapsed`. `setTimeout(0)` is a libuv timers-phase callback that fires only after the poll phase processes every ready message on every socket - so all broadcasts dispatched in the same loop iteration end up in one flush, regardless of how many task boundaries separate them. The `pendingMicroflush` flag is gone; the `queueMicrotask` call is gone; the leading-edge branch in `broadcast()` is gone. One code path, one timing model.

  **Latency cost.** The first cursor on an idle topic now waits up to `topicThrottleMs` (default 16 ms / one frame budget) before its frame leaves. Below the perceptual floor for cursor at any reasonable cadence target. The cost buys cross-socket coalescing, which is what the demo's 1000-cursor stress profile actually needs.

  **Tests.** New regression test in `test/cursor.test.js` drives broadcasts across `await Promise.resolve()` boundaries (the cross-task shape that would have caught 0.5.5): 50 cursors each in their own microtask-separated task, fire the tick, expect 1 bulk of 50 entries / 0 single-cursor UPDATEs. Multi-cycle saturation regression test (10 cycles x 50 cursors, each cursor its own task) pins the same property across cadence boundaries. Five existing tests updated for the always-tick timing (sync assertions immediately after `c.update(...)` become `vi.advanceTimersByTime(topicThrottleMs); expect(...)` because the tick is now the only flush path).

  **Bench rewrite.** `bench/micro-cursor-microtask-defer.mjs` rewritten to drive cross-task. Now compares all three variants (sync leading-edge / `queueMicrotask` defer / always-tick) under `await Promise.resolve()` separation between every broadcast. Variants A and B leak single-cursor UPDATEs out; variant C does not, and produces bulks at the full per-cycle population.

  The extensions package's `redis/cursor.js` carried the same shape in both `broadcast()` and `enqueueInbound()`, taking the same always-tick rewrite and the same `pendingMicroflush` flag removal.

## [0.5.5] - 2026-05-22

### Fixed

- **`plugins/cursor/server.js`: leading-edge fire deferred by one microtask so co-arriving cursors batch into a single frame instead of fragmenting into per-cursor UPDATEs.** Pre-fix, `broadcast()` flushed synchronously when the cadence window was open. Under steady incoming load with event-loop pauses > `topicThrottleMs` (V8 GC, uWS internal work, outbound drain from prior flush) every post-pause first cursor leaked out alone as a single-cursor `update` while the rest of the burst queued for the trailing tick. Reported at 1000-cursor stress on Hetzner CCX13 (4 replicas, `WORKERS=8`, `topicThrottle: 8`): a 30s steady-state probe saw **1794 single-cursor UPDATEs vs 38 BULKs (86% fragmentation)**, and per-cursor effective update rate at the subscriber collapsed to 0.14 Hz vs the ~125 Hz cadence target. Root cause: `if (now - lastFlush >= topicThrottleMs) { lastFlush = now; flushDirty(...); state.dirty.clear(); }` fires before any subsequent broadcast in the same JS pass has a chance to add itself to `dirty`. Fix: claim the cadence slot synchronously (`lastFlush = now`) but defer the actual flush via `queueMicrotask` - microtasks run after the current sync code completes but before the next event-loop tick / I/O / setTimeout, so every broadcast in the same uWS message-handler batch lands in `dirty` before the flush fires. A new `pendingMicroflush` flag on each topic's state prevents double-scheduling when multiple cursors enter the same window. Expected effect at the demo's load profile: single-cursor UPDATE rate collapses toward zero, BULK rate rises to the cycle rate, and per-cursor effective update rate at the subscriber returns to the cadence target. New regression test in `test/cursor.test.js` pins the contract: 10 simulated bursts of 50 cursors each (pause > `topicThrottleMs` between bursts) produce 0 single-cursor UPDATEs and 10 BULKs of 50 entries each. Pre-fix this test failed with N UPDATEs + N BULKs. Three existing tests updated for the microtask-deferred timing (sync `expect(...).toHaveLength(1)` immediately after `c.update(...)` becomes `await Promise.resolve(); expect(...).toHaveLength(1)` to let the leading microtask drain). Microbench `bench/micro-cursor-microtask-defer.mjs` confirms the shape across 100 bursts x 250 cursors: pre-fix 1 UPDATE + 99 BULKs of mixed cursor count vs post-fix 0 UPDATEs + 100 BULKs of 250 cursors each. The same pattern existed in `svelte-adapter-uws-extensions@^0.5.5` (`redis/cursor.js` `broadcast()` and `enqueueInbound()`), taking the same `queueMicrotask` defer.

- **`platform.subscribe(ws, topic)` no longer crashes the worker when the WebSocket closes during the awaited subscribe-hook gate.** Pre-fix, server-side callers (RPC handlers, plugin attach paths, framework integration layers) routinely reached the post-`await` `ws.subscribe(topic)` call with a freed native handle - typical at mass-connect / backpressure churn where 10-15% of WS connections close mid-setup. uWS threw `Invalid access of closed uWS.WebSocket`, the exception bubbled out as an uncaught error, the worker process exited, and every other subscriber on that worker was dropped. Repro is reliable under "many WS opens, async setup, some close during setup" (e.g. a `joinBoard` RPC that runs `auth -> presence.join -> cursor.attach` at 1000+ concurrent cursors). With this change, every ws-targeted public platform method swallows uWS's closed-WS exception, returns a success-shaped no-op sentinel, and bumps a new counter (see below). Affected methods: `subscribe`, `unsubscribe`, `send`, `sendCoalesced`, `sendTo`, `request`. The wire-level `subscribe` / `subscribe-batch` message-handler paths and the internal `sendSubscribed` / `sendSubscribeDenied` / `bumpIn` / `bumpOut` helpers are hardened the same way - they sit behind every `await` in the message router. Plugin direct `ws.subscribe` sites (presence join + sync, groups join, cursor user-data read) gain local try/catch guards since they bypass the platform layer. Microbench (`bench/micro-subscribe-trycatch.mjs`, V8 turbofan, 50M iterations across 10 alternating rounds): the new `try/catch` wrappers are within noise floor (delta `-0.26%` to `+0.35%` vs. `+/-0.38%` baseline stddev). Six regression tests in `test/closed-ws-abort.test.js` cover the deterministic case (close, wait, call) and the production-shaped race case (subscribe-hook awaits, client closes during await, platform.subscribe returns null instead of throwing). Mirrored in `testing.js` so `createTestServer` exposes the same closed-WS-safe contract.

### Added

- **`platform.closedWsAborts`: read-only int counter of best-effort uWS operations that aborted because the WebSocket had already closed.** Monotonic, per-worker. Bumped by every closed-WS swallow described above. A non-zero value is normal under client churn; a rapidly-growing value under steady load indicates either pathological client behaviour or that the server's async setup path is too long for its connect rate. Sum across workers in clustered mode for cluster-total visibility. Type added to the `Platform` interface; mirrored on the vite (dev) platform as a constant `0` and on the `testing.js` platform as a live counter so test code can assert on the abort path.

## [0.5.4] - 2026-05-22

### Added

- **`plugins/cursor/server.js`: single-timer scheduler replaces per-topic setTimeout.** Pre-fix, every active topic with a pending coalesce window held its own `setTimeout` - N active topics = N pending timers in Node's timer queue, scheduling overhead scales with topic count. With this change, the entire tracker holds at most one `tickTimer` aimed at the next earliest topic deadline; on fire, the tick walks a bounded `dirtyTopics` Set (sized by mover count, not active-topic count) and re-arms for the next pending deadline. Drift is also fixed structurally: the previous code anchored `lastFlush = Date.now()` on the ACTUAL fire time, so a single late fire pushed every subsequent cycle's deadline (compounding under sustained event-loop saturation). New code anchors `lastFlush += topicThrottleMs` (target-relative), so a late fire affects exactly one cycle - the next deadline still aims for the original cadence edge. Multi-cycle backlog (event-loop saturation > `topicThrottleMs`) collapses to `now` to avoid queueing phantom catch-up fires.

  Visible to operators via the new `stats()` accessor (below). Existing per-topic timer cleanup paths in `clear()` and `clearTopicFlush()` updated to also clear the tracker-wide `tickTimer` and `dirtyTopics` Set. No public API change; same behavior contract (leading-edge synchronous flush + trailing-edge coalesce). Mirrors the matching change in `svelte-adapter-uws-extensions@^0.5.4` (`redis/cursor.js`).

- **`plugins/cursor/server.js`: `stats()` accessor on the tracker for scheduler health observability.** Returns `{ flushes, driftMeanMs, driftMaxMs, dirtyTopicsCurrent, activeTopicsTotal }`. Leading-edge synchronous flushes count in `flushes` but not in drift stats (they fire on the call thread, not via the scheduler; their drift is structurally zero). Always-on, near-zero cost. Operators can spot sustained event-loop saturation (`driftMeanMs > topicThrottle`) or one-off GC pauses (`driftMaxMs` spikes vs. mean) from the same accessor. Type added to the `CursorTracker` typedef. Five new tests in `test/cursor.test.js`.

## [0.5.3] - 2026-05-22

### Added

- **`plugins/presence/client.js` now sends a `{type:'presence-snapshot', topic}` text frame on every `status === 'open'` (initial connect + reconnect), symmetric to the existing cursor `cursor-snapshot` send.** Pre-fix, presence had no reconnect-snapshot path: a client whose connection dropped (deploy / network blip / tab resume) missed any `presence_diff` frames during the disconnect window and its in-memory map stayed at whatever it last knew. Global presence accidentally self-healed because most apps call `presence.join('global')` from the `open` hook (which fires on every reconnect); per-board presence did not have an equivalent auto-rejoin. The new frame routes to a server-side handler in `svelte-adapter-uws-extensions@^0.5.3` (`presence.hooks.message`) which re-emits a `presence_state` to the requesting ws via `tracker.sync()`. Without the extensions update the server ignores the frame (no-op), so the client send is safe to ship independently.

### Changed

- **`plugins/presence/client.js` heartbeat handler accepts both `{userKey: data}` map (new) and `[key, ...]` array (legacy) shapes.** Pre-fix, the handler only knew the array branch and could only refresh `existing` entries' timestamps; an entry the client had already swept could never be recovered from a heartbeat alone. The new branch refreshes existing AND re-adds missing entries from the per-user data carried in the map. Triggered by the matching server change in `svelte-adapter-uws-extensions@^0.5.3` (`redis/presence.js` heartbeat tick). Pairs with the new `presence-snapshot` send above so presence is fully self-healing across reconnects and missed heartbeats.

- **`MessageContext` (the second argument to the `message` hook in `hooks.ws.js`) gains an optional `msg` field carrying the JSON-parsed envelope when the adapter already parsed the frame for control-message routing (subscribe / unsubscribe / hello / resume / reply / subscribe-batch) but no control type matched.** Pre-change, the adapter did `TextDecoder + JSON.parse` on every text frame whose 4th byte was `y` (i.e. matching `{"ty`) to check for control envelopes, then threw the parsed value away when none of the known types matched, forwarding only the raw `ArrayBuffer` to the user handler. Plugin-layer dispatchers (`svelte-realtime`'s `onJsonMessage` callback, `cursor.hooks.message` wired through `createMessage({ onUnhandled })`) then re-ran the same parse a second time on the raw bytes. With this change, the parsed value is kept in scope and forwarded as `ctx.msg` on the fall-through delegation, halving the parse cost on the dispatch path. The field is also set to `undefined` (not absent) when the frame is binary, prefix-miss, parse-failure, or parses to a non-object (null / primitive / array), so the context object has a stable hidden-class shape across all message paths. Existing handlers that destructure `{ data, isBinary, platform }` are unaffected (the new field is ignored by destructuring). Same change applied to both production (`files/handler.js`) and dev (`vite.js`) entry points so behaviour matches across modes. Type added to `MessageContext` in `index.d.ts`.

- **In-memory presence server (`plugins/presence/server.js`) heartbeat wire shape changed from a keys-only array to a `{userKey: data}` map.** Pre-change, the in-memory server emitted `[key1, key2, ...]`; the client's new heartbeat handler (above) could only refresh entries already in the local map from that shape, so an entry the client had already swept could not be re-added until the next `presence_diff` / `presence_state` arrived. The new shape carries each active user's current data, so heartbeats both refresh existing entries AND re-add any entry the local sweep had removed - matching the Redis-backed variant in `svelte-adapter-uws-extensions/redis/presence`. With this change, a single browser bundle now sees the same wire from both backends without per-protocol branches. Existing array-shape back-compat is kept on the client side for older servers; this repo's server now emits only the new map shape. Two tests in `test/presence.test.js` adjusted assertions on the heartbeat payload; one new test pins the `{userKey: data}` shape with two users.

- **In-memory presence server `heartbeat` option default changed from `0` (disabled) to `30000` ms.** Pre-change, the in-memory server emitted no heartbeats out of the box, so any client passing `maxAge` would have entries permanently sweep out (no refresh path other than `presence_diff`). With heartbeats default-on, the `maxAge` self-healing path actually works without per-app configuration: a still-present user is refreshed (or re-added) every 30 s, and ghost entries left over by silent server-side cleanup (cluster mass-disconnect, ungraceful client close, transient JS-thread saturation that drops a `presence_diff`) clear within one sweep window. Apps that prefer zero wire traffic between events (no `maxAge` consumers, out-of-band liveness) opt out with `heartbeat: 0` explicitly. `heartbeat` is now validated as a non-negative finite number at construction (`NaN` / `Infinity` / negative throw). Two new tests in `test/presence.test.js`: one pins the 30 s default firing, one pins the validation; the existing "does not publish when heartbeat is 0 or omitted" tightened to require `heartbeat: 0` explicit (omitted now defaults to on).

- **Presence client `maxAge` default changed from `0` (disabled) to `90000` ms.** Pre-change, `presence(topic)` with no options never expired entries client-side, so a silent server-side TTL expiry left a ghost user in the UI until a full page reload. Made safe by the heartbeat changes above: still-present users refresh on every 30 s heartbeat (3x safety margin against the 90 s sweep window), and genuinely-gone users clear within 90 s of disconnect. Admin / audit views that want unbounded retention ("show every user who ever touched this topic") opt out with `maxAge: 0`. The default matches the cluster-aware Redis variant's `ttl: 90` server-side TTL default, so a user customizing one side has a natural pairing for the other. The client-side `cacheKey` is now uniform (`topic + '\0' + maxAge`) since there is no longer a "no-sweep" default branch.

### Fixed

- **Default `presence(topic)` usage stops leaving stale "X here" badges after ungraceful disconnects.** Pre-fix, callers like `BoardCard` that called `presence(topic)` with no options defaulted to `maxAge: 0`, so when a user disconnected ungracefully their `presence_diff` leave never fired and the badge stuck at 1 until full page reload. The combination of the three presence changes above (heartbeat map shape, server heartbeat default on, client maxAge default on) means every default-`presence(topic)` call now self-heals within 90 s of an ungraceful disconnect, without per-call configuration. Apps that explicitly relied on entries-never-expire (admin / audit views) opt out with `maxAge: 0`.

## [0.5.2] - 2026-05-22

### Changed

- **Cursor plugin: wire format split into a roster channel (`catalog` / `join`) and a positions channel (`update` / `bulk` / `remove`), so user metadata flows once per (ws, topic) instead of on every position frame.** Pre-change, the in-memory plugin emitted `update {key, user, data}` on every move and `snapshot [{key, user, data}]` on attach; user metadata (avatar, name, color, etc.) rode on every frame. The Redis-backed cursor in the extensions package had already moved to the split-channel format (catalog separate from positions) for bandwidth reasons, leaving the shared client (`plugins/cursor/client.js`) speaking two protocols. The in-memory variant now matches: `join {key, user}` fires once per (ws, topic) the first time that ws moves on the topic, `update {key, data}` and `bulk [{key, data}]` carry positions only, `snapshot()` sends `catalog [{key, user}]` followed by `bulk [{key, data}]` (two `platform.send` calls instead of one). The client merges the two streams locally and yields the same public shape (`Readable<Map<string, {user, data}>>`). Positions whose user is not yet known are withheld until the matching join arrives - they appear on the next render once the catalog catches up. With this change the single browser bundle now works against either backend without per-protocol branches, and per-frame wire bytes drop from ~100 bytes per cursor to ~16 bytes per cursor at peak. Tests in `test/cursor.test.js` and `test/client-real.test.js` rewritten for the split shape; new tests cover the join-before-update ordering and the catalog roster-replacement semantics.

- **Cursor plugin: new `topicThrottle` option (default 16 ms = 60 Hz) coalesces all dirty movers on a topic into a single frame per window.** Pre-change, every accepted `update()` produced one `platform.publish`, so an N-mover topic broadcasting at 60 Hz issued N publishes per tick to every subscriber. With `topicThrottle` enabled, the per-cursor throttle still bounds each user's send rate, but a per-topic leading + trailing edge timer collects every dirty mover that lands in a single window and flushes them as a single `update` (one mover) or `bulk` array (multiple movers). At N=1 the leading edge fires immediately so latency is unchanged; at N=many the wire-byte and subscriber-callback count drop by roughly the mover count. Default 16 ms matches the per-cursor `throttle` (also defaulted to 16 ms now) for symmetry; raise to 33 (~30 Hz) for high-density rooms, lower to 8 (~120 Hz) for high-refresh demos, set to 0 to disable coalescing. The per-cursor `throttle` default also moves from 50 ms to 16 ms so out-of-the-box cursor feel matches a typical 60 Hz display; apps that explicitly set `throttle` are unaffected. Three new test groups in `test/cursor.test.js` cover single-mover leading-edge (no-bulk), two-mover trailing flush, multi-mover bulk shape, and the `topicThrottle: 0` disable path. Bench `bench/29-cursor-coalesce-ab.mjs` pins both halves of the contract: at N=1 with `topicThrottle: 0` (the old code path) there is no regression; at N=100 movers/60 Hz the coalesced variant reduces `platform.publish` ops by 37x (6000 -> 162) and wire bytes by 2.34x (523 KB -> 224 KB).

- **Cursor plugin client: new `move(topic, data)` helper coalesces sends via `requestAnimationFrame`, capping cursor wire traffic at the display refresh rate without user code.** Pre-change, the documented client-side pattern was for callers to send their own `{type: 'cursor', topic, data}` frame via `connect().send(...)` on every `mousemove` event. A high-DPI mouse fires `mousemove` at up to 1000 Hz; without manual throttling, callers paid the wire cost of 1000 sends per second per active topic - the server-side `throttle` would discard most of them, but only after each one crossed the wire. `move()` keeps a per-topic latest-wins map in module state and flushes it on the next animation frame, so on a 60 Hz display the rate naturally caps at 60 Hz and on a 120 Hz display at 120 Hz. Multi-topic callers do not clobber each other (the pending map keyed by topic). Resolves `requestAnimationFrame` at call time so a polyfill installed after import (or a test substitution) is honored; falls back to `setTimeout(_, 16)` when rAF is unavailable; no-op outside a browser (SSR-safe). README example switches to the recommended `move()` path; raw `connect().send(...)` still works for power users. Three new test cases in `test/client-real.test.js` cover within-frame coalescing, cross-topic isolation, and cross-frame scheduling.

### Fixed

- **`test/vite.test.js`: tests realigned with the Vite 7 environment-API plugin shape.** Pre-fix, eight tests under `vite plugin > plugin shape` / `configureServer` / `config hook (SSR build)` failed because they exercised the removed `plugin.config()` hook (now `configResolved` + `buildStart`) and passed `httpServer` mocks without `.once()` (the dev plugin registers a `close` listener via `server.httpServer?.once('close', ...)` to fire the user's `shutdown` hook on dev-server restart). Plugin behavior is unchanged; this is a test-only fix. The new SSR-build tests drive the `configResolved` -> `buildStart` flow with a mocked `emitFile` and assert the `ws-handler.js` chunk is emitted exactly when the build resolves as SSR; the new client-environment test pins the "do not emit on the client environment of a multi-env SSR build" branch added in 0.5.0-next.24. `configureServer` mocks now carry `once: vi.fn()` alongside the existing `on:` mock so the close-listener registration does not throw.

- **README, MIGRATION, JSDoc, and inline source comments around `websocket.maxPayloadLength` corrected: uWS's own default is 16 KB, not 16 MB.** Four places stated the false "uWS itself defaults to 16 MB" framing (`README.md` "Backpressure and connection limits" section, `MIGRATION.md` "Default `maxPayloadLength` raised from 16 KB to 1 MB" section, `index.d.ts` JSDoc on the `maxPayloadLength` config option, and the inline comment in `index.js` above the `wsOpts.maxPayloadLength` default). The actual uWS default per `node_modules/uWebSockets.js/index.d.ts` is `16 * 1024`. The adapter previously matched uWS's 16 KB default and raised to 1 MB in 0.5 because 16 KB was excessively conservative for typical app payloads (forced chunked-upload frameworks to use ~12 KB chunks). The corrected framing preserves the 0.5 change narrative without the false uWS-baseline claim. Docs-only change; no runtime behaviour change.

## [0.5.1] - 2026-05-17

### Fixed

- **`WS_*` userData slot symbols in `files/utils.js` switched from `Symbol(...)` to `Symbol.for(...)` so handler.js, vite.js, testing.js, and downstream extensions (e.g. `svelte-adapter-uws-extensions/redis/registry`) resolve to the same global symbol regardless of how `utils.js` was loaded.** Pre-fix, each `Symbol('adapter-uws.ws.subscriptions')` call returned a fresh unique value. In a single-module-instance setup (everything imports the same `files/utils.js`) this was fine. But the adapter's build step bundles `handler.js` + `utils.js` into the SvelteKit build artifact (`build/handler.js`), so the bundled `utils.js` is a _different module instance_ from the one a runtime extension loads via `node_modules/svelte-adapter-uws/files/utils.js`. Two instances meant two distinct symbols for each slot - the handler stamped subscriptions / session-id / stats under one symbol and a runtime-loaded extension (the cluster registry walks every `ws.getUserData()[WS_SUBSCRIPTIONS]` to rebuild routing tables) read under the other, silently dropping every cross-module lookup. The failure was invisible in single-process dev (only one instance ever loaded) and surfaced only in clustered + extension production where subscription rebuilds returned empty sets. Fix is one-character per export (`Symbol(x)` -> `Symbol.for(x)`) which routes via the V8 global symbol registry and gives identity-by-key across every module instance in the process. Trade-off: user code that calls `Symbol.for('adapter-uws.ws.subscriptions')` can now reach these slots; documented at the top of the symbol block as a deliberate accept since the alternative was a silent cluster-routing break.

## [0.5.0] - 2026-05-16

Published stable release promoting the prerelease line; its changes are recorded under [0.5.0-next.24] and the earlier prerelease entries below.

## [0.5.0-next.24] - 2026-05-16

### Security

- **README: new `### Authorization model` subsection in `## Plugins` + per-plugin callouts on every in-memory primitive.** Pre-fix, the README described each plugin's mechanics but never said in one place that the plugins are authorization-free primitives - identity-blind helpers whose only auth contract is "the caller has already decided". The plugin sections individually used phrasing that could mislead a casual reader (`Broadcast groups: "Like topics but with access control"` reads like the plugin itself authorizes; `Presence: select(userData)` reads like an identity check). The fix adds a single canonical `### Authorization model` section at the top of `## Plugins` that names the contract (handler is the gate, `upgrade()` provides identity, derive plugin keys from trusted identity prefixes) with a concrete `withLock` + `ws.getUserData()` example, then adds a 1-3 line `> **Authorization:** ...` callout to each of the 11 named plugin sections (Replay, Dedup, Presence, Typed channels, Throttle/debounce, Rate limiting, Cursor, Queue, Lock, Session, Broadcast groups). Each callout explains the specific failure mode (e.g. dedup key collision across users, lock key DoS via wire-supplied key, presence subscribe gate, rate-limit-vs-auth distinction) and links back to the canonical section. Middleware is intentionally excluded - it is the gate, not a primitive. No code change; docs only.

- **Cursor plugin: `update()` caps topic length at 256 chars and JSON-encoded data at 8 KB by default.** Pre-fix, `cursor.update(ws, topic, data)` accepted any topic / data shape from the message hook. A misbehaving (or hostile) client could send a multi-MB cursor frame and the plugin would broadcast it via `platform.publish` to every subscriber - amplifying the abuse. Cursor positions are by definition small (~30 bytes for `{x, y}`); legitimate use never hits the new caps. Updates whose topic or payload exceeds the cap are silently dropped (cursor is best-effort fire-and-forget; throwing into the message hook would be the wrong shape). The 8 KB data check also rejects unserializable payloads (BigInt, circular references) early instead of letting them throw later in `platform.publish`. Empty / non-string topic is also rejected (was silently a no-op via the `topic !== ''` check; now explicit at the top of `update()`). Configurable via `maxTopicLength` and `maxDataBytes` options. 9 new regression tests in `test/cursor.test.js`.

- **Middleware plugin: `ctx.locals` is now `Object.create(null)` (prototype-less).** Pre-fix, `ctx.locals = {}` had `Object.prototype` in its chain. A middleware that copied in attacker-influenced data (`ctx.locals[msg.field] = value`) could mutate `Object.prototype` when `msg.field === '__proto__'` (or `'constructor'` / `'prototype'`), polluting every plain object in the realm. With `Object.create(null)`, the same assignment writes a normal own property and the prototype chain stays clean. One-character change in default; removes one foot-shooting class. 1 new regression test in `test/middleware.test.js` writes `ctx.locals['__proto__'] = { polluted: true }` and asserts `({}).polluted` is undefined.

- **`createLock()` gains `maxWaitersPerKey` option (default 1000) capping the per-key waiter queue.** Pre-fix, `createLock()` had `maxKeys` (cap on total tracked keys) but no cap on the queue length per single key. A hot key (e.g. every authenticated client racing for `lock-${roomId}` at once) could grow the waiter queue without bound, anchoring memory per pending caller until the contention chain drained. The new cap turns this failure mode from "OOM" into a typed synchronous rejection: when `state.queue.length >= maxWaitersPerKey`, the new arrival is rejected with `LockQueueFullError` (`code: 'LOCK_QUEUE_FULL'`, `.key`, `.maxWaitersPerKey`) and the caller can shed the request (503, retry-later) without blocking the chain further. The currently-holding caller and any waiters already queued continue normally; only new arrivals are shed. Default 1000 fits the operational shape of every realistic app (1000 simultaneous waiters on one key is already a sign of misbehavior); apps with legitimate fan-in can opt up. 5 new regression tests in `test/lock.test.js` cover the cap at 3, default 1000, per-key independence, and the initial-acquirer path (which doesn't create a waiter).

- **SSR responses default-fill `x-content-type-options: nosniff` when the response did not already set one.** Pre-fix, the adapter only injected `nosniff` for static-asset responses ([runtime handler](./src/runtime/handler.js#L207)); SSR responses produced by SvelteKit's response handler did not get the default. An SSR endpoint that returned an unexpected content-type (a JSON endpoint returning text, an image endpoint with a non-image mimetype, etc.) was vulnerable to MIME-sniffing by older browsers and a small class of polyglot file attacks. Fix: the SSR `writeHeaders` path now checks every response's headers for an existing `x-content-type-options` entry and adds `nosniff` only when one is absent. Apps that set their own value (via `+server.js` / `+page.server.js` headers, hooks, or middleware) see no change. Defense-in-depth - no live exploit on the demo or docs since both serve correct content-types - but closes the gap so a future SSR handler that forgets the header still gets MIME-sniffing protection. Other security-header defaults (CSP, X-Frame-Options, Referrer-Policy) intentionally NOT defaulted here because CSP needs app-specific care for inline-hydration / iframe shapes, X-Frame-Options breaks legitimate embeds, and Referrer-Policy choices vary by app. Those belong in `hooks.server.js`.

- **`dedup`, `lock`, `throttle`/`debounce`, and `queue` plugins cap user-supplied keys at 256 characters by default.** Pre-fix, all four plugins accepted arbitrarily long string keys at their main entry points (`dedup.claim/has/delete(id)`, `lock.withLock(key, ...)`, `throttle.publish(_, topic, ...)`, `queue.push(key, ...)`). With each plugin's default `maxEntries`/`maxKeys`/`maxTopics`/`maxSize` = 10k-1M, an attacker (or a buggy upstream that took client-controlled input straight into a plugin call) could anchor a 1 MB key per slot, pinning gigabytes of heap until the entry expired. The plugins are documented as in-process primitives, but their primary use sits one async layer above an authenticated WebSocket - that is exactly the trust boundary where a bounded cap belongs.

  Fix: each plugin now exposes a `maxIdLength` / `maxKeyLength` / `maxTopicLength` option (defaulting to 256 characters) and validates user-supplied identifiers at the entry boundary. Overflow throws synchronously for `dedup` / `throttle` / `debounce` and rejects the returned promise for `lock` / `queue`. The error names the actual key length so callers can log the offender. Validation is a single `.length` comparison per call (negligible on hot paths). 256 is generous for typical id shapes (UUIDs 36, ulids 26, base64 nonces under 64); apps with legitimately longer composite keys can opt up via the new option.

  Apps that already used short identifiers (effectively all production usage) see no behavior change. Apps that route client-controlled strings directly into one of these primitives without sanitization now fail loudly at the boundary instead of silently anchoring memory. JSDoc + `.d.ts` updated for all four plugins.

- **`createPresence()` default `select` now strips sensitive-looking userData keys before broadcast (was `(ud) => ud`, pass-through).** The in-memory presence plugin's pre-this-change default broadcast the entire userData object to every presence subscriber of a topic, including any fields the host app stashed there for server-side use (session token, IP, server-only flags). The documented warning said "use the select option to strip private fields" but the default itself did the opposite of strip - it passed everything through. A zero-config `createPresence()` call that the developer expected to be safe was the most likely failure mode: the dev returns an object from `upgrade()` for server-side authorization, never thinks about presence, and the same shape lands in every connected client's `presence_state` snapshot.

  Fix: the default extractor is now a recursive denylist mirroring the cluster-aware Redis presence plugin (`svelte-adapter-uws-extensions/redis/presence`). It drops `__`-prefixed, `constructor`, `prototype`, and any key matching `/token|secret|password|auth|session|cookie|jwt|credential/i`. Binary views (Buffer / TypedArray / DataView / ArrayBuffer) become the placeholder string `'[bytes: <len>]'` so raw bytes do not land in presence frames. Every other field passes through unchanged, so the default keeps working with arbitrary application field names (avatar, color, role, org, etc.) and apps that did not configure `select` see most of their userData broadcast unchanged - only the known-credential shapes are dropped. The cycle-safe walk uses a per-call WeakSet so a userData object that holds a back-reference to itself does not blow the stack.

  Apps that need tighter control can pass an explicit allowlist: `createPresence({ select: (ud) => ({ id: ud.id, name: ud.name }) })`. Apps that relied on full passthrough (and have audited their userData) can restate it explicitly: `createPresence({ select: (ud) => ud })`. The demo (`select: (u) => ({ id: u.id, name: u.name, color: u.color })`) and docs (`select: (userData) => ({ id: userData.id })`) both supply explicit select functions, so neither is affected.

  Operator action: none for apps that supply `select`. Apps without `select` that stash credentials directly in userData (the previously-leaky pattern) silently stop broadcasting those fields - this is the intended fix, not a regression. Performance: O(N) deep walk per `presence.join` instead of O(1) reference pass; the join call site fires once per topic-per-connection, not per message, so the cost is amortized across the connection lifetime and unmeasurable on the data plane.

### Changed

- **`nextReconnectDelay()` JSDoc clarifies that the default `Math.random()` randFactor is reconnect-backoff jitter and not security-relevant.** The helper accepts an optional `randFactor` parameter so tests can pin it; the default `Math.random()` is the correct primitive for thundering-herd avoidance. A future contributor reading the code should not mistake the random factor for a value that crosses a trust boundary and "fix" it by swapping in `crypto.randomBytes` (which would be wasted entropy plus a different API shape). Comments-only change.

### Fixed

- **HTTP request body pre-allocation uses `Buffer.alloc` (zero-fill) instead of `Buffer.allocUnsafe`.** The pre-allocated body buffer (used when `Content-Length` is present and the body is at most 64 KB) is sized by the declared `Content-Length` but only filled up to the actual bytes received. The consumer of the buffer today reads only `subarray(0, offset)`, so any uninitialized tail bytes from prior heap allocations were not directly reachable through normal handler paths - the previous code was not actively leaking. The change is defense-in-depth: zero-fill closes the pattern so a future refactor that widens what gets enqueued (or any downstream read that reaches past the consumer-visible length into `buf.buffer`) cannot expose heap residue from prior requests. Cost: one memset of up to 64 KB per pre-allocated body, negligible against the network I/O the same request already absorbs.

- **Replay plugin `since(topic, since)` and `replay(ws, topic, sinceSeq, ...)` now reject malformed `sinceSeq` values.** Pre-fix, a negative `sinceSeq` (e.g. `-1`) satisfied `entry.seq > -1` for every buffered entry, so the in-memory `readSince` returned the entire ring buffer instead of "messages strictly after seq N". The plugin is documented as a building block (host app authorizes the caller before invoking it), but a buggy host that forwards client input unchecked would degrade an authorized "resume from N" into "dump everything." Same risk shape for NaN, Infinity, fractional, and non-number inputs. Fix: gate both entry points with `Number.isInteger(value) && value >= 0` and treat invalid as "no data" (`since()` returns `[]`; `replay()` emits the `end` marker only, preserving the wire protocol shape). `+8 new test cases` in `test/replay.test.js` covering negative / NaN / Infinity / fractional / non-number sinceSeq for both `since()` and `replay()`, plus regression coverage for the still-accepted `0` (resume-from-start).

### Removed

- **`websocket.workerRelayHmacSecret` option removed.** The cross-worker relay HMAC defense (added in next.20) was functionally broken: the sender attached `mac` to batched relay entries, but the primary's `publish-batch -> publish` rewrite at `index.js` destructured only `{ topic, envelope }` and dropped the mac before forwarding to receiver workers. Receivers expected the mac when the secret was set, so enabling the option caused every legitimate batched relay to fail with `relay.mac-fail` rather than only forged ones - the defense rejected all traffic instead of just attackers. No reports surfaced this in production, suggesting no live consumers. Beyond the bug, the underlying threat model does not justify the feature: worker threads share heap with the primary, so a worker capable of forging `parentPort.postMessage` envelopes is already running attacker code in the same memory space as the verifier - HMAC adds no real defense in that scenario. Cross-process scaling (multi-replica deployments) does not use this path at all; its integrity story lives in the bus/Redis layer. Removed the option, the `RELAY_HMAC_SECRET` / `computeRelayMac` / `verifyRelayMac` helpers in `files/handler.js`, the `createHmac` / `timingSafeEqual` imports they were the sole consumers of, and the `mac` parameter on `relayPublish`. Apps that never set the option see no behavior change. Apps that set it were already broken and need to drop the option.

## [0.5.0-next.23] - 2026-05-14

### Fixed

- **Client `on()` no longer sends a wire `subscribe` for `__`-prefixed topics.** Next.21's wire-block landed correctly on the server but the bundled plugin clients (`plugins/presence/client.js`, `plugins/replay/client.js`, `plugins/cursor/client.js`, `plugins/groups/client.js`) plus any caller of `on('__realtime')` / `on('__rpc')` were still emitting the wire frame the server now rejects. Every page mount logged one `[ws] subscribe denied topic=__presence:<room> reason=INVALID_TOPIC` per active plugin topic, plus another batch on every reconnect. The denials also landed in the `denials` Readable, polluting any banner UI wired off it.

  Root cause was a conceptual mismatch, not a missed callsite. `__`-prefixed topics are broadcast taps owned by the framework or the plugin that publishes on them: the server-side trust path (`ws.subscribe` direct, or `platform.subscribe`) manages subscriber-set membership, and the client only needs the local `topicStores` entry for inbound dispatch. The wire subscribe was always redundant - pre-next.21 it was a no-op round-trip; post-next.21 it was a guaranteed denial.

  Fix: `subscribe(topic)` and `doUnsubscribe(topic)` in `client.js` skip the wire frame when the topic's first 2 bytes are `__`. The topic is also excluded from `subscribedTopics`, so the reconnect resubscribe-batch path does not re-emit it. Local `topicStores` / `topicRefCounts` / ref-counted cleanup are unchanged - inbound dispatch via `dispatchEvent` continues to route by `topicStores.get(msg.topic)` exactly as before. Server-side wire denial of `__` topics is kept as defense in depth; a hostile or modified client that still tries to send the frame is still rejected. All four bundled plugin clients, the realtime health subscription, and any user code calling `on('__realtime').subscribe(...)` per the documented escape hatch now work without warnings or denial spam.

  Two new tests in `test/client-real.test.js` pin the contract: (a) `on('__presence:room')` followed by `subscribe()` sends zero `subscribe` / `subscribe-batch` frames yet still receives inbound presence frames via dispatch, and (b) a disconnect-reconnect cycle resubscribes user topics in the resubscribe-batch frame but excludes `__realtime`. Apps using only user-space topics see no behavior change.

  **Not fixed by this change**: the `__realtime` health channel published by `svelte-adapter-uws-extensions`'s `redis/pubsub.js` reaches zero clients on releases next.21 / next.22 because nothing server-side ever called `ws.subscribe('__realtime')`. The client-side fix above silences the warning and registers the local store entry, but the publisher-side per-connection subscribe must land in the extensions package for `$health === 'degraded'` to actually flip.

## [0.5.0-next.22] - 2026-05-13

### Fixed

- **Adapter `index.js` parses cleanly on Node ESM (CRITICAL).** Pre-fix, the `wsOpts` object literal was missing a trailing comma after `workerRelayHmacSecret` (added in next.20). Node's parser walked through the intervening JSDoc comment block and threw `SyntaxError: Unexpected identifier 'authPathRequireOrigin'` at module load time, making `import adapter from 'svelte-adapter-uws'` fail to resolve in any production consumer. The adapter's own test suite did not surface this because tests import `testing.js` (a parallel options-merging path that builds the object differently); `index.js` only runs at `vite build` time in a consuming app. Apps stuck on next.21 hit this on first `npm run build` after install. Fix: one-character comma. Apps that did not bump past next.19 are unaffected.

## [0.5.0-next.21] - 2026-05-10

### Fixed

- **`platform.subscribe` and `platform.checkSubscribe` typed correctly as `Promise<string | null>` (was `string | null`).** Runtime has been `async` since the subscribe-hook async-safety fix; the type declaration drifted. TypeScript users who didn't `await` the call were getting back a `Promise` typed as a denial-reason string, leading to silent misbehavior (every truthy Promise read as a denial). The JSDoc text claiming "Synchronous and fail-closed" was also stale; updated to reflect that the framework awaits the hook before inspecting its return.

## [0.5.0-next.20] - 2026-05-10

### Changed

- **Bumped `engines.node` to `>=22.0.0` (was `>=20.0.0`); pinned `uWebSockets.js` to v20.67.0 (was v20.60.0).** uWS v20.67.0 dropped Node 20 support upstream; the adapter follows. Node 22 LTS, Node 24 current, and Node 26 are supported. Picks up real upstream wins from v20.60 to v20.67: backpressure fix (v20.64), Latin-1 string handling (v20.65), faster String args via V8 ValueView (v20.63), zero-cost `getRemoteAddress` / `getRemoteAddressAsText` (v20.66), `getRemotePort` / `getProxiedRemotePort` (v20.61), DeclarativeResponse improvements, and symbol-keyed userData support. See `MIGRATION.md` for the runtime-bump checklist.

### Security

- **`subscribe` / `subscribeBatch` hooks no longer fail open when async (CRITICAL).** Pre-fix, a hook written as `async (ws, topic) => false` returned a `Promise<false>` from the handler runtime; `result === false` is false (a Promise is not strictly equal to `false`), `typeof result === 'string'` is false, so the framework treated the return as ALLOWED. Every app using async subscribe hooks (the idiomatic style for hooks that touch a session store or DB) silently let every subscribe through, bypassing the developer's intended access control. Fix: the wire-level message handler is `async`; `runSubscribeHook` and `runSubscribeBatchHook` await the user's hook before inspecting the return value. `platform.subscribe` and `platform.checkSubscribe` are also `async` (breaking: callers must `await`); the JSdoc and example block show the new shape. Belt-and-suspenders re-checks after the await catch concurrent-subscribe races so `totalSubscriptions` cannot double-count and the cap cannot be raced past. Mirrored in the dev plugin (`vite.js`) and the test harness (`testing.js`) so a regression test against `createTestServer` exercises the same code path. The `platform.sendTo(filter, ...)` filter sees a different fix shape: an async filter cannot be awaited per-connection without changing the broadcast API, so a Promise return is detected, the connection is treated as not-matching (fail-closed), and a one-time `console.error` directs the developer to resolve filter inputs into userData from the upgrade hook.
- **Wire subscribes to `__`-prefixed system topics blocked by default (HIGH).** Pre-fix, `isValidWireTopic` accepted any topic with a `__` prefix; a normal authenticated client could send `{"type":"subscribe","topic":"__signal:victim-userId"}` and intercept every `live.signal()` to that user, plus plugin presence / group / replay broadcasts on `__presence:*`, `__group:*`, `__replay:*`. Fix: the wire single-subscribe and subscribe-batch branches now reject topics whose first 2 bytes are `__` with `INVALID_TOPIC` UNLESS the new `websocket.allowSystemTopicSubscribe: true` opt-in is set. The block is at the wire layer only; server-side `platform.subscribe(ws, '__signal:userId')` (the legitimate pattern that `enableSignals` uses) still works.
- **Wire `resume` hook is awaited before the `resumed` ack frame (HIGH).** Pre-fix, the user's resume hook fired fire-and-forget and `{type:'resumed'}` went out immediately; the client switched to live mode while replay frames were still in flight, producing out-of-order events. Fix: `await wsModule.resume(ws, ctx)` before the ack. The matching extensions-side fix (replay backends now consult `platform.checkSubscribe(ws, topic)` before reading any topic's buffer) emits a `denied` event on `__replay:{topic}` for topics the wire-subscribe gate would deny; the client treats this similarly to `truncated` (gap-fill stops for that topic, the rest of the resume completes).

### Added

- **`websocket.allowSystemTopicSubscribe: boolean` opt-in flag (default `false`).** When `true`, wire-level subscribes to `__`-prefixed topics are allowed. Use only for advanced apps that intentionally route public topics through the `__` prefix.

### Security

- **`isValidWireTopic` defaults to printable-ASCII-only (LOW).** The wire-topic accept set is tightened from "anything except control bytes / quote / backslash" to "printable ASCII (0x20-0x7E) except quote / backslash". Pre-fix, a hostile client could subscribe to a topic containing U+2028 / U+2029 line separators, U+202E right-to-left override (BiDi spoofing), U+FEFF byte-order mark, or arbitrary non-ASCII characters. These survive the wire and surprise log dashboards, admin UIs, and grep-based incident-response tools that render topic names back to a human. The check is applied at the wire-subscribe and subscribe-batch boundary; server-side `platform.subscribe(ws, topic)` and `platform.checkSubscribe(ws, topic)` keep their previous (looser) accept set so apps using non-ASCII topic names from server code (e.g. `__signal:Jose`, presence rooms with localized labels) are unaffected. Apps that legitimately accept non-ASCII topics from clients can opt in via `websocket.allowNonAsciiTopics: true`. Mirrored in the dev plugin and test harness via `allowNonAsciiTopics` on each respective options surface.
- **`parse_as_bytes` rejects negative and non-finite values (LOW).** Pre-fix, `BODY_SIZE_LIMIT=-100K` resolved to a negative number that read like "no limit" downstream; `BODY_SIZE_LIMIT=Infinity` similarly bypassed every byte-budget check. Both now resolve to NaN, which the existing `if (isNaN(body_size_limit)) throw` guard already routes to a clean startup error. Strict positive-finite numbers (`512K`, `2M`, `0`) keep working unchanged.
- **`parseCookies` returns a null-prototype object (LOW).** Pre-fix, the returned bag had `Object.prototype` as its prototype chain; a request with a `__proto__=evil` Cookie could leak attacker-controlled values through downstream `cookies.toString` / `cookies.constructor` lookups. Fix: `Object.create(null)` removes the prototype chain entirely while preserving every documented `cookies[name]` access pattern. The same null-proto guarantee holds on empty input and on `parseCookies(undefined)`.
- **Expanded `SENSITIVE_KEY_PATTERNS` warning list (LOW).** The userData warning fires when an `upgrade()` hook stores fields whose names suggest sensitive data (`token`, `secret`, `password`, etc.). Added `email`, `phone`, `ssn`, `dob`, `iban`, `creditcard`, `cc`, `pin` so a user upgrade hook that stuffs PII into `userData` (then ships it via `platform.publish` fanout) is flagged once at first connect. The userData object is accessible to every server-side handler and ships out with publishes that include it - catching the antipattern at first connect tells the developer at the call site rather than relying on a code review they may never get.
- **`x-no-dedup` header is no longer consulted (LOW).** Pre-fix, any anonymous client could stamp `x-no-dedup: 1` on every request to defeat the SSR shared-leader fan-in and amplify server-side render cost. Since legitimate debug callers can always send a `Cookie` or `Authorization` header to skip dedup naturally, the bypass header serves no purpose and is now ignored.
- **Dev plugin enforces `allowedOrigins` on the WSS upgrade (LOW).** Pre-fix, the dev plugin printed a warning that "Dev mode does not enforce allowedOrigins" and accepted every WS upgrade. The dev port is reachable from any other process on the dev machine; a hostile page in another browser tab can connect just like it can to the production endpoint. Fix: the dev upgrade handler now runs the same `isOriginAllowed` check the production handler runs, with the same `allowedOrigins` resolution. Apps that need to accept dev connections from arbitrary origins can pass `devSkipOriginCheck: true` to the plugin.
- **Cross-worker relay HMAC defense (opt-in) (LOW).** New `websocket.workerRelayHmacSecret: string` option. When set (must be at least 16 characters), every relay envelope leaving the worker carries an HMAC-SHA256 tag computed over the (topic, envelope) pair; the receiving worker re-computes the tag and refuses the envelope on mismatch. Defends against an adjacent process injecting forged messages into the worker_threads relay (typically reachable only post-compromise). The shared secret must reach every worker via env var or `workerData` - the framework cannot auto-generate a value that is shared across workers. Without the option, behavior is unchanged.

### Added

- **`websocket.allowNonAsciiTopics: boolean` (default `false`).** Relaxes the wire-topic accept set to allow non-ASCII characters. Always-illegal control bytes / quote / backslash remain rejected.
- **`websocket.workerRelayHmacSecret: string`.** Opt-in HMAC over the cross-worker relay envelope. Must be at least 16 characters and must be the same value across every worker that relays to / from this one.
- **`devSkipOriginCheck: boolean` plugin option.** Disables the dev plugin's `allowedOrigins` enforcement on WSS upgrades. Use only for local dev scenarios where the WSS must accept arbitrary origins.

### Security

- **Dev plugin (`vite.js`) and test harness (`testing.js`) hard-assert `WS_SUBSCRIPTIONS` shape on subscribe (MED).** Pre-fix, both surfaces used optional chaining (`subs?.[WS_SUBSCRIPTIONS]`) when reading the per-connection subscription Set out of `ws.getUserData()`. If the Set was missing or wrong-shaped (a framework regression in userData initialization, or a hostile harness manipulation in tests), every subscribe silently bypassed the per-connection cap (`MAX_SUBSCRIPTIONS_PER_CONNECTION`) and registered without ever incrementing accounting. Fix: both surfaces now run the same `assert(subs instanceof Set, 'subs.shape', null)` the production handler runs at the equivalent site. In test mode the assert throws so vitest surfaces the regression; in dev it logs a structured `console.error`. Brings dev / test / prod to parity on the cap-presence invariant so a regression that breaks userData initialization fails the CI lane that always runs first.

### Security

- **`/__ws/auth` POST now requires Origin / `x-requested-with` / `Sec-Fetch-Site` (MED, CSRF).** Pre-fix, the authenticate POST endpoint accepted any credentialed cross-origin POST: an attacker page from a third-party origin could fire `fetch(..., { credentials: 'include' })` and the victim's cookie rode along, executing the user's `authenticate()` hook on the victim's behalf (cookie refresh, audit-log write, per-user counter bump). Fix: a request must now satisfy at least one of `x-requested-with: XMLHttpRequest` (the adapter client always stamps this on its preflight POST), `Sec-Fetch-Site: same-origin` (modern browsers stamp this automatically; cannot be forged from script), or an `Origin` header matching the configured `allowedOrigins` policy. Apps that need to accept this endpoint from native (non-browser) clients without those headers can opt out via `websocket.authPathRequireOrigin: false` in `svelte.config.js`. The check is mirrored in the dev plugin (`vite.js`) so dev and production share one defense. Implementation lives in a new exported helper `isAuthOriginAccepted(headers, originCtx)` in `files/utils.js`; the helper forces `hasUpgradeHook: false` on the underlying `isOriginAllowed` check so the upgrade hook (which authenticates the WS connection) cannot accidentally relax the auth-endpoint defense.
- **Dynamic compression skipped for credentialed responses (MED, BREACH).** Pre-fix, the dynamic brotli/gzip branch fired on every response above 1 KB regardless of credentials; combined with attacker-influenced reflected input alongside a secret in the page body (CSRF token, session ID, API key), the compressed length leaked the secret one byte at a time via the [BREACH attack](https://en.wikipedia.org/wiki/BREACH). Fix: requests carrying `Cookie` or `Authorization` now skip dynamic compression; the SSR body is sent uncompressed. Apps that have audited their pages for BREACH defenses (random per-response masking, prefix randomization, no secrets reflected with attacker input) can opt back in via `websocket.compressCredentialedResponses: true`. Anonymous responses continue to compress as before. Build-time precompressed static files are unaffected - they ship at their original compressed size regardless of the request's credential state, which is safe because their content does not depend on attacker input.
- **Refuse to start on `same-origin` policy without host pin (MED).** Pre-fix, the bare default `allowedOrigins: 'same-origin'` running without ORIGIN env, HOST_HEADER env, native TLS (SSL_CERT/SSL_KEY), or an `upgrade()` hook silently accepted any non-browser scripted client because the same-origin check compares two attacker-controlled headers (Origin vs Host). Fix: the runtime now throws at startup with a human-readable resolution list (set ORIGIN env / set HOST_HEADER env / use native TLS / export an upgrade hook / use an allowlist). Apps that have audited the deployment and want the previous warn-only behavior can opt out via `websocket.unsafeSameOriginWithoutHostPin: true`. Detection lives in a new exported helper `describeUnsafeSameOriginConfig(input)` in `files/utils.js` that returns `null` when safe and the error string when the misconfig is present.

### Added

- **`websocket.authPathRequireOrigin: boolean` (default `true`).** Toggles the CSRF defense for the `/__ws/auth` POST endpoint. Set to `false` to accept native (non-browser) clients without `x-requested-with`, `Sec-Fetch-Site`, or matching `Origin` headers.
- **`websocket.compressCredentialedResponses: boolean` (default `false`).** Toggles dynamic compression of responses to credentialed requests. Set to `true` only after auditing the page surface for BREACH defenses.
- **`websocket.unsafeSameOriginWithoutHostPin: boolean` (default `false`).** Restores the previous warn-only behavior when `allowedOrigins: 'same-origin'` is paired with no fronting trust. Set only when the deployment context has been independently audited.

### Security

- **`isValidWireTopic` rejects `"` (charCode 34) and `\\` (charCode 92) (HIGH).** The wire-accept set now matches `esc()`'s rejection set. Pre-fix, a client could subscribe to topic `"` (passes wire), and any later `platform.publish('"', ...)` crashed because `envelopePrefix` calls `esc(topic)` which throws on those characters. Worse, the `envelopePrefix` LRU cache could be partially populated with hostile keys. Aligning the two rejection sets keeps wire-accept and envelope-build invariants in lockstep.
- **Cookie `path` / `domain` attribute injection blocked in `serializeCookie` (HIGH).** Pre-fix, attacker-influenced strings flowed into `Path=` / `Domain=` concatenations verbatim, allowing CRLF response-splitting (`/foo\r\nX-Evil:`), attribute smuggling (`/a; HttpOnly; Domain=victim.com`), and `Set-Cookie` line-splitting via `,`. Both attributes are now validated against the same CHAR class as cookie values (no CTLs, no `;`, no `,`, no whitespace, no DEL) before concatenation; non-strings throw the same way as malformed names/values.
- **SSR dedup cache key includes `base_origin` (HIGH).** Pre-fix, the dedup key was `method + '\0' + url`. In virtual-hosting deployments (one uWS instance behind multiple Host aliases, common in SaaS), two concurrent anonymous GETs to `/` from `tenantA.example` and `tenantB.example` shared one SSR call - the second waiter received the leader's host-rendered response. SvelteKit's `request.url.host` flows into rendered HTML, so the bug was a real cross-tenant leak. Key is now `method + '\0' + base_origin + '\0' + url`.

### Documentation

- **Multi-tenant guidance added to plugin module headers (`plugins/presence`, `plugins/groups`, `plugins/replay`, `plugins/cursor`).** Plugin in-memory state is keyed by topic name verbatim; in single-process multi-tenant deployments, two tenants sharing a room name collide on the same map entry. The fix is at the call site - prefix room/topic names with a tenant scope (`'org-' + ctx.user.tenantId + ':lobby'`). The plugin internals are correct under that pattern; a plugin-level scope API would mean breaking changes to the `list` / `count` signatures of all four plugins.

## [0.5.0-next.19] - 2026-05-08

### Changed

- **Default `maxPayloadLength` raised from 16 KB to 1 MB.** The previous default matched the underlying uWebSockets.js cap, which is sized for high-density infrastructure deployments where a tight per-connection cap is load bearing. This adapter targets SvelteKit app developers whose realistic inbound payloads include CRDT sync updates, WebRTC signaling exchanges, large JSON RPC requests, batched state submissions, and occasional binary transfers, all of which routinely sit in the 10 to 200 KB range with outliers higher. The 16 KB cap kills the connection with `ERR_TOO_BIG_MESSAGE` (close code 1009) the moment any of these legitimately exceeds it, surfacing as a closed socket with no application-level error event for the developer to catch. 1 MB clears the realistic inbound traffic profile with comfortable headroom at negligible cost: idle per-connection allocation is zero (the fragment buffer grows to the actual incoming message size, not to the cap), and the per-worker zlib inflation buffer (only when compression is enabled) adds roughly 1 MB after the first compressed inbound frame on each worker. DoS exposure at the new cap is still bounded: `upgradeAdmission.maxConcurrent` controls concurrent connection count, `maxBackpressure` (also 1 MB) controls per-connection outbound queue size, and uWS handles inbound frames synchronously so per-frame buffer cost is freed quickly. Apps that want a stricter cap can pin via `websocket.maxPayloadLength: 16 * 1024` (or any other value) in `svelte.config.js`. Behavior change in the `next.*` prerelease line; users on the `latest` dist-tag (0.4.x) are unaffected.

  **Other related caps unchanged.** The 8192-byte control-message JSON.parse ceiling (`files/handler.js`), the 256-topic `subscribe-batch` cap, and the matching client-side `SUBSCRIBE_BATCH_MAX_BYTES` (8000) / `SUBSCRIBE_BATCH_MAX_TOPICS` (200) are all about control-message framing, not payload size - subscribe / unsubscribe / hello frames are inherently small JSON. Raising them would just make the JSON.parse-on-every-message scan more expensive without benefit. The `BATCH_FRAME_WARN_BYTES` (256 KB) outbound `publishBatched` warning threshold is about uWS's permessage-deflate compression cost, also independent of inbound frame size. The 1 MB raise is isolated to one axis (incoming frame size); the other caps protect against different things.

### Added

- **`platform.maxPayloadLength: number` and `platform.bufferedAmount(ws): number` for backpressure-aware framework code.** Two new platform members designed for downstream RPC / upload / streaming primitives that need to reason about frame sizing and per-connection send-queue depth without piggybacking the values on the wire or wrapping `ws.getBufferedAmount()` defensively. `maxPayloadLength` is a numeric snapshot of the configured cap (1 MB by default after the raise above) - read once at framework init, no per-message cost. `bufferedAmount(ws)` is a constant-time pass-through to `ws.getBufferedAmount()` wrapped in a `try/catch` that returns 0 for closed connections, so callers can use it on every send without defending against teardown races. Mirrored on the dev plugin (`vite.js`) and the `createTestServer` test platform (`testing.js`); the parity test enforces drift-free triple-mirror going forward. Five new tests in `test/platform-payload-bufferedamount.test.js` pin the contracts: `maxPayloadLength` is a number and snapshot-stable, `bufferedAmount` returns 0 for fresh connections, returns a finite non-negative number under load, and never throws on closed connections.

- **`conn.bufferedAmount` getter on the client `WSConnection` returned by `connect()`.** Mirrors the native browser `WebSocket.bufferedAmount` property, returning 0 when the underlying socket does not exist (pre-connect or post-close). Use for client-side paced sending: chunked-upload pumps that previously called `sendQueued()` blindly can now check `conn.bufferedAmount` against high-water / low-water marks and back off until the queue drains, keeping the browser send queue bounded regardless of payload size. Pairs with the next.16 fix that made `sendQueued` actually preserve binary frames - together they turn the client-side primitive into a backpressure-aware paced sender. Three-line passthrough on the connection object; zero overhead.

  Use case context: `svelte-realtime`'s `live.upload` server primitive (just shipped) builds chunked upload streams. With the four members above in place, the client pump can size chunks against `platform.maxPayloadLength`, pace sends against `conn.bufferedAmount`, and the server can monitor per-recipient pressure via `platform.bufferedAmount(ws)` - all without piggybacking metadata on the wire or implementing per-framework workarounds. Three of the four are pure additions (no behavior change for current callers); the `maxPayloadLength` raise is the one behavior change and is opt-out via the existing config knob.

  **Not addressed:** uWS does not expose a per-connection receive-side pause/resume primitive at the JS layer (uWS's design philosophy is "TCP backpressure handles it" - they rely on the kernel socket buffer slowing the sender when reads are not consumed). Frameworks that need true server-side receive flow control (e.g. when a slow disk write blocks the consumer of an async-iterable upload stream) should keep the existing pattern of capping the buffered-chunk queue and aborting with a typed error if the consumer cannot keep up. If uWS adds the primitive in a future release, we can expose it via `platform.pauseReceive(ws)` / `platform.resumeReceive(ws)` then.

## [0.5.0-next.18] - 2026-05-08

### Fixed

- **`$env/dynamic/private` (and `$env/dynamic/public`) returned empty values in modules reached via the ws-handler import graph after next.17.** Concrete pain point: `import { env } from '$env/dynamic/private'` followed by a top-level `env.DATABASE_URL` read in `src/lib/server/db.js` / `src/lib/server/redis.js` / `src/lib/server/tasks.js` / `src/hooks.ws.js` saw an empty proxy. The same variables were correctly visible via `process.env` at the same call site, which is the workaround users discovered (and which the demo's source comments cite). Failure mode was invisible: `createPgClient({ connectionString: env.DATABASE_URL })` silently became `createPgClient({ connectionString: undefined })` and `createRedisClient({ url: env.REDIS_URL })` silently fell through to the library default `redis://localhost:6379` - if a different Redis happened to be running on that port, the app silently wrote presence keys / cluster registry to a foreign database.

  Root cause: SvelteKit's Vite plugin resolves `$env/dynamic/private` to `export { private_env as env } from '<runtime>/shared-server.js'` - a module-level mutable `private_env = {}` populated lazily by `Server.init({ env })` (`@sveltejs/kit/src/runtime/shared-server.js`). The pre-next.17 esbuild fallback path used a custom virtual-module resolver that substituted `export const env = process.env;` directly, sidestepping the runtime indirection entirely. Once next.17 made the Vite-plugin path actually work (modules now flow through SvelteKit's normal resolution), the runtime indirection became needed: until `Server.init` runs, `private_env` is empty. handler.js's `await server.init({ env: process.env })` was at module-body level, AFTER the `import * as wsModule from 'WS_HANDLER'` had already evaluated - so the user's `src/lib/server/*` modules read env at module-load time, before init populated the proxy. ESM evaluates imported modules' bodies fully (including TLA) before the importer's body runs, which means _the server.init call literally cannot run before the user's env reads_ if init is in handler.js's body.

  Fix moves Server instantiation + `await server.init({ env: process.env })` into a new `files/_init.js` module imported in `files/handler.js` IMMEDIATELY BEFORE the `WS_HANDLER` import. ESM evaluates imports in source order, depth-first; each imported module's body fully completes (including TLA) before the next import is processed. So `_init.js`'s top-level `await server.init(...)` blocks until SvelteKit's `private_env` and `public_env` are populated, and only then does the next import (`WS_HANDLER`) start evaluating. The user's `src/lib/server/*` modules now see populated env at module load. handler.js's body still uses `server.respond(...)` for SSR rendering - the only thing that moved is the construction + init. A multi-line comment in `handler.js` above the two imports spells out the load-order rationale and explicitly forbids reordering them; a similarly long block at the top of `_init.js` documents why this module exists at all so a future refactor doesn't accidentally inline it back. Behavior change in `handler.js`'s body is null: `server` is the same instance the previous code constructed, just imported from `_init.js` instead of declared inline.

  Build pipeline: `_init.js` is one of the runtime template files copied via `builder.copy(files, out, ...)` in `index.js`, so it inherits the same SHIMS / SERVER / MANIFEST placeholder substitution as `handler.js`. No changes to the second-pass Rollup bundling at `index.js:239` (the template files are not bundled, they reference the bundled `./server/index.js` and `./server/manifest.js` chunks at runtime). Verified end-to-end against `svelte-realtime-demo`'s production build: `build/_init.js` correctly holds `await server.init({ env: process.env })`; `build/handler.js`'s import block has `import { server } from './_init.js'` on line 22 directly above `import * as wsModule from './server/ws-handler.js'` on line 23, in that exact order.

  No runtime behavior change for users without the Vite plugin (esbuild fallback path's custom `$env/dynamic/private` substitution is unchanged). No hot-path impact (one-time module evaluation cost; identical work to before, just moved earlier in the import chain). The reporter's process.env workaround still works as a belt-and-suspenders fallback but is no longer required after this fix lands - callers can return to the canonical `import { env } from '$env/dynamic/private'` pattern in `src/lib/server/*` modules.

## [0.5.0-next.17] - 2026-05-08

### Fixed

- **Vite plugin's `ws-handler` entry was silently dropped under SvelteKit + Vite 7's environment API, causing every shared module imported by both `hooks.ws` and SvelteKit routes to be DUPLICATED in the build output (each with its own singleton state).** The plugin's `config()` hook returned `{ build: { rollupOptions: { input: { 'ws-handler': handlerPath } } } }`. SvelteKit's own Vite plugin sets the SSR build input wholesale during a later phase via the Vite 7 environment API (`client` and `ssr` environments), which silently wiped our entry from the merged config. The adapter then found no `tmp/ws-handler.js` after `writeServer(tmp)` and silently fell through to the `esbuild` fallback path - which bundles `ws-handler.js` as a fully standalone module with `packages: 'external'`, inlining ALL local code (everything from `src/lib/server/`) into the ws-handler bundle. SvelteKit's parallel build pass inlined or chunked the same modules into its own routes. Result: two physical copies of every shared module. Concrete user impact: a Prometheus metrics registry exported from `src/lib/server/metrics.js` and imported by both `hooks.ws` (writes counters from `wirePublishRateMetrics`, `connectionMetricsHook`, `createLeader`) and the `/metrics` route (serializes via `metrics.export()`) became two disjoint registries - the `/metrics` scrape returned `# HELP`/`# TYPE` headers but no labelled counter values, because the registry it serialized had been DEFINED but never INCREMENTED. Same shape for any in-memory cache, leader-election state, custom rate limiter, or other singleton shared between hooks.ws and routes. The user sees correct runtime behavior with mysteriously empty observability.

  Fix replaces the `config()`-hook input merge with `configResolved()` + `buildStart()` + `this.emitFile`. The new flow: `configResolved()` detects the SSR build via `resolved.build.ssr` (`env.isSsrBuild` in `config()` is `false` even during SSR builds under the Vite 7 environment API, so the old detection was wrong on a second axis) and captures the `hooks.ws` handler path; `buildStart()` runs late enough that SvelteKit's input has been finalized, gates on `this.environment.name === 'ssr'` so the client build does not also emit the entry, and calls `this.emitFile({ type: 'chunk', id: handlerPath, fileName: 'ws-handler.js' })` to inject the entry directly into the active Rollup pipeline. `fileName: 'ws-handler.js'` (instead of `name: 'ws-handler'`) forces the output to the top level of the SSR output dir, matching the location the adapter's second-pass Rollup checks at `${tmp}/ws-handler.js`. The emitted entry now participates in Vite's chunking strategy: shared modules between hooks.ws and SvelteKit routes land in `chunks/<name>-<hash>.js` and both sides import the SAME chunk file - one physical module, one singleton.

  Verified end-to-end against `svelte-realtime-demo`: pre-fix, `build/server/ws-handler.js` had the metrics module's source inlined and `build/server/chunks/metrics-Di2jejzk.js` had a separate copy (two `class MetricsRegistry` definitions across the build). Post-fix, `build/server/ws-handler.js` and `build/server/index.js` both contain ZERO copies of the source; `build/server/chunks/metrics-Di2jejzk.js` is the singular copy; `ws-handler.js`, the `/metrics` route's `_server-*.js`, the `cluster-cron` page chunk, and every other importer all reference the same chunk path. Counters incremented from the WS handler now reach the `/metrics` scrape correctly.

  No new runtime dependencies, zero hot-path impact (build-time only), no behavior change for users without the Vite plugin (esbuild fallback path is unchanged and still warns appropriately). The `config()` hook is removed entirely from the plugin since `configResolved` now owns all SSR-detection logic.

## [0.5.0-next.16] - 2026-05-08

### Fixed

- **`client.send` and `client.sendQueued` mangled `ArrayBuffer` and typed-array payloads into the literal text `'{}'`, blocking binary RPCs end-to-end.** Both methods (and the queue-flush path on reconnect) called `JSON.stringify(data)` unconditionally before handing the payload to `ws.send`. `JSON.stringify(new ArrayBuffer(N))` returns the 2-byte text `'{}'` because `ArrayBuffer` has no own enumerable properties, regardless of `N`. Every binary frame from a `live.binary` RPC (svelte-realtime: `0x00` marker + uint16 BE header length + JSON header + raw payload bytes) reached the wire as the literal text `'{}'`; the server's `handleRpc` failed its `data instanceof ArrayBuffer && bytes[0] === 0x00` check and silently dropped the frame as a malformed RPC envelope; the client-side promise hung to its 30-second timeout. Visible end-to-end as `[ws->] string len=2 {}` in Playwright `framesent` traces and as "0/N chunks" stalls on file-upload demos. The pre-binary handshake (hello, subscribe-batch, the JSON RPC envelope) all worked because they ARE plain JSON; only `ArrayBuffer` / `ArrayBufferView` payloads got mangled.

  Both `send` and `sendQueued` now route through a shared `serializeForSend(data)` helper that branches on `data instanceof ArrayBuffer || ArrayBuffer.isView(data)` and passes binary inputs through to `ws.send` unchanged. JSON-serializable inputs continue to pass through `JSON.stringify` exactly as before - this is a pure unblock for the binary path with zero behavior change for current text callers. The internal `sendQueue` now stores already-decided values (`string | ArrayBuffer | ArrayBufferView`) so the reconnect-flush path is trivially correct: each entry was serialized at enqueue time and reaches the wire verbatim, no per-flush type branching needed. Covers `Uint8Array`, `DataView`, and every other `ArrayBufferView`; deliberately does not introduce a `Blob` branch (YAGNI - `live.binary` builds an `ArrayBuffer` directly, no current consumer asks for `Blob`).

  JSDoc on `send` and `sendQueued` (in both `client.js` and `client.d.ts`) now spells out the contract: _"Strings and JSON-serializable objects are sent as text frames after `JSON.stringify`. `ArrayBuffer` and any `ArrayBufferView` (Uint8Array, DataView, etc) are sent as binary frames unchanged."_ The same wording on `sendQueued` adds: _"Queued binary payloads are kept as-is in the in-memory queue and flushed verbatim on reconnect."_ Closes the same class of "I called this with X and got mystery behavior" bug for whatever the next binary use case is.

  No wire-format change for receivers - server-side `handleRpc` already accepted both binary and text frames; uWS hands binary frames as `ArrayBuffer` to the user's `message` hook with `isBinary: true`. Test coverage in new `test/client-binary.test.js` (7 tests): `send` + `ArrayBuffer` reaches the wire by reference (no `JSON.stringify`), `send` + `Uint8Array` and `DataView` likewise (covers all `ArrayBufferView` shapes), `send` still `JSON.stringify`s plain objects, `sendQueued` mirrors `send` for both shapes, and the needed regression test that explicitly asserts a 200 KB `ArrayBuffer` no longer reaches the wire as the literal text `'{}'` (with the right `byteLength` preserved). The full 146-test client-real suite continues to pass under the refactor, confirming no behavior change for the JSON path.

## [0.5.0-next.15] - 2026-05-06

### Added

- **`hooks.ws.init({ platform })` and `hooks.ws.shutdown({ platform })` lifecycle hooks for boot-time and teardown-time app code.** Two new optional exports alongside `upgrade` / `open` / `close`. `init` fires once per worker process after the listen socket is bound and before the first `upgrade` / `open` / `message` hook can run; `shutdown` fires once per worker before the listen socket closes and before existing connections are kicked. Both hooks receive `{ platform }` as a single context argument (extensible later without a breaking change), are async-allowed (the adapter awaits the returned promise), and target the recurring "I need `platform` at boot, not on first connect" pattern that previously forced library code to capture `platform` lazily inside an `open` hook - which meant per-second cron warnings and brittle wakeup races during the boot-to-first-connect window. Concrete pain point: `svelte-realtime`'s `live.cron(...)` registers at module load, but its tick cannot call `platform.publish` until something triggers `setCronPlatform(platform)` from inside an `open` hook; with `init` exported, the realtime layer captures `platform` at the deterministic moment the server is ready. Same shape works for warmup tasks, scheduled metrics dumps, external pubsub bridge setup, and any other "needs platform on boot" flow. Whitelist (`knownWsExports` in `files/handler.js`) updated to include both names, mirrored on dev (`vite.js`) and the test harness (`testing.js`); `init` runs to completion before `createTestServer()` resolves so test setup is fully ready when callers `await` it.

  **Async semantics.** `start()` (production) and `createTestServer()` (test harness) return promises that resolve only after `init` completes. A throwing `init` rejects the promise - boot failure should be loud, the index.js entrypoint surfaces it as an unhandled rejection, the process crashes. `shutdown` is best-effort: throws are logged with `console.error('[ws] shutdown hook threw:', err)` and ignored, since the adapter cannot refuse to stop. The dev plugin (`vite.js`) wires `init` into the existing `handlerReady` chain so a slow async init does not race with the `/__ws/auth` middleware setup, and `shutdown` into `server.httpServer` 'close' so it fires on Ctrl-C / programmatic close. The production handler's `start(host, port)` is now `async` and awaitable; `files/index.js` now `await`s both `start()` and `shutdown()` so per-worker init failures crash the worker and per-worker shutdown teardown completes before drain.

  **Per-worker firing in clustered mode is documented LOUDLY.** Each worker process calls `start()` and fires `init` independently. An app running with N workers will see N `init` calls, one per worker. JSDoc on the `init` hook in `index.d.ts` explicitly notes this: "Do not assume singleton semantics; if you need a singleton (e.g. a single cron publisher across the cluster), layer leader election on top." The `shutdown` hook fires per-worker for the same reason. svelte-realtime's `live.cron` will need its own leader election for "1 Hz cron" semantics in clustered mode, but that is downstream concern; the adapter's job is the deterministic boot/teardown signal.

  **Open-race caveat documented.** If `init` is slow async, kernel-queued WebSocket connections may fire `open` hooks concurrently with the tail of init's execution. The hard guarantee "init fires before any open" only holds for synchronous init OR if the user installs an app-level ready-gate that 503s upgrades during init. For most "capture platform" cases (the canonical use), the race is harmless because writes are idempotent. JSDoc spells this out so apps that need strict ordering know to keep init synchronous or layer their own gate.

  Test coverage in new `test/init-shutdown-hooks.test.js` (11 tests): fire-once with `{ platform }` context, no-op when not exported, async awaiting, throwing-init rejection, init can call `platform.publish` (platform fully wired before init runs), init fires before open for kernel-queued connections, shutdown fire-once with platform context, async shutdown awaiting, throwing shutdown logged-and-ignored (server still closes), shutdown sees connections still registered before they are kicked, init-then-shutdown ordering. All 355 existing tests across `utils`, `platform-parity`, `platform-subscribe`, `upgrade-admission-wiring`, `connection-stats`, and `testing` continue to pass under the async lifecycle refactor.

## [0.5.0-next.14] - 2026-05-05

### Added

- **`platform.subscribe(ws, topic)` and `platform.unsubscribe(ws, topic)` for server-side subscribe-with-authorization.** New first-class platform methods that route a server-initiated subscribe through the user's `hooks.ws.subscribe` authorization hook before the actual `ws.subscribe` runs. Returns `null` on success or a denial reason string on failure (`'INVALID_TOPIC'`, `'RATE_LIMITED'`, `'FORBIDDEN'`, or any custom string returned from the hook). Idempotent on repeat subscribe of the same `(ws, topic)`: hook does not re-fire, `totalSubscriptions` is not double-charged. Updates `WS_SUBSCRIPTIONS` and the per-worker counter so observability (`platform.subscribers(topic)`, `platform.pressure`, the close-hook `subscriptions` set) matches client-initiated subscribe frames. Does not emit a `{type:'subscribed', topic, ref}` ack frame - there is no client `ref` for a server-initiated subscribe; that is an application-level concern handled by the caller's RPC response.

  Closes a real authorization-bypass class of bug for downstream frameworks that subscribe a connection on the user's behalf inside an RPC handler (e.g. svelte-realtime's stream-RPC `_executeStreamRpc` calling `ws.subscribe(topic)` directly). Direct `ws.subscribe()` calls go to uWS's C++ TopicTree without firing the wire-level subscribe hook - the hook only fires for `{type:'subscribe'}` and `{type:'subscribe-batch'}` wire frames. With direct calls, the loader runs and the initial-data response (and any `'join'` broadcasts) reach the wire before the client's eventual wire-level subscribe is denied with `FORBIDDEN`. Routing through `platform.subscribe` puts the gate where it belongs: before any data fans out. JSDoc on `hooks.ws.subscribe` and `subscribeBatch` now explicitly notes the wire-level scope and points downstream library authors at `platform.subscribe` as the correct path. Mirrored on the dev plugin (`vite.js`) and the `createTestServer` test platform (`testing.js`) so behavior is identical across surfaces; the parity test in `test/platform-parity.test.js` enforces this for dev/prod going forward. New `test/platform-subscribe.test.js` covers six contract points: hook gates the actual subscribe (denial flows through unchanged), idempotency (hook fires once per `(ws, topic)`, no double-charge), `INVALID_TOPIC` short-circuits before the hook, the subscription wires the connection into the publish broadcast path, `unsubscribe` removes the subscription and fires the unsubscribe hook (also idempotent), and a documented contract test that `ws.subscribe()` direct intentionally bypasses the hook (the bypass we are guarding against).

- **`platform.checkSubscribe(ws, topic)` for pure-gate authorization without subscribing.** Companion to `platform.subscribe` for callers that need to make the authorization decision in one step and perform the actual `ws.subscribe` later as part of a different orchestration. The shipped use case: an RPC framework whose stream-handler runs a loader between authorization and subscribe so the loader can fail cleanly without leaving a half-subscribed connection or a spurious `'join'` broadcast (svelte-realtime's `_executeStreamRpc` is the canonical example). Returns `null` to allow or a string denial reason. Pure - does not modify subscription state, does not call `ws.subscribe`, does not increment counters; the cap (`MAX_SUBSCRIPTIONS_PER_CONNECTION`) is intentionally not consulted because no subscription is being created. Callers who plan to subscribe immediately after a clean check should prefer `platform.subscribe` for the atomic gate + subscribe + cap + state update flow. Mirrored on dev (`vite.js`) and on the `createTestServer` test platform (`testing.js`); the parity test enforces both sides ship the method.

### Fixed

- **Subscribe-hook chain now fails closed when a user hook throws (security default, was silent allow / handler crash).** `runSubscribeHook` and `runSubscribeBatchHook` (`files/handler.js`) now wrap the user-supplied callback in a `try/catch`. A throwing `subscribe` hook denies that subscribe with a canonical `'INTERNAL_ERROR'` reason; a throwing `subscribeBatch` hook denies every topic in the batch with the same reason. Before this change, a throwing hook propagated through the uWS message handler - behavior depended on uWS's frame-handler error path and could either crash the connection or fall through to allow (path-dependent on subscribe vs subscribe-batch + which surface invoked the hook). Logging the error to `console.error` keeps the cause visible without requiring callers to wrap their own hooks defensively. Affects every entry point uniformly: wire-level subscribe / subscribe-batch frames, `platform.subscribe`, and the new `platform.checkSubscribe`. Same fail-closed semantics mirrored on `vite.js` and `testing.js`.

- **Wire-level single-subscribe frames now consult `subscribeBatch` when only `subscribeBatch` is exported.** Previously the wire-level handler at `files/handler.js:2670` consulted only `runSubscribeHook` - a user who exported only `subscribeBatch` for centralized authorization had their hook fire for batch frames but **silently bypassed for single subscribes**. Same gap was present in the just-shipped `platform.subscribe` (called only the per-topic hook). Both paths now route through a shared internal helper `runUserSubscribeGate(ws, topic)` that mirrors the wire-level subscribe-batch precedence (subscribeBatch first, treating the single subscribe as a 1-element batch; falls back to per-topic `subscribe` if the batch hook is not exported). A user who exports only `subscribeBatch` now has their hook gate fired consistently across single and batch frames AND for both `platform.subscribe` and `platform.checkSubscribe`. Behavioral note: a `subscribeBatch` hook authored before this fix may receive 1-element `topics` arrays where it previously did not see single frames at all; this is consistent with the documented "set of pre-validated topics" contract (a 1-element set is still a set) and any reasonable hook handles it correctly. The wire-level subscribe-batch frame path is unchanged - it already consulted `subscribeBatch` when exported. Behavior cross-checked by a new test that fires the same `(ws, topic)` decisions through both `platform.checkSubscribe` and the wire-level subscribe-batch frame and asserts they agree topic-by-topic.

## [0.5.0-next.13] - 2026-05-05

### Fixed

- **Dev-mode platform missing six methods exposed by production - broke any downstream wrapper that captured those method references via `.bind`.** The dev platform constructed in `vite.js` had quietly drifted from the production platform across multiple releases as new primitives landed: `batch` (multi-publish helper), `sendCoalesced` (next.1), `pressure` and `onPressure` (next.1, refined through next.8), `onPublishRate` (next.4), and the `assertions` getter (next.8) were all missing from the dev base platform. Downstream consumers that wrap `platform` at construction time - e.g. the cluster pubsub bus in `svelte-adapter-uws-extensions/redis/pubsub` doing `sendCoalesced: platform.sendCoalesced.bind(platform)` - crashed on the first WebSocket message in `npm run dev` with `TypeError: Cannot read properties of undefined (reading 'bind')`. Production was unaffected; only dev had the parity gap. The fix adds shims for all six: `batch(messages)` runs the same `for`-loop over `publish()` that production does (returning the per-message `boolean[]`), `sendCoalesced` degrades to immediate `send` (dev runs over the `ws` library and has no real C++ outbound queue, so there is no backpressure to coalesce against - the production happy-path observable behavior is preserved), `pressure` returns a zero-valued `PressureSnapshot` (`active: false`, `reason: 'NONE'`, all numeric fields `0`, `topPublishers: []`) rather than `null` so destructuring `pressure.active` / `.reason` / `.topPublishers` in downstream code does not crash on field access, `onPressure(cb)` and `onPublishRate(cb)` accept the callback and return the documented unsubscribe stub, and the `assertions` getter returns a fresh empty `Map` per read (dev never tracks invariant violations - production exposes a live shared Map of category counts). Per-WebSocket and per-request `requestId` mechanics in dev (`Object.create(platform)` clones with `wsPlatform.requestId = ...` / `authPlatform.requestId = ...`) are unchanged - production also has no base-platform `requestId` getter, both dev and prod set it per-clone, so this was correctly already at parity. A comment block above the dev platform definition spells out the parity contract.

- **Mechanical regression guard against future dev/prod platform drift.** New `test/platform-parity.test.js` parses both `files/handler.js` and `vite.js` with acorn (already a transitive dev dep via Vite, no new install), locates the `const platform = { ... }` ObjectExpression in each, extracts the top-level keys (methods, properties, getters), and asserts every key on the production base platform also exists on the dev base platform. The check is one-directional (prod is a subset of dev) so dev-only debugging hooks remain allowed; the failure names the missing keys. The test caught the `batch` gap above.

### Documentation

- **Throttle plugin docstrings rewritten to stop pointing readers at the multi-publisher trap.** The module-level docstring previously cited "mouse position, typing indicators" as canonical use cases, and the `@example` for `throttle()` showed N users emitting cursor moves into one shared topic - exactly the multi-publisher pattern the plugin's single shared pending slot handles wrong (fast publishers overwrite slow publishers' pending payloads, slow publishers' updates almost never reach subscribers; measured at `bench/28-throttle-per-key-ab.mjs`). Module docstring now describes the plugin as "per-topic publish rate limiting for single-publisher streams" and lists actually-safe use cases (server-aggregated metrics, live counters, world-state snapshots, job-progress feeds), with an explicit "not suitable for multi-publisher streams that share a topic" line. Function-level docstring gains a Caveat block linking to the bench and pointing at the world-state-tick aggregation pattern as the fix. The `@example` is rewritten to demonstrate that pattern (server maintains `Map<userId, latestPos>`, publishes one snapshot per tick), so the canonical example reading teaches the right architecture instead of the broken one. No runtime change.

## [0.5.0-next.12] - 2026-05-04

### Fixed

- **`sendCoalesced` silently dropped messages over `maxBackpressure`.** The flush callback in `flushCoalescedFor` (`files/handler.js`) was refactored to a block-bodied arrow when assertions and per-connection byte accounting landed in next.8, and the explicit `return` of `ws.send`'s status code was lost in that refactor. `drainCoalesced` therefore saw `undefined` instead of the documented 0/1/2 contract, treating every send - including ones uWS reported as DROPPED (return code 2, sent over the configurable `maxBackpressure` cap) - as a clean success. The pending Map entry was deleted, the message never reached the wire, and the resume-on-drain path at the `drain` hook had nothing to retry. In healthy conditions the bug was invisible because `ws.send` returned 0; under sustained backpressure on a slow client (the exact workload `sendCoalesced` exists to handle), messages exceeding `maxBackpressure` were silently lost. The callback now propagates `ws.send`'s return code so DROPPED retains the entry for retry and BACKPRESSURE halts the loop as the algorithm intended. As a small companion correction, the per-connection `bytesOut` counter exposed on the `close` hook (next.4) no longer counts payloads that were DROPPED - the byte count now reflects what actually reached the kernel buffer rather than what was attempted. The `drainCoalesced` algorithm itself in `files/utils.js` was correct all along and unit-tested in `test/utils.test.js`; the regression lived purely at the production caller's wiring.

## [0.5.0-next.11] - 2026-05-04

### Fixed

- **False-positive boot warning when `hooks.ws` exports `subscribeBatch` or `resume`.** The `knownWsExports` whitelist in `files/handler.js` was not updated when those two hooks shipped, so any app exporting either got a `Warning: WebSocket handler exports unknown "subscribeBatch"` (or `"resume"`) line at startup, with a `Did you mean one of: open, message, upgrade, close, drain, subscribe, unsubscribe, authenticate?` suggestion that pointedly omitted the hook the user had just written. The hook itself was always picked up and called correctly - the runtime reads `wsModule.subscribeBatch` directly in the bulk-subscribe path and `wsModule.resume` directly in the resume-protocol path - but the warning text actively misled downstream users into deleting the export to silence it, which silently disabled the documented bulk-auth and gap-fill paths. Whitelist now includes `subscribeBatch` and `resume` alongside the rest of the supported hook surface.

## [0.5.0-next.10] - 2026-05-04

### Changed

- **`package-lock.json` refreshed via `npm audit fix` to clear all four high-severity advisories in transitive dev / peer dependencies** (`@sveltejs/kit`, `picomatch`, `socket.io-parser`, `vite`) plus two moderates (`postcss`, `devalue`). No `package.json` range changes; no runtime dependency added or removed; the published package's `dependencies` (the four `@rollup/plugin-*` + `rollup`) remain clean and audit-free as they have always been. This is a dev-tree cleanup - npm consumers of `svelte-adapter-uws` are unaffected because `package-lock.json` does not ship in the npm tarball and peer-dep versions are resolved against the consumer's own tree. Five low-severity advisories remain (`cookie` transitive of `@sveltejs/kit`; `uuid` / `hyperid` / `autocannon` chain pulled in by the bench scripts), all fix-by-`--force` only and would either require a kit major bump or downgrade `autocannon` to an unusable 6-year-old version.

## [0.5.0-next.9] - 2026-05-04

### Added

- **Two new chaos / fault-injection scenarios on the test harness's `__chaos` setter.** `ipc-reorder` is a continuous scenario like `slow-drain` but defers each outbound frame by an independently-random delay in `[0, maxJitterMs)` so adjacent frames can arrive out of order; useful for exercising seq-gap detection, idempotency-key handling, and any protocol code that assumes ordered delivery. `maxJitterMs` is capped at `60_000`. `worker-flap` is a one-shot trigger that closes every currently-live WebSocket connection with a clean close frame (default `code: 1012`, default `reason: 'worker restart'`, both configurable); the server stays up and any active continuous chaos scenario (e.g. `drop-outbound`) survives the flap. Use `worker-flap` to verify clients reconnect, present their resume token, and the user's `resume` hook fills the gap correctly. Both ship alongside the existing `drop-outbound` and `slow-drain`; the API shape (`__chaos({ scenario, ... })`) is unchanged. README chaos section updated with examples + the continuous-vs-one-shot distinction; `ChaosScenario` discriminated union in `testing.d.ts` extended with both new variants.

- **`maxWaitMs` option on `lock.withLock`.** Third argument now accepts `{ maxWaitMs: number }`. When set, the caller is rejected with a typed `LOCK_TIMEOUT` error (with `.code`, `.key`, and `.maxWaitMs` fields) if it does not acquire the lock within `maxWaitMs` milliseconds. The current holder's `fn` is not interrupted; only the waiting caller gives up. Subsequent waiters on the same key are unaffected and continue in their original order, so a timeout never blocks the queue for later callers. `maxWaitMs: 0` fails immediately if any other caller holds or is queued ahead of you (try-lock pattern). Negative or non-finite values are rejected with a validation error. Unblocks bounded-wait surfaces in downstream consumers (e.g. `live.lock` in `svelte-realtime`) without forcing each consumer to reimplement the queueing algorithm.

### Changed

- **`lock` plugin internals refactored from chain-of-promises to per-key waiter queue.** No-op for users of `withLock(key, fn)` - the contract (FIFO ordering, error-isolation between callers, per-key independence, the `maxKeys` cap) is unchanged. The new representation is what makes `maxWaitMs` implementable correctly: the chain-of-promises pattern could not support timeouts without race conditions because cancelling B mid-wait would leave C chained off B's promise but C's `await prev` would resolve immediately when B's rejection settled, letting C run while A still held the lock. The waiter-queue makes "skip cancelled entries on advance" a one-line check in the dispatch loop.
- **`lock.clear()` now rejects pending waiters with a typed `LOCK_CLEARED` error**, instead of orphaning them. Soft semantic change from the prior chain-of-promises implementation, where `clear()` only cleared the lookup Map and pending callers continued to resolve as the chain unfolded (each promise was independent of the Map, held only by its caller). The waiter-queue owns the only reference to pending callers, so without an explicit rejection in `clear()` they would hang forever - which is worse than the documented teardown use case. If you relied on pending calls completing across a `clear()` in a teardown path, catch `LOCK_CLEARED` and treat it as success.

### Documentation

- **README catch-up pass.** Three plugins shipped without README sections (`lock`, `session`, `dedup`); each now has a full Setup / Usage / API / Options / Limitations entry. Plugin sections that already existed but were stale gained the new cap options inline (`cursor.maxConnections` / `maxTopics`, `presence.maxConnections` / `maxTopics`, `throttle` / `debounce` second-arg `maxTopics`, `ratelimit.maxBuckets` row in Options table); `queue.maxSize` default updated to `1_000_000` in the Options table. The test harness section gained `upgradeAdmission` configuration documentation (shipped in next.6 but undocumented) and a curated-re-exports note pointing at the helpers and userData slot constants that downstream test code can import from `svelte-adapter-uws/testing` (shipped in next.5 but undocumented). Client-store automatic-behaviours section gained a "Microtask-batched initial subscribes" entry covering the next.7 wire-shape change. Table of contents updated for the three new plugin sections.

- **README `Lock` section updated for `maxWaitMs`.** New "Bounded wait with `maxWaitMs`" subsection covers the third-argument shape, the `LOCK_TIMEOUT` error code + fields, the `maxWaitMs: 0` try-lock pattern, and the "subsequent waiters unaffected" guarantee. API table entry for `withLock` mentions the new options arg. `clear()` row updated to call out the `LOCK_CLEARED` rejection semantic. Limitations section clarifies that `maxWaitMs` caps wait time, not hold time - a hung `fn` still holds the lock indefinitely.

## [0.5.0-next.8] - 2026-05-03

### Added

- **Framework invariant assertions + `platform.assertions` observability.** A two-tier `assert(cond, category, context)` / `devAssert(cond, message, context)` helper pair lands in `files/utils.js` and is installed at ~27 invariant sites in the production handler covering envelope build, WebSocket lifecycle (open / message / drain / close / resume hook entries), subscription bookkeeping (`subs.shape`, `subs.total-negative`), server-initiated request entry shape, sendCoalesced state, cross-worker IPC payload types, and per-topic publish stats shape. On violation the counter for the category increments on the live module-level Map exposed via the new `platform.assertions` getter, and a structured `[adapter-uws/assert] {"category":"...","context":...}` line is logged. In production a violation does NOT throw - a thrown exception inside a uWS C++ callback frame can corrupt the binding state, and the metric + structured log are sufficient observability. In test mode (`process.env.VITEST` set, or `NODE_ENV === 'test'`) `assert` additionally throws so vitest surfaces the failure as a test error. `devAssert` is dev-time only - a complete no-op when `NODE_ENV === 'production'`. New README "platform.assertions" section under Platform API documents the shape and the report-an-issue workflow when a counter goes non-zero. The `platform.assertions` getter is also exposed on `TestPlatform` (createTestServer) for symmetry, so test code can read counts during integration runs.

- **Bounded-by-default capacity caps across the adapter and bundled plugins.** Every `Map` / `Set` whose growth is driven by client behaviour or topic cardinality now declares an explicit upper bound and a documented saturation behaviour, so an unbounded subscribe loop, a runaway server-initiated request stream, or a `chat-${userId}` topic-cardinality leak can no longer exhaust process memory silently. Defaults are deliberately generous (1,000,000 across the board) to avoid biting any healthy app at uWS scale; aggregate-memory protection still belongs to `upgradeAdmission.maxConcurrent`.
  - **Adapter core** (handler.js, vite.js, testing.js):
    - `WS_SUBSCRIPTIONS` per-connection set: cap 1,000,000. New subscribes past the cap respond with `subscribe-denied` reason `'RATE_LIMITED'`. Applies to both the single-subscribe and `subscribe-batch` paths in production, dev, and the test harness.
    - `WS_PENDING_REQUESTS` per-connection map: cap 1,000,000. New `platform.request()` calls past the cap reject synchronously with "pending requests exceeded".
    - `WS_COALESCED` per-connection map: cap 1,000,000. New keys past the cap drop the oldest insertion-order entry on insert (latest-value-wins contract is preserved by definition).
    - `topicSeqs` module-level seq registry: warn-only at 1,000,000 distinct topics. The resume protocol depends on each entry persisting for the process lifetime, so eviction would corrupt reconnecting clients - instead, a single structured `console.warn` with the topN recent publishers fires when the threshold is first crossed, surfacing the leak shape before OOM.
    - `lastPublishWarnAt` runaway-publisher dedup: cap 1,000,000 with FIFO eviction; pure dedup state, dropping oldest just resets the warn cooldown for that topic.
  - **Plugins**:
    - `ratelimit`: new `maxBuckets` option (default 1,000,000). Hard-evicts oldest insertion-order bucket on insert at cap, protecting against sustained DDoS where the lazy expired-entry sweep cannot free slots.
    - `throttle` and `debounce`: new `maxTopics` option (default 1,000,000). When the topic registry is at cap, the oldest insertion-order entry is flushed (its pending value publishes immediately) and dropped before the new topic is inserted.
    - `cursor`: new `maxConnections` and `maxTopics` options (each default 1,000,000). Drop oldest insertion-order entry on insert at cap; pending throttle timers on the dropped topic are cleared first.
    - `presence`: new `maxConnections` and `maxTopics` options (each default 1,000,000).
    - `lock`: new `maxKeys` option (default 1,000,000). New-key `withLock` synchronously rejects with "active key count exceeded" when the chain is at cap; existing keys can still be re-entered.
- **README "Capacity model" section** under Backpressure & connection limits. Single tabular reference for every internal cap, its default, its saturation behaviour, and whether it is overridable. Documents the per-conn-cap-multiplier reasoning (per-conn caps catch single-connection bugs; aggregate memory bounds come from `upgradeAdmission.maxConcurrent`) and the `topicSeqs` warn-only rationale.

### Changed

- **`queue` plugin `maxSize` default changed from `Infinity` to `1,000,000`.** Soft API change: existing users who relied on unbounded queues see their queue start dropping tasks via `onDrop` once 1M waiting tasks accumulate per key. Pass `{ maxSize: Infinity }` explicitly to opt back into the previous behaviour. The new default brings the plugin in line with the other bounded defaults; no real workload should reach 1M waiting tasks per key without a leak.

## [0.5.0-next.7] - 2026-05-02

### Changed

- **Initial-mount subscribe frames are now microtask-batched.** Multiple `subscribe(topic)` calls landing in the same microtask coalesce into one `{type:'subscribe-batch', topics, ref}` wire frame instead of N individual `{type:'subscribe', topic, ref}` frames. A page mounting many topic stores (a typical multi-stream dashboard, an `svelte-realtime` page that initializes 5 stream RPCs in a tight loop, etc.) now triggers the server's `subscribeBatch` hook ONCE instead of the per-topic `subscribe` hook N times - which is the whole reason `subscribeBatch` exists. Single-topic case stays as a plain `subscribe` frame for the minimal-change wire shape. Same chunking limits the reconnect path uses (8000 byte / 200 topic per batch); the limits live in a shared `chunkTopicsForBatch` helper so the two call sites cannot drift. Topics are still added to `subscribedTopics` synchronously, so a disconnect between the call and the microtask flush loses nothing - the reopen's resubscribe-batch path picks them up. **Behaviour change**: any test code asserting on the exact wire shape of two same-microtask subscribes seeing two `subscribe` frames now sees one `subscribe-batch` frame. Use `.find(m => m.type === 'subscribe-batch' && m.topics.includes(...))` instead.

### Documentation

- **Chaos harness scope explicitly documented** in the `ChaosScenario` JSDoc (`testing.d.ts`) and the README chaos section. `__chaos` is a WebSocket-frame outbound chokepoint inside the test harness; it covers what the bundled WS protocol does (subscribe acks, session resume, sendCoalesced under backpressure, request/reply timeouts) and does NOT cover transport-level traffic outside the harness (ioredis, pg, NATS, custom HTTP backends). Prevents the misunderstanding that chaos covers cross-wire testing for distributed primitives - that responsibility lives in the layer that owns each wire.
- **README "Wrap your own transport for cross-wire chaos" pattern.** Shows downstream extension authors and app-side test code how to compose the `createChaosState` factory (already re-exported from `svelte-adapter-uws/testing`) with any transport client (ioredis, pg, NATS, fetch) to get the same `__chaos({ scenario, dropRate, delayMs })` ergonomic scoped to that client. Zero new adapter surface; the pattern transfers across transports without anyone needing to invent a new API. ~30 LOC sketch in the README, anchor-stable for downstream docs to link to.

## [0.5.0-next.6] - 2026-05-02

### Added

- **`upgradeAdmission` option on `createTestServer`.** Mirror of the production handler's `wsOptions.upgradeAdmission` setting (`maxConcurrent`, `perTickBudget`). Lets adapter-side and downstream test code drive a real connection storm against the harness and assert the admission shed-shape (503 with the documented status text) without booting a full SvelteKit app. Off by default; production users continue to configure the same thing via `adapter({ websocket: { upgradeAdmission: { ... } } })`. New `test/upgrade-admission-wiring.test.js` covers the wiring end-to-end (default-disabled accepts everyone, in-flight cap sheds the surplus with 503, slow user upgrade hooks hold the slot, in-flight slots are released after the upgrade completes). Closes the coverage gap between "the `createUpgradeAdmission` factory works in isolation" and "the wiring inside the upgrade hook actually triggers the shed."
- **README "Layered admission" section** under Backpressure & connection limits. Documents that `upgradeAdmission` sheds at the handshake layer (before TLS work), and points readers at the extensions package's `createAdmissionControl` for the message-dispatch layer that sheds RPC traffic on already-accepted connections. Includes a wiring snippet showing both factories side-by-side. Covers the structural ordering (uWS lifecycle enforces "no message handler dispatch before upgrade", so the two layers cannot drift apart).

## [0.5.0-next.5] - 2026-05-02

### Added

- **Curated pure helpers and userData slot constants re-exported from `svelte-adapter-uws/testing`.** Downstream test code (extensions, app-side integration tests, custom transport bridges) can now `import { wrapBatchEnvelope, completeEnvelope, WS_CAPS, ... } from 'svelte-adapter-uws/testing'` to assert on the same wire shapes and userData state the production runtime produces, without redeclaring helpers that would drift over time. Curated set: five wire-protocol helpers (`esc`, `completeEnvelope`, `wrapBatchEnvelope`, `isValidWireTopic`, `createScopedTopic`), three behavior helpers (`collapseByCoalesceKey`, `resolveRequestId`, `createChaosState`), and all eight per-connection userData slot constants (`WS_SUBSCRIPTIONS`, `WS_COALESCED`, `WS_SESSION_ID`, `WS_PENDING_REQUESTS`, `WS_STATS`, `WS_PLATFORM`, `WS_CAPS`, `WS_REQUEST_ID_KEY`). Production-internal plumbing (mime lookup, byte parsing, cookie split, write-chunk backpressure, sampler internals, upgrade admission factory, origin allowlist matcher) is deliberately NOT re-exported so the test surface can stay semver-stable while production hot paths remain free to refactor. Type declarations land alongside the re-exports in `testing.d.ts`. The same names continue to live in `files/utils.js`; the re-export is purely an additive public surface, not a relocation.
- **`failure` Readable on the client store, sibling to `status`.** Carries the cause of the most recent non-open status transition so consumers can render targeted UI per failure type: `'TERMINAL'` (server permanently rejected: 1008/4401/4403), `'EXHAUSTED'` (`maxReconnectAttempts` hit), `'THROTTLE'` (server signalled rate-limit via 4429), `'RETRY'` (normal transient drop), `'AUTH'` (auth preflight failed before the WebSocket was opened). Discriminated union by `kind` (`'ws-close'` carries `code`, `'auth-preflight'` carries `status`) plus a `reason` string label. Stays `null` while connected, set on the failing transition, cleared on the next successful `'open'`. NOT set on an intentional `close()` call; `status === 'failed'` paired with `failure === null` is the deliberately-ended state. Available as a top-level `failure` export and on the `WSConnection` returned by `connect()`. The information was previously computed (`classifyCloseCode` + auth-preflight outcome) and discarded immediately into a less-specific `status` value; this surface preserves it for app-layer rendering without forcing apps to re-derive close-code semantics.

## [0.5.0-next.4] - 2026-05-02

### Added

- **`platform.publishBatched(messages)` for wire-level batched fan-out.** Publish a list of `{topic, event, data}` events as a single `{type:'batch', events:[...]}` WebSocket frame per affected subscriber, instead of one frame per event. The bundled `svelte-adapter-uws/client` decodes the batch frame and dispatches each contained event through the same per-topic store ladder a single-event frame would take. Capability gating: clients opt in via a `{type:'hello', caps:['batch']}` frame after open (the bundled client does this automatically); the server only emits batch frames when every interested subscriber has advertised the capability. When the fast path does not apply (mixed subscriber views, mixed-cap subs, or disjoint single-topic-per-event shapes), `publishBatched` falls back to a per-event `publish()` loop so the call is at least as fast as the loop the user would have written by hand. Bench-gated at land time: 50x500 same-topic bulk-fan-out 3.8x faster than a `publish()` loop (`+285%`), 5x500 overlapping topics `+22%` faster, 3x50 disjoint topics within noise. Per-event seq stamping preserved, per-event `{relay: false}` / `{seq: false}` options supported. **Cross-worker relay carries the batch as a single IPC frame**; each receiving worker re-runs the fast-path detection against its local subscriber set and dispatches via batch or per-event according to its own profile, so wire batching is preserved cluster-wide. **Per-event `coalesceKey?: string`** collapses same-key duplicates before framing - latest value wins at the latest occurrence's position - for streams of cursor / presence / price-tick events where intermediate values are noise. Frame-size soft cap at 256 KB triggers a throttled `console.warn` (uWS per-message-deflate may kick in over large frames). The existing `platform.batch(messages)` is unchanged but now documents that it is NOT wire-level batching; the JSDoc points users at `publishBatched` for that.
- **Chaos / fault-injection harness on `createTestServer`.** The test platform now carries `__chaos(cfg)` for simulating broken-network conditions while exercising protocol code (subscribe acks, session resume, `sendCoalesced` under backpressure, request/reply timeouts, etc). Two scenarios in this revision: `'drop-outbound'` discards outbound frames before they reach the wire with the configured `dropRate` (a probability in `[0, 1]`), and `'slow-drain'` defers each outbound frame by `delayMs` milliseconds via `setTimeout`. Affects every server-to-client frame the harness emits: `platform.publish`, `platform.send`, `platform.sendTo`, `platform.request`, the welcome envelope, subscribe acks, and the resumed ack. While a scenario is active, `platform.publish` switches from uWS's C++ TopicTree fan-out to a JS-side fanout so the chaos state can intercept per recipient; reset with `platform.__chaos(null)` to return to the zero-overhead fast path. The harness lives only on the test platform - production does not ship `__chaos`. Tests under `test/chaos.test.js` cover drop, delay, reset, and unknown-scenario rejection; the underlying `createChaosState()` pure helper (in `files/utils.js`) is unit-tested with deterministic RNG injection.
- **`platform.requestId` for cross-layer log correlation.** Every HTTP request and every WebSocket connection now carries a string `requestId` on `event.platform`. HTTP requests get a fresh UUID per request; WebSocket connections stamp once at upgrade time and the same id flows through every hook on that connection (`open`, `subscribe`, `subscribeBatch`, `unsubscribe`, `message`, `drain`, `resume`, `close`). Inbound `X-Request-ID` overrides the generated value when present (sanitized: printable ASCII, max 128 chars; whitespace / control / non-ASCII values are rejected and the adapter falls back to a UUID). The adapter never emits `X-Request-ID` on the response automatically - returning it is an app-layer concern (`new Response(body, { headers: { 'x-request-id': platform.requestId } })`). The upgrade hook also receives `requestId` directly on its context so auth-decision logging can include it before the connection opens. Per-connection cost: one `Object.create` clone allocated in `open` (gives every hook a live-getter view of the shared platform plus a stable `requestId` field); per-HTTP-request cost: one clone per `server.respond` call. Caveat: dev mode (`vite dev`) generates a fresh UUID per HTTP request but does not honour `X-Request-ID` for HTTP - SvelteKit's `emulate.platform()` runs without access to request headers. WebSocket upgrades in dev honour the header normally, matching production. Caveat: the SSR dedup path (anonymous GET / HEAD coalescing) means waiters reuse the leader's response body - their own `X-Request-ID` reaches the adapter but never enters `server.respond`; for strictly per-request tracing on those routes opt out with `x-no-dedup: 1`.
- **Per-topic publish-rate detection on the pressure sampler.** Every `platform.publish()` call bumps two integer counters on a per-topic stats slot (one Map entry allocated the first time a topic is published to, then zero allocations on the steady state). The 1 Hz sampler reads the counters into per-second message-rate and byte-rate per topic, surfaces the top 5 by message rate on `platform.pressure.topPublishers`, and flags any topic that crossed the configurable `topicPublishRatePerSec` (default 5000) or `topicPublishBytesPerSec` (default 10 MB/s) thresholds. Default response is a throttled `console.warn` once per topic per minute. Register `platform.onPublishRate(cb)` to take ownership of the surface (suppresses the default warning); the callback receives an array of `{ topic, messagesPerSec, bytesPerSec }` for any topics over threshold in the last window. Set either threshold to `false` to disable that signal. Aggregate `publishRatePerSec` is unchanged - this layer names the offender, the aggregate signal flags overall load.
- **Per-connection traffic stats on the `close` hook.** When you export `close` from `hooks.ws`, the context now carries `id` (the session id from the welcome envelope), `duration` (lifetime in ms), `messagesIn`, `messagesOut`, `bytesIn`, and `bytesOut` alongside the existing `code` / `message` / `subscriptions`. Useful for per-session logging, quota accounting, and connection-quality dashboards. Counters are only populated when the close hook is registered - the adapter skips the bookkeeping otherwise to keep the hot path zero-cost for stats-uninterested apps. Caveat: `messagesOut` / `bytesOut` count direct sends to the specific connection (welcome, subscribe acks, replies, `platform.send`, `platform.sendCoalesced`, matched `platform.sendTo`). Topic-broadcast `platform.publish()` fan-out is **not** counted because uWS does the dispatch in C++ and per-recipient byte accounting would defeat the fast path - use `platform.pressure.publishRate` for aggregate publish-rate signals instead.

### Changed

- **Client `status` store expanded to a five-state machine.** Was `'connecting' | 'open' | 'closed'`; now `'connecting' | 'open' | 'suspended' | 'disconnected' | 'failed'`. The previous catch-all `'closed'` is split into three distinct states so apps can drive different UI affordances:
  - `'disconnected'` - lost connection, will retry automatically (show "Reconnecting...").
  - `'failed'` - terminal: auth denied (close codes 1008 / 4401 / 4403), max reconnect attempts exhausted, or `close()` was called. Stays in this state; user action required to recover.
  - `'suspended'` - WS is technically open but the tab is in the background. Driven by `visibilitychange`; flips back to `'open'` automatically when the tab returns. Browsers may kill idle backgrounded sockets, so live data is best-effort while suspended.

  `ready()` now resolves on either `'open'` or `'suspended'` (both indicate an established WS). Apps that previously matched `$status === 'closed'` need to map to `'disconnected'` (transient) or `'failed'` (terminal) - or use `_permaClosed` if the only thing they cared about was the terminal case. Tests in `client-real.test.js` cover all five transitions.

- **Presence plugin wire format switched to a compact diff protocol.** The five-event format (`list` / `join` / `updated` / `leave` / `heartbeat`) collapses to two diff-shaped events plus the existing heartbeat:
  - `{event: 'presence_state', data: {[key]: meta}}` - full snapshot, sent to a single connection on join or sync. Replaces the array-shaped `list`.
  - `{event: 'presence_diff', data: {joins: {[key]: meta}, leaves: {[key]: meta}}}` - changes, broadcast to topic subscribers. Replaces individual `join` / `updated` / `leave` frames.

  Diffs are now microtask-batched: multiple joins / leaves in the same tick collapse into one frame. Within a diff, leaves apply first then joins, so an update (same key in both) ends with the user present using the new data; if a key cycles join then leave in the same tick, the diff carries only the latest op (leave wins). `heartbeat` is unchanged. The `presence()` Svelte store API on the client is unchanged - the wire change is internal to the plugin's server <-> client round-trip. Hand-rolled clients that consume the wire directly need to switch decoders. Bundle ships server + client together so single-package upgrades are seamless; stale browser tabs from a previous deploy will see a blank presence list until refresh.

- **`tracker.flushDiffs()` exposed on the presence tracker** for callers that need the buffered diff to land synchronously - tests are the primary user, but production code that needs presence state visible to other workers before its own block returns can call it explicitly. No-op when nothing is buffered.

### Added

- **`platform.request(ws, event, data, options?)` for server-initiated request/reply over the same WebSocket.** The server picks a fresh `ref`, sends `{type:'request', ref, event, data}`, and the returned Promise resolves with whatever the client's `onRequest` handler returned. Rejects with `Error('request timed out')` after `timeoutMs` (default `5000`) and with `Error('connection closed')` if the WebSocket closes before a reply arrives. Pending requests are tracked per-connection on `userData[WS_PENDING_REQUESTS]`, so close cleanup is automatic; refs scoped per-connection so a stray reply on one socket cannot resolve a request on another. Use this for server-driven confirmations, capability challenges, or push-driven state queries that today require user code to maintain its own correlation state.
- **`onRequest(handler)` on the client store** for handling server-initiated requests. Sync or async; return a value to reply with it, throw / reject to send an error reply that surfaces on the server as a Promise rejection. Only one handler may be installed at a time; calling `onRequest` again replaces the previous handler. Returns an unsubscribe function that clears the handler if it is still active. With no handler, request frames are dropped silently and the server's call times out. Available both as a top-level export from `svelte-adapter-uws/client` and as a method on the `WSConnection` returned by `connect()`.
- **`testing.TestServer` now exposes `wsConnections`** (the live Set of connected uWS WebSocket instances) so tests that drive `platform.request(ws, ...)` can target a specific connection without a roundtrip through `waitForConnection`.
- **New optional `subscribeBatch` hook on `hooks.ws`** for bulk-authorising the topic list a client resubscribes to on reconnect. Receives `(ws, topics, { platform })` where `topics` is the pre-validated topic list (already filtered for `INVALID_TOPIC`); returns a record mapping the topics you want to deny to a reason (`false` -> `'FORBIDDEN'`, any string -> that reason verbatim). Omit a topic / return `true` / return `undefined` for it -> allow. Returning `undefined` or `{}` from the hook means "allow everything". Designed for the "one DB query for N topics" pattern - users who would otherwise issue N round-trips per reconnect can collapse to one. If `subscribeBatch` is not exported, the per-topic `subscribe` hook is called once per topic in the batch (unchanged behaviour). Sync only in v1; for async lookups, pre-cache grants on `userData` during `upgrade`.
- **Subscribe acknowledgements with structured denial reasons.** Every client subscribe / subscribe-batch frame now carries a numeric `ref` and the server replies per topic with `{type:'subscribed', topic, ref}` on accept or `{type:'subscribe-denied', topic, ref, reason}` on deny. The `subscribe` hook return value drives the reason: `false` denies with `'FORBIDDEN'`; any string return is forwarded verbatim as the reason (canonical codes are `'UNAUTHENTICATED'`, `'FORBIDDEN'`, `'INVALID_TOPIC'`, `'RATE_LIMITED'`, but custom strings work too). The framework also emits `'INVALID_TOPIC'` automatically when a client sends a malformed topic. Backward compatible: old clients that send subscribe without a `ref` get no ack frame, exactly like before.
- **`denials` Svelte store on the client.** Mirrors `status` - import it, subscribe, react. Each subscribe-denied frame becomes the latest `{topic, reason, ref}` value. Pair with a banner / toast / route guard to show users why a subscription was rejected. Available both as a top-level export from `svelte-adapter-uws/client` and as a property on the `WSConnection` returned by `connect()`.
- **`SubscribeDenialReason` type exported from `svelte-adapter-uws` and `svelte-adapter-uws/client`** for users who want to discriminate on canonical reason codes in TypeScript.
- **`websocket.upgradeAdmission` option for two-layer admission control on the WebSocket upgrade path.** Both layers opt-in (zero or unset = disabled), independent of each other. `maxConcurrent` caps how many upgrades may be in flight at once - crossed requests get a fast `503 Service Unavailable` before any per-request work (no TLS, no header parsing, no cookie decoding), so a connection storm can be shed without burning CPU. `perTickBudget` caps how many `res.upgrade()` calls run per event-loop tick - once the budget is spent, subsequent calls are deferred via `setImmediate` so the loop is not starved by 10K synchronous handshakes from one I/O batch. Pre-upgrade work (rate limit, origin check, hook dispatch) still runs in the original tick; only the hand-off to the C++ upgrade path is paced. Deferred upgrades preserve submission order and recheck `aborted`/`timedOut` on resume so a closed connection does not call `res.upgrade()`. The admission state lives in a per-instance closure (`createUpgradeAdmission()` in `files/utils.js`), so multiple uWS apps in one process do not interfere.
- **Session resume protocol on WebSocket reconnect.** On every WS open the server now stamps a per-connection session id and announces it to the client (`{"type":"welcome","sessionId":"..."}`). The client stores the id in `sessionStorage` (keyed per ws path) and tracks the highest `seq` it has seen for each topic. When the connection drops and the client reconnects, it presents the previous session id plus the per-topic last-seen seqs in a `{"type":"resume", sessionId, lastSeenSeqs}` frame, sent before `subscribe-batch`. The server acks with `{"type":"resumed"}`.
- **New optional `resume` hook on `hooks.ws`** receiving `(ws, { sessionId, lastSeenSeqs, platform })`. Use this to fill the disconnect gap, typically by calling the replay plugin's `replay.replay(ws, topic, sinceSeq, platform)` for each topic. Without the hook, the server still acks the resume frame and the client falls through to live mode (same behavior as a cold connect). Old clients ignore the welcome envelope; old servers ignore the resume frame; both directions stay backward compatible. The dev Vite plugin and the test harness (`createTestServer`) carry the same protocol so dev mode, tests, and prod behave identically.
- **`WS_SESSION_ID` Symbol slot on `ws.getUserData()`** stamped before the user's `open` hook runs, so handlers can read the session id from `userData[WS_SESSION_ID]` (export from `svelte-adapter-uws/files/utils.js`) without parsing the wire envelope.

## [0.5.0-next.3] - 2026-04-29

### Fixed

- **Throttle plugin no longer leaks topic state.** The trailing-edge tick in `throttle()` now removes the topic entry from its internal map when the trailing window closes with no pending value (matching the existing `debounce()` cleanup). Previously, every topic ever published through `throttle.publish()` left one map entry behind for the lifetime of the limiter; with high-cardinality patterns like `throttle.publish(platform, 'cursor:' + userId, ...)` this grew without bound. External behavior (leading edge, trailing edge, idle restart) is unchanged.
- **Test harness now applies the same wire-protocol topic validation as production.** `createTestServer()` (`svelte-adapter-uws/testing`) was previously checking only the 256-character length cap on `subscribe` / `subscribe-batch` topics; the production handler also rejects topics that contain control characters. Tests written against the harness now reject the same inputs production rejects.

### Changed

- **Internal: shared the JSON-identifier escape, wire-topic validator, and scoped-topic factory across the production handler, the dev Vite plugin, and the test harness.** The production `files/handler.js`, `vite.js`, and `testing.js` previously held byte-identical copies of `esc(s)`, the topic validation loop, and the `platform.topic(name)` shape (publish / created / updated / deleted / set / increment / decrement). All three now import `esc`, `isValidWireTopic`, and `createScopedTopic` from `files/utils.js`, which is the only source for wire-protocol shape. A/B microbench (5M iterations x 10 alternating rounds): cross-module cost was within baseline noise (esc -0.03%, isValidWireTopic +0.41%, createScopedTopic -0.07%; baseline stddev 1.3-4.2%).
- **Internal: shared the `mockWs` / `mockPlatform` test factories across the seven plugin test files** that previously declared their own copies (`channels`, `cursor`, `groups`, `middleware`, `presence`, `ratelimit`, `throttle`). They now live in `test/_helpers.js`. No behavior change.
- **Removed an unused local in `plugins/middleware/server.js`** (`calledIndex`).
- **Internal: each plugin now declares its wire-protocol topic prefix as a `TOPIC_PREFIX` constant** instead of repeating the literal across the file. Affects `cursor`, `groups`, `presence`, `replay` (server + client). Eliminates a class of refactor-rot bugs - mainly `plugins/presence/server.js` previously had `topic.slice(11)` for the length of `'__presence:'`, which would silently misbehave if anyone ever changed the prefix string. Now `topic.slice(TOPIC_PREFIX.length)`. No external behavior change.
- **Internal: `client.js` `crud()` and `lookup()` now share a single CRUD reducer ladder** parameterized by storage adapter (`arrayCrudStorage` for `crud`, `recordCrudStorage` for `lookup`) and a `keyOf(item)` extractor. Previously the four code paths (crud no-maxAge, crud maxAge, lookup no-maxAge, lookup maxAge) hand-rolled the `event === 'created' / 'updated' / 'deleted'` ladder against their respective collection shapes. The dispatcher (`applyCrudReducer`) lives once; the four sites call it with their own storage + `keyOf`. The maxAge variants still own their timestamp tracking and sweep timer; only the per-event reducer body collapsed. Behavior preserved exactly: `keyOf` is `(x) => String(x[key])` for the maxAge variants (matching their previous use of `String()` for timestamp Map keys) and `(x) => x[key]` for the no-maxAge variants. 105 `client-real` tests cover the full surface end-to-end.
- **Internal: WebSocket Origin validation in `files/handler.js` now goes through `isOriginAllowed(reqOrigin, headers, ctx)` in `files/utils.js`** instead of a 4-level-nested ladder inline in the upgrade handler. Pure helper, no module-state capture: PROTOCOL_HEADER / HOST_HEADER / PORT_HEADER overrides, `isTls`, and `hasUpgradeHook` are passed via `ctx`. Same policy as before (`'*'`, `'same-origin'`, or string-array allowlist; default-port stripping; malformed Origin rejected). 21 unit tests in `test/utils.test.js` cover the matrix. A/B microbench (`bench/micro-origin.mjs`, 5M iterations x 10 alternating rounds, 10-input mix): -6.01% median runtime for the extracted form, within the harness's noise floor (steady-state rounds 1-7 showed it consistently ~5-7% faster - V8 specializes the early-return function form better than the long `let allowed = false` ladder).
- **e2e suite now allocates ports dynamically.** `test/e2e/` previously hardcoded `49321` (dev) and `49322` (prod), which fall inside the Hyper-V dynamic exclusion range on Windows (auto-assigned per boot somewhere within 49152-65535). On a typical Windows box `npm run test:e2e` failed instantly with `EACCES: permission denied ::1:49321`. A new `test/e2e/ports.js` picks two free OS-assigned ports at module-load time via `net.createServer().listen(0)`, caches them into `E2E_DEV_PORT` / `E2E_PROD_PORT` env vars, and is imported by `playwright.config.js`, `global-setup.js`, `dev.spec.js`, and `prod.spec.js`. The `dev-server.js` / `prod-server.js` fallbacks were updated to read the same env vars when run standalone. No CI/Linux behavior change; Windows users can now actually run the suite (verified: 25/25 e2e tests passing locally on Windows).
- **Internal: per-connection adapter scratch state moved off user-visible dunder strings to Symbol-keyed slots.** The adapter previously stored its `__subscriptions` (Set of subscribed topics, used to populate `CloseContext.subscriptions`) and `__coalesced` (sendCoalesced buffer) directly on user-visible `getUserData()`. A user `upgrade()` hook returning `{ __subscriptions: ... }` would clobber the adapter's tracking; `Object.keys(getUserData())` and JSON-serialize would expose them. Both slots now live under `WS_SUBSCRIPTIONS` and `WS_COALESCED` symbols exported from `files/utils.js`. The user-facing close-handler `CloseContext.subscriptions` shape is unchanged; this is purely internal isolation. Affects `handler.js` (8 sites), `vite.js` (5), `testing.js` (5). A/B microbench (`bench/micro-symbol-vs-dunder.mjs`, 5M iterations x 10 rounds): +1.08% median runtime for Symbol-keyed access on the subscribe hot path, within baseline stddev +/- 1.62%; verdict noise.

## [0.5.0-next.2] - 2026-04-28

### Added

- **`createLock()` plugin at `svelte-adapter-uws/plugins/lock`.** Per-key serialization for critical sections that must not interleave - atomic read-modify-write on user state, "only one in-flight upgrade per resource," anywhere two requests racing the same record would corrupt it. Concurrent `withLock(key, fn)` calls on the same key queue FIFO; calls on different keys run in parallel. Errors from `fn` propagate to the caller and do not block subsequent waiters on the same key. Backed by a single `Map<string, Promise>` chain - no timers, no allocations on the steady-state path. The plugin also exposes `held(key)`, `size()`, and `clear()` for inspection and test teardown. The contract is shaped to map cleanly onto a future Redis-backed swap (`SET NX PX`) in the extensions package, so user code written against the in-process plugin moves to a distributed lock without an API change.
- **`createSession()` plugin at `svelte-adapter-uws/plugins/session`.** In-process session store with sliding TTL: every `get` or `touch` extends an entry's expiry by another full ttl window. Designed for the "load on WS upgrade, refresh on activity" pattern. The plugin exposes `get(token)`, `set(token, data)`, `delete(token)`, `touch(token)`, `size()`, and `clear()`. Expired entries are pruned lazily on access. A soft `maxEntries` cap (default 10000) triggers pruning of expired entries when exceeded; if the map is still over cap after pruning (i.e. all entries are live), the oldest insertion-order entries are evicted to keep memory bounded. The contract is shaped to map cleanly onto a future Redis-hash swap in the extensions package.
- **`createDedup()` plugin at `svelte-adapter-uws/plugins/dedup`.** In-process "have I seen this id before?" cache with **fixed-window** TTL (unlike Session, the window does NOT slide on duplicate claims - the semantics match Redis `SET NX EX`, the eventual distributed swap target). The natural use is wrapping a side-effecting handler so client retries after a flaky disconnect do not double-execute: `if (!dedup.claim(messageId)) return;`. Exposes `claim(id)` (atomic check-and-mark, returns `true` on first sight / after expiry, `false` inside the window), `has(id)`, `delete(id)`, `size()`, and `clear()`. Same `maxEntries` eviction semantics as the Session plugin. This is the in-memory zero-config default for idempotent message delivery.

## [0.5.0-next.1] - 2026-04-28

### Added

- **`platform.sendCoalesced(ws, { key, topic, event, data })`** - new per-connection send primitive with coalesce-by-key semantics. Each `(connection, key)` pair holds at most one pending message; if a newer call for the same key arrives before the previous frame drains, the older value is replaced in place. Latest value wins, original insertion order across keys is preserved. Use for latest-value streams where intermediate values are noise (price ticks, cursor positions, presence state, typing indicators, scroll position). Serialization is deferred to flush time, so a stream that overwrites the same key 1000 times before a drain pays one `JSON.stringify`, not 1000. Pumping resumes automatically on the connection's next drain event - `send()` and `publish()` are unchanged.
- **`platform.pressure`** and **`platform.onPressure(cb)`** - worker-local backpressure signal. The adapter samples once per second (configurable) and exposes `{ active, subscriberRatio, publishRate, memoryMB, reason }` where `reason` is one of `'NONE'`, `'PUBLISH_RATE'`, `'SUBSCRIBERS'`, `'MEMORY'` with fixed precedence (memory wins over publish rate wins over subscribers). `onPressure(cb)` fires on `reason` transitions and returns an unsubscribe function. Use this to drive targeted degradation (shed background streams, return 503 for non-critical writes) instead of generic panic on slow consumers. Thresholds are configurable via `WebSocketOptions.pressure`; each individual signal can be set to `false` to disable. Defaults are conservative and a healthy small app should not trip them in steady state.
- **Per-topic monotonic `seq` on every broadcast envelope** - `platform.publish()` now stamps a monotonic per-topic sequence number into the envelope (`{ topic, event, data, seq }`). The first publish to a topic sends `seq: 1`, the next `seq: 2`, and so on; each topic has its own counter. Reconnecting clients can use the seq to detect dropped frames and resume from where they left off. The wire change is purely additive - clients that don't care about seq simply ignore the extra field. Pass `{ seq: false }` to opt out for ephemeral or high-cardinality topics where the counter map would grow unbounded. The `WSEvent<T>` client type gains an optional `seq?: number` field for downstream consumers. In clustered mode the seq is worker-local; the originating worker's seq propagates verbatim through the relay to other workers, so concurrent publishers on the same topic across multiple workers can produce colliding seqs. The testing harness (`createTestServer`) is brought to wire-format parity, so user tests against the harness see the same envelope shape as production.
- **`classifyCloseCode(code)` - explicit close-code classification on the client.** The reconnect dispatch now goes through a named primitive that maps every WebSocket close code into one of three buckets: `'TERMINAL'` (1008/4401/4403 - permanent rejection, no further reconnect), `'THROTTLE'` (4429 - server-side rate-limit, jump ahead in the backoff curve), or `'RETRY'` (everything else, including normal closes 1000/1001 and abnormal 1006/1011/1012). Behavior is unchanged: terminal codes still stop the retry loop, throttle codes still bump the attempt counter to 5, retry codes still go through the standard backoff. The lift from implicit-third-branch to named primitive makes the contract testable in isolation and gives callers a single place to reason about close semantics.

### Changed

- **Reconnect curve: `2.2^attempt` with a 5 minute cap.** The exponential factor moves from `1.5^attempt` to `2.2^attempt` and the default `maxReconnectInterval` cap moves from `30000` (30 seconds) to `300000` (5 minutes). The proportional +/- 25% jitter is unchanged. The new curve hits the cap by attempt 6 with the default 3 second base, vs the old curve which capped at 30 seconds and stayed there from attempt 6 onward. Net effect: brief restarts feel the same (first few attempts are short), but a sustained outage backs off harder, which is kinder to a server that is genuinely struggling. The `'THROTTLE'` close-code response (4429) inherits the new curve; jumping to attempt 5 now lands at ~155 seconds instead of ~22 seconds. Users who want the old behavior can pass `{ maxReconnectInterval: 30000 }` explicitly. The delay calculation is now a pure helper (`nextReconnectDelay`) on `client.js`, with unit tests covering attempt-zero base case, exponential growth, cap-saturation, multiplicative jitter at the cap (so 10K clients hitting the cap simultaneously don't reconnect in lockstep), and custom base/cap overrides.

---

## [0.4.14] - 2026-04-17

### Fixed

- **`res.upgrade()` fires uWS "writes must be made from within a corked callback" warning**: restored `res.cork()` around the WebSocket upgrade in both the sync (no-upgrade-handler) path and the async (user-upgrade-handler) path, and in the same-signature path in `testing.js`. One warning per upgrade is now gone.
- **Revisited the 0.4.11 "Windows upgrade" fix**: 0.4.11 removed the cork wrapper around `res.upgrade()` based on a 1006 reproducer that turned out to be the same root cause 0.4.12 then fixed with the `authenticate` hook - Cloudflare Tunnel (and similar edge proxies) silently closing WebSocket connections whose 101 response carries `Set-Cookie`. The cork was never the problem: 0.2.9 shipped the same `res.cork(() => res.upgrade(...))` pattern and has been running on Windows native (NSSM service, no proxy) in production for months without a single 1006. Same uWS version (v20.60.0) in both. With `authenticate` now owning the session-refresh-over-WS contract, `upgradeResponse()` with `Set-Cookie` is already discouraged and emits a build-time + runtime warning, so the proxy-strip scenario no longer rides on the cork site.

### Verification

- Full unit suite: 839/839 pass.
- Playwright e2e suite (dev + prod, browser + raw `ws` client, 25 tests): pass on Windows native against a real uWS server with the restored cork.
- Raw upgrade smoke test against the prod fixture: 3 consecutive WS upgrades, all clean close 1005, no uWS warnings, no 1006.

### Note on the prior diagnosis

The 0.4.11 CHANGELOG entry is kept as-is for historical accuracy. The real fix for the symptom it described landed one commit later in 0.4.12 (`authenticate` hook). If you were relying on `upgradeResponse({ 'set-cookie': ... })` through Cloudflare Tunnel, migrate to `authenticate`.

---

## [0.4.13] - 2026-04-17

### Fixed

- **Streaming SSR `res.write()` warning**: the multi-chunk streaming branch of `writeResponse()` wrote chunks 3+ via a bare `res.write(value)` outside of any cork, which tripped uWS's `writes must be made from within a corked callback` warning once per streamed chunk. The original comment assumed that corking each chunk would hide the backpressure signal, but `res.cork()` invokes its callback synchronously, so the boolean return value of `res.write()` inside cork still reflects the live socket state. Fixed by extracting a `writeChunkWithBackpressure()` helper that corks the write and, if backpressure builds, registers the `onWritable` drain handler inside the same cork. The backpressure semantics, 30s drain timeout, and per-chunk syscall batching are all preserved.
- **Streaming timeout `res.close()` cork**: when the 30s drain timeout fires and the adapter abruptly closes the connection to avoid sending a truncated clean EOF, the close now runs inside `res.cork()` to stay consistent with the rest of the response path and suppress any future uWS state-mutation warnings.

---

## [0.4.12] - 2026-04-16

### Added

- **`authenticate` hook**: new optional export in `hooks.ws.js`/`hooks.ws.ts` that runs as a normal HTTP POST before the WebSocket upgrade. Refreshing session cookies via `cookies.set()` here rides on a standard response and works behind every proxy - including Cloudflare Tunnel, which silently closes WebSocket connections whose 101 response carries `Set-Cookie` (symptom: `open` fires server-side, then close code 1006 before any frames). The hook receives the SvelteKit-shaped event `{ request, headers, cookies, url, remoteAddress, getClientAddress, platform }`. Return `undefined` for an implicit 204 (recommended), `false` for 401, or a `Response` for full control. Only mounted when exported - zero runtime cost otherwise.
- **`connect({ auth })` client option**: opt-in preflight that POSTs to the adapter's `authenticate` endpoint (`/__ws/auth` by default) before opening every WebSocket, including reconnects. Concurrent connects share a single in-flight fetch. 4xx responses are terminal (user is not authenticated); 5xx and network errors fall back to normal reconnect backoff. Accepts `true` (default path) or a custom string. Off by default.
- **`websocket.authPath` adapter option**: override the default `/__ws/auth` endpoint path for deployments where the default collides (e.g. Cloudflare Access allowlisting). Must differ from `websocket.path`.
- **Build-time Cloudflare trap warning**: the adapter now statically scans the bundled WS handler for `upgradeResponse(..., { 'set-cookie': ... })` usage and emits a loud `builder.log.warn` at build time pointing at the `authenticate` hook migration. No false positives for non-cookie headers. Safe to ignore if you do not deploy behind strict edge proxies.
- **Runtime warning**: the production handler also logs a one-shot `console.warn` the first time `upgradeResponse()` is invoked with a `Set-Cookie` header, covering cases where the header name is built dynamically and static analysis cannot see it.

### Changed

- `upgradeResponse()` JSDoc now documents the Cloudflare/proxy incompatibility and points at `authenticate`. The helper remains fully supported for non-cookie response headers on the 101.

### Compatibility

Fully backwards compatible. No existing user code changes behavior:

- The new `authenticate` export is opt-in and only mounts an endpoint when present.
- `connect({ auth })` defaults to `false`. Existing `connect()` calls are unchanged.
- `upgradeResponse(..., { 'set-cookie': ... })` keeps working on infrastructure that accepts it; users see a build log + one-time runtime log nudging them toward `authenticate`.

---

## [0.4.11] - 2026-04-16

### Fixed

- **WebSocket upgrade on Windows**: `res.cork()` wrapping `res.upgrade()` produced a malformed 101 Switching Protocols response on Windows, causing the browser to never receive the upgrade response (TCP FIN, close code 1006). The server-side `open` handler fired normally, but the 101 bytes were never flushed to the client. Removed the cork wrapper from both the synchronous (no upgrade handler) and asynchronous (user upgrade handler) paths in the production runtime and the test harness. No performance impact - `res.writeHeader()` accumulates headers on the response object and `res.upgrade()` flushes them in a single syscall regardless of cork.

---

## [0.4.10] - 2026-04-11

### Added

- **Upgrade response headers**: the `upgrade()` hook can now return response headers on the 101 Switching Protocols response (e.g. `Set-Cookie` for session refresh) via the new `upgradeResponse()` helper from `svelte-adapter-uws/upgrade-response`. Fully backward-compatible with existing handlers. Dev mode logs a warning since the `ws` library does not support custom 101 headers.
- **Dynamic SSR compression**: single-chunk SSR responses are now compressed on the fly with brotli (quality 4) or gzip (level 6). Only applied to text content types above 1 KB when the client supports it. Static files continue to use build-time precompression. Multi-chunk streaming responses are uncompressed.
- **Test harness**: new `svelte-adapter-uws/testing` entry point with `createTestServer()` for integration-testing WebSocket handlers against a real uWS server on a random port. Supports the full subscribe/unsubscribe protocol, upgrade/open/message/close hooks, and Platform API. 17 tests included.
- **Startup timing**: the server now logs timing for static file indexing, SvelteKit server initialization, and total startup time.

---

## [0.4.9] - 2026-04-10

### Documentation

- **Clustering**: documented health monitoring behavior (10s heartbeat, 30s timeout, exponential backoff restart policy with 50-attempt cap) and the microtask-batched IPC relay used by `platform.publish()` across workers. Clarified that `platform.sendTo()` is local-only with no cross-worker relay.
- **WebSocket handler**: new "Message protocol" section explaining the byte-prefix discriminator that skips `JSON.parse` for user messages. New "Topic validation" section documenting enforcement rules (1-256 chars, no control characters, 256-topic batch cap) and the `__` prefix reservation for plugins.
- **WebSocket options**: new "Backpressure and connection limits" section explaining `maxPayloadLength` (connection closed on exceed), `maxBackpressure` (silent drop on overflow), and upgrade rate limiting (sliding window, 10K IP map cap with LRU eviction).
- **Performance**: new "Internal optimizations" section documenting request state object pooling (256 items) and the envelope prefix LRU cache (256 entries, 60s trim cycle).

---

## [0.4.8] - 2026-04-08

This version had no changelog entry when it was published. The URL in the
upgrade handler includes the query string.

---

## [0.4.7] - 2026-04-08

### Added

#### Client API

- `url` option in `ConnectOptions` - connect to a remote WebSocket server by full URL instead of deriving from `window.location`. Enables cross-origin usage from mobile apps (Svelte Native, React Native), standalone clients, and any environment where the backend lives on a different origin. When `url` is set, `path` is ignored and the `window` guard is bypassed.

#### Testing

- Playwright e2e test suite (`npm run test:e2e`) - 25 tests against a real SvelteKit fixture app. Covers SSR, static files, WebSocket pub/sub, upgrade authentication, subscribe-batch, platform API (sendTo, subscribers, topic helpers, cork), and the browser client with V8 coverage collection in both dev and production modes.
- Coverage pipeline (`npm run test:coverage`) - collects V8 coverage from vitest unit tests, Playwright server processes, and the browser via Chrome DevTools Protocol.
- 62 new unit tests bringing client.js to 96% lines. Covers: once() with timeout, onDerived() lifecycle, debug mode logging, visibility reconnect, zombie detection, sendQueued overflow, maxReconnectAttempts exhaustion, throttle close codes, oversized message rejection, crud/lookup maxAge with initial data and stop/restart, cursor bulk/remove/maxAge/snapshot, groups join/leave/close lifecycle, presence join/leave/heartbeat/maxAge sweep, replay scan() lifecycle, ratelimit unban/keyBy fallbacks, throttle cancel/debounce timer paths, presence deepEqual for Set/Map/Array/circular references, cursor throttle leading-edge timer clearing.

### Fixed

- **Security**: esbuild fallback for `$env/dynamic/public` no longer leaks private environment variables. Previously the fallback mapped all dynamic `$env` imports to `process.env` regardless of public/private distinction. Now `$env/dynamic/public` is filtered to only include variables matching the configured `publicPrefix`.
- **Vite plugin**: `unsubscribe` hook is now wired into the dev WebSocket handler and HMR comparison. Previously, changing or adding an `unsubscribe` export in `hooks.ws` had no effect in dev mode.
- **Client**: `ready()` resolves immediately during SSR regardless of singleton state. Previously it could hang forever if `on()` or `connect()` had already created a singleton on the server. In native app environments (no `window` but an explicit `url`), `ready()` correctly waits for the connection to open instead of short-circuiting.
- **Adapter**: esbuild fallback now passes the full `kit.alias` map (not just `$lib`) so custom alias imports in `hooks.ws` resolve correctly.
- **Handler**: WebSocket upgrade rate limiter resets both windows after a long idle gap (>= 2x window duration), preventing stale counts from producing false 429 rejections.
- **Presence plugin**: `select()` return value is validated - throws a clear `TypeError` if it returns a non-object (string, number, null, undefined) instead of crashing later with an unhelpful `in` operator error.
- **Security**: same-origin WebSocket check now rejects when no host header is present. Previously a missing host header was treated as "allowed", which meant a misconfigured reverse proxy that strips Host would silently bypass origin validation.
- **Handler**: `publish()`, `send()`, and `sendTo()` now normalize `undefined` data to `null` in the JSON envelope. Previously omitting data produced invalid JSON that the client silently dropped.
- **Adapter**: esbuild fallback for `$env/dynamic/public` now uses a runtime proxy over `process.env` instead of a build-time snapshot. Environment variables set after build are visible to `hooks.ws` code.
- **Replay plugin**: buffered payloads are now snapshot on publish via `structuredClone`. Previously payloads were stored by reference, so mutating the original object after publish would corrupt replayed messages.
- **Startup**: `PORT`, `SHUTDOWN_TIMEOUT`, and `SHUTDOWN_DELAY_MS` are validated at startup. Invalid values (non-numeric strings, negative numbers) now fail fast with a clear error instead of silently degrading to `NaN` or `0`.
- **Vite plugin**: `getRemoteAddress()` now returns correct 16-byte binary format for IPv6 addresses in dev mode, matching uWS production behavior.

---

## [0.4.6] - 2026-04-03

### Added

- Re-export `WebSocket` type from `index.d.ts` so downstream libraries can reference it without importing `uWebSockets.js` directly.

---

## [0.4.5] - 2026-04-01

### Fixed

- Vite plugin no longer crashes when the `ws` package is not installed. The top-level `import { WebSocketServer } from 'ws'` is replaced with a lazy `await import('ws')` inside `configureServer()`. When `ws` is missing, a warning is logged and WebSocket features are disabled in dev mode.

---

## [0.4.4] - 2026-03-20

### Removed

- Cursor client interpolation (added in 0.4.2, fixed in 0.4.3) - removed entirely because lerp-based smoothing adds visible latency without benefit when cursor updates already arrive near display refresh rate.

---

## [0.4.3] - 2026-03-20

### Fixed

- Cursor interpolation freeze during rapid movement. Each server update now immediately moves the cursor 50% toward the target instead of deferring all movement to the rAF loop. Lerp factor bumped from 0.3 to 0.5.

---

## [0.4.2] - 2026-03-20

### Added

#### Cursor Plugin

- `interpolate` option in `cursor()` - enables smooth rAF-driven lerp rendering (30% per frame). Numeric `x`/`y` data is interpolated; non-numeric data falls back to direct assignment. Snapshot, bulk, and remove events snap immediately.

---

## [0.4.1] - 2026-03-20

### Fixed

- `unsubscribe` added to `knownWsExports` in the server handler, suppressing a false "unknown export" warning when WebSocket hooks include an `unsubscribe` function.

---

## [0.4.0] - 2025-03-18

### Breaking Changes

#### Client

- **`ready()` now rejects on permanent close.** Previously returned a `Promise<void>` that only resolved (could hang forever). Now rejects with an error on terminal close codes (1008, 4401, 4403), retries exhausted, or `close()` called. Resolves immediately during SSR. **Action:** add try/catch around any `await ready()` call.
- **Resubscription on reconnect uses `subscribe-batch`.** Previously sent individual `{ type: 'subscribe', topic }` messages per topic. Now sends `{ type: 'subscribe-batch', topics: [...] }` batched to <8KB / 256 topics. **Action:** server must be updated to 0.4.0+ to handle batch resubscribes.
- **Reconnect jitter algorithm changed.** Old: additive `base + random(0-1000ms)`. New: proportional `base +/- 25%`. Observable timing difference but not an API change.

#### Server Runtime

- **`remoteAddress` auto-injected into `userData`.** Previously `userData` was exactly what `upgrade()` returned (or `{}`). Now `remoteAddress` is always present. Code iterating `userData` keys or checking for emptiness will see this.
- **`__subscriptions` Set injected into `userData`.** Used internally to track per-connection subscriptions. If your code uses a `__subscriptions` key in userData, it will be overwritten.
- **`publish()` return value changed in clustered mode.** Returns `true` when the cross-worker relay fires, even if the local worker has no subscribers.
- **Upgrade rate limiter changed.** Fixed-window -> sliding-window estimator. Threshold comparison changed from `> limit` to `>= limit` (triggers one request sooner). Now keyed on resolved client IP instead of raw socket IP.
- **ETag generation changed.** From `W/"<sha256>"` (crypto-based) to `W/"<mtimeMs>-<size>"` (filesystem metadata). All client-cached ETags are invalidated on upgrade.
- **Graceful shutdown sends close code 1001** to WebSocket connections so clients know to reconnect.

#### Replay Plugin

- **`replay()` wire format changed.** The `end` event data changed from `null` to `{ reqId }` or `{ reqId, truncated: true }`.
- **`onReplay()` return type changed.** Now `TopicStore<WSEvent<T> | TruncatedEvent>`. Store can emit `{ event: 'truncated', data: null }`.

### Added

#### Client API

- `onDerived(topicFn, store)` - reactive derived topic subscription that auto-switches when the source store changes.
- Terminal close code handling - codes 1008, 4401, 4403 stop reconnection. Code 4429 jumps ahead in backoff.
- Page visibility reconnect - instant reconnect when a tab resumes from background.
- Zombie connection detection - 30s interval force-closes connections silent for 150s.
- `crud()` / `lookup()` data validation - guards against `null`/non-object payloads.

#### Platform API

- `platform.batch(messages)` - publish multiple messages in one call, returns `boolean[]`.
- `unsubscribe` hook - called when a client's topic ref count reaches zero.
- `subscribe-batch` server support - handles batched subscriptions (up to 256 topics).

#### Static File Serving

- HTTP Range requests - `Accept-Ranges: bytes`, 206 Partial Content, 416 Range Not Satisfiable.
- `Content-Disposition: attachment` for binary download types (.zip, .exe, .dmg, .iso, etc.).
- `x-content-type-options: nosniff` header on all static files.
- `Date` header on all static file responses (cached, refreshed every 1s).
- `Vary: Accept-Encoding` on all static files.
- Precompressed variants (.br/.gz) only served if actually smaller than the original.

#### SSR

- Request deduplication - concurrent anonymous GET/HEAD requests for the same URL share one SvelteKit render. Skipped for authenticated requests, mutations, and `x-no-dedup: 1`.

#### Server Entry

- `SHUTDOWN_DELAY_MS` env var - configurable delay before stopping new connections during shutdown (for Kubernetes rolling updates).
- Worker heartbeat monitoring - primary sends heartbeat every 10s, terminates unresponsive workers after 30s.
- `WS_DEBUG` env var - set to `1` for per-event WebSocket logging.
- Windows path safety - rejects paths containing `:` (ADS) or `~` (8.3 short names) with 400.

#### Vite Dev Plugin

- Middleware mode warning when `server.httpServer` is null.
- HMR path collision warning when WS path collides with Vite's HMR WebSocket.
- `unsubscribe` hook now called in dev mode.

#### Plugins

- **Cursor:** `snapshot()` method, `hooks` helper (ready-made `message` + `close`), client handles bulk snapshot events.
- **Groups:** `hooks` helper (ready-made `subscribe` + `unsubscribe` + `close`).
- **Presence:** `unsubscribe` hook for single-topic leave, `updated` event with deep equality check, client handles `updated`.
- **Replay:** `reqId` support for correlating responses, `TruncatedEvent` when ring buffer was overwritten, true LRU eviction (FIFO -> LRU).
- **Queue:** proper `drain()` implementation using dedicated callback array.

### Changed (Under the Hood)

#### Performance

- Object pool for per-request `{ aborted }` state (256 slots).
- Envelope prefix cache for topic+event strings (256 entries).
- Method lookup table replaces `toUpperCase()` per request.
- Removed `node:crypto` dependency (no longer used for ETags).
- Pre-allocated body buffer for small bodies (<64KB) with known Content-Length.
- `Buffer.from(new Uint8Array(chunk))` replaces `Buffer.from(chunk.slice(0))`.
- Cached `Date.now()` and Date header (shared 1s timer).
- `decodePath()` LRU cache (256 entries).
- AbortController eliminated - replaced with `{ aborted }` flag (saves ~4-5 allocs/request).
- Conditional `getClientAddress` closure for simpler V8 inlining without proxy headers.
- Consolidated error response helpers (`send400`, `send413`, `send500`).
- Unified 60s maintenance interval (rate limiter + decode cache + envelope cache).
- Backpressure timeout calls `res.close()` instead of `res.end()`.
- Cross-worker relay batching via microtask.
- Removed duplicate `Content-Length` headers. uWS internally sets `Content-Length` on `res.end(body)`; the adapter no longer writes it manually, eliminating doubled values (e.g. `Content-Length: 11111, 11111`). HEAD responses use `endWithoutBody(size)` to report the correct entity size. SSR responses also filter `content-length` from SvelteKit headers for the same reason.

#### Client Internals

- Store entries deleted after last subscriber leaves (memory leak fix).
- Microtask cleanup for stores created but never subscribed to.
- `close()` clears activity timer, removes visibility listener.

#### Plugin Internals

- Singleton store caching with microtask cleanup across cursor, groups, presence clients.
- Groups server wraps `ws.unsubscribe()` in try/catch for already-closed connections.
- Presence server extracts `leaveTopic()` for single-topic removal, adds `deepEqual()`.
- Replay client adds `cancelled` flag, swallows `ready()` rejection.
- Queue server uses dedicated `drains` array instead of sentinel tasks.
- JSDoc fixes across middleware, queue, and ratelimit plugins.

---

## [0.3.9] and earlier

See [git history](https://github.com/lanteanio/svelte-adapter-uws/commits/main) for changes prior to 0.4.0.
