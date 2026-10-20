# Native transport security policies

## Request body budgets

The adapter bodyLimits option bounds the bytes a request body may deliver, including
chunked uploads without Content-Length. A declared length over the budget is answered
413 before any byte is read; a chunked body is counted as it arrives and answered 413
the moment it passes the budget. Both close the connection, so the refused remainder
is never read. If response bytes are already on the wire, passing the budget closes
the connection instead. Every matching limit is combined with BODY_SIZE_LIMIT by
taking the minimum; multipart framing counts too. A request with neither
Content-Length nor Transfer-Encoding has no body, and has all of it: a disconnect
leaves its request.signal alone. GET and HEAD bodies are never read or budgeted;
uWebSockets reads and discards them.

Rules use decoded absolute paths including the SvelteKit base, optional uppercase
methods, optional segment-boundary prefix matching, and a nonnegative safe integer byte
limit. methods is compared with the request method in upper case, the form the adapter
hands to SvelteKit, so a request line spelling post matches POST on the SSR and admin
lanes; the auth path is routed as the request line spells it and answers post with
405. methods cannot name GET or HEAD, since no rule could apply to them. A fallback
handler, or a route exporting one handler for several methods, can receive any
method, so list every method that should share the budget. Rules match the path the
client requested, before any reroute hook. The target is always read as a path,
never an authority: dot segments resolve, escapes decode, backslashes and repeated
slashes become one slash, and a trailing slash is ignored. Malformed encodings fail
closed with a zero budget.

For example, configure bodyLimits with { path: '/api/uploads', methods: ['POST'],
bytes: 3 * 1024 * 1024 } while retaining a larger global video budget. A rule with
prefix: true also matches descendants, but /api/uploads-other is not a descendant.
A zero-byte rule rejects any nonempty body it covers; GET and HEAD bodies stay
outside every rule. The native auth route retains its own 64 KiB ceiling even if a
matching application rule grants more.

These are native production HTTP rules; Vite owns its own HTTP transport. The request
stream queues 64 KiB, then pauses native input until the application reads again.
uWebSockets pauses reading and writing together and stops the socket timeout, so
pausing ends for a request once its response starts. A single pause also lasts at
most ten seconds: the socket is then read again, a peer that closed or reset the
connection shows and aborts request.signal, and the next read pauses it again while
the queue is full. A peer that vanished without either is noticed by the receive
timeout uWebSockets arms when the socket is read again. A read by
the application resumes the socket earlier, and the next pause starts a new ten
seconds. A pause takes effect once the current read pass is over, and that pass reads
on for as long as the kernel keeps a full native read buffer of data waiting, so what
a paused request holds beyond its queue depends on socket buffer sizes and the
sender. Size route budgets for the allowed concurrent uploads and the application
parser's own memory.

An answer never leaves its connection open behind a request body that has not
arrived in full. Once a response has ended, uWebSockets offers no way back to the
connection, and gives it no idle timeout when a body that arrives later completes, so
the adapter settles the body before it writes the answer. A body the application
still holds, or handed on without reading, is read on under the same backpressure,
and the answer waits until the body has arrived: an application can return its
response first and finish reading, and the client receives that response once its
upload is complete. A reader that takes nothing during a whole ten-second pause has
stopped; its read fails and the answer closes the connection. Under a response
already under way nothing can pause, so there a read pass that leaves the reader's
64 KiB queue full fails the read, and the end of the response waits for the rest to
be discarded.

A body nothing reads is never drained into a kept connection. Its answer waits for
the read already in progress, which can complete the body, and then closes the
connection; a declared body of at most 64 KiB waits for its declared rest instead and
keeps the connection. A 204, a 304 without a length and the end of a streamed
response cannot carry the close, so they wait for the rest to arrive and be
discarded. Every such wait has a bound of its own, since uWebSockets stops timing a
response that has met backpressure: while the socket is read, the rest has to arrive
at 16 KiB/s or more over each ten-second period. A wait that falls short closes the
connection, with the answer when it can carry the close and without it otherwise, so
a client that waits for an early response before sending the rest of its body
receives that response with Connection: close, and the application's read fails. A refusal
answered before any body reader exists - an invalid target, a forbidden method, an
adapter mount reached through another spelling, an ambiguous header, a bad Host, a
canonical-host redirect or refusal, the auth and admin method refusals - closes the
connection when the request declares a body, and keeps it otherwise. A client that keeps sending
after a closing answer can see a reset before it reads that answer.

## Native TLS cipher policy

SSL_CIPHER_POLICY=aead is the default. TLS 1.2 accepts only ECDHE with AES-GCM or
ChaCha20-Poly1305, using RSA or ECDSA certificates and forward-secret key exchange.
TLS 1.3 retains native AES-GCM and ChaCha20-Poly1305 suites; TLS 1.0/1.1 are rejected.
The same policy applies to each listener, a cluster acceptor's included, and to
renewed SNI certificates. An acceptor hands each connection to a worker before its
handshake, so connections negotiate under the worker's context. A non-SNI or
unmatched-SNI client retains the boot certificate until restart because the native
default certificate context is static.

This deliberately rejects CBC and static-RSA TLS 1.2 clients accepted by older
native defaults. Update those clients, or explicitly select
SSL_CIPHER_POLICY=compatibility while migrating. Compatibility restores the native
cipher defaults and does not guarantee AEAD-only negotiation. An empty or unknown
value stops startup, even without TLS configured; a cluster primary refuses it with
ADAPTER-ERR-TLS-CIPHER-POLICY before its primary init hook runs, and again after the
hook, which is handed the environment its workers inherit. A terminating proxy owns
its external TLS policy independently.
