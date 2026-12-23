// These declarations import nothing: the browser client's types read the
// close contract from this file, and must not pull the server's type graph
// (SvelteKit, uWebSockets.js) in with it.

/**
 * A connection's server-resolved attribution: who traffic on this connection
 * is accounted to. Resolved exactly once per connection at open from the
 * handler module's `attribution(user)` export, validated, frozen, and read
 * back via `attribution(ws)`.
 *
 * Every present field is a string of `[a-zA-Z0-9_-]` with 1-64 characters -
 * the same rule svelte-realtime applies to tenant ids, which also excludes
 * the NUL byte every downstream key delimiter relies on.
 */
export interface Attribution {
	/** The tenant (organization, workspace) this connection belongs to. */
	readonly tenantId?: string;
	/** The principal (user, service identity) inside that tenant. */
	readonly principalId?: string;
	/** An application-defined entitlement label (a billing or quota class). */
	readonly entitlement?: string;
}

/** Minimal structural connection shape accepted by {@link connectionSessionId}. */
export interface ConnectionSessionSource {
	getUserData(): unknown;
}

/**
 * Read a live connection's server-resolved attribution.
 *
 * Returns the frozen `{ tenantId?, principalId?, entitlement? }` object the
 * runtime resolved at open from the handler module's `attribution(user)`
 * export, or `null` for an unattributed connection or a handle whose native
 * side already closed. This is the supported read for app server code and
 * plugins: one settled answer per connection, never re-resolved per call and
 * never derived from the wire.
 */
export declare function attribution(
	connection: ConnectionSessionSource
): Attribution | null;

/**
 * Read the adapter-generated transport session id for a live connection.
 * Returns `undefined` when the connection has no stamped id or its native
 * handle has already closed. This client-visible resume id is not an
 * application authentication identity.
 */
export declare function connectionSessionId(
	connection: ConnectionSessionSource
): string | undefined;

/**
 * Read when a live connection's upgrade request arrived, before the `upgrade`
 * hook ran, in milliseconds on the scale of `performance.now()`. All worker
 * threads of a process share that scale; other processes have their own.
 * Returns `undefined` when the native handle has already closed.
 *
 * If you end a session and the upgrade started later, the `upgrade` hook that
 * admitted this connection could already see the session was gone.
 */
export declare function upgradeStartedAt(
	connection: ConnectionSessionSource
): number | undefined;

/**
 * The close code a client sends when its user leaves for good
 * (`close({ leave: true })` in the bundled client). Every surface reports it
 * to the `close` hook as `ctx.leave === true`. It is the client's statement,
 * not an authenticated fact: never grant anything on it.
 */
export declare const LEAVE_CLOSE_CODE: 4410;

/**
 * The close code of a refusal for good. Closed with exactly one registered
 * reason token (`ws.end(REVOCATION_CLOSE_CODE, 'session_revoked')`) it is a
 * revocation, which the bundled client reports on its `revoked` store.
 */
export declare const REVOCATION_CLOSE_CODE: 4403;

/**
 * The registered revocation reason tokens (PROTOCOL.md appendix C.7), frozen.
 * Close a revoked connection with one of them and nothing else; serve any
 * detail for the user over HTTP. The registry is additive: a client surfaces a
 * token it does not know as it arrived.
 */
export declare const REVOCATION_REASONS: readonly ['session_revoked', 'user_banned', 'tenant_suspended', 'replaced', 'policy'];

/** A registered revocation reason token. */
export type RevocationReason = (typeof REVOCATION_REASONS)[number];

/**
 * Whether per-user state that is held across a reconnect (a presence entry,
 * a room seat, an owner role) may be held after this close instead of ending
 * with it. Pass the `close` hook's context, or any object carrying the close
 * `code` the server observed and whether the client said it left (`leave`).
 *
 * True only when `leave` is not `true` and the code is one a reload, a
 * navigation, a network drop, a server fault or a server restart produces:
 * 1000, 1001, 1005, 1006, 1011, 1012 or 1014. A 1013 also qualifies when
 * the native close hook supplies `recovery: true`. Every other close ends the
 * state at once: the leave code, a refusal or revocation (1008, 4401, 4403),
 * other 1013s, 4429, any other application code, and a context without a code. The
 * bundled presence plugin's `grace` window follows exactly this rule.
 *
 * ```js
 * import { mayHoldAfterClose } from 'svelte-adapter-uws/connection';
 *
 * export function close(ws, ctx) {
 *   if (mayHoldAfterClose(ctx)) holdSeat(ws);
 *   else releaseSeat(ws);
 * }
 * ```
 */
export declare function mayHoldAfterClose(
	close: { readonly code?: number; readonly leave?: boolean; readonly recovery?: boolean } | null | undefined
): boolean;

/**
 * The text of a message whose runtime received it as a string, for a library
 * that parses message text itself. Takes the context the `message` hook received.
 * Undefined for binary messages, on runtimes that receive bytes, as this one does,
 * once `context.data` has been read, and for a context a wrapper has copied:
 * decode `context.data` then.
 */
export declare function messageText(context: { readonly data: ArrayBuffer }): string | undefined;
