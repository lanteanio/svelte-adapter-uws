# Observability contract

Read the active schema version from `OBSERVABILITY_SCHEMA_VERSION`.

This is the adapter-owned machine-readable contract exposed as
`svelte-adapter-uws/observability`. It defines the fields a conforming
structured event or log may use and the complete adapter metric inventory.
Sibling packages can consume and validate this schema; they retain ownership of
their own signal inventories. See the [metrics reference](./adapter-options.md#cluster-wide-metrics)
for runtime setup and the [reference queries](../examples/observability/queries.md).

A schema-version change is required before removing a field, changing a unit,
widening a label domain, changing a data class, or changing a no-data law.
New signals must also appear in the metric inventory and the reference queries.

## Event and log envelope

| Field | Required | Type | Data class | Domain |
| --- | --- | --- | --- | --- |
| `schemaVersion` | yes | `integer` | `operational` | - |
| `occurredAt` | yes | `rfc3339-utc` | `operational` | - |
| `level` | yes | `enum` | `operational` | `debug`, `info`, `warn`, `error`, `fatal` |
| `event` | yes | `dot-name` | `operational` | - |
| `component` | yes | `dot-name` | `operational` | - |
| `dataClass` | yes | `enum` | `operational` | `operational`, `pseudonymous`, `application`, `secret` |
| `requestId` | no | `printable-ascii-128` | `pseudonymous` | - |
| `traceparent` | no | `w3c-traceparent` | `pseudonymous` | - |
| `tracestate` | no | `w3c-tracestate` | `pseudonymous` | - |
| `attributes` | no | `object` | `application` | - |

The top-level `dataClass` is the most restrictive class carried anywhere in
the event. `event`, `component`, metric names, and metric labels are bounded
framework vocabulary: never copy a topic, user id, address, cookie, token,
payload, or arbitrary exception text into those fields. Application attributes
are omitted unless the deployer has classified and retained them deliberately.

## Correlation and trace context

| Field | Header | Adapter propagation | Data class |
| --- | --- | --- | --- |
| `requestId` | `x-request-id` | supported | `pseudonymous` |
| `traceparent` | `traceparent` | supported | `pseudonymous` |
| `tracestate` | `tracestate` | supported | `pseudonymous` |

The adapter sanitizes `x-request-id` to printable ASCII at 128 characters and
generates a fresh id when it is absent or invalid. With the optional top-level
`tracing` provider configured, the adapter validates W3C `traceparent` and
`tracestate`, starts vendor-neutral spans for native HTTP and WebSocket work,
keeps context isolated across async operations, and exposes capture/injection on
`platform.trace`. The provider may return an OpenTelemetry Span directly.

`trustTraceparent` controls automatic parent selection for HTTP requests and
WebSocket upgrades. The default `'always'` accepts valid browser traces even
without a proxy. Use `'proxy'` to accept them only when `TRUSTED_PROXIES` is
configured and the transport peer passes the forwarded-header checks.
`'never'` starts independent traces. Applications can still read the headers
and explicitly extract a context with `platform.trace.extract()`.

Each WebSocket message starts a root span. A provider receives `parent: null`
and, when available, the upgrade context in `links` as a one-element array of
W3C contexts. Map that entry to a span link in your tracer. Child operations
inside the message inherit its span. Cluster relays carry the active context
of each publish to the receiving worker, including when several publishes
share a flush. Explicit contexts travel even without a provider. Use
`platform.trace.withContext(null, fn)` to detach work.

When recording a span failure, including one in a WebSocket message or
authentication hook or in an HTTP handler, the adapter passes the configured
provider a new Error with the name and optional code bounded to 80 UTF-16 code
units each and the message bounded to 512. The projection omits the stack,
cause, and other original properties. The `error.type` attribute uses the
bounded name. Treat the exception text as `application` data when exporting it.

### Failures in spans

A span whose operation threw gets `setStatus({ code: 2 })`, OpenTelemetry's
`ERROR`, when the provider's span has that method. What SvelteKit's `redirect()`
and `error()` below 500 throw is an answer and no failure.

The `adapter.http.*` spans have the status of the answer in
`http.response.status_code`. SvelteKit answers the error of a page or endpoint
with a 500 instead of throwing it, so from 500 on the span is a failure as well,
with the code in `error.type`. A 4xx is none. A refusal that waits for the rest of
the request body is written after its span has ended and has no code there.
Without a provider the tracing boundary is a no-op and allocates no spans.

## Data classes and retention defaults

| Class | Personal data | Default retention | Meaning |
| --- | --- | --- | --- |
| `operational` | no | `operator-policy` | Bounded framework state with no user identifier or payload |
| `pseudonymous` | yes | `minimum-needed` | Request or trace correlation identifiers |
| `application` | yes | `omit-unless-classified` | Application-supplied attributes that require deployer classification |
| `secret` | yes | `prohibited` | Credentials, cookies, authorization values, tokens, and payload secrets |

## Metric no-data laws

| Policy | Meaning |
| --- | --- |
| `registry_zero` | A registered counter without labels exists at zero before its first event. One with labels has no line until then. |
| `zero_when_complete` | A complete snapshot emits the registered counter family at zero. |
| `last_sample` | A local gauge exists only after the registry has a value. |
| `incomplete_until_sampled` | A required unsampled gauge makes the snapshot incomplete. |
| `absent_when_unavailable` | An optional platform signal is absent when its source is unavailable. |
| `registry_histogram_zero` | A supported histogram registers zero buckets, count, and sum before its first observation. |
| `zero_when_registered` | A complete snapshot emits a zero histogram only when every worker registered that optional family. |
| `not_exposed` | A merge-owned signal is not exposed by a worker registry. |
| `always_present` | A successful snapshot always writes this completeness signal. |

A zero is never substituted for an unavailable optional source. Required
registered counters may produce a real zero only when every reporting worker
attests the family; a required unsampled gauge makes the snapshot incomplete.

A counter with labels begins at its first event, with 1 instead of 0, so
`increase(relay_frame_refused_total[15m]) > 0` misses that event. In rules of your
own add the labels up and fill in the zero from a series that every complete
document has:

```promql
increase((
  sum without (lane) (relay_frame_refused_total{adapter="svelte-adapter-uws"})
  or 0 * (metrics_snapshot_degraded{adapter="svelte-adapter-uws"} == 0)
)[15m:30s]) > 0
```

The labels you add up are missing from the alert. The
[shipped rules](../examples/observability/rules.yml) keep them, with a longer
expression.

## Transport metric sources

`createMetricProfile({ sources, droppedFrameCoverage })` declares the sources
an implementation supports. It selects canonical signal entries without changing
their names, HELP, labels or no-data laws. `NATIVE_METRIC_PROFILE` keeps every
native source required exactly as before. This is an implementation inventory,
not an adapter option or a way to hide a failed sampler. See the
[transport availability rules](transport-availability.md#metric-sources).

| Source | Signals |
| --- | --- |
| `http` | `http_requests_total`, `http_request_duration_seconds` |
| `upgrade` | `upgrade_admitted_total`, `upgrade_rejected_total`, `upgrade_duration_seconds` |
| `upgrade-rate-limit` | `upgrade_rate_map_evicted_total` |
| `upgrade-admission` | `upgrade_inflight`, `upgrade_max_concurrent`, `upgrade_admission_saturated`, `upgrade_admission_recoveries_total`, `ws_connection_headroom` |
| `upgrade-pacing` | `upgrade_per_tick_budget`, `upgrade_deferred_depth`, `upgrade_deferred_oldest_age_seconds`, `upgrade_deferred_rejected_total` |
| `waiting-room` | `waiting_room_queue_depth` |
| `protection-posture` | `protection_posture_transitions_total`, `protection_posture_state` |
| `websocket` | `ws_connections`, `ws_connection_duration_seconds`, `ws_messages_total`, `ws_message_duration_seconds` |
| `message-admission` | `ws_message_admission_rejected_total` |
| `subscriptions` | `ws_subscriptions` |
| `publish` | `ws_publishes_total`, `ws_publish_outcomes_total` |
| `backpressure` | `ws_backpressure_max_bytes`, `ws_backpressure_connections` |
| `drops` | `ws_dropped_frames_total`, `ws_dropped_bytes_total` |
| `egress` | `egress_refused_total`, `egress_window_evicted_total` |
| `pressure` | `pressure_saturation`, `pressure_reason`, `pressure_reason_transitions_total`, `pressure_sample_timestamp_seconds` |
| `process-memory` | `resident_memory_bytes`, `heap_used_ratio` |
| `os-pressure` | `psi_cpu_some_avg10`, `psi_memory_full_avg10`, `psi_io_full_avg10`, `cpu_throttled_ratio` |
| `descriptors` | `open_fds`, `fd_soft_limit` |
| `state-audit` | `state_divergence_total` |
| `relay` | `relay_gap_frames_total`, `relay_spill_quarantines_total`, `relay_spill_dropped_bytes_total`, `relay_spill_pending_age_seconds`, `relay_frame_refused_total`, `relay_frame_oversized_total` |
| `framework-assertions` | `framework_assertion_violations_total` |
| `resource-audit` | `framework_resource_growth_suspected_total` |
| `smooth` | `smooth_commands_evicted_total` |

## Adapter metric inventory

| Metric | Type | Unit | Scope | Merge | Data class | Local no data | Snapshot no data | Label domains | Histogram buckets | Enum values |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `http_requests_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | method=get/post/put/patch/delete/options/head/other; outcome=ok/client_error/server_error/aborted | - | - |
| `http_request_duration_seconds` | histogram | seconds | worker | sum | operational | `registry_histogram_zero` | `zero_when_registered` | method=get/post/put/patch/delete/options/head/other; outcome=ok/client_error/server_error/aborted | 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10 | - |
| `upgrade_admitted_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `upgrade_rejected_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | reason=auth_rate_limit/shutdown/siege/cursor_lane/over_capacity/connection_capacity/duplicate_header/ambiguous_framing/malformed_handshake/ip_rate_limit/bad_origin/deferred_overflow/auth_timeout/auth_rejected/hook_error | - | - |
| `upgrade_duration_seconds` | histogram | seconds | worker | sum | operational | `registry_histogram_zero` | `zero_when_registered` | outcome=admitted/rejected/aborted/error | 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10 | - |
| `upgrade_rate_map_evicted_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | door=auth/upgrade | - | - |
| `upgrade_inflight` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `upgrade_max_concurrent` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `upgrade_per_tick_budget` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `upgrade_admission_saturated` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `upgrade_admission_recoveries_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `upgrade_deferred_depth` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `upgrade_deferred_oldest_age_seconds` | gauge | seconds | worker | max | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `upgrade_deferred_rejected_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `ws_connection_headroom` | gauge | count | worker | sum | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `waiting_room_queue_depth` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `protection_posture_transitions_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | from=normal/elevated/siege; to=normal/elevated/siege | - | - |
| `protection_posture_state` | gauge | enum | worker | max | operational | `last_sample` | `incomplete_until_sampled` | - | - | normal=0; elevated=1; siege=2 |
| `ws_connections` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `ws_connection_duration_seconds` | histogram | seconds | worker | sum | operational | `registry_histogram_zero` | `zero_when_registered` | outcome=clean/abnormal | 1, 5, 15, 30, 60, 300, 900, 3600, 21600, 86400 | - |
| `ws_messages_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | kind=text/binary; outcome=ok/error | - | - |
| `ws_message_admission_rejected_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | reason=rate_limit/concurrency_limit/queue_full; scope=connection/global | - | - |
| `ws_message_duration_seconds` | histogram | seconds | worker | sum | operational | `registry_histogram_zero` | `zero_when_registered` | kind=text/binary; outcome=ok/error | 0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 1 | - |
| `ws_subscriptions` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `ws_publishes_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `ws_publish_outcomes_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | outcome=delivered/no_subscribers | - | - |
| `ws_backpressure_max_bytes` | gauge | bytes | worker | max | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `ws_backpressure_connections` | gauge | count | worker | sum | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `ws_dropped_frames_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `ws_dropped_bytes_total` | counter | bytes | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `egress_refused_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | scope=topic/tenant | - | - |
| `egress_window_evicted_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | scope=topic/tenant | - | - |
| `pressure_saturation` | gauge | ratio | worker | max | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `pressure_reason` | gauge | enum | worker | max | operational | `last_sample` | `incomplete_until_sampled` | - | - | NONE=0; SUBSCRIBERS=1; PUBLISH_RATE=2; PSI=3; CPU_QUOTA=4; CAPACITY=5; MEMORY=6 |
| `pressure_reason_transitions_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | from=NONE/SUBSCRIBERS/PUBLISH_RATE/PSI/CPU_QUOTA/CAPACITY/MEMORY; to=NONE/SUBSCRIBERS/PUBLISH_RATE/PSI/CPU_QUOTA/CAPACITY/MEMORY | - | - |
| `pressure_sample_timestamp_seconds` | gauge | seconds | worker | min | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `resident_memory_bytes` | gauge | bytes | process | max | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `heap_used_ratio` | gauge | ratio | worker | max | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `psi_cpu_some_avg10` | gauge | percent | process | max | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `psi_memory_full_avg10` | gauge | percent | process | max | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `psi_io_full_avg10` | gauge | percent | process | max | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `cpu_throttled_ratio` | gauge | ratio | process | max | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `open_fds` | gauge | count | process | max | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `fd_soft_limit` | gauge | count | process | max | operational | `absent_when_unavailable` | `absent_when_unavailable` | - | - | - |
| `state_divergence_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | role=majority/minority | - | - |
| `relay_gap_frames_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `relay_spill_quarantines_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | reason=bytes/age | - | - |
| `relay_spill_dropped_bytes_total` | counter | bytes | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `relay_spill_pending_age_seconds` | gauge | seconds | worker | max | operational | `last_sample` | `incomplete_until_sampled` | - | - | - |
| `relay_frame_refused_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | lane=publish/batched/coalesced | - | - |
| `relay_frame_oversized_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | - | - | - |
| `framework_assertion_violations_total` | counter | count | worker | sum | operational | `registry_zero` | `zero_when_complete` | category=/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/ (max 64); severity=soft/fatal | - | - |
| `framework_resource_growth_suspected_total` | counter | count | worker | sum | operational | `absent_when_unavailable` | `absent_when_unavailable` | resource=wsConnections/topicPublishStats/lastPublishWarnAt/decodeCache/envelopePrefixCache/staticCache | - | - |
| `smooth_commands_evicted_total` | counter | count | worker | sum | operational | `absent_when_unavailable` | `absent_when_unavailable` | queue=client/server | - | - |
| `metrics_snapshot_workers_expected` | gauge | count | process | max | operational | `not_exposed` | `always_present` | - | - | - |
| `metrics_snapshot_workers_reporting` | gauge | count | process | max | operational | `not_exposed` | `always_present` | - | - | - |
| `metrics_snapshot_degraded` | gauge | count | process | max | operational | `not_exposed` | `always_present` | - | - | - |

All metric labels are `operational`, bounded, and payload-free. The local
registry may apply an operator prefix when serializing; cluster snapshots and
this manifest always use the canonical unprefixed names.

## Native parser refusals

On uWebSockets.js 20.72 and newer, requests refused by the native HTTP parser
behave differently in metrics, traces, and `WS_DEBUG` logs depending on when the
parser rejects them:

- **Refused before the adapter runs** (malformed or empty `Host`,
  `Transfer-Encoding` alongside `Content-Length` including an empty
  `Transfer-Encoding`, non-HTTP/1.1 request lines, header blocks over
  [16 KiB by default](./environment.md#request-head-size) or 100 headers, empty header names, and raw target bytes outside visible ASCII):
  no adapter code runs, so nothing increments `http_requests_total`,
  `http_request_duration_seconds`, or `upgrade_rejected_total` (in particular,
  `upgrade_rejected_total{reason="ambiguous_framing"}` no longer counts
  `Transfer-Encoding` beside `Content-Length`), and no trace span or `WS_DEBUG`
  refusal line is emitted.
- **Refused after the route handler returns**:
  - A **non-empty, non-chunked `Transfer-Encoding`** is intercepted by the
    adapter's route framing guard before any serving handler runs (across SSR,
    admin, authentication, built assets, prerendered pages, probes, and the
    waiting room); the deferred refusal sees an aborted response, never flushes
    a `200`, and counts as `http_requests_total{outcome="aborted"}` on every
    lane.
  - An **empty `Transfer-Encoding`**, **empty `Content-Length`**, or
    **differing repeated `Content-Length`** is refused on header-reading lanes
    (SSR, admin, authentication) with `http_requests_total{outcome="aborted"}`
    rather than `client_error`; on serving lanes that do not walk headers (built
    assets, prerendered pages, probes, waiting-room holding page and admission
    poll), the handler finishes its `200` before the parser rejects the framing,
    so `http_requests_total` counts `outcome="ok"` even though the client
    receives the native `400` page (or, past the 16 KiB cork buffer, the flushed
    `200` followed by the native `400` page and an immediate close). WebSocket
    handshakes that reach the upgrade callback with these shapes still increment
    `upgrade_rejected_total{reason="ambiguous_framing"}`.

