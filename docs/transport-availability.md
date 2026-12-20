# Transport availability

## Identity-header line provenance

The native uWS and Node HTTP transports reject repeated identity-header lines
before HTTP, authentication, admin or WebSocket dispatch. Their raw header lists
preserve the evidence needed to enforce that rule.

A transport exposing only normalized Fetch `Headers` declares identity-header
provenance as `normalized-values`. For Bun, this applies to `Origin`,
`Content-Type`, `Authorization` and `Proxy-Authorization`. Repeated lines become
a comma-joined value, and `Headers.count` counts the merged fields. A single
Digest credential with quoted parameters can have exactly the same public
representation as two authorization lines. This is a transport limitation,
not evidence that the request contained one line.

For that transport, validation operates on the normalized value. Existing
origin gates still apply. Authentication hooks and request consumers own
credential and media-type parsing; the adapter does not add a universal grammar
validator. Do not reject every comma or manufacture a line count by splitting
it: a single credential or quoted media-type parameter may contain commas.
Use this same provenance rule at every HTTP, authentication, admin and upgrade
entry point. Each route still enforces its own authorization and parsing rules;
a valid header value alone never grants access.

This exception covers only those four identity fields when raw line evidence
is unavailable. It does not relax HTTP framing, duplicate Host checks, trusted
proxy selection, origin policy, or credential validation. A deployment that
requires rejection of every repeated identity line needs an ingress that can
inspect and reject raw repetitions, or a runtime API that preserves them.
Transports with raw header evidence continue to reject repetitions.

The `svelte-adapter-bunserve` suite checks this distinction on its built server
in `test/live/identity-headers-check.mjs`, including single-line Digest controls
and repeated lines on HTTP, authentication, admin and upgrade routes. Bun's public
[Headers reference](https://bun.sh/reference/globals/Headers) and
[BunRequest reference](https://bun.sh/reference/bun/BunRequest) describe the
normalized interface; `getAll` is restricted to Set-Cookie and cannot supply
identity-header provenance.

## Metric sources

A runtime declares its measurement sources before collecting data. Use
`createMetricProfile({ sources, droppedFrameCoverage })` from
`svelte-adapter-uws/observability`; the generated
[source inventory](observability.md#transport-metric-sources) groups every
measurement family. The profile exposes the applicable canonical `signals`
and `requiredWorkerSignals`. Names, HELP, units, labels and no-data laws stay
unchanged. The native adapter uses `NATIVE_METRIC_PROFILE`, which requires its
full inventory; application configuration cannot weaken that default.

An unavailable source is omitted from local output and snapshots, including
zero-valued series. It does not count against snapshot completeness. A source
that the implementation supports remains declared when its sampler fails or
has not run: missing required registration or a missing required gauge sample
then makes its worker incomplete. Do not rebuild the declaration from whatever
samples happened to arrive. Optional source availability still follows each
signal's existing no-data law.

A complete snapshot has every expected worker reporting, all required factories
for the declared profile registered, every required gauge sampled, and no
collection degradation. Registered counters can report zero before their first
event; unsupported counters cannot. An expected worker that failed to answer
still counts as missing. Use one fixed profile for a snapshot's reporting group;
heterogeneous runtimes need separate snapshots, not the intersection of their
measurements.

A single-process transport without relay, state audit, waiting room, posture,
upgrade admission or pacing, or message admission omits those source groups.
It declares any other groups only when their measurements are implemented.
For example, an HTTP/WebSocket-only measurement layer can select `http` and
`websocket`; absent relay and admission samples then convey unavailability,
not healthy zero activity. This explicitly permits the corresponding family
omissions in Bun runtimes while keeping their supported measurements required.

The `drops` source additionally requires `droppedFrameCoverage` to be
`all-deliveries` or `direct-sends`. Bun's `server.publish` does not expose
per-recipient drop counts, so a runtime measuring only direct `send` outcomes
uses `direct-sends`. It must not estimate publish recipient drops or claim that
these counters cover all fan-out. With no drop measurement the coverage is
`unavailable` and both drop families are absent. Snapshots with an explicit
profile carry bounded `metric_sources` and `ws_dropped_coverage` comments;
operators must retain this target-level coverage when comparing drop rates.

These declarations describe runtime support. They are independent of whether
an optional feature is currently active: an implemented event counter can
truthfully stay zero while that feature has no events. A constant zero supplied
in place of an absent measurement source does not qualify as support.
