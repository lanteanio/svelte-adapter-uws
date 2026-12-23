// The trusted attribution contract: one server-side resolver, one frozen
// per-connection result, one accessor every limiter surface reads.
//
// The handler module may export `attribution(user)` - the same module that
// exports upgrade/open/message/close - returning
// `{ tenantId?, principalId?, entitlement? }` or null/undefined for an
// unattributed connection. `user` is `ws.getUserData()`, the server-trusted
// identity the upgrade hook established; nothing here ever reads the wire.
// The runtime resolves it exactly once per connection at open, before the
// app's open hook, so open/message hooks and the bundled plugins all read
// one settled answer for the connection's whole life.
//
// The id rule is shared with the svelte-realtime tenant resolver on purpose:
// `[a-zA-Z0-9_-]`, 1..64 chars. That charset excludes the NUL byte, so every
// downstream `id + '\0' + key` bucket key stays unambiguous, and it excludes
// `/`, so a tenant-namespaced topic prefix can never be spoofed from inside
// an id. An id outside the rule, a misshaped result, or a throwing resolver
// is FAIL-CLOSED: the caller refuses the connection rather than admitting it
// unattributed, because a silently-dropped attribution would disable every
// tenant-scoped limit downstream without a word - the exact silent
// degradation the config guards refuse everywhere else.

import { WS_ATTRIBUTION } from './ws-symbols.js';
import { monotonicNow } from '../runtime.js';
import { emitOperationalEvent, diagnosticError } from '../diagnostic.js';
import { containRejection } from './callback-result.js';

const VALID_ID = /^[a-zA-Z0-9_-]{1,64}$/;
/** @type {WeakMap<object, string>} */
const ATTRIBUTION_FAILURE_KINDS = new WeakMap();

/** Minimum monotonic window between attribution refusal diagnostics of the same failure kind. */
export const ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS = 60_000;

/**
 * Tag contract TypeErrors with a finite failure-kind enum in a private WeakMap
 * so runtime refusal diagnostics throttle per kind without unbounded key growth
 * or touching properties on thrown user objects.
 * @param {string} kind
 * @param {string} message
 */
function attributionTypeError(kind, message) {
	const err = new TypeError(message);
	ATTRIBUTION_FAILURE_KINDS.set(err, kind);
	return err;
}

/**
 * The one shared attribution id rule: `[a-zA-Z0-9_-]`, 1..64 chars. Exported
 * so every surface that accepts an attribution-shaped id from server code
 * (the egress tenant resolver among them) judges it by the SAME rule the
 * per-connection resolver enforces - two copies of the regex would drift.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidAttributionId(value) {
	return typeof value === 'string' && VALID_ID.test(value);
}

const ATTRIBUTION_FIELDS = Object.freeze(['tenantId', 'principalId', 'entitlement']);
const FIELD_SET = new Set(ATTRIBUTION_FIELDS);

/**
 * Describe the shape of a refused value without copying identity data into diagnostics.
 *
 * @param {unknown} value
 * @returns {string}
 */
function describeValue(value) {
	if (typeof value === 'string') {
		return `a string of ${value.length} UTF-16 code units`;
	}
	if (value === null) return 'null';
	const type = typeof value;
	return (type === 'object' ? 'an ' : 'a ') + type;
}

/**
 * Resolve a connection's attribution through the handler module's
 * `attribution` export.
 *
 * Returns the frozen attribution object, or `null` for an unattributed
 * connection (no resolver, a null/undefined result, or a result with every
 * field absent). THROWS on anything else - a throwing resolver propagates,
 * and a misshaped result raises a TypeError naming the field and the rule -
 * so the caller's catch is the single fail-closed refusal point.
 *
 * A thenable result throws too: the open callback is synchronous, so an
 * async resolver could only ever be resolved after the hooks that need the
 * answer already ran. Refusing it loudly beats racing it.
 *
 * @param {unknown} hook - the handler module's `attribution` export
 * @param {any} user - the connection's userData (`ws.getUserData()`)
 * @returns {Readonly<{ tenantId?: string, principalId?: string, entitlement?: string }> | null}
 */
export function resolveAttribution(hook, user) {
	if (hook === undefined || hook === null) return null;
	// A DEFINED non-function export refuses instead of reading as "no
	// resolver": `export const attribution = { tenantId: 'acme' }` - the
	// object where the resolver belongs - would otherwise leave every
	// connection silently unattributed and stand down every tenant-scoped
	// limit downstream without a word.
	if (typeof hook !== 'function') {
		throw attributionTypeError(
			'non-function',
			`the attribution export must be a function (user) => { tenantId?, principalId?, entitlement? }; got ${describeValue(hook)}`
		);
	}
	const result = hook(user);
	if (result === null || result === undefined) return null;
	if (typeof result !== 'object' || Array.isArray(result)) {
		throw attributionTypeError(
			'invalid-result',
			`attribution must return { tenantId?, principalId?, entitlement? } or null; got ${describeValue(result)}`
		);
	}
	if (typeof (/** @type {any} */ (result).then) === 'function') {
		containRejection(result, 'attribution');
		throw attributionTypeError(
			'async-result',
			'attribution must be synchronous: it is resolved inside the open callback, ' +
			'before the open hook and every limiter can read it. Resolve identity in the ' +
			'(async-capable) upgrade hook and derive the attribution from userData here.'
		);
	}
	// An unknown key is refused rather than skipped: `tenantid` silently
	// meaning "unattributed" is the degradation this contract exists to end.
	for (const key of Object.keys(result)) {
		if (!FIELD_SET.has(key)) {
			throw attributionTypeError(
				'unknown-field',
				`attribution returned an unknown field (${describeValue(key)}); the contract is { tenantId?, principalId?, entitlement? }`
			);
		}
	}
	/** @type {{ tenantId?: string, principalId?: string, entitlement?: string }} */
	const out = {};
	let present = false;
	for (const field of ATTRIBUTION_FIELDS) {
		const value = /** @type {any} */ (result)[field];
		if (value === undefined || value === null) continue;
		if (!isValidAttributionId(value)) {
			let detail = describeValue(value);
			if (typeof value === 'string' && value.length > 0 && value.length <= 64) {
				detail += ` with a disallowed character at index ${value.search(/[^a-zA-Z0-9_-]/)}`;
			}
			throw attributionTypeError(
				'invalid-' + field,
				`attribution.${field} must be a string of [a-zA-Z0-9_-], 1-64 chars; got ${detail}`
			);
		}
		out[field] = value;
		present = true;
	}
	if (!present) return null;
	return Object.freeze(out);
}

/**
 * Create a bounded per-failure-kind diagnostic reporter for attribution refusals.
 * Keys belong to a finite 8-value enum (non-function, invalid-result, async-result,
 * unknown-field, invalid-tenantId, invalid-principalId, invalid-entitlement,
 * resolver-threw) and each kind emits at most once per 60 seconds using a
 * monotonic clock, reporting any suppressed repeats on the next window.
 * @param {{ monotonicNow?: () => number, emit?: (record: any) => void }} [options]
 */
export function createAttributionFailureReporter({ monotonicNow: clock = monotonicNow, emit = emitOperationalEvent } = {}) {
	/** @type {Map<string, { lastEmittedAt: number, suppressed: number }>} */
	const byKind = new Map();
	const report = (requestId, err) => {
		try {
			const kind = (err !== null && (typeof err === 'object' || typeof err === 'function')
				? ATTRIBUTION_FAILURE_KINDS.get(err)
				: undefined) ?? 'resolver-threw';
			const at = clock();
			let entry = byKind.get(kind);
			if (entry === undefined) {
				entry = { lastEmittedAt: -Infinity, suppressed: 0 };
				byKind.set(kind, entry);
			}
			if (at >= entry.lastEmittedAt && at - entry.lastEmittedAt < ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS) {
				entry.suppressed++;
				return false;
			}
			const skipped = entry.suppressed;
			entry.lastEmittedAt = at;
			entry.suppressed = 0;
			/** @type {Record<string, unknown>} */
			const attributes = { requestId, error: diagnosticError(err) };
			if (skipped > 0) attributes.suppressed = skipped;
			emit({
				source: 'svelte-adapter-uws',
				component: 'runtime.websocket-attribution',
				event: 'runtime.websocket-attribution.failed',
				severity: 'error',
				dataClass: 'application',
				message: 'The WebSocket attribution hook failed; the connection was refused at open.',
				attributes
			});
			return true;
		} catch {
			/* reporting must not bypass the 1008 close */
			return false;
		}
	};
	report.reset = () => byKind.clear();
	return report;
}

/**
 * Resolve and stamp a connection's attribution onto its userData slot.
 * Returns what was stamped (`null` leaves the slot absent, so the common
 * unattributed connection never grows a property). Throws exactly when
 * {@link resolveAttribution} does; the surface catches, reports, and closes.
 *
 * @param {unknown} hook - the handler module's `attribution` export
 * @param {any} userData - the connection's userData object
 * @returns {Readonly<{ tenantId?: string, principalId?: string, entitlement?: string }> | null}
 */
export function installAttribution(hook, userData) {
	const resolved = resolveAttribution(hook, userData);
	if (resolved !== null) userData[WS_ATTRIBUTION] = resolved;
	return resolved;
}

/**
 * Read a live connection's server-resolved attribution.
 *
 * Returns the frozen `{ tenantId?, principalId?, entitlement? }` object the
 * runtime resolved at open, or `null` for an unattributed connection or a
 * handle whose native side already closed. This is the one supported read:
 * app server code and plugins take the settled per-connection answer here
 * instead of re-running a resolver per call.
 *
 * @param {{ getUserData(): unknown }} ws
 * @returns {Readonly<{ tenantId?: string, principalId?: string, entitlement?: string }> | null}
 */
export function attribution(ws) {
	try {
		return /** @type {any} */ (ws.getUserData())?.[WS_ATTRIBUTION] ?? null;
	} catch {
		return null;
	}
}
