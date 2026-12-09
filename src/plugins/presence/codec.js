/**
 * Binary wire codec for the presence plugin.
 *
 * Produces / consumes the `codec payload` that rides inside the framework's
 * `0x03` topic frame (see src/runtime/wire.js for the frame envelope). The payload is
 * `[op:u8][op-args...]`, one op per presence wire event:
 *
 *   STATE        [op][count:varint]({key}{dataJson})*
 *   DIFF         [op][joinCount:varint]({key}{dataJson})*[leaveCount:varint]({key}{dataJson})*
 *   HEARTBEAT    [op][count:varint]({key}{dataJson})*
 *   DIFF_UPDATES [op][joinCount:varint]({key}{dataJson})*[leaveCount:varint]({key}{dataJson})*[updateCount:varint]({key}{fieldsJson})*  (schemaVersion 2)
 *
 * where `{key}` is a length-prefixed UTF-8 user key and `{dataJson}` is a
 * length-prefixed UTF-8 string of `JSON.stringify(data)`. STATE and HEARTBEAT
 * are the same `{ [key]: data }` roster map; they use distinct opcodes so the
 * decoder maps each straight to its event name with no secondary flag.
 *
 * Design notes (why the encoding is shaped this way, recorded so the choices
 * are legible):
 *
 *   - A presence value is the `select()`-ed user data: arbitrary JSON, not a
 *     fixed shape (unlike a cursor's `{x, y}`). A length-prefixed JSON string is
 *     the only on-wire form that round-trips it losslessly, so the win over the
 *     JSON envelope is the `0x03` framing plus the short per-connection topic id
 *     (vs the repeated channel-name string in every JSON frame), not the value
 *     bytes themselves.
 *   - The codec has NO per-connection short-id key dictionary: presence
 *     publishes are infrequent (a diff on join/leave/update, one heartbeat per
 *     interval) and every state / heartbeat fans the WHOLE roster to every
 *     subscriber, so avoiding per-connection key tables keeps memory O(1). A
 *     per-connection dictionary would collapse keys that are already short
 *     (`"42"`, `"<instanceId>:42"`, a user id) - a CPU-for-bytes loss at
 *     presence's fan-out, the opposite of the cursor channel's economics.
 *     `presence.protocol:2` (schemaVersion 2) is an additive schema extension
 *     that adds `OP_DIFF_UPDATES` for field-level updates using a single shared
 *     frozen state singleton (zero per-connection allocation), while v1 clients
 *     keep the shared stateless encode and fall back to JSON for update diffs.
 *   - A diff's `leaves` carry their data too, not keys-only: the decoded
 *     `{ joins, leaves }` is then byte-for-byte the value the JSON path produced,
 *     so the binary and JSON transports stay a true 1:1 with no field that
 *     silently differs by transport. A leave roster is tiny (usually one key), so
 *     this costs almost nothing on the frame that least matters.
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

/** Negotiated capability for the presence binary wire. Bumped only for an incompatible schema. */
export const PRESENCE_CAPABILITY = 'presence.protocol:1';

/** Additive capability enabling binary field-update diffs (`OP_DIFF_UPDATES`, schemaVersion 2). */
export const PRESENCE_CAPABILITY_V2 = 'presence.protocol:2';

/** 1-byte in-frame schema version for the presence wire (v1). */
export const PRESENCE_SCHEMA_VERSION = 1;

/** 1-byte in-frame schema version for the presence wire with binary field updates (v2). */
export const PRESENCE_SCHEMA_VERSION_V2 = 2;

const OP_STATE = 1;
const OP_DIFF = 2;
const OP_HEARTBEAT = 3;
const OP_DIFF_UPDATES = 4;

/**
 * Write a `{ [key]: value }` roster as `[count:varint]({key}{valueJson})*`.
 * Pre-serializes every value before writing any bytes so a value that will not
 * JSON-serialize throws here - which `encodePresence`'s catch turns into a
 * `null` return (JSON fallback) with no half-written frame. A key whose value
 * serializes to `undefined` (an `undefined` / function / symbol value) is
 * omitted, exactly as `JSON.stringify` drops it from the JSON envelope - so the
 * binary roster stays a 1:1 of the value the JSON path would have sent.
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
		w.str(outKeys[i]);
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
 * @param {{ schemaVersion?: number } | null} [state] - per-connection schema state (`schemaVersion: 2` enables `OP_DIFF_UPDATES`)
 * @returns {Uint8Array | null} payload bytes, or null to fall back to JSON
 */
export function encodePresence(event, data, state) {
	try {
		const sv = state && typeof state.schemaVersion === 'number' ? state.schemaVersion : PRESENCE_SCHEMA_VERSION;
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
				// A field-level `updates` map rides `OP_DIFF_UPDATES` under
				// schemaVersion 2; schemaVersion 1 clients fall back to JSON so
				// `updates` is never silently dropped. Empty/absent `updates`
				// keeps `OP_DIFF` identically for both v1 and v2.
				let updates = null;
				if (data.updates != null) {
					if (typeof data.updates !== 'object' || Array.isArray(data.updates)) return null;
					if (Object.keys(data.updates).length > 0) {
						if (sv < PRESENCE_SCHEMA_VERSION_V2) return null;
						updates = data.updates;
					}
				}
				const w = new ByteWriter(64);
				if (updates !== null) {
					w.u8(OP_DIFF_UPDATES);
					writeRoster(w, joins);
					writeRoster(w, leaves);
					writeRoster(w, updates);
				} else {
					w.u8(OP_DIFF);
					writeRoster(w, joins);
					writeRoster(w, leaves);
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
 * schema version, or a truncated / malformed frame (the frame is then dropped;
 * presence reconciles on the next diff / heartbeat / state).
 *
 * @param {Uint8Array} payload - codec bytes (frame header already stripped)
 * @param {any} [state] - unused; the presence wire is stateless. Accepted for
 *   the codec-contract signature `decode(payload, state, schemaVersion)`.
 * @param {number} [schemaVersion] - the frame's 1-byte schema version.
 * @returns {{ event: string, data: any } | null}
 */
export function decodePresence(payload, state, schemaVersion = PRESENCE_SCHEMA_VERSION) {
	if (schemaVersion !== PRESENCE_SCHEMA_VERSION && schemaVersion !== PRESENCE_SCHEMA_VERSION_V2) {
		return null; // unknown schema: drop rather than mis-decode
	}
	try {
		const r = new ByteReader(payload);
		const op = r.u8();
		switch (op) {
			case OP_STATE:
				return { event: 'state', data: readRoster(r) };
			case OP_HEARTBEAT:
				return { event: 'heartbeat', data: readRoster(r) };
			case OP_DIFF: {
				const joins = readRoster(r);
				const leaves = readRoster(r);
				return { event: 'diff', data: { joins, leaves } };
			}
			case OP_DIFF_UPDATES: {
				if (schemaVersion !== PRESENCE_SCHEMA_VERSION_V2) return null;
				const joins = readRoster(r);
				const leaves = readRoster(r);
				const updates = readRoster(r);
				return { event: 'diff', data: { joins, leaves, updates } };
			}
			default:
				return null;
		}
	} catch {
		return null;
	}
}
