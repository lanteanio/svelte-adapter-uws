import { ByteReader } from '../../runtime/wire.js';

/** @type {(string | undefined)[]} */
const recent = /* @__PURE__ */ (() => new Array(1024).fill(undefined))();

/**
 * Entity states repeat the same few field names and labels in every frame.
 * Compare the bytes with the last such text, so a repeated name costs no new
 * string and no new property key.
 */
export class StateReader extends ByteReader {
	/** @param {number} length */
	utf8(length) {
		const buf = this._buf;
		const start = this.pos;
		if (length === 0 && start <= buf.length) return '';
		if (length > 0 && length < 33 && start + length <= buf.length) {
			const slot = (buf[start] * 31 + buf[start + (length >> 1)] * 19 + buf[start + (length > 1 ? length - 2 : 0)] * 11 + buf[start + length - 1] * 7 + length) & 1023;
			const known = recent[slot];
			if (known !== undefined && known.length === length) {
				let i = 0;
				while (i < length && known.charCodeAt(i) === buf[start + i]) i++;
				if (i === length) {
					this.pos = start + length;
					return known;
				}
			}
			const text = super.utf8(length);
			// Only ASCII text has as many characters as bytes.
			if (text.length === length) recent[slot] = text;
			return text;
		}
		return super.utf8(length);
	}

	str() {
		const length = this._buf[this.pos];
		if (length === undefined || length > 127) return this.utf8(this.varint());
		this.pos++;
		return this.utf8(length);
	}
}
