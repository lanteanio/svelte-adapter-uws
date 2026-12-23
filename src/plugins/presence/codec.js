/**
 * Binary wire codec for the presence plugin.
 *
 * Each binary topic frame carries one operation. A roster contains a
 * varint count followed by that many pairs of length-prefixed UTF-8 strings
 * (user key and JSON value). Leaves carry the same data as joins. Field
 * changes use one compact value object keyed by user, preserving the nested
 * fields the client merges. All recipients share one stateless encoding.
 *
 *   STATE        [1][roster]
 *   DIFF         [2][joins roster][leaves roster]
 *   HEARTBEAT    [3][roster]
 *   DIFF_UPDATES [4][joins roster][leaves roster][updates object]
 *
 * The encoder returns `null` for any frame it cannot represent (a non-object
 * roster, or a value that will not JSON-serialize), which tells the framework to
 * send JSON for that one frame, so apps with exotic presence data keep working.
 * The decoder returns `null` on an unknown opcode, an unknown schema version, or
 * a truncated / malformed frame; presence is self-healing (the next
 * diff / heartbeat / state reconciles), so a dropped frame is safe.
 *
 * @module svelte-adapter-uws/plugins/presence/codec
 */

import { ByteWriter, ByteReader } from '../../runtime/wire.js';
import { writeStateValue, readValue } from '../../runtime/wire-value.js';

/** Negotiated capability for the presence binary wire. Bumped only for an incompatible schema. */
export const PRESENCE_CAPABILITY = 'presence.protocol:1';

export const PRESENCE_SCHEMA_VERSION = 1;

const OP_STATE = 1;
const OP_DIFF = 2;
const OP_HEARTBEAT = 3;
const OP_DIFF_UPDATES = 4;

/**
 * Write a `{ [key]: value }` roster as `[count:varint]({key}{valueJson})*`.
 * Pre-serializes every value. One that will not JSON-serialize, or a key with an
 * unpaired surrogate, throws, which `encodePresence`'s catch turns into a `null`
 * return (JSON fallback). A key whose value serializes to `undefined` (an
 * `undefined` / function / symbol value) is omitted, exactly as
 * `JSON.stringify` drops it from the JSON envelope - so the binary roster
 * stays a 1:1 of the value the JSON path would have sent.
 * @param {ByteWriter} w
 * @param {Record<string, any>} map
 */
function writeRoster(w, map) {
	const keys = Object.keys(map);
	/** @type {string[]} */
	const outKeys = [];
	/** @type {string[]} */
	const outJsons = [];
	for (let i = 0; i < keys.length; i++) {
		const json = JSON.stringify(map[keys[i]]);
		if (json === undefined) continue; // matches JSON.stringify dropping the key
		outKeys.push(keys[i]);
		outJsons.push(json);
	}
	w.varint(outKeys.length);
	for (let i = 0; i < outKeys.length; i++) {
		const key = outKeys[i];
		const at = w.len;
		w.str(key);
		// A short ASCII key takes one length byte and one byte per character. Only
		// a longer or non-ASCII one can hold an unpaired surrogate.
		if (w.len - at !== key.length + 1 && !key.isWellFormed()) throw new TypeError('presence: roster key requires JSON');
		w.str(outJsons[i]);
	}
}

/**
 * Read a `[count:varint]({key}{valueJson})*` roster back into a plain object.
 * @param {ByteReader} r
 * @returns {Record<string, any>}
 */
function readRoster(r) {
	const count = r.varint();
	// Minimum per-entry bytes: 1-byte key length varint + 1-byte JSON length
	// varint + at least 1 byte of valid JSON text.
	if (!Number.isSafeInteger(count) || count < 0 || count > r.remaining / 3) {
		throw new RangeError('presence: roster count exceeds remaining input');
	}
	/** @type {Record<string, any>} */
	const obj = {};
	for (let i = 0; i < count; i++) {
		const key = r.str();
		const value = JSON.parse(r.str());
		// A user key of '__proto__' is defined as an OWN DATA property, exactly
		// as the JSON envelope's JSON.parse delivers it: plain assignment would
		// invoke the inherited setter and replace the roster's prototype with
		// wire-controlled data instead of creating the key.
		if (key === '__proto__') {
			Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
		} else {
			obj[key] = value;
		}
	}
	return obj;
}

/**
 * Encode a presence wire event into a codec payload.
 *
 * @param {string} event - one of 'state' | 'diff' | 'heartbeat'
 * @param {any} data - the same value `platform.publish`/`send` would carry
 * @returns {Uint8Array | null} payload bytes, or null to fall back to JSON
 */
export function encodePresence(event, data) {
	try {
		switch (event) {
			case 'state':
			case 'heartbeat': {
				// A roster is a `{ [key]: data }` object. An array (the legacy
				// keys-only heartbeat shape) is never binary-encoded - it falls
				// back to JSON, which the client's back-compat branch reads.
				if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
				const w = new ByteWriter(64);
				w.u8(event === 'state' ? OP_STATE : OP_HEARTBEAT);
				writeRoster(w, data);
				return w.take();
			}
			case 'diff': {
				if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
				const joins = data.joins == null ? {} : data.joins;
				const leaves = data.leaves == null ? {} : data.leaves;
				// A diff whose joins/leaves are present but not plain objects is
				// malformed for the binary form - fall back to JSON (lossless)
				// rather than silently emitting an empty diff.
				if (typeof joins !== 'object' || Array.isArray(joins) || typeof leaves !== 'object' || Array.isArray(leaves)) return null;
				const updates = data.updates;
				if (updates != null && (typeof updates !== 'object' || Array.isArray(updates))) return null;
				const hasUpdates = updates != null && Object.keys(updates).length !== 0;
				const w = new ByteWriter(64);
				w.u8(hasUpdates ? OP_DIFF_UPDATES : OP_DIFF);
				writeRoster(w, joins);
				writeRoster(w, leaves);
				if (hasUpdates) {
					// Match the JSON lane for custom serializers, typed arrays and
					// omitted values before applying the compact field encoding.
					const fields = JSON.parse(JSON.stringify(updates));
					if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return null;
					writeStateValue(w, fields);
				}
				return w.take();
			}
			default:
				return null;
		}
	} catch {
		// A value that will not JSON-serialize (a BigInt, a cyclic object) falls
		// back to JSON for this frame rather than throwing into publish.
		return null;
	}
}

/**
 * Decode a presence codec payload back into the `{ event, data }` shape the JSON
 * path would have dispatched. Returns null on an unknown opcode, an unknown
 * schema version, or a truncated / malformed / over-long frame (the frame is then dropped;
 * presence reconciles on the next diff / heartbeat / state).
 *
 * @param {Uint8Array} payload - codec bytes (frame header already stripped)
 * @param {any} [state] - unused; the presence wire is stateless. Accepted for
 *   the codec-contract signature `decode(payload, state, schemaVersion)`.
 * @param {number} [schemaVersion] - the frame's 1-byte schema version.
 * @returns {{ event: string, data: any } | null}
 */
export function decodePresence(payload, state, schemaVersion = PRESENCE_SCHEMA_VERSION) {
	if (schemaVersion !== PRESENCE_SCHEMA_VERSION) {
		return null; // unknown schema: drop rather than mis-decode
	}
	try {
		const r = new ByteReader(payload);
		const op = r.u8();
		switch (op) {
			case OP_STATE:
			case OP_HEARTBEAT: {
				const data = readRoster(r);
				return r.done ? { event: op === OP_STATE ? 'state' : 'heartbeat', data } : null;
			}
			case OP_DIFF: {
				const joins = readRoster(r);
				const leaves = readRoster(r);
				return r.done ? { event: 'diff', data: { joins, leaves } } : null;
			}
			case OP_DIFF_UPDATES: {
				const joins = readRoster(r);
				const leaves = readRoster(r);
				const updates = readValue(r);
				if (updates === null || typeof updates !== 'object' || Array.isArray(updates) ||
					updates instanceof Uint8Array || r.remaining !== 0) return null;
				return { event: 'diff', data: { joins, leaves, updates } };
			}
			default:
				return null;
		}
	} catch {
		return null;
	}
}
