# Transport availability

## Identity-header line provenance

The native uWS and Node HTTP transports reject repeated identity-header lines
before HTTP, authentication, admin or WebSocket dispatch. Their raw header lists
preserve the evidence needed to enforce that rule.

A transport exposing only normalized Fetch `Headers` declares identity-header
provenance as `normalized-values`. For Bun 1.3.14, this applies to `Origin`,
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

The raw TCP cases in `test/bun-header-provenance.test.js` pin the distinction,
including legal single-line Digest controls. Bun's public
[Headers reference](https://bun.sh/reference/globals/Headers) and
[BunRequest reference](https://bun.sh/reference/bun/BunRequest) describe the
normalized interface; `getAll` is restricted to Set-Cookie and cannot supply
identity-header provenance.
