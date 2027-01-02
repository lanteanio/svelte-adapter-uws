// One load process of the runner. It holds a share of the connections to every
// server and does a share of the work. It reads frames and answers itself: a
// WebSocket or HTTP library would take more time here than the server needs.

import net from 'node:net';
import tls from 'node:tls';
import { Histogram, clientFrame, digits, httpRequest, now, paced, serve } from './lib.mjs';

const pool = Buffer.allocUnsafe(1024 * 1024);
const TIME = Buffer.from('"t":"');
/**
 * Every connection comes from the next of many loopback addresses, so that
 * closed connections do not use up the ports of one.
 */
let dialled = 0;
const home = '127.0.' + (process.env.BENCH_CLIENT ?? 1) + '.';
const HEAD_END = '\r\n\r\n';
/** @type {Map<string, Session>} */
const sessions = new Map();
const { paths, standing = [] } = await import(process.env.BENCH_PATHS ?? './paths.mjs');

/** What one run counts. */
class Run {
	constructor() {
		this.times = new Histogram();
		this.started = 0;
		this.done = 0;
		this.total = 0;
		/** Bytes that came in. */
		this.bytes = 0;
		/** Data frames or answers that came in. */
		this.units = 0;
		/** @type {Record<string, number>} */
		this.failed = {};
		this.last = now();
		this.free = false;
		/** The head of the first answer with another status than expected. @type {string | undefined} */
		this.wrong = undefined;
		/** @type {(value?: any) => void} */
		this.finish = () => {};
		this.finished = new Promise((resolve) => { this.finish = resolve; });
	}

	/** @param {string} why */
	fail(why) { this.failed[why] = (this.failed[why] ?? 0) + 1; }
}

class Connection {
	/** @param {Session} session @param {number} index */
	constructor(session, index) {
		this.session = session;
		this.index = index;
		this.ended = false;
		/** The start of something whose end is not here yet. @type {Buffer | null} */
		this.rest = null;
		this.began = 0;
		this.left = 0;
		this.ready = new Promise((resolve, reject) => { this.opened = resolve; this.failed = reject; });
		this.ready.catch(() => {});
	}

	dial() {
		const { port, path } = this.session, localAddress = home + (1 + dialled++ % 200);
		/** @param {Buffer} buffer @param {number} length */
		const take = (buffer, length) => {
			const run = this.session.run;
			run.bytes += length;
			run.last = now();
			if (this.rest === null) { this.read(buffer, 0, length); return; }
			const bytes = Buffer.concat([this.rest, buffer.subarray(0, length)]);
			this.rest = null;
			this.read(bytes, 0, bytes.length);
		};
		if (path.tls) {
			this.socket = tls.connect({ port, host: '127.0.0.1', localAddress, rejectUnauthorized: false }, () => this.connected());
			this.socket.on('data', (/** @type {Buffer} */ chunk) => take(chunk, chunk.length));
		} else {
			this.socket = net.connect({
				port, host: '127.0.0.1', localAddress, noDelay: true,
				onread: { buffer: pool, callback: (length, buffer) => { take(/** @type {Buffer} */ (buffer), length); return true; } }
			}, () => this.connected());
		}
		this.socket.on('error', (/** @type {any} */ error) => { this.why = error.code ?? String(error); });
		this.socket.on('close', () => this.closed());
	}

	connected() {}

	/** @param {Buffer} _bytes @param {number} _at @param {number} _end */
	read(_bytes, _at, _end) {}

	closed() {
		this.failed?.(new Error('closed while connecting: ' + (this.why ?? 'no reason')));
		if (!this.ended) this.session.run.fail('closed ' + (this.why ?? ''));
		this.ended = true;
		this.onClosed?.();
	}

	stop() { this.ended = true; this.socket?.destroy(); }
}

class WebSocketConnection extends Connection {
	connected() {
		const { port, path } = this.session;
		this.acks = 0;
		this.open = false;
		this.socket.write(
			`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${path.tls ? 'https' : 'http'}://127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nCookie: session=abcdef\r\n` +
			(path.deflate ? 'Sec-WebSocket-Extensions: permessage-deflate; client_no_context_takeover; server_no_context_takeover\r\n' : '') +
			'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
		);
	}

	/** @param {Buffer} bytes @param {number} at @param {number} end */
	read(bytes, at, end) {
		if (!this.open) {
			const head = bytes.subarray(at, end).indexOf(HEAD_END);
			if (head === -1) { this.rest = Buffer.from(bytes.subarray(at, end)); return; }
			if (bytes.toString('latin1', at + 9, at + 12) !== '101') {
				this.why = bytes.toString('latin1', at, at + head).split('\r\n')[0];
				this.socket.destroy();
				return;
			}
			this.open = true;
			at += head + 4;
			const frames = this.session.path.hello?.(this.index) ?? [];
			// The first data frame is the welcome, then one answer for each topic.
			this.acks = this.session.path.until !== undefined ? 1 : 1 + (frames.filter((/** @type {string} */ text) => text.includes('"ref"')).length);
			if (frames.length > 0) this.socket.write(Buffer.concat(frames.map((/** @type {string} */ text) => clientFrame(text))));
		}
		while (at < end) {
			if (end - at < 2) break;
			let size = bytes[at + 1], body = at + 2;
			if (size === 126) {
				if (end - at < 4) break;
				size = bytes.readUInt16BE(body);
				body += 2;
			} else if (size === 127) {
				if (end - at < 10) break;
				size = Number(bytes.readBigUInt64BE(body));
				body += 8;
			}
			if (body + size > end) break;
			this.frame(bytes, bytes[at] & 15, body, size);
			at = body + size;
		}
		if (at < end) this.rest = Buffer.from(bytes.subarray(at, end));
	}

	/** @param {Buffer} bytes @param {number} opcode @param {number} at @param {number} size */
	frame(bytes, opcode, at, size) {
		if (opcode === 9) { this.socket.write(clientFrame(bytes.subarray(at, at + size), 10)); return; }
		if (opcode === 8) {
			this.why = 'close frame ' + (size >= 2 ? bytes.readUInt16BE(at) : '');
			if (!this.ended) this.socket.end();
			return;
		}
		if (opcode > 2) return;
		const session = this.session;
		if (this.acks > 0) {
			const { until } = session.path;
			if (until !== undefined && !this.session.sender && bytes.subarray(at, at + size).indexOf(until) === -1) return;
			if (bytes.toString('latin1', at, at + Math.min(size, 24)).includes('denied')) this.failed?.(new Error(bytes.toString('utf8', at, at + size)));
			if (--this.acks === 0) this.opened?.(this);
			return;
		}
		if (session.path.onFrame !== undefined && session.path.onFrame(this, bytes, at, size) === true) return;
		const run = session.run;
		run.units++;
		if (session.fan) {
			if (session.timed) {
				let mark = session.mark;
				if (mark < 0 || bytes[at + mark - 1] !== 0x22 || bytes[at + mark + 16] !== 0x22) {
					mark = bytes.subarray(at, at + size).indexOf(TIME);
					if (mark !== -1) mark += TIME.length;
					session.mark = mark;
				}
				if (mark > 0) {
					let value = 0;
					for (let i = at + mark; i < at + mark + 16; i++) value = value * 10 + bytes[i] - 48;
					run.times.add(run.last - value);
				}
			}
			if (run.units === run.total) run.finish();
			return;
		}
		if (this.left > 0 && --this.left === 0) this.answered();
	}

	/** Does the next piece of work, or none when all is given out. */
	next() {
		const { run, path } = this.session;
		if (run.started === run.total) return;
		const number = run.started++;
		this.began = now();
		this.left = path.expect ?? 1;
		this.socket.write(path.send(this.index, number, digits(this.began, 16)));
	}

	answered() {
		const run = this.session.run;
		run.times.add(now() - this.began);
		if (++run.done === run.total) run.finish();
		else this.next();
	}

	closed() {
		super.closed();
		if (this.left > 0) this.session.run.fail('closed before the answer');
	}
}

class HttpConnection extends Connection {
	connected() {
		/** Bytes of a body that are still on their way. */
		this.skip = 0;
		this.status = 0;
		this.opened?.(this);
	}

	next() {
		const { run, path } = this.session;
		if (run.started === run.total) return;
		const count = Math.min(path.pipeline ?? 1, run.total - run.started);
		this.began = now();
		this.left = count;
		const first = run.started;
		run.started += count;
		if (count === 1) this.socket.write(this.session.request(first));
		else this.socket.write(Buffer.concat(Array.from({ length: count }, (_, i) => this.session.request(first + i))));
	}

	/** @param {Buffer} bytes @param {number} at @param {number} end */
	read(bytes, at, end) {
		while (at < end) {
			if (this.skip > 0) {
				const part = Math.min(this.skip, end - at);
				this.skip -= part;
				at += part;
				if (this.skip === 0) this.answered();
				continue;
			}
			if (this.chunked) {
				const line = bytes.subarray(at, end).indexOf('\r\n');
				const size = line === -1 ? 0 : parseInt(bytes.toString('latin1', at, at + line), 16);
				if (line === -1 || at + line + 2 + size + 2 > end) break;
				at += line + 2 + size + 2;
				if (size === 0) { this.chunked = false; this.answered(); }
				continue;
			}
			const head = bytes.subarray(at, end).indexOf(HEAD_END);
			if (head === -1) break;
			const headers = bytes.toString('latin1', at, at + head).toLowerCase();
			at += head + 4;
			this.status = Number(headers.slice(9, 12));
			if (this.status !== (this.session.path.status ?? 200)) this.session.run.wrong ??= headers;
			const length = /\r\ncontent-length: ?(\d+)/.exec(headers);
			if (this.status === 304 || this.status === 204) this.answered();
			else if (length !== null) {
				this.skip = Number(length[1]);
				if (this.skip === 0) this.answered();
			} else if (headers.includes('\r\ntransfer-encoding: chunked')) this.chunked = true;
			else this.session.run.fail('an answer without a length');
		}
		if (at < end) this.rest = Buffer.from(bytes.subarray(at, end));
	}

	answered() {
		const { run, path } = this.session;
		run.units++;
		if (this.status !== (path.status ?? 200)) run.fail('status ' + this.status);
		if (--this.left > 0) return;
		run.times.add(now() - this.began);
		run.done += path.pipeline ?? 1;
		if (path.once) { this.stop(); this.session.replace(this); }
		if (run.done >= run.total) run.finish();
		else if (!path.once) this.next();
	}
}

/** All connections of this process to one server, for one path. */
class Session {
	/** @param {any} message */
	constructor({ port, path, sender, extra }) {
		this.port = port;
		this.path = [...paths, ...standing].find((/** @type {any} */ one) => one.name === path);
		// Who only sends has no topics and may use HTTP.
		if (sender) this.path = { ...this.path, hello: this.path.senderHello };
		this.sender = sender;
		this.run = new Run();
		this.fan = false;
		this.timed = false;
		this.mark = -1;
		/** @type {any[]} */
		this.connections = [];
		if (this.path.http !== undefined) {
			const same = typeof this.path.http === 'function' ? null : httpRequest(this.path, port, 0, '', extra);
			this.request = (/** @type {number} */ number, /** @type {string} */ due) => same ?? httpRequest(this.path, port, number, due, extra);
		}
	}

	/** @param {number} index */
	connect(index) {
		const http = this.path.http !== undefined && (this.sender || !this.path.fan);
		const connection = new (http ? HttpConnection : WebSocketConnection)(this, index);
		connection.dial();
		return connection;
	}

	/** A connection that is used once makes room for the next one. @param {any} old */
	replace(old) {
		const place = this.connections.indexOf(old);
		const fresh = this.connect(old.index);
		this.connections[place] = fresh;
		const { run } = this;
		fresh.ready.then(() => { if (this.run === run) fresh.next(); }, (/** @type {Error} */ error) => run.fail(error.message));
	}

	/**
	 * Connections that open, get their first answers and close again, `width` at
	 * a time. The time of one is from its first byte until it is ready.
	 * @param {number} width
	 */
	async churn(width) {
		const { run } = this;
		const one = async () => {
			while (run.started < run.total) {
				const began = now(), connection = this.connect(run.started++);
				const closed = new Promise((/** @type {(value?: any) => void} */ resolve) => { connection.onClosed = resolve; });
				try {
					await connection.ready;
					run.times.add(now() - began);
					run.units++;
				} catch (error) { run.fail(/** @type {Error} */ (error).message); }
				connection.stop();
				await closed;
				run.done++;
			}
		};
		await Promise.all(Array.from({ length: width }, one));
	}
}

/** Waits for a run, but not longer than `quiet` milliseconds after the last byte. @param {Run} run @param {number} quiet */
async function wait(run, quiet) {
	let open = true;
	run.finished.then(() => { open = false; });
	run.last = now();
	while (open) {
		/** @type {any} */
		let timer;
		await Promise.race([run.finished, new Promise((resolve) => { timer = setTimeout(resolve, 50); })]);
		clearTimeout(timer);
		if (open && now() - run.last > quiet * 1e3) { run.fail('nothing came for ' + quiet + ' ms'); return; }
	}
}

const outcome = (/** @type {Run} */ run) => ({ times: run.times, done: run.done, units: run.units, bytes: run.bytes, failed: run.failed, wrong: run.wrong });

/** @param {string} key */
function find(key) {
	const session = sessions.get(key);
	if (session === undefined) throw new Error('no session ' + key);
	return session;
}

serve({
	async open({ key, count, first, ...rest }) {
		const session = new Session(rest);
		sessions.set(key, session);
		for (let i = 0; i < count; i += 50) {
			const group = Array.from({ length: Math.min(50, count - i) }, (_, j) => session.connect(first + i + j));
			session.connections.push(...group);
			/** @type {any} */
			let timer;
			const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('some connections did not get ready')), 15_000); });
			await Promise.race([Promise.all(group.map((connection) => connection.ready)), late]);
			clearTimeout(timer);
		}
	},
	/** New connections in place of the old ones: a server closes those that were idle for some seconds. */
	async refresh({ key }) {
		const session = find(key);
		for (const connection of session.connections.filter((one) => one instanceof HttpConnection)) {
			connection.stop();
			session.replace(connection);
		}
		await Promise.all(session.connections.map((connection) => connection.ready));
	},
	/** Every connection does one thing after another until `ops` are done. */
	async ask({ key, ops, width }) {
		const session = find(key);
		// Those that took the place of a used one may still be on their way.
		await Promise.all(session.connections.map((connection) => connection.ready));
		const run = session.run = new Run();
		run.total = ops;
		if (ops === 0) return { ...outcome(run), took: 0 };
		const begun = now();
		if (session.path.churn) await session.churn(width);
		else {
			const asking = session.path.asking ?? Infinity;
			for (const connection of session.connections) if (connection.index < asking) connection.next();
			await wait(run, 5000);
		}
		return { ...outcome(run), took: now() - begun };
	},
	/** From now on `frames` data frames are expected by all readers of this process together. */
	expect({ key, frames }) {
		const session = find(key), slow = session.path.slow ?? 0;
		session.fan = true;
		session.timed = !session.path.deflate && session.path.timed !== false;
		session.run = new Run();
		session.run.total = frames;
		if (frames === 0) session.run.finish();
		session.run.free = session.path.free === true;
		for (const connection of session.connections) if (connection.index < slow) connection.socket.pause();
	},
	async collect({ key, quiet }) {
		const session = find(key);
		if (session.run.free) return { ...outcome(session.run), free: true };
		await wait(session.run, quiet);
		return outcome(session.run);
	},
	/** Sends at a fixed rate and does not wait for answers. */
	async push({ key, ops, rate }) {
		const session = find(key), { connections, path } = session, run = session.run = new Run();
		const begun = now();
		if (path.timer) connections[0].socket.write(path.timer(ops, rate));
		else await paced(rate, ops, (number, due) => {
			const connection = connections[number % connections.length];
			connection.socket.write(path.http === undefined ? path.send(connection.index, number, digits(due, 16)) : session.request(number, digits(due, 16)));
		});
		return { ...outcome(run), took: now() - begun };
	},
	close({ key }) {
		for (const connection of sessions.get(key)?.connections ?? []) connection.stop();
		sessions.delete(key);
	}
});
