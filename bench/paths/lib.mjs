// What the runner and the load processes share.

/**
 * Microseconds of the monotonic clock. All processes of one Linux machine read
 * the same clock, so a time from the sender can be compared in a receiver.
 */
export function now() {
	const [seconds, nanos] = process.hrtime();
	return seconds * 1e6 + nanos / 1e3;
}

const STEPS = 64;

/** Counts of times in microseconds, in steps of 1.6 percent. */
export class Histogram {
	/** @param {Array<[number, number]>} [counts] */
	constructor(counts = []) {
		this.counts = new Float64Array(STEPS * 26);
		for (const [index, count] of counts) this.counts[index] = count;
	}

	/** @param {number} micros */
	add(micros) {
		const value = micros < 0 ? 0 : Math.min(micros, 2 ** 31 - 1) | 0;
		const shift = Math.max(0, 25 - Math.clz32(value));
		this.counts[shift * STEPS + (value >> shift)]++;
	}

	/** @param {Histogram} other */
	merge(other) {
		for (let i = 0; i < this.counts.length; i++) this.counts[i] += other.counts[i];
		return this;
	}

	get total() {
		let total = 0;
		for (const count of this.counts) total += count;
		return total;
	}

	/** The time in microseconds that a share of all values does not exceed. @param {number} share */
	at(share) {
		const wanted = this.total * share;
		if (wanted === 0) return null;
		let seen = 0;
		for (let i = 0; i < this.counts.length; i++) {
			seen += this.counts[i];
			if (seen < wanted || this.counts[i] === 0) continue;
			const shift = Math.max(0, Math.floor(i / STEPS) - 1);
			return (i - shift * STEPS + 1) * 2 ** shift;
		}
		return null;
	}

	toJSON() {
		/** @type {Array<[number, number]>} */
		const filled = [];
		this.counts.forEach((count, index) => { if (count > 0) filled.push([index, count]); });
		return filled;
	}
}

/** A masked client frame, as RFC 6455 wants it. @param {Buffer | string} payload @param {number} [opcode] */
export function clientFrame(payload, opcode = 1) {
	const body = Buffer.from(payload);
	const head = body.length < 126 ? 2 : body.length < 65536 ? 4 : 10;
	const frame = Buffer.allocUnsafe(head + 4 + body.length);
	frame[0] = 0x80 | opcode;
	if (head === 2) frame[1] = 0x80 | body.length;
	else if (head === 4) { frame[1] = 0x80 | 126; frame.writeUInt16BE(body.length, 2); }
	else { frame[1] = 0x80 | 127; frame.writeBigUInt64BE(BigInt(body.length), 2); }
	const mask = [0x12, 0x34, 0x56, 0x78];
	for (let i = 0; i < 4; i++) frame[head + i] = mask[i];
	for (let i = 0; i < body.length; i++) frame[head + 4 + i] = body[i] ^ mask[i & 3];
	return frame;
}

/** A number with leading zeros. @param {number} value @param {number} length */
export const digits = (value, length) => String(Math.round(value)).padStart(length, '0');

/**
 * Calls `send(number, due)` `count` times at a fixed rate, by the clock and not
 * by the answers, so a slow server cannot slow the load down.
 * @param {number} rate - per second
 * @param {number} count
 * @param {(number: number, due: number) => void} send
 */
export function paced(rate, count, send) {
	const gap = 1e6 / rate, start = now() + 1000;
	let next = 0;
	return new Promise((/** @type {(value?: any) => void} */ resolve) => {
		(function turn() {
			let due = start + next * gap;
			while (next < count && due <= now()) {
				send(next, due);
				due = start + ++next * gap;
			}
			if (next < count) setImmediate(turn);
			else resolve();
		})();
	});
}

/**
 * The bytes of request number `number` of a path.
 * @param {any} one @param {number} port @param {number} number @param {string} [due] @param {string} [extra] more headers
 */
export function httpRequest(one, port, number, due = '', extra = '') {
	const { method = 'GET', url, headers = '', body } = typeof one.http === 'function' ? one.http(number, due) : one.http;
	return Buffer.from(
		`${method} ${url} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${method === 'POST' ? `Origin: http${one.tls ? 's' : ''}://127.0.0.1:${port}\r\n` : ''}${headers}${extra}` +
		(body === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`) + '\r\n' + (body ?? '')
	);
}

/** A process of the runner: answers each message with what the handler of its type returns. @param {Record<string, (message: any) => any>} handlers */
export function serve(handlers) {
	process.on('message', async (/** @type {any} */ message) => {
		const handler = handlers[message.type];
		try { process.send?.({ id: message.id, result: await handler(message) }); }
		catch (error) { process.send?.({ id: message.id, error: String(/** @type {any} */ (error)?.stack ?? error) }); }
	});
	process.on('disconnect', () => process.exit(0));
	// A message that comes before the listener above is lost.
	process.send?.({ id: 0 });
}
