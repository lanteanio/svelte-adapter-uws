// The close contract: the leave and revocation codes, the registered
// revocation reasons and the hold-or-leave rule. Its one definition lives with
// the runtime, which the build ships as loose files, and is re-exported here
// for applications and for the packages built on the adapter. It is the only
// module this subpath loads, and it imports nothing itself (the contract test
// pins both).
export { LEAVE_CLOSE_CODE, REVOCATION_CLOSE_CODE, REVOCATION_REASONS, mayHoldAfterClose } from './runtime/utils/close-contract.js';

// The transport session slot is deliberately contained behind this accessor.
// Downstream production integrations must not import the broad testing surface
// or couple themselves to adapter-owned userData symbols just to read it.
const SESSION_ID = Symbol.for('adapter-uws.ws.session-id');

// The attribution slot is contained the same way. Both slots resolve through
// `Symbol.for` here rather than an import, because this subpath deliberately
// pulls in no runtime module beyond the close contract: a production
// integration reads per-connection facts without loading the runtime.
// The global symbol registry guarantees this is the same slot the runtime's
// open callback stamped, however the runtime was bundled.
const ATTRIBUTION = Symbol.for('adapter-uws.ws.attribution');
const UPGRADE_STARTED = Symbol.for('adapter-uws.ws.upgrade-started');

/**
 * Read the adapter-generated transport session id for a live connection.
 * Returns undefined when the connection has no stamped id or its native handle
 * has already closed. This id is client-visible resume metadata, not an
 * application authentication identity.
 *
 * @param {{ getUserData(): unknown }} connection
 * @returns {string | undefined}
 */
export function connectionSessionId(connection) {
	try {
		const value = /** @type {any} */ (connection.getUserData())?.[SESSION_ID];
		return typeof value === 'string' ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Read when a live connection's upgrade request arrived, before the `upgrade`
 * hook ran, on the scale of `performance.now()`. All worker threads of a
 * process share that scale. Returns undefined for a closed handle.
 *
 * @param {{ getUserData(): unknown }} connection
 * @returns {number | undefined}
 */
export function upgradeStartedAt(connection) {
	try {
		return /** @type {any} */ (connection.getUserData())?.[UPGRADE_STARTED];
	} catch {
		return undefined;
	}
}

/**
 * Read a live connection's server-resolved attribution.
 *
 * Returns the frozen `{ tenantId?, principalId?, entitlement? }` object the
 * runtime resolved at open from the handler module's `attribution(user)`
 * export, or `null` for an unattributed connection or a handle whose native
 * side has already closed. One settled answer per connection: the runtime
 * validated and froze it before the app's open hook ran, and it is never
 * derived from the wire.
 *
 * @param {{ getUserData(): unknown }} connection
 * @returns {Readonly<{ tenantId?: string, principalId?: string, entitlement?: string }> | null}
 */
export function attribution(connection) {
	try {
		return /** @type {any} */ (connection.getUserData())?.[ATTRIBUTION] ?? null;
	} catch {
		return null;
	}
}

const MESSAGE_TEXT = Symbol.for('adapter-uws.ws.message-text');

/**
 * The text of a message whose runtime received it as a string, for a library
 * that parses the text itself. `data` would be encoded for it and decoded again.
 *
 * The runtime puts `{ owner, text }` on the context it hands to the message
 * hook, `owner` being that context, and drops `text` once `data` has been read or
 * assigned, because the bytes can be changed then. A copy of the context, or an
 * object that inherits from it, may carry other data and has no text.
 *
 * @param {object} context - what the message hook received
 * @returns {string | undefined} undefined: read `context.data`
 */
export function messageText(context) {
	const slot = /** @type {any} */ (context)[MESSAGE_TEXT];
	return slot !== undefined && slot.owner === context ? slot.text : undefined;
}
