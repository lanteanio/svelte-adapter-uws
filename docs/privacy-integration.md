# Privacy integration contract

Contract: **privacy-data-flow-retention/v1**. Read the current revision from
`contractVersion` in the [processing manifest](./privacy/v1/data-flow-retention.json).

This guide is an engineering inventory, not legal advice. It tells a deployer where
the three-package ecosystem can process or retain data, which defaults are unsafe
to treat as a retention deadline, and which deletion legs remain application-owned.
Copy the [host worksheet](./privacy/v1/ropa-dpa-transfer-checklist.md), fill every
placeholder, and have the result reviewed against the deployment and applicable law.

Run `npm run check:privacy` in the adapter repository to verify that the guide
and host worksheet cover the activities in the manifest.

## Responsibility boundary

- **Ecosystem:** Supplies processing primitives and documented deletion controls; it is not a hosted processor and does not select a lawful basis or retention period for the deployment.
- **Deployer:** Acts as controller or processor according to its service, configures data minimisation and retention, inventories infrastructure vendors, services data-subject requests, and verifies deletion across every configured store and sink.
- **Infrastructure provider:** May be a processor or subprocessor when Redis, Postgres, log, metric, trace, browser storage, backup, or hosting services receive personal data. The deployer must identify the provider and transfer mechanism.

Installing these packages does not itself appoint the projects as a processor or
create a DPA. A hosted Redis, Postgres, log, metric, trace, backup, push, webhook,
or support provider may receive data and must be assessed by the deployer.

## Erasure is a coordinated workflow

**Coordinator:** `svelte-realtime live.forget(userId)`.

**Covered:** Known in-process user-keyed realtime stores and a configured durable store exposing purgeUser(tenantId, userId, cascade).

**Not covered:** Application databases, browser sessionStorage/IndexedDB, logs, metrics, traces, backups, unregistered custom stores, records without a user mapping, and adapter-only in-process stores.

**Completion rule:** Do not report erasure complete until the application has enumerated this manifest, run every applicable ecosystem and host deletion action, handled failures, and recorded evidence from external stores, sinks, replicas, and backups.

A capacity limit is not a retention deadline. "No TTL", browser persistence, and
host-defined telemetry retention are called out below because eviction or eventual
overwrite cannot support a promised deletion time.

## Processing and retention matrix

| Activity | Packages | Data and storage | Default retention | Erasure boundary | Host action |
| --- | --- | --- | --- | --- | --- |
| `http-and-websocket-transit`<br>Serve SvelteKit HTTP requests and authenticated/authorized WebSocket traffic. | `svelte-adapter-uws` | URL and query; headers and cookies; request body; remote address; application payload; requestId and trace context<br><br>Adapter request/connection objects and application handlers; the adapter does not durably persist the request or message body. | request or connection lifetime. Released after request completion, WebSocket close, or process termination; application code and sinks may copy it elsewhere. | Delete any copies made by application handlers, proxies, logs, traces, or downstream services. Limitation: Closing a connection removes live adapter state but does not erase copied or exported records. | Document the lawful basis and recipient for request and message data. Classify proxy, application, and observability copies separately. |
| `browser-connection-resume`<br>Resume a previous WebSocket session after reconnecting. | `svelte-adapter-uws` | opaque session identifier; URL path namespace<br><br>Browser sessionStorage under svelte-adapter-uws.session.<path>. | browser tab session. Browser-defined sessionStorage lifetime; the client overwrites the identifier but does not expose an ecosystem-wide remote deletion control. | Remove the sessionStorage key in the browser or instruct the user to clear site data/close the tab as appropriate. Limitation: live.forget does not execute in each browser and cannot clear sessionStorage. | Disclose browser storage where required. Provide a sign-out/site-data path if the identifier is linked to an account. |
| `adapter-in-process-replay`<br>Replay recent topic events after a transient subscriber gap. | `svelte-adapter-uws` | topic; event name; application payload; sequence and epoch<br><br>Per-process memory, bounded by 100 topics and 1000 entries per topic by default. Of up to 10,000 further topics it keeps the name, the last event name, the sequence and the epoch, without payloads. | capacity and process lifetime; no time TTL for payloads. Least-recently-used topic and oldest-entry eviction, explicit clear/clearTopic, or process termination. The name of a topic without payloads counts for 24 hours and leaves memory with a later eviction or read. | Call clearTopic for every affected topic, or clear the store/restart the process when selective mapping is unavailable. Limitation: The adapter replay store has no built-in user index and is not included in live.forget. | Avoid personal data in replay payloads where possible. Define a user-to-topic erasure mapping or choose a durable store with forgetUserId. |
| `adapter-session-and-dedup`<br>Hold application session values and deduplication identifiers in one process. | `svelte-adapter-uws` | session token; application-defined session value; deduplication identifier<br><br>Per-process memory; both APIs require a positive deployer-selected TTL and default to 10000 entries. | configured TTL and capacity. Sliding TTL for sessions, claim-window TTL for deduplication, capacity eviction, explicit delete/clear, or process termination. | Delete the known token/id or clear the store; rotate credentials if the token may have escaped. Limitation: These adapter stores are not registered with live.forget and user lookup is application-owned. | Set TTLs from the declared purpose, not only capacity needs. Maintain the user-to-token mapping needed for selective erasure. |
| `browser-offline-mutation-queue`<br>Queue RPC mutations while disconnected and replay them after reconnecting. | `svelte-realtime` | RPC path; arguments/application payload; queue timestamp; sequence/checkpoint; persistence namespace<br><br>Browser memory by default; opt-in offline.persist=true uses IndexedDB. maxQueue defaults to 100, maxAge defaults to 0 (no age expiry), and persistKey defaults to default. | until replay/settlement, eviction, explicit browser-store deletion, or browser storage removal; no default age limit. Capacity bounds count but does not bound age. A positive maxAge must be configured for time-bounded retention. | Clear the account-specific offline-store prefix on sign-out/erasure and reject or discard queued mutations for the forgotten identity. Limitation: live.forget runs on the server and does not clear IndexedDB in disconnected browsers; the default persistKey is not user-partitioned. | Use an account-specific persistKey. Set a positive maxAge. Clear old-user data before switching accounts on a shared browser. |
| `development-inspection`<br>Inspect realtime activity during development. | `svelte-realtime` | RPC/stream metadata; topics; timings; errors; optionally full arguments, results, and stream values<br><br>Browser/process memory in bounded development-tool collections; payload capture is off by default. | development session and bounded collection lifetime. Clear action, collection replacement, disabling unsafeCapturePayloads (which purges captured payload values), reload, or process termination. | Disable unsafeCapturePayloads and clear the development event collection/reload the page. Limitation: Screenshots, copied values, browser extensions, and external developer tooling are outside the purge boundary. | Do not enable payload capture against production personal data. Use synthetic or minimised development fixtures. |
| `realtime-in-process-state-and-erasure`<br>Coordinate presence, rate limits, idempotency, reactive cohorts, CRDT replicas, push subscriptions, smooth state, and dead-letter handling. | `svelte-realtime` | tenant and user identifiers; topics and membership; idempotency results; application state/payload; push subscription; failure record<br><br>Process memory with surface-specific TTL/capacity/lifecycle rules; in-memory idempotency defaults to 48 hours and dead letters default to 1000 records with no TTL. | mixed surface-specific lifecycle; some stores have no time default. live.forget covers its registered user-keyed surface, but CRDT durable persistence, unmapped dead letters, and other application-owned copies require additional action. | Authenticate the caller, invoke live.forget, treat FORGET_STORE_FAILED as incomplete erasure, and run every application/browser/sink deletion leg. Limitation: Coverage depends on configured durable purgeUser support and identity extractors; it is not a universal data-discovery mechanism. | Register the durable forget store and identity extractors. Test failure and retry behavior. Inventory custom stores outside the descriptor table. |
| `durable-replay`<br>Persist topic events for reconnect replay across processes and restarts. | `svelte-adapter-uws-extensions`<br>`svelte-realtime` | tenant/topic; event name; application payload; sequence and epoch; optional extracted user identifier<br><br>Redis or Postgres. Both replay stores default to 1000 entries per topic and ttl=0 (no expiry). | capacity-bounded but indefinite by time unless ttl is configured. Oldest-entry eviction, configured positive TTL, clearTopic/clear, purgeUser with forgetUserId, or infrastructure deletion. | Configure forgetUserId, connect the store to live.forget, and verify purgeUser removed matching rows/events from every instance/store. Limitation: Without forgetUserId, purgeUser is a no-op; capacity eviction is not an erasure deadline. | Set a positive TTL from the declared replay window. Keep payloads minimal and make user mapping deterministic. Address replicas and backups. |
| `durable-idempotency`<br>Return an original RPC outcome for duplicate mutation attempts. | `svelte-adapter-uws-extensions`<br>`svelte-realtime` | hashed/scoped idempotency key; serialized result or error; tenant and user identifier when supplied; status and expiry<br><br>Redis or Postgres; completed-result ttl defaults to 172800 seconds (48 hours). | 48-hour TTL by default. Redis key expiry or Postgres expiry plus cleanup interval; clear/purgeUser can remove earlier. | Pass tenant/user metadata, wire the durable store into live.forget, and verify purgeUser completion. Limitation: Legacy/anonymous/unmapped rows cannot be selected by user and remain until expiry or broader deletion. | Reduce TTL if retry semantics permit. Ensure cached results exclude unnecessary personal data. Monitor cleanup when using Postgres. |
| `durable-dead-letters`<br>Retain failed webhook deliveries for diagnosis or replay. | `svelte-adapter-uws-extensions`<br>`svelte-realtime` | topic and event; application payload; failure details; attempt/timestamp; trace context; optional extracted user identifier<br><br>In-memory, Redis, or Postgres dead-letter queue; default maximum is 1000 and ttlMs defaults to 0 (no time expiry). | capacity-bounded but indefinite by time unless ttlMs is configured. Oldest-record eviction, positive ttlMs, delete/clear, or purgeUser with forgetUserId. | Configure forgetUserId before capture, call purgeUser/live.forget, and verify concurrent-delivery tombstone and durable deletion behavior. Limitation: Records captured without a user extractor are not selectively purgeable; replaying a record creates a new downstream copy. | Set a positive ttlMs. Restrict operator access and redact failure data. Treat replay recipients as a new processing event. |
| `durable-tasks-jobs-and-alarms`<br>Execute durable background work and scheduled room alarms. | `svelte-adapter-uws-extensions`<br>`svelte-realtime` | task/job name and payload; result/error/status; tenant/user identifier when extracted; request and trace context; alarm topic/time/stable alarmId metadata<br><br>Postgres tasks retain terminal rows for seven days by default; jobs delete completed rows; Redis/Postgres alarms remain until atomically claimed/fired, replaced, cleared, or deleted. | mixed: task terminal TTL, job completion deletion, and event-bounded alarm lifetime. Task rowTtl defaults to 604800 seconds; alarms have no independent maximum age and overdue/unresolvable records may persist until recovery or deletion. | Use task forgetUserId/purgeUser; remove or replace affected queued jobs and alarms using application identifiers; verify in-flight handlers and downstream effects separately. Limitation: Jobs and alarms are not automatically user-indexed; deleting a work row cannot undo external side effects already performed. | Minimise payloads and results. Set task TTL from business need. Define cancellation/compensation and unresolved-alarm cleanup. Cover downstream effects in erasure workflows. |
| `cluster-ephemeral-state`<br>Coordinate presence, groups, cursors, locks, rate limits, and pub/sub across instances. | `svelte-adapter-uws-extensions`<br>`svelte-realtime`<br>`svelte-adapter-uws` | tenant/user/connection identifiers; topic/group membership; selected presence/cursor fields; rate-limit and lock keys; ephemeral application events<br><br>Process memory and Redis keys/pub-sub with surface-specific TTLs and leave/disconnect cleanup; application selectors can introduce additional personal fields. | connection, lease, configured TTL, or explicit leave lifecycle. Disconnect/lease expiry, rate-limit/lock TTL, explicit leave/clear, user purge where supported, or infrastructure deletion. | Disconnect/remove the subject, invoke live.forget for registered state, delete application-defined keys, and wait for or explicitly remove leased Redis state. Limitation: Pub/sub recipients and application consumers may retain copies; arbitrary selector fields cannot be discovered automatically. | Project only public fields. Keep TTLs finite. Prohibit raw personal values in metric labels and broad group/topic names. |
| `logs-metrics-and-traces`<br>Operate, secure, diagnose, and measure the deployment. | `svelte-adapter-uws`<br>`svelte-realtime`<br>`svelte-adapter-uws-extensions` | structured operational events; requestId; traceparent/tracestate; bounded operational metric labels; application-supplied attributes; span attributes and errors<br><br>Custom event sink or console, metric scraper/backend, and configured tracing provider/exporter. The ecosystem does not set backend retention. | host-defined; no ecosystem deletion or retention guarantee after export. The in-process metric registry is process-lifetime, but external logs, metrics, and spans follow each backend's policy. | Search and delete or irreversibly de-identify records in every sink/provider according to the deployment policy and legal basis. Limitation: live.forget and store purgeUser do not reach logging, metrics, trace, SIEM, support, or backup systems. | Keep topics, user ids, addresses, cookies, tokens, and payloads out of metric labels. Classify custom attributes. Set backend retention/access and document any security-log exception. |
| `application-and-backup-copies`<br>Persist application domain state, CRDT documents, exports, analytics, or disaster-recovery copies selected by the deployer. | `svelte-adapter-uws`<br>`svelte-realtime`<br>`svelte-adapter-uws-extensions` | application-defined records and payloads; derived data; backup snapshots; audit evidence<br><br>Application databases, object stores, analytics systems, caches, replicas, and backups outside the ecosystem's automatic inventory. | entirely host-defined. No ecosystem default, discovery, or deletion guarantee. | Run application-specific deletion/de-identification across primary, derived, replicated, cached, exported, and backed-up copies and retain non-personal completion evidence. Limitation: An ecosystem success result cannot attest stores that were never registered or data that cannot be mapped to the subject. | Extend the generated RoPA with every application store and recipient. Document backup deletion/put-beyond-use timing. Test complete subject mapping. |

## Activity details and evidence

### http-and-websocket-transit

**Subjects:** site visitors; authenticated users; operators.

**Retention controls:**

- authentication and topic authorization
- request/body and frame limits
- application field minimisation

**Transfer/recipient posture:** Depends on deployment region, hosting, proxy, and downstream recipients.

**Implementation evidence:** `svelte-adapter-uws:./hooks.md#websocket-handler-hooksws`, `svelte-adapter-uws:src/runtime/handler.js`.

### browser-connection-resume

**Subjects:** browser users.

**Retention controls:**

- same-origin browser storage
- opaque identifier
- path-scoped key

**Transfer/recipient posture:** No third-party transfer by the storage primitive; network resume sends the identifier to the configured deployment.

**Implementation evidence:** `svelte-adapter-uws:src/client-connection.js#L687`.

### adapter-in-process-replay

**Subjects:** application-defined users and entities represented in payloads.

**Retention controls:**

- size option
- maxTopics option
- clear()
- clearTopic(topic)

**Transfer/recipient posture:** None unless payloads are relayed or exported by application configuration.

**Implementation evidence:** `svelte-adapter-uws:src/plugins/replay/server.js`.

### adapter-session-and-dedup

**Subjects:** application-defined users.

**Retention controls:**

- required ttl
- maxEntries
- delete()
- clear()

**Transfer/recipient posture:** In-process unless application code exports values.

**Implementation evidence:** `svelte-adapter-uws:src/plugins/session/server.js`, `svelte-adapter-uws:src/plugins/dedup/server.js`.

### browser-offline-mutation-queue

**Subjects:** browser users; users represented in queued payloads.

**Retention controls:**

- offline.queue
- offline.persist
- maxQueue
- maxAge
- persistKey
- OfflineStore.delete/clear

**Transfer/recipient posture:** Stored locally until replay sends the payload to the configured server.

**Implementation evidence:** `svelte-realtime:src/client/offline.js`, `svelte-realtime:src/client/offline-store.js`.

### development-inspection

**Subjects:** developers; test users; users represented in captured payloads.

**Retention controls:**

- metadata-only default
- redactKeys
- unsafeCapturePayloads
- clear events

**Transfer/recipient posture:** Depends on browser, remote debugging, screen sharing, and developer tooling configuration.

**Implementation evidence:** `svelte-realtime:src/client/devtools-instrument.js`, `svelte-realtime:src/devtools.js`.

### realtime-in-process-state-and-erasure

**Subjects:** authenticated users; application-defined users and collaborators.

**Retention controls:**

- live.forget
- configureForget
- surface TTL/capacity options
- forgetUserId
- clear/purge methods

**Transfer/recipient posture:** Depends on configured extension stores, push providers, webhook recipients, and application services.

**Implementation evidence:** `svelte-realtime:src/server/forget.js`, `svelte-realtime:src/server/idempotency.js`, `svelte-realtime:src/server/dead-letter.js`.

### durable-replay

**Subjects:** users and entities represented in topics or payloads.

**Retention controls:**

- size
- ttl
- clearTopic
- clear
- forgetUserId
- purgeUser

**Transfer/recipient posture:** Redis/Postgres and their hosting, replication, backup, and support regions may be subprocessors/transfers.

**Implementation evidence:** `svelte-adapter-uws-extensions:src/redis/replay.js`, `svelte-adapter-uws-extensions:src/postgres/replay.js`.

### durable-idempotency

**Subjects:** RPC callers; users represented in cached results.

**Retention controls:**

- ttl
- acquireTtl
- cleanupInterval
- purgeUser
- clear

**Transfer/recipient posture:** Redis/Postgres provider and replica/backup regions must be assessed.

**Implementation evidence:** `svelte-realtime:src/server/idempotency.js`, `svelte-adapter-uws-extensions:src/redis/idempotency.js`, `svelte-adapter-uws-extensions:src/postgres/idempotency.js`.

### durable-dead-letters

**Subjects:** webhook subjects; users represented in payloads.

**Retention controls:**

- max
- ttlMs
- cleanupInterval
- forgetUserId
- purgeUser
- delete
- clear

**Transfer/recipient posture:** Store provider and webhook destination may be separate processors/recipients and transfers.

**Implementation evidence:** `svelte-realtime:src/server/dead-letter.js`, `svelte-adapter-uws-extensions:src/redis/dead-letter.js`, `svelte-adapter-uws-extensions:src/postgres/dead-letter.js`.

### durable-tasks-jobs-and-alarms

**Subjects:** users represented in work payloads; operators.

**Retention controls:**

- rowTtl
- cleanupInterval
- clear queue
- forgetUserId
- purgeUser
- deleteAlarm
- alarm-store clear

**Transfer/recipient posture:** Postgres/Redis providers, workers, and downstream services may be processors/recipients.

**Implementation evidence:** `svelte-adapter-uws-extensions:src/postgres/tasks.js`, `svelte-adapter-uws-extensions:src/postgres/jobs.js`, `svelte-adapter-uws-extensions:src/postgres/alarm-store.js`, `svelte-adapter-uws-extensions:src/redis/alarm-store.js`, `svelte-realtime:src/server/alarm.js`.

### cluster-ephemeral-state

**Subjects:** connected users; collaborators; operators.

**Retention controls:**

- minimal projection selectors
- presence/lease TTL
- leave/disconnect
- rate-limit window
- lock TTL
- purgeUser/clear where exposed

**Transfer/recipient posture:** Redis provider and every subscribed application instance receive the routed identifiers/events.

**Implementation evidence:** `svelte-adapter-uws:./plugins.md#presence`, `svelte-adapter-uws-extensions:src/redis/presence.js`, `svelte-adapter-uws-extensions:src/redis/groups.js`, `svelte-adapter-uws-extensions:src/redis/cursor.js`.

### logs-metrics-and-traces

**Subjects:** users correlated by identifiers; operators; developers.

**Retention controls:**

- structured data classes
- bounded payload-free metric labels
- custom sink
- optional trace provider
- backend TTL/access/redaction

**Transfer/recipient posture:** Every hosted logging, metric, tracing, SIEM, and support vendor must be evaluated as a recipient/subprocessor and for international transfer.

**Implementation evidence:** `svelte-adapter-uws:../../observability.md`, `svelte-adapter-uws:src/runtime/observability-manifest.js`, `svelte-realtime:src/server/forget.js`.

### application-and-backup-copies

**Subjects:** application-defined data subjects.

**Retention controls:**

- application data model
- provider lifecycle rules
- backup rotation
- custom live.forget onForget hook
- compaction/anonymisation

**Transfer/recipient posture:** All application storage, analytics, backup, support, and recovery providers/regions are deployment-specific.

**Implementation evidence:** `svelte-realtime:src/server/forget.js`, `svelte-realtime:README.md`.

## Minimum deployment gate

Before production or before declaring an erasure complete:

1. Map every enabled feature to the matrix and add application-specific activities.
2. Replace every no-TTL or host-defined default with a documented period or justified exception.
3. Configure identity extractors and durable `purgeUser` wiring before storing user data.
4. Cover browser storage, telemetry, downstream effects, replicas, exports, and backups.
5. Record processor/subprocessor, region, DPA, transfer mechanism, access, and deletion evidence.
6. Test partial failure: an erasure request remains incomplete until every required leg succeeds.

