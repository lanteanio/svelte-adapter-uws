import { ByteReader } from '../../runtime/wire.js';

/** @type {string[]} */
const recent = [];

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
		const slot = (buf[start] * 31 + buf[start + length - 1] * 7 + length) & 255;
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
		if (length < 33 && text.length === length) recent[slot] = text;
		return text;
	}

	str() {
		const length = this._buf[this.pos];
		if (length > 127) return this.utf8(this.varint());
		this.pos++;
		return this.utf8(length);
	}
}
