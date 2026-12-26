// Inbound binary topic frames for the browser client: the frame header and the
// value codec of runtime/wire.js and runtime/wire-value.js, read only.
//
// Those modules serve the server, the encoders and the plugin codecs, so a page
// that only reads topics would load all of it. The client drops a frame it
// cannot read without naming a reason, which leaves one rule here: whatever
// they refuse, this refuses, and every other frame gives the same value.
// test/client-wire.test.js runs both readers on the same bytes.

const text = /* @__PURE__ */ new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** @returns {never} */
function refuse() {
	throw new RangeError();
}

/** The place in one frame. The value itself counts as its first node. */
class Cursor {
	/** @param {Uint8Array} bytes */
	constructor(bytes) {
		this.bytes = bytes;
		this.at = 0;
		this.nodes = 1;
		/** @type {DataView | null} */
		this.floats = null;
		/** @type {string[][] | null} */
		this.shapes = null;
	}
}

/** @param {Cursor} c */
function byte(c) {
	const { bytes, at } = c;
	if (at >= bytes.length) refuse();
	c.at = at + 1;
	return bytes[at];
}

/** Canonical unsigned LEB128 within the safe integers. @param {Cursor} c */
function varint(c) {
	const part = byte(c);
	return part < 128 ? part : longVarint(c, part);
}

/** @param {Cursor} c @param {number} part */
function longVarint(c, part) {
	let value = part & 127;
	for (let scale = 128; part > 127; scale *= 128) {
		part = byte(c);
		value += (part & 127) * scale;
		if (part === 0 || !(value <= Number.MAX_SAFE_INTEGER)) refuse();
	}
	return value;
}

/** @param {Cursor} c @param {number} length */
function string(c, length) {
	const { bytes, at: start } = c;
	const end = start + length;
	if (end > bytes.length) refuse();
	c.at = end;
	// Building a short ASCII string byte by byte is faster than a decoder call.
	if (length <= 16) {
		let out = '';
		let i = start;
		for (; i + 4 <= end; i += 4) {
			const a = bytes[i], b = bytes[i + 1], d = bytes[i + 2], e = bytes[i + 3];
			if ((a | b | d | e) > 127) break;
			out += String.fromCharCode(a, b, d, e);
		}
		while (i < end && bytes[i] < 128) out += String.fromCharCode(bytes[i++]);
		if (i === end) return out;
	}
	return text.decode(bytes.subarray(start, end));
}

/**
 * Reserve `count` children of at least `size` bytes each before anything is
 * allocated for them.
 * @param {Cursor} c @param {number} count @param {number} size @param {number} depth
 */
function reserve(c, count, size, depth) {
	if (depth > 63 || count * size > c.bytes.length - c.at || (c.nodes += count) > 65536) refuse();
	return count;
}

/** @param {Cursor} c @param {number} depth @returns {any} */
function value(c, depth) {
	const tag = byte(c);
	if (tag > 127) return tag - 160;
	if (tag === 3) {
		const zigzag = varint(c);
		// Only the low 32 bits survive a bitwise operation.
		if (zigzag <= 0xffffffff) return (zigzag >>> 1) ^ -(zigzag & 1);
		return zigzag % 2 ? -(zigzag + 1) / 2 : zigzag / 2;
	}
	if (tag === 4 || tag === 9) {
		const { bytes, at } = c;
		const floats = c.floats ??= new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
		const number = tag === 4 ? floats.getFloat64(at) : floats.getFloat32(at);
		c.at = at + (tag === 4 ? 8 : 4);
		if (!Number.isFinite(number)) refuse();
		return number;
	}
	if (tag > 63 && tag < 96) return string(c, tag & 31);
	if (tag === 6 || (tag > 95 && tag < 112)) {
		const list = new Array(reserve(c, tag === 6 ? varint(c) : tag & 15, 1, depth));
		for (let i = 0; i < list.length; i++) {
			// Lists of small integers are common: read them without a call.
			const next = c.bytes[c.at];
			if (next > 127) {
				c.at++;
				list[i] = next - 160;
			} else list[i] = value(c, depth + 1);
		}
		return list;
	}
	if (tag === 7 || tag === 112 || tag === 113) return record(c, tag, depth);
	if (tag < 3) return tag === 0 ? null : tag === 2;
	if (tag === 5) return string(c, varint(c));
	if (tag !== 8) refuse();
	const length = varint(c);
	if (length > 1048576 || length > c.bytes.length - c.at) refuse();
	return c.bytes.slice(c.at, c.at += length);
}

/**
 * An object, one that also names a key list for later ones in the frame (112),
 * or one that uses such a list (113).
 * @param {Cursor} c @param {number} tag @param {number} depth
 */
function record(c, tag, depth) {
	/** @type {string[] | undefined} */
	let keys;
	let count;
	if (tag === 113) {
		keys = c.shapes?.[varint(c)];
		if (!keys) refuse();
		count = reserve(c, keys.length, 1, depth);
	} else {
		count = reserve(c, varint(c), 2, depth);
		if (tag === 112) {
			keys = [];
			if ((c.shapes ??= []).push(keys) > 256) refuse();
			for (let i = 0; i < count; i++) keys.push(string(c, varint(c)));
		}
	}
	/** @type {Record<string, any>} */
	const out = {};
	for (let i = 0; i < count; i++) {
		const key = keys ? keys[i] : string(c, varint(c));
		const item = value(c, depth + 1);
		// As JSON.parse does it: an own property, never the prototype.
		if (key === '__proto__') Object.defineProperty(out, key, { value: item, enumerable: true, writable: true, configurable: true });
		else out[key] = item;
	}
	return out;
}

/**
 * Read the header of a `0x03` or `0x04` frame, or null when it is neither.
 * @param {ArrayBuffer} data
 * @returns {{ schemaVersion: number, topicId: number, seq: number, epoch?: number, payload: Uint8Array } | null}
 */
export function readFrame(data) {
	const c = new Cursor(new Uint8Array(data));
	try {
		const tag = byte(c);
		const version = byte(c);
		const withEpoch = tag === 4;
		if ((tag !== 3 && !withEpoch) || (withEpoch && version > 127)) return null;
		const topicId = varint(c);
		const seq = version > 127 ? 0 : varint(c);
		const epoch = withEpoch ? varint(c) : undefined;
		if (withEpoch && (seq < 1 || epoch > 0xffffffff)) return null;
		return { schemaVersion: version & 127, topicId, seq, epoch, payload: c.bytes.subarray(c.at) };
	} catch {
		return null;
	}
}

/**
 * Read one value that fills `payload` exactly; undefined when it does not.
 * @param {Uint8Array} payload
 */
export function readPayload(payload) {
	const c = new Cursor(payload);
	try {
		const out = value(c, 0);
		if (c.at === payload.length) return out;
	} catch { /* malformed */ }
}
