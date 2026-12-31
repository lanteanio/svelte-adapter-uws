/**
 * Generic compact binary codec (`wire-value`, PROTOCOL.md section 6.3.1) for
 * the JSON value space (null, boolean, number, string, array, plain object)
 * plus raw byte slices (`Uint8Array`). Encodes a value to bytes and decodes it
 * back, matching `JSON.stringify` / `JSON.parse` round-trip semantics on the
 * JSON value space so a binary transport (e.g. the `0x03` ingress / egress
 * frame) can replace a JSON transport without changing what the handler
 * receives.
 *
 * The point is to remove `JSON.parse` on the hot path: a value packed by an
 * app's `wire.command.pack` (a compact array/number/object) encodes here into
 * bytes the receiver reads with zero `JSON.parse`. It is deliberately schema-
 * free - any packed value works with no per-app codec declaration. A consumer
 * that wants a tighter, schema-specific encoding still can; this is the
 * general default.
 *
 * Layout: `[tag:u8][tag-specific...]`
 *   0x00       NULL        -                           null / undefined / non-finite number
 *   0x01       FALSE       -                           false
 *   0x02       TRUE        -                           true
 *   0x03       INT         [zigzag varint]             integer in [-2^52, 2^52 - 1]
 *   0x04       FLOAT       [f64 big-endian]            finite double
 *   0x05       STRING      [varint len][utf8]          UTF-8 string
 *   0x06       ARRAY       [varint count][value...]    array (element gaps -> null)
 *   0x07       OBJECT      [varint count][str,value]   plain object (undefined values dropped)
 *   0x08       BYTES       [varint len][raw bytes]     raw byte slice (owned Uint8Array, <= 1 MiB)
 *   0x09       F32         [f32 big-endian]            lossless finite float32 (Math.fround(v) === v)
 *   0x0A..0x3F RESERVED    -                           unassigned (decoders throw RangeError)
 *   0x40..0x5F INLINE_STR  [utf8 (tag & 0x1f) bytes]   UTF-8 string of 0..31 bytes
 *   0x60..0x6F INLINE_ARR  [value * (tag & 0x0f)]      array of 0..15 elements
 *   0x70       SHAPE_DEF   [count][key...][value...]   define frame-local object shape and values
 *   0x71       SHAPE_REF   [shapeId][value...]         object matching previously defined shape
 *   0x72..0x7F RESERVED    -                           unassigned (decoders throw RangeError)
 *   0x80..0xFF INLINE_INT  -                           signed integer (tag - 0xA0), -32..95
 *
 * JSON parity rules, applied so binary == JSON round trip on JSON values:
 *   - `undefined`, functions and symbols: dropped from objects (key omitted),
 *     coerced to null inside arrays and at the top level - exactly as
 *     `JSON.stringify` treats them.
 *   - non-finite numbers (NaN, +/-Infinity): encoded as null, as JSON does.
 *     A floating value (f32 or f64) on the wire must decode to a finite number.
 *   - a `__proto__` object key decodes to an own data property (never a
 *     prototype swap), exactly as `JSON.parse` defines it.
 *   - integers in [-32, 95] use 1-byte INLINE_INT (`-0` maps to `0`, matching
 *     JSON); other integers in [-2^52, 2^52 - 1] use TAG_INT zigzag varint;
 *     other finite numbers use TAG_F32 when `Math.fround(v) === v` (lossless)
 *     and TAG_FLOAT, a 64-bit float, otherwise.
 *
 * Decoders accept both the compact inline forms and the v1 long forms
 * (`0x03`, `0x05`, `0x06`) for every value. A malformed / truncated buffer
 * throws a RangeError from the reader, which the caller turns into a dropped
 * frame.
 *
 * @module svelte-adapter-uws/src/runtime/wire-value
 */

import { ByteWriter, ByteReader } from './wire.js';

export const TAG_NULL = 0x00;
export const TAG_FALSE = 0x01;
export const TAG_TRUE = 0x02;
export const TAG_INT = 0x03;
export const TAG_FLOAT = 0x04;
export const TAG_STRING = 0x05;
export const TAG_ARRAY = 0x06;
export const TAG_OBJECT = 0x07;
export const TAG_BYTES = 0x08;
export const TAG_F32 = 0x09;

export const INLINE_STR_BASE = 0x40;
export const INLINE_STR_MAX = 31;
const INLINE_STR_END = 0x5f;

export const INLINE_ARR_BASE = 0x60;
export const INLINE_ARR_MAX = 15;
const INLINE_ARR_END = 0x6f;

export const TAG_SHAPE_DEF = 0x70;
export const TAG_SHAPE_REF = 0x71;
export const MAX_SHAPES = 256;

export const INLINE_INT_BASE = 0x80;
export const INLINE_INT_BIAS = 0xa0;
export const INLINE_INT_MIN = -32;
export const INLINE_INT_MAX = 95;

export const MAX_VALUE_DEPTH = 64;
export const MAX_VALUE_NODES = 65536;
export const MAX_VALUE_BYTES = 1_048_576;

const ENC = /* @__PURE__ */ new TextEncoder();

// Callers can decline compact encoding while letting unrelated application errors propagate.
export class CompactValueLimitError extends RangeError {}

/** The application has its own toJSON() for the value, and this encoder does not call it. */
export class CompactValueJSONError extends CompactValueLimitError {}

/**
 * Reserve every direct child before allocating a container. Nested
 * containers then share the remaining node budget with all of their siblings.
 * @param {ByteReader} r
 * @param {number} count
 * @param {number} depth
 * @param {number} minimumBytes - one tag per value, plus a key length for objects
 * @returns {number}
 */
function reserveReadCount(r, count, depth, minimumBytes) {
	if (depth >= MAX_VALUE_DEPTH) throw new RangeError('wire-value: nesting limit exceeded');
	if (!Number.isSafeInteger(count) || count > r.remaining || count * minimumBytes > r.remaining) {
		throw new RangeError('wire-value: container count exceeds remaining input');
	}
	if (count > MAX_VALUE_NODES - r.valueNodes) throw new RangeError('wire-value: node limit exceeded');
	r.valueNodes += count;
	return count;
}

/**
 * Read a varint container child count and reserve every direct child slot.
 * @param {ByteReader} r
 * @param {number} depth
 * @param {number} minimumBytes - one tag per value, plus a key length for objects
 * @returns {number}
 */
function readCount(r, depth, minimumBytes) {
	if (depth >= MAX_VALUE_DEPTH) throw new RangeError('wire-value: nesting limit exceeded');
	return reserveReadCount(r, r.varint(), depth, minimumBytes);
}

/**
 * Reserve and decode an array of `count` elements at `depth`.
 * @param {ByteReader} r
 * @param {number} count
 * @param {number} depth
 * @returns {any[]}
 */
function readArray(r, count, depth) {
	const n = reserveReadCount(r, count, depth, 1);
	const out = new Array(n);
	for (let i = 0; i < n; i++) out[i] = readNode(r, depth + 1);
	return out;
}

// Integers in [-2^52, 2^52 - 1] survive the zigzag varint inside the safe
// integer range (< 2^53): -2^52 maps to 2^53 - 1 and 2^52 - 1 maps to 2^53 - 2.
// Larger integers ride the f32 (when lossless) or f64 path (exact for safe
// integers up to 2^53, and precision-preserving beyond).
const INT_LIMIT = 0x10000000000000; // 2^52

/**
 * The enclosing state must use JSON when a serializer needs its enclosing
 * key or JSON would unbox a primitive. Leave the actual call to stringify.
 * @param {object} value
 */
export function stateNeedsJSON(value) {
	if ('toJSON' in value) return true;
	const proto = Object.getPrototypeOf(value);
	if (proto === Object.prototype || proto === null || Array.isArray(value)) return false;
	const tag = Object.prototype.toString.call(value);
	return tag === '[object Number]' || tag === '[object String]' || tag === '[object Boolean]' || tag === '[object BigInt]';
}

// JSON must not call a second toJSON on the object a serializer returned.
class Serialized {
	/** @param {any} value */
	constructor(value) { this.value = value; }
	toJSON() { return this.value; }
}

/**
 * Read a value the way JSON.stringify does before it writes it: call its
 * serializer with the enclosing key, then unbox a wrapped primitive. A byte
 * slice stays one, including a Buffer.
 * @param {any} value
 * @param {string} key
 * @param {any[]} values
 * @param {number} index
 * @param {{original?: any[]}} [row] Keep the application references for later deltas.
 */
export function readStateItem(value, key, values, index, row) {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function') || isBytes(value) || !stateNeedsJSON(value)) return value;
	const toJSON = value.toJSON;
	if (typeof toJSON === 'function') value = Reflect.apply(toJSON, value, [key]);
	if (value !== null && typeof value === 'object' && stateNeedsJSON(value)) {
		const tag = Object.prototype.toString.call(value);
		if (tag === '[object Number]') value = Number(value);
		else if (tag === '[object String]') value = String(value);
		else if (tag === '[object Boolean]' || tag === '[object BigInt]') value = value.valueOf();
	}
	// A serializer's answer is final. In particular JSON omits a returned
	// function even if that function has its own serializer.
	if (row) row.original ??= values.slice();
	values[index] = value !== null && typeof value === 'object' ? new Serialized(value)
		: typeof value === 'function' ? undefined : value;
	return value;
}

/** @param {any} v */
export function isBytes(v) {
	return ArrayBuffer.isView(v) && (v instanceof Uint8Array || Object.prototype.toString.call(v) === '[object Uint8Array]');
}

/**
 * An entity update sets `lenient`. It sends BigInt as null and a Uint8Array
 * as bytes. Without it a state has exactly the value JSON would deliver.
 * @typedef {{ lenient?: boolean, log?: any[] }} StateReads Container, shape and values per occurrence. */

/**
 * Keep the envelope property name visible to an application's toJSON.
 * Remove the one-property object after serialization, or decline when
 * JSON omits the property.
 * @param {'state' | 'data'} key
 * @param {any} value
 * @param {StateReads} [capture]
 * @param {string[]} [keys] Original enumeration order, including proxy keys.
 */
export function stringifyState(key, value, capture, keys) {
	if (capture?.log) value = replayContainers(value, capture.log, keys);
	else if (keys) value = new Proxy(value, { ownKeys: () => keys });
	const wrapped = JSON.stringify({ [key]: value }, capture?.lenient
		? (_, item) => typeof item === 'bigint' ? null : item
		: undefined);
	return wrapped === '{}' ? undefined : wrapped.slice(key.length + 4, -1);
}

/**
 * @typedef {{ shapeIntern?: boolean }} WriteValueOptions
 */

/**
 * Write one value using the compact value codec.
 * @param {import('./wire.js').ByteWriter} w
 * @param {any} v
 * @param {WriteValueOptions} [options]
 */
export function writeValue(w, v, options) {
	writeRoot(w, v, undefined, undefined, undefined, options?.shapeIntern ? new ShapeTable() : null);
}

/** @param {ByteWriter} w @param {any} v */
export function writePlainValue(w, v) {
	writeRoot(w, v);
}

/** A valid state needs its enclosing JSON key or escaping rules. */
export class StateRequiresJSON extends TypeError {}

// Only server state encoders need JSON parity checks and a record of
// getters for fallback. Command writers can omit this whole policy.
const statePolicy = {
	field: stateField,
	container: recordContainer,
	length: array => Math.max(0, Math.trunc(+array.length) || 0),
	text: (w, text) => writeAscii(w, text, INLINE_STR_BASE, INLINE_STR_MAX),
	// Write short labels and counters with their names, without another recursive call.
	name(w, key, val = undefined) {
		writeStateName(w, key);
		if (typeof val === 'string') return writeAscii(w, val, INLINE_STR_BASE, INLINE_STR_MAX);
		if (Number.isInteger(val) && val >= INLINE_INT_MIN && val <= INLINE_INT_MAX) {
			w.u8(INLINE_INT_BIAS + val);
			return true;
		}
		return false;
	},
	check(value, type, capture) {
		if (type === 'string') {
			if (!value.isWellFormed()) throw new StateRequiresJSON('wire-value: string requires JSON');
		} else if (!capture?.lenient && (type === 'bigint' || ((type === 'object' || type === 'function') && stateNeedsJSON(value)))) {
			throw new StateRequiresJSON('wire-value: state requires JSON serialization');
		}
	}
};

/**
 * @param {ByteWriter} w
 * @param {any} v
 * @param {StateReads} [capture] Save getter results if this state can retry as JSON.
 * @param {{keys: string[], values: any[]}} [fields] Captured top-level object fields.
 */
export function writeStateValue(w, v, capture, fields) {
	writeRoot(w, v, statePolicy, capture, fields);
}

/**
 * @param {ByteWriter} w
 * @param {any} v
 * @param {typeof statePolicy} [policy]
 * @param {StateReads} [capture]
 * @param {{keys: string[], values: any[]}} [fields]
 * @param {ShapeTable | null} [shapes]
 */
function writeRoot(w, v, policy, capture, fields, shapes = null) {
	if (w.valueNodes >= MAX_VALUE_NODES) throw new CompactValueLimitError('wire-value: node limit exceeded');
	w.valueNodes++;
	writeNode(w, fields ?? v, 0, policy, capture, fields, shapes);
}

/** Keep the shape and the prefix already read. A later field may require JSON.
 * @param {any} obj
 * @param {number | string[]} shape
 * @param {StateReads} [capture]
 */
function recordContainer(obj, shape, capture) {
	if (!capture) return;
	/** @type {any[]} */
	// A proxy can report a length larger than the compact value limit.
	const values = new Array(typeof shape === 'number' ? Math.min(shape, 256) : shape.length);
	(capture.log ??= []).push(obj, shape, values);
	return values;
}

/** @param {any} obj @param {string | number} key @param {StateReads | undefined} capture @param {any[] | undefined} values @param {number} index */
function stateField(obj, key, capture, values, index) {
	const item = obj[key];
	if (!values) return item;
	values[index] = item;
	return capture?.lenient ? readStateItem(item, String(key), values, index) : item;
}

/**
 * Replay the recorded prefix in depth-first order. Reading through a fresh
 * view keeps late additions (even a new toJSON) out of JSON.stringify.
 * Unread siblings still run with their original receiver. Repeated references
 * consume separate entries, in the same order as the compact writer.
 * @param {any} root
 * @param {any[]} log
 * @param {string[]} [keys]
 */
function replayContainers(root, log, keys) {
	let at = 0;
	/** @param {any} item */
	function restore(item) {
		if (item instanceof Serialized) return new Serialized(restore(item.value));
		if (at === log.length || item !== log[at]) return item;
		const shape = log[at + 1];
		const values = log[at + 2];
		at += 3;
		if (typeof shape === 'number') {
			return new Proxy([], {
				get(_, key) {
					if (key === 'length') return shape;
					if (typeof key !== 'string' || key === 'toJSON') return undefined;
					const i = Number(key);
					return Object.hasOwn(values, i) ? restore(values[i]) : item[key];
				}
			});
		}
		return objectView(item, shape, values);
	}
	/** @param {any} obj @param {string[]} keys @param {any[]} [values] */
	function objectView(obj, keys, values) {
		const view = Object.create(null);
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			Object.defineProperty(view, key, {
				enumerable: true,
				get: () => !values ? restore(obj[key]) : Object.hasOwn(values, i) ? restore(values[i]) : obj[key]
			});
		}
		// Plain objects sort integer keys. Proxies may have supplied them in
		// a different order, which must also be the order of the saved reads.
		return new Proxy(view, { ownKeys: () => keys });
	}
	// The outer object may already have been captured by the field encoder.
	return keys ? objectView(root, keys) : restore(root);
}

/**
 * Most text in a state is a short ASCII label, which needs no encoder call
 * and cannot hold an unpaired surrogate. `base` is added to the length byte.
 * @param {ByteWriter} w @param {string} text @param {number} base @param {number} limit
 */
function writeAscii(w, text, base, limit) {
	const { length } = text;
	if (length > limit) return false;
	w._ensure(length + 1);
	const buf = w._buf;
	const start = w.len;
	for (let i = 0; i < length; i++) {
		const code = text.charCodeAt(i);
		if (code > 127) return false;
		buf[start + 1 + i] = code;
	}
	buf[start] = base | length;
	w.len = start + 1 + length;
	return true;
}

/**
 * Write a field or entity name. One that UTF-8 would change needs JSON.
 * @param {ByteWriter} w @param {string} name
 */
export function writeStateName(w, name) {
	if (writeAscii(w, name, 0, 127)) return;
	if (!name.isWellFormed()) throw new StateRequiresJSON('wire-value: name requires JSON');
	w.str(name);
}

/**
 * Write a UTF-8 string value directly into `w._buf` without allocating an
 * intermediate `Uint8Array`.
 * @param {ByteWriter} w
 * @param {string} s
 */
export function writeStringValue(w, s) {
	if (writeAscii(w, s, INLINE_STR_BASE, INLINE_STR_MAX)) return;
	const len = s.length;
	// Every UTF-16 code unit encodes to at least 1 UTF-8 byte, so strings longer
	// than INLINE_STR_MAX always use TAG_STRING.
	if (len > INLINE_STR_MAX) {
		w.u8(TAG_STRING);
		w.str(s);
		return;
	}
	// Non-ASCII string with <= 31 code units: at most 93 UTF-8 bytes, so any
	// TAG_STRING length varint is guaranteed to be a single byte.
	w._ensure(2 + len * 3);
	const start = w.len;
	const { written } = ENC.encodeInto(s, w._buf.subarray(start + 1));
	if (written <= INLINE_STR_MAX) {
		w._buf[start] = INLINE_STR_BASE | written;
		w.len = start + 1 + written;
	} else {
		w._buf.copyWithin(start + 2, start + 1, start + 1 + written);
		w._buf[start] = TAG_STRING;
		w._buf[start + 1] = written;
		w.len = start + 2 + written;
	}
}

/** @param {ByteWriter} w @param {any} v @param {number} depth @param {typeof statePolicy} [policy] @param {StateReads} [capture] @param {{keys: string[], values: any[]}} [fields] @param {ShapeTable | null} [shapes] */
function writeNode(w, v, depth, policy, capture, fields, shapes) {
	// null / undefined and anything JSON drops-to-null at a value position.
	if (v === null || v === undefined) { w.u8(TAG_NULL); return; }
	const t = typeof v;
	if (t === 'boolean') { w.u8(v ? TAG_TRUE : TAG_FALSE); return; }
	if (t === 'number') {
		if (!Number.isFinite(v)) { w.u8(TAG_NULL); return; }
		if (Number.isInteger(v) && v >= -INT_LIMIT && v < INT_LIMIT) {
			if (v >= INLINE_INT_MIN && v <= INLINE_INT_MAX) {
				// Map -0 cleanly to 0 (0xA0), matching JSON and v1 zigzag semantics.
				w.u8(v === 0 ? INLINE_INT_BIAS : v + INLINE_INT_BIAS);
				return;
			}
			w.u8(TAG_INT);
			// zigzag: map signed -> unsigned so small-magnitude negatives stay short.
			w.varint(v >= 0 ? v * 2 : v * -2 - 1);
			return;
		}
		if (Math.fround(v) === v) {
			w.u8(TAG_F32);
			w.f32(v);
			return;
		}
		w.u8(TAG_FLOAT);
		w.f64(v);
		return;
	}
	if (t === 'string' && policy?.text(w, v)) return;
	policy?.check(v, t, capture);
	if (t === 'string') {
		writeStringValue(w, v);
		return;
	}
	// A plain value for which the application has its own toJSON() goes out as
	// JSON. Bytes keep their binary form. Arrays and objects ask in their own
	// branch, because one check for every kind of value is much slower.
	if (Array.isArray(v)) {
		if (!policy && typeof v.toJSON === 'function') throw new CompactValueJSONError('wire-value: value requires JSON');
		const length = policy ? policy.length(v) : v.length;
		const values = policy?.container(v, length, capture);
		reserveChildren(w, length, depth);
		if (length <= INLINE_ARR_MAX) {
			w.u8(INLINE_ARR_BASE | length);
		} else {
			w.u8(TAG_ARRAY);
			w.varint(length);
		}
		for (let i = 0; i < length; i++) writeNode(w, policy ? policy.field(v, i, capture, values, i) : v[i], depth + 1, policy, capture, undefined, shapes);
		return;
	}
	if (t === 'object') {
		if ((!policy || capture?.lenient) && isBytes(v)) {
			if (v.byteLength > MAX_VALUE_BYTES) throw new CompactValueLimitError('wire-value: byte slice limit exceeded');
			w.u8(TAG_BYTES);
			w.varint(v.byteLength);
			w.bytes(/** @type {Uint8Array} */ (v));
			return;
		}
		if (!policy && typeof v.toJSON === 'function') throw new CompactValueJSONError('wire-value: value requires JSON');
		// Read each field only once. A getter can change its answer or
		// remove later keys. Start with the maximum count and patch it
		// only if some fields were omitted, as in JSON.stringify.
		reserveChildren(w, 0, depth);
		const keys = fields ? fields.keys : Object.keys(v);
		const values = fields ? undefined : policy?.container(v, keys, capture);
		if (shapes) return shapes.write(w, v, depth, keys);
		w.u8(TAG_OBJECT);
		const countAt = w.len;
		w.varint(keys.length);
		const start = w.len;
		let kept = 0;
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			let val;
			if (fields) val = fields.values[i];
			else if (values && !capture?.lenient) val = values[i] = v[key];
			else val = policy ? policy.field(v, key, capture, values, i) : v[key];
			const vt = typeof val;
			if (val === undefined || vt === 'symbol') continue;
			if (vt === 'function') {
				if (policy) policy.check(val, vt, capture);
				else if (typeof val.toJSON === 'function') throw new CompactValueJSONError('wire-value: value requires JSON');
				continue;
			}
			kept++;
			reserveChildren(w, 1, depth);
			if (policy) {
				if (policy.name(w, key, val)) continue;
			} else w.str(key);
			writeNode(w, val, depth + 1, policy, capture, undefined, shapes);
		}
		if (kept !== keys.length) {
			const end = w.len;
			w.len = countAt;
			w.varint(kept);
			if (w.len < start) w._buf.copyWithin(w.len, start, end);
			w.len += end - start;
		}
		return;
	}
	// function / symbol / bigint at a value position: JSON would drop bigint by
	// throwing, but here (like an array element) it degrades to null rather than
	// failing the whole frame.
	if (!policy && t !== 'symbol' && typeof v.toJSON === 'function') throw new CompactValueJSONError('wire-value: value requires JSON');
	w.u8(TAG_NULL);
}

/**
 * Only writeValue with shapeIntern enabled needs an encoder table.
 * Plain command writers can omit this code and still decode every shape.
 * @extends {Map<string, number>}
 */
class ShapeTable extends Map {
	/** @param {ByteWriter} w @param {any} v @param {number} depth @param {string[]} keys */
	write(w, v, depth, keys) {
		/** @type {string[]} */
		const keptKeys = [];
		/** @type {any[]} */
		const keptVals = [];
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			const val = v[key];
			const vt = typeof val;
			if (val === undefined || vt === 'symbol') continue;
			if (vt === 'function') {
				if (typeof val.toJSON === 'function') throw new CompactValueJSONError('wire-value: value requires JSON');
				continue;
			}
			if (keptKeys.length >= MAX_VALUE_NODES - w.valueNodes) {
				throw new CompactValueLimitError('wire-value: node limit exceeded');
			}
			keptKeys.push(key);
			keptVals.push(val);
		}
		const n = keptKeys.length;
		reserveChildren(w, n, depth);
		if (n === 0) {
			w.u8(TAG_OBJECT);
			w.u8(0);
			return;
		}
		let sig = '';
		for (let i = 0; i < n; i++) {
			const k = keptKeys[i];
			sig += k.length + ':' + k + ',';
		}
		const existing = this.get(sig);
		if (existing !== undefined) {
			w.u8(TAG_SHAPE_REF);
			w.varint(existing);
		} else if (this.size < MAX_SHAPES) {
			this.set(sig, this.size);
			w.u8(TAG_SHAPE_DEF);
			w.varint(n);
			for (let i = 0; i < n; i++) w.str(keptKeys[i]);
		} else {
			w.u8(TAG_OBJECT);
			w.varint(n);
			for (let i = 0; i < n; i++) {
				w.str(keptKeys[i]);
				writeNode(w, keptVals[i], depth + 1, undefined, undefined, undefined, this);
			}
			return;
		}
		for (let i = 0; i < n; i++) writeNode(w, keptVals[i], depth + 1, undefined, undefined, undefined, this);
	}
}

/** @param {ByteWriter} w @param {number} count @param {number} depth */
function reserveChildren(w, count, depth) {
	if (depth >= MAX_VALUE_DEPTH) throw new CompactValueLimitError('wire-value: nesting limit exceeded');
	if (count > MAX_VALUE_NODES - w.valueNodes) throw new CompactValueLimitError('wire-value: node limit exceeded');
	w.valueNodes += count;
}

/**
 * Read one value written by {@link writeValue}.
 * @param {import('./wire.js').ByteReader} r
 * @returns {any}
 */
export function readValue(r) {
	return readRoot(r, readNode);
}

/** @param {ByteReader} r @param {typeof readNode} read */
function readRoot(r, read) {
	if (r.valueNodes >= MAX_VALUE_NODES) throw new RangeError('wire-value: node limit exceeded');
	r.valueNodes++;
	const prevShapes = r._shapes;
	r._shapes = null;
	try {
		return read(r, 0);
	} finally {
		r._shapes = prevShapes;
	}
}

/** @param {ByteReader} r */
export function readCellValue(r) {
	return readRoot(r, readCellRoot);
}

// For repeated wide states, spread a blank object with the expected keys.
// The sixteen slots hold short property names and null placeholders only.
/** @type {({ keys: string[], template: Record<string, null> | null, skip: number } | undefined)[]} */
const templates = [];

// Keep separate spread sites for different layouts. After several different
// source shapes at one site, V8 switches to a much slower generic copy.
/** @param {Record<string, null>} template @param {number} at */
function cloneTemplate(template, at) {
	switch (at & 3) {
		case 0: return { ...template };
		case 1: return { ...template };
		case 2: return { ...template };
		default: return { ...template };
	}
}

// Cached names are ASCII with a single-byte length. Only advance once the
// entire name matches. The ordinary reader handles other names and truncation.
/** @param {ByteReader} r @param {string} name */
function expectedName(r, name) {
	const buf = r._buf;
	const start = r.pos;
	if (buf[start] !== name.length) return r.str();
	for (let i = 0; i < name.length; i++) {
		if (name.charCodeAt(i) !== buf[start + i + 1]) return r.str();
	}
	r.pos = start + name.length + 1;
	return name;
}

/** @param {ByteReader} r */
function readCellRoot(r) {
	const n = r._buf[r.pos + 1];
	if (r._buf[r.pos] !== TAG_OBJECT || !(n >= 16 && n <= 96)) return readNode(r, 0);
	// Use the width and start of the first name as a hint only. Avoid
	// repeatedly building and discarding templates for changing records.
	const at = (n ^ (n >>> 4) ^ r._buf[r.pos + 2] ^ r._buf[r.pos + 3]) & 15;
	const prior = templates[at];
	if (prior?.skip) {
		if (--prior.skip === 0) templates[at] = undefined;
		return readNode(r, 0);
	}
	r.pos += 2;
	reserveReadCount(r, n, 0, 2);
	let hint = prior?.keys.length === n ? prior : undefined;
	/** @type {Record<string, any>} */
	const out = hint?.template ? cloneTemplate(hint.template, at) : {};
	for (let i = 0; i < n; i++) {
		const key = hint ? expectedName(r, hint.keys[i]) : r.str();
		if (hint && key !== hint.keys[i]) {
			hint.skip = 32;
			// Template keys are unique. Preserve the decoded prefix and
			// resume normal insertion order from the first mismatch.
			if (hint.template) for (let j = i; j < n; j++) delete out[hint.keys[j]];
			hint = undefined;
		}
		let value;
		if (r._buf[r.pos] === TAG_INT) {
			r.pos++;
			value = readInteger(r);
		} else {
			value = readNode(r, 1);
		}
		if (key === '__proto__') Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
		else out[key] = value;
	}
	if (hint) {
		hint.template ??= Object.fromEntries(hint.keys.map(k => [k, null]));
	} else if (prior) {
		prior.skip = 32;
	} else {
		const keys = Object.keys(out);
		const usable = keys.length === n && keys.every(k => k.length <= 16 && !/[^\x00-\x7f]/.test(k));
		templates[at] = { keys: usable ? keys : [], template: null, skip: usable ? 0 : 32 };
	}
	return out;
}

/**
 * Read a value for which the parent or top-level caller reserved one slot.
 * @param {ByteReader} r
 * @param {number} depth
 * @returns {any}
 */
function readNode(r, depth) {
	// Keep the common numeric path small enough to inline in array loops.
	const tag = r.u8();
	if (tag >= INLINE_INT_BASE) return tag - INLINE_INT_BIAS;
	if (tag === TAG_FLOAT || tag === TAG_F32) {
		const value = tag === TAG_F32 ? r.f32() : r.f64();
		if (!Number.isFinite(value)) throw new RangeError('wire-value: non-finite float');
		return value;
	}
	return readOtherNode(r, depth, tag);
}

/**
 * Decode `TAG_SHAPE_DEF`: register a frame-local key tuple and decode its values.
 * @param {ByteReader} r
 * @param {number} depth
 * @returns {Record<string, any>}
 */
function readShapeDef(r, depth) {
	let shapes = r._shapes;
	if (shapes !== null && shapes.length >= MAX_SHAPES) {
		throw new RangeError('wire-value: shape table limit exceeded');
	}
	const n = readCount(r, depth, 2);
	/** @type {string[]} */
	const keys = new Array(n);
	for (let i = 0; i < n; i++) keys[i] = r.str();
	if (shapes === null) {
		shapes = [];
		r._shapes = shapes;
	}
	shapes.push(keys);
	return readShapeValues(r, keys, depth);
}

/**
 * Decode `TAG_SHAPE_REF`: look up a previously defined shape and decode its values.
 * @param {ByteReader} r
 * @param {number} depth
 * @returns {Record<string, any>}
 */
function readShapeRef(r, depth) {
	if (depth >= MAX_VALUE_DEPTH) throw new RangeError('wire-value: nesting limit exceeded');
	const shapeId = r.varint();
	const shapes = r._shapes;
	if (shapes === null || shapeId >= shapes.length) {
		throw new RangeError('wire-value: unknown shape id ' + shapeId);
	}
	const keys = shapes[shapeId];
	reserveReadCount(r, keys.length, depth, 1);
	return readShapeValues(r, keys, depth);
}

/**
 * @param {ByteReader} r
 * @param {string[]} keys
 * @param {number} depth
 * @returns {Record<string, any>}
 */
function readShapeValues(r, keys, depth) {
	/** @type {Record<string, any>} */
	const out = {};
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		const val = readNode(r, depth + 1);
		r.shapeNames += key.length;
		if (key === '__proto__') {
			Object.defineProperty(out, key, { value: val, enumerable: true, writable: true, configurable: true });
		} else {
			out[key] = val;
		}
	}
	return out;
}

/** @param {ByteReader} r */
function readInteger(r) {
	const u = r.varint();
	if (!Number.isSafeInteger(u)) throw new RangeError('wire-value: integer varint overflow');
	// Only the low 32 bits survive a bitwise operation.
	if (u <= 0xffffffff) return (u >>> 1) ^ -(u & 1);
	return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
}

/** @param {ByteReader} r @param {number} depth @param {number} tag */
function readOtherNode(r, depth, tag) {
	if (tag >= INLINE_STR_BASE) {
		if (tag <= INLINE_STR_END) return r.utf8(tag & 0x1f);
		if (tag <= INLINE_ARR_END) return readArray(r, tag & 0x0f, depth);
		if (tag === TAG_SHAPE_DEF) return readShapeDef(r, depth);
		if (tag === TAG_SHAPE_REF) return readShapeRef(r, depth);
		throw new RangeError('wire-value: unknown tag ' + tag);
	}
	switch (tag) {
		case TAG_NULL: return null;
		case TAG_FALSE: return false;
		case TAG_TRUE: return true;
		case TAG_INT: return readInteger(r);
		case TAG_STRING: return r.str();
		case TAG_ARRAY:
			if (depth >= MAX_VALUE_DEPTH) throw new RangeError('wire-value: nesting limit exceeded');
			return readArray(r, r.varint(), depth);
		case TAG_OBJECT: {
			const n = readCount(r, depth, 2);
			/** @type {Record<string, any>} */
			const out = {};
			for (let i = 0; i < n; i++) {
				const key = r.str();
				const val = readNode(r, depth + 1);
				// '__proto__' is defined as an OWN DATA property, exactly as
				// JSON.parse defines it: plain assignment would invoke the
				// inherited setter and replace the object's prototype with
				// wire-controlled data instead of creating the key.
				if (key === '__proto__') {
					Object.defineProperty(out, key, { value: val, enumerable: true, writable: true, configurable: true });
				} else {
					out[key] = val;
				}
			}
			return out;
		}
		case TAG_BYTES: {
			const len = r.varint();
			if (!Number.isSafeInteger(len) || len > MAX_VALUE_BYTES) throw new RangeError('wire-value: byte slice limit exceeded');
			return r.bytes(len);
		}
		default:
			throw new RangeError('wire-value: unknown tag ' + tag);
	}
}

/**
 * Encode a single value to an exact-length byte buffer.
 * @param {any} v
 * @param {WriteValueOptions} [options]
 * @returns {Uint8Array}
 */
export function encodeValue(v, options) {
	const w = new ByteWriter(32);
	writeValue(w, v, options);
	return w.take();
}

/**
 * Decode a byte buffer produced by {@link encodeValue}. Returns the value, or
 * throws a RangeError on a truncated / malformed buffer.
 * @param {Uint8Array} bytes
 * @returns {any}
 */
export function decodeValue(bytes) {
	return readValue(new ByteReader(bytes));
}

/**
 * Decode a single value that must consume the entire byte buffer.
 * Throws RangeError when unread trailing bytes remain.
 * @param {Uint8Array} bytes
 * @param {number} [maxShapeNames] - letters that shapes may repeat as names. A few
 *   bytes stand for a whole name there, which counts when the value is written again.
 * @returns {any}
 */
export function decodeValueExact(bytes, maxShapeNames = Infinity) {
	const r = new ByteReader(bytes);
	const v = readValue(r);
	if (!r.done) throw new RangeError('wire-value: trailing bytes');
	if (r.shapeNames > maxShapeNames) throw new CompactValueLimitError('wire-value: shape name limit exceeded');
	return v;
}
