# WebTransport client

Use `connectWebTransport({ url })` from `svelte-adapter-uws/client/webtransport`
in a secure browser context against an HTTPS endpoint implementing the
[reliable-stream binding](../PROTOCOL.md#15-the-webtransport-reliable-stream-binding).
Call it before using `on()`, `status`, or other client stores. Those stores and
the returned connection use the same topic, RPC, binary codec, and recovery APIs
as `svelte-adapter-uws/client`.

For short-lived credentials pass `resolveUrl` instead of `url` and return a
fresh HTTPS endpoint for each connection attempt. The client declares
`lantean.reliable:1` in the CONNECT query and opens one bidirectional stream
after the session is accepted. It sends `hello` on that stream at once, because
a browser such as Safari announces a stream to the server only with its first
data; everything else waits for `welcome`. If that does not come within ten seconds,
the client closes the stream with code `1002` and connects again. Reconnects open a
fresh session on the same carriage. Close an existing WebSocket connection before calling
`connectWebTransport()`. The call throws while the WebSocket connection is active.
`send()` and `sendSerialized()` report whether the local stream accepted the
record. A successful call does not confirm delivery to the server.

Applications can read `truncated` events on `__replay:<topic>` and refresh the
topic snapshot. A stream size reset emits those events for unanswered recovery
requests and clears their resume offsets.
