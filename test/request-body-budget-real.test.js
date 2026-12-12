import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nativeHostError } from './helpers/native-parser.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const KiB = 1024;
const MiB = 1024 * KiB;
// How far past its budget a request body nobody uses is read and discarded so
// its answer reaches a client still sending (DRAIN_ALLOWANCE in
// handler/http-helpers.js). A refusal that is not about size has no budget.
const DRAIN_ALLOWANCE = 8 * MiB;
// The budget of /body-budget/small in the fixture.
const SMALL = 3 * MiB;
// The request stream's own queue (high-water mark in handler/ssr.js): a pause
// is asked for only once it is full.
const BODY_QUEUE = 64 * KiB;
// The timers of handler/ssr.js a case holds back and fires itself: a pause
// limit, and the bound on an answer held for the rest of its body. Both are
// 10000 ms, and each case below arms only one of them at a time.
const PAUSE_LIMIT_MS = 10000;
const WAIT_LIMIT_MS = 10000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// A macrotask, then a poll: an answer the server had written would have
// reached a loopback client by now.
const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await pause(20); };
async function until(predicate, ms = 5000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('Body fixture did not reach its gate');
		await pause(5);
	}
}
// A value that stopped changing: the client stalled behind a paused socket,
// or a stream stopped being read behind a full socket.
async function stalled(read, ms = 25000) {
	const deadline = Date.now() + ms;
	let last = read();
	let still = 0;
	while (still < 6) {
		if (Date.now() > deadline) throw new Error('The value never settled');
		await pause(50);
		const now = read();
		still = now === last ? still + 1 : 0;
		last = now;
	}
	return last;
}
const chunked = (data) => Buffer.concat([Buffer.from(data.length.toString(16) + '\r\n'), data, Buffer.from('\r\n')]);
const runtimeUrl = pathToFileURL(path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('bodybudget'), 'runtime.js')).href;
const stateUrl = pathToFileURL(path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('bodybudget'), 'handler', 'state.js')).href;

(hasUWS ? describe : describe.skip)('native HTTP per-route body budgets and backpressure', () => {
	let server;
	// The request bookkeeping of the module graph under test.
	let shared;
	// An exception thrown inside a native callback is what takes a worker
	// down in production; here it would surface only as a vitest unhandled
	// error, so every case also asserts none was raised while it ran.
	const uncaught = [];
	const onUncaught = error => { uncaught.push(error); };
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'bodybudget', env: { BODY_SIZE_LIMIT: '201M' } });
		shared = await import(stateUrl);
		process.on('uncaughtException', onUncaught);
	}, 400000);
	afterAll(async () => {
		process.off('uncaughtException', onUncaught);
		await server?.stop();
		delete globalThis.__bodyBudgetRequests;
	});
	afterEach(() => {
		const messages = uncaught.map(error => error.message);
		uncaught.length = 0;
		expect(messages).toEqual([]);
	});

	const entry = id => globalThis.__bodyBudgetRequests?.get(id);

	function upload(path, headers = {}, method = 'POST', agent = false) {
		let request;
		const response = new Promise((resolve, reject) => {
			request = http.request(server.httpUrl + path, { method, headers: { origin: server.httpUrl, ...headers }, agent }, result => {
				const chunks = [];
				result.on('data', chunk => chunks.push(chunk));
				result.once('error', reject);
				result.once('end', () => resolve({ status: result.statusCode, body: Buffer.concat(chunks).toString(), headers: result.headers }));
			});
			request.on('error', reject);
			request.setTimeout(10000, () => request.destroy(new Error('Upload stalled')));
			request.flushHeaders();
		});
		response.catch(() => {});
		return { request, response };
	}
	// agent: false sends Connection: close, which already makes uWS close after
	// the response; a keep-alive agent leaves that decision to the server.
	const keepAlive = () => new http.Agent({ keepAlive: true, maxSockets: 1 });
	async function write(request, chunk) {
		await new Promise((resolve, reject) => request.write(chunk, error => error ? reject(error) : resolve()));
	}
	// Where the first whole final response in `text` ends: past its header
	// block and the body its Content-Length or chunked framing says it has, or
	// -1 before all of it has arrived. A 100 Continue in front is skipped, and
	// an answer to HEAD, a 204 and a 304 end with their header block whatever
	// length they name.
	function responseEnd(text, headOnly) {
		let start = 0;
		for (;;) {
			const end = text.indexOf('\r\n\r\n', start);
			if (end < 0) return -1;
			const block = text.slice(start, end);
			if (/^HTTP\/1\.1 1\d\d(?: |\r|$)/.test(block)) { start = end + 4; continue; }
			if (headOnly || /^HTTP\/1\.1 (?:204|304)(?: |\r|$)/.test(block)) return end + 4;
			const length = /\r\ncontent-length: *(\d+)/i.exec(block);
			if (length) return text.length >= end + 4 + Number(length[1]) ? end + 4 + Number(length[1]) : -1;
			if (!/\r\ntransfer-encoding: *chunked/i.test(block)) return -1;
			let at = end + 4;
			for (;;) {
				const line = text.indexOf('\r\n', at);
				if (line < 0) return -1;
				const size = parseInt(text.slice(at, line), 16);
				if (!(size >= 0)) return -1;
				at = line + 2;
				if (size === 0) {
					if (text.startsWith('\r\n', at)) return at + 2;
					const trailers = text.indexOf('\r\n\r\n', at);
					return trailers < 0 ? -1 : trailers + 4;
				}
				if (text.length < at + size + 2) return -1;
				at += size + 2;
			}
		}
	}
	// How long the exchange waits behind a whole response before it counts the
	// connection as kept: long enough for a close, a second response or stray
	// bytes behind the first to show.
	const IDLE_GRACE_MS = 500;
	// A raw exchange for request lines and headers no HTTP client sends: the
	// status line, whether the server closed the connection, the bytes, and
	// `after`, the bytes that arrived behind the first whole response (null
	// when none arrived whole). It settles once the server closes, or once a
	// whole response has arrived and the grace behind it has run out, or after
	// `ms` at the latest, which is only reached by a case that expects no
	// answer.
	function raw(head, chunks = [], ms = 10000) {
		const headOnly = String(head).startsWith('HEAD ');
		return new Promise((resolve) => {
			let received = Buffer.alloc(0);
			let settled = false;
			let grace = null;
			const socket = net.connect(server.port, '127.0.0.1', async () => {
				socket.write(head);
				for (const chunk of chunks) {
					if (socket.destroyed) break;
					socket.write(chunk);
					await pause(10);
				}
			});
			const finish = closed => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearTimeout(grace);
				socket.destroy();
				const text = received.toString('latin1');
				const end = responseEnd(text, headOnly);
				resolve({ status: Number(text.slice(9, 12)) || null, closed, text, after: end < 0 ? null : text.slice(end) });
			};
			socket.on('data', data => {
				received = Buffer.concat([received, data]);
				if (grace === null && responseEnd(received.toString('latin1'), headOnly) >= 0) grace = setTimeout(() => finish(false), IDLE_GRACE_MS);
			});
			socket.on('error', () => {});
			socket.on('close', () => finish(true));
			const timer = setTimeout(() => finish(false), ms);
		});
	}
	// A raw connection the case drives step by step.
	async function wire() {
		const socket = net.connect(server.port, '127.0.0.1');
		const conn = { socket, text: '', closed: false };
		socket.on('data', data => { conn.text += data.toString('latin1'); });
		socket.on('error', () => {});
		socket.on('close', () => { conn.closed = true; });
		await once(socket, 'connect');
		return conn;
	}
	const headerBlock = text => text.slice(0, text.indexOf('\r\n\r\n'));
	// Every status line on a connection, in order. Unanchored: a response body
	// carries no line break before the next status line.
	const statuses = text => [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map(match => Number(match[1]));
	// The client hands its whole request to the kernel before it reads
	// anything, as one writing its body synchronously does. A reset that
	// reaches it first loses the answer.
	async function sendWhole(conn, head, body) {
		conn.socket.pause();
		conn.socket.write(head);
		await new Promise(resolve => conn.socket.write(body, () => resolve()));
		conn.socket.resume();
	}
	// Resolves once the socket has handed every byte to the kernel.
	const writeAll = (conn, data) => new Promise(resolve => conn.socket.write(data, () => resolve()));
	// A request on a connection the case expects to have been kept.
	async function nextOnSameConnection(conn) {
		const before = statuses(conn.text).length;
		conn.socket.write('POST /body-budget/large/after HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 3\r\n\r\nabc');
		await until(() => conn.closed || (statuses(conn.text).length > before && conn.text.endsWith('\r\n\r\n3')));
		expect(conn.closed).toBe(false);
		expect(statuses(conn.text).at(-1)).toBe(200);
	}
	async function stillServing() {
		expect((await fetch(server.httpUrl + '/healthz')).status).toBe(200);
		const result = await fetch(server.httpUrl + '/body-budget/large/after', { method: 'POST', headers: { origin: server.httpUrl }, body: 'abc' });
		expect(await result.text()).toBe('3');
	}
	// The runtime timer seam of the module graph under test: timers of `ms` are
	// held back for the case to fire, every other timer runs.
	async function withHeldTimers(ms, run) {
		const runtime = await import(runtimeUrl);
		const held = new Set();
		runtime.setRuntimeEnv({ timers: {
			set: (callback, delay, ...args) => {
				if (delay !== ms) return setTimeout(callback, delay, ...args);
				const timer = { fire: () => { held.delete(timer); callback(...args); } };
				held.add(timer);
				return timer;
			},
			clear: (timer) => { if (!held.delete(timer)) clearTimeout(timer); }
		} });
		try { await run(held); } finally { runtime.resetRuntimeEnv(); }
	}

	it('accepts a cold route upload without waiting for the application to load', async () => {
		const { request, response } = upload('/body-budget/large/cold', { 'transfer-encoding': 'chunked' });
		try {
			request.end(Buffer.alloc(4 * MiB, 65));
			expect(await response).toMatchObject({ status: 200, body: String(4 * MiB) });
		} finally { request.destroy(); }
	});

	// Past the drain limit of the small budget, still inside the large one.
	it.each(['/body-budget/small', '/body-budget/%73mall/', '/body-budget/small?query=large'])(
		'refuses declared overflow before reading at %s and closes the connection', async path => {
			const agent = keepAlive();
			const { request, response } = upload(path, { 'content-length': String(SMALL + DRAIN_ALLOWANCE + 1) }, 'POST', agent);
			try {
				const result = await response;
				expect(result.status).toBe(413);
				expect(result.headers.connection).toBe('close');
			} finally { request.destroy(); agent.destroy(); }
		});

	it.each(['//body-budget/small', '/\\body-budget/small', '//body-budget//small/'])(
		'reads a leading %s as a path, not an authority, when selecting the budget', async path => {
			const result = await raw(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${SMALL + DRAIN_ALLOWANCE + 1}\r\n\r\n`);
			expect(result.status).toBe(413);
			expect(result.closed).toBe(true);
		});

	it('carries a rule path containing a comment terminator through the build', async () => {
		const result = await raw('POST /body-budget/star*/path HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 6\r\n\r\n123456');
		expect(result.status).toBe(413);
		const fits = await raw('POST /body-budget/star*/path?x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\n\r\n12345');
		expect(fits.status).toBe(200);
		expect(fits.text.endsWith('\r\n\r\n5')).toBe(true);
		// A body read in full keeps its connection.
		expect(fits.closed).toBe(false);
		expect(fits.after).toBe('');
	});

	it('selects the budget from the requested path, before the reroute hook', async () => {
		// The fixture's reroute hook renders /body-budget/rerouted as
		// /body-budget/small, whose 3 MiB budget this body exceeds.
		const head = path => `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${4 * MiB}\r\n\r\n`;
		const rerouted = await raw(head('/body-budget/rerouted'), [Buffer.alloc(4 * MiB, 75)]);
		expect(rerouted.status).toBe(200);
		expect(rerouted.text.endsWith('\r\n\r\n' + 4 * MiB)).toBe(true);
		expect((await raw(head('/body-budget/small'), [Buffer.alloc(4 * MiB, 75)])).status).toBe(413);
	}, 15000);

	it.each([
		['the SSR lane', 'post /body-budget/small HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4194304\r\n\r\n', 4 * MiB],
		['the admin lane', 'post /__realtime/body HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2000\r\n\r\n', 2000]
	])('applies the POST budget of %s to a request line spelling post', async (_lane, head, length) => {
		const result = await raw(head, [Buffer.alloc(length)]);
		expect(result.status).toBe(413);
		expect(result.closed).toBe(false);
		expect(result.after).toBe('');
	});

	it('never budgets a GET body, even under a zero-byte rule', async () => {
		const get = await raw('GET /body-budget/zero HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\n\r\nhello');
		expect(get.status).toBe(200);
		expect(get.text.endsWith('\r\n\r\ngot')).toBe(true);
		// uWebSockets reads the body and discards it; the connection is kept.
		expect(get.closed).toBe(false);
		expect(get.after).toBe('');
		const post = await raw('POST /body-budget/zero HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5\r\n\r\nhello');
		expect(post.status).toBe(413);
		expect(post.closed).toBe(false);
		expect(post.after).toBe('');
	});

	it('refuses chunked multipart overflow even when the app catches the parser failure', async () => {
		const id = randomUUID();
		const agent = keepAlive();
		const { request, response } = upload('/body-budget/small?id=' + id, { 'content-type': 'multipart/form-data; boundary=cap', 'transfer-encoding': 'chunked' }, 'POST', agent);
		try {
			await until(() => globalThis.__bodyBudgetRequests?.has(id));
			await write(request, Buffer.from('--cap\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'));
			const chunk = Buffer.alloc(64 * 1024, 65);
			for (let i = 0; i < 47; i++) await write(request, chunk);
			// Cross the cap and finish the body without waiting for a write
			// callback: the 413 waits for the rest, read and discarded.
			request.write(chunk);
			request.end(Buffer.alloc(1024));
			const result = await response;
			expect(result).toMatchObject({ status: 413, body: 'Content Too Large' });
			expect(result.headers.connection).not.toBe('close');
		} finally { request.destroy(); agent.destroy(); }
		await stillServing();
	});

	// A body over its budget is read and discarded before its 413, so a client
	// that sends all of it before reading gets the answer, and the connection
	// serves the next request.
	it.each([
		['just over its budget', SMALL + 1],
		['several MiB over its budget', SMALL + 6 * MiB]
	])('answers a declared body %s with 413 once the client has sent it, every time', async (_case, length) => {
		const body = Buffer.alloc(length, 65);
		for (let i = 0; i < 20; i++) {
			const conn = await wire();
			try {
				await sendWhole(conn, `POST /body-budget/small HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${length}\r\n\r\n`, body);
				await until(() => conn.closed || conn.text.endsWith('Content Too Large'), 10000);
				expect(statuses(conn.text)).toEqual([413]);
				expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
				await nextOnSameConnection(conn);
			} finally { conn.socket.destroy(); }
		}
	}, 60000);

	it('answers a chunked body that passes its budget with 413 once the client has sent it, every time', async () => {
		const body = Buffer.concat([chunked(Buffer.alloc(SMALL + 2 * MiB, 66)), Buffer.from('0\r\n\r\n')]);
		for (let i = 0; i < 10; i++) {
			const conn = await wire();
			try {
				await sendWhole(conn, 'POST /body-budget/small HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n', body);
				await until(() => conn.closed || conn.text.endsWith('Content Too Large'), 10000);
				expect(statuses(conn.text)).toEqual([413]);
				expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
				await nextOnSameConnection(conn);
			} finally { conn.socket.destroy(); }
		}
	}, 60000);

	it('answers fetch uploads over the budget with 413 every time, on connections it keeps', async () => {
		for (const length of [SMALL + 1, SMALL + 5 * MiB]) {
			for (let i = 0; i < 16; i++) {
				// Half of them a form upload, whose framing adds to its file.
				let body = new Uint8Array(length);
				if (i % 2 === 1) {
					body = new FormData();
					body.append('file', new Blob([new Uint8Array(length)]), 'upload.bin');
				}
				const result = await fetch(server.httpUrl + '/body-budget/small', {
					method: 'POST',
					headers: i % 2 === 1 ? { origin: server.httpUrl } : { origin: server.httpUrl, 'content-type': 'application/octet-stream' },
					body
				});
				expect(result.status).toBe(413);
				expect(result.headers.get('connection')).not.toBe('close');
				expect(await result.text()).toBe('Content Too Large');
			}
		}
		await stillServing();
	}, 60000);

	// Past the drain limit the 413 goes out at once and closes the connection,
	// so the server stops reading long before the client could send it all.
	it.each([
		['a declared', `Content-Length: ${128 * MiB}`, (data) => data],
		['a chunked', 'Transfer-Encoding: chunked', chunked]
	])('closes at once behind %s body far past the drain limit', async (_case, framing, frame) => {
		const total = 128 * MiB;
		const chunk = frame(Buffer.alloc(256 * KiB, 67));
		const conn = await wire();
		let written = 0;
		try {
			const started = Date.now();
			conn.socket.write(`POST /body-budget/small HTTP/1.1\r\nHost: 127.0.0.1\r\n${framing}\r\n\r\n`);
			while (written < total && !conn.closed) {
				if (!await new Promise(resolve => conn.socket.write(chunk, error => resolve(!error)))) break;
				written += 256 * KiB;
			}
			await until(() => conn.closed, 10000);
			expect(Date.now() - started).toBeLessThan(5000);
			// What the client handed its kernel bounds what the server read.
			expect(written).toBeLessThan(total / 2);
			// A reset can overtake the answer: that is the price past the limit.
			if (conn.text !== '') {
				expect(statuses(conn.text)).toEqual([413]);
				expect(conn.text).toMatch(/\r\nconnection: close\r\n/i);
			}
		} finally { conn.socket.destroy(); }
		await stillServing();
	}, 30000);

	// The drain is held to the pace uWebSockets demands of every body: a
	// client that trickles its refused body has its connection timed out, 8
	// to 12 s after the last time enough of it arrived.
	it('times out a client that trickles a refused body', async () => {
		const conns = [];
		try {
			for (const head of [
				`POST /body-budget/small HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${SMALL + 1}\r\n\r\n`,
				// One 16 MiB chunk, so every byte after the head is chunk data.
				'POST /body-budget/small HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n' + '1000000\r\n'
			]) {
				const conn = await wire();
				conn.socket.write(head);
				conns.push(conn);
			}
			// The chunked body passes its budget here, so its 413 is held by the
			// body reader; the declared one was refused before a reader existed.
			await new Promise(resolve => conns[1].socket.write(Buffer.alloc(SMALL + 1), resolve));
			const started = Date.now();
			const trickle = setInterval(() => { for (const conn of conns) if (!conn.closed) conn.socket.write('a'); }, 250);
			try {
				await until(() => conns.every(conn => conn.closed), 20000);
			} finally { clearInterval(trickle); }
			expect(Date.now() - started).toBeLessThan(16000);
			for (const conn of conns) expect(conn.text).toBe('');
		} finally { for (const conn of conns) conn.socket.destroy(); }
		await stillServing();
	}, 30000);

	// The rest of a body nothing uses any more is discarded up to the drain
	// allowance past what had arrived when its answer was decided, whatever
	// the budget allows.
	it('closes behind an ignored body declared more than the allowance past what has arrived, once the read pass is over', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/x?ignore=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${12 * MiB}\r\n\r\n`);
			await writeAll(conn, Buffer.alloc(64 * KiB));
			await until(() => conn.closed);
			expect(statuses(conn.text)).toEqual([200]);
			expect(conn.text).toMatch(/\r\nconnection: close\r\n/i);
			expect(conn.text.endsWith('ignored')).toBe(true);
		} finally { conn.socket.destroy(); }
	});

	it('drains an ignored body declared within the allowance past what has arrived, and keeps the connection', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			const length = 6 * MiB;
			await sendWhole(conn, `POST /body-budget/large/x?ignore=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${length}\r\n\r\n`, Buffer.alloc(length));
			await until(() => conn.closed || conn.text.endsWith('ignored'), 10000);
			expect(statuses(conn.text)).toEqual([200]);
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			await nextOnSameConnection(conn);
		} finally { conn.socket.destroy(); }
	});

	it('closes behind an ignored chunked body once it runs past the allowance', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/x?ignore=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
			await until(() => entry(id)?.answered);
			for (let sent = 0; sent < DRAIN_ALLOWANCE - 256 * KiB; sent += 256 * KiB) await writeAll(conn, chunked(Buffer.alloc(256 * KiB)));
			await settle();
			expect(conn.text).toBe('');
			await writeAll(conn, chunked(Buffer.alloc(512 * KiB)));
			await until(() => conn.closed);
			expect(statuses(conn.text)).toEqual([200]);
			expect(conn.text).toMatch(/\r\nconnection: close\r\n/i);
		} finally { conn.socket.destroy(); }
	}, 15000);

	// A method token the Request constructor refuses is answered after the
	// body reader exists, so the answer drains like an application's.
	it('closes behind a refused method token whose declared body runs past the allowance', async () => {
		const conn = await wire();
		try {
			conn.socket.write(`X(Y /body-budget/x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${100 * MiB}\r\n\r\n`);
			await writeAll(conn, Buffer.alloc(64 * KiB));
			await until(() => conn.closed);
			expect(statuses(conn.text)).toEqual([400]);
			expect(conn.text).toMatch(/\r\nconnection: close\r\n/i);
		} finally { conn.socket.destroy(); }
	});

	// A refusal that closes because its chunked body ran past the drain limit
	// is written at the check phase, with the response pending until then, so
	// uWS closes the connection on a request pipelined behind the body in the
	// same read rather than serve it.
	it.each([
		['a refusal decided before the body is read', 'POST /body-budget/a#b HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n', DRAIN_ALLOWANCE],
		['the 413 of a chunked body past its budget', 'POST /body-budget/small HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n', SMALL + DRAIN_ALLOWANCE]
	])('serves no request pipelined behind %s once it runs past the drain limit', async (_case, head, limit) => {
		for (let i = 0; i < 3; i++) {
			const conn = await wire();
			try {
				await writeAll(conn, head);
				const before = limit - 64 * KiB;
				for (let sent = 0; sent < before; sent += MiB) await writeAll(conn, chunked(Buffer.alloc(Math.min(MiB, before - sent), 65)));
				await settle();
				expect(conn.text).toBe('');
				// Past the limit, the end of the body and a request behind it, in one write.
				await writeAll(conn, Buffer.concat([chunked(Buffer.alloc(128 * KiB, 66)), Buffer.from('0\r\n\r\nGET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')]));
				await until(() => conn.closed);
				expect(statuses(conn.text)).not.toContain(200);
				if (conn.text !== '') expect(conn.text).toMatch(/\r\nconnection: close\r\n/i);
			} finally { conn.socket.destroy(); }
		}
	}, 60000);

	// A lane that answers before it collects the header set reads the framing
	// headers by lookup, which sees neither a repeat nor an empty value. A
	// refusal walks the header lines first: framing with two readings closes
	// the connection, so whatever a sender in front put behind the body is
	// never read as a request.
	const leftBehind = 'GET /healthz HTTP/1.1\r\nX-Left-Behind: ';
	it.each([
		['the forbidden method check', 'TRACE / HTTP/1.1'],
		['the request target check', 'POST /x#y HTTP/1.1'],
		['the exact mount check', 'POST /healthz/__data.json HTTP/1.1'],
		['the auth endpoint method check', 'PUT /__ws/auth HTTP/1.1'],
		['the admin lane method check', 'TRACE /__realtime/body HTTP/1.1']
	])('closes behind %s when a framing header is sent twice or empty', async (_door, line) => {
		const framings = [
			[`Content-Length: 5\r\nContent-Length: ${5 + leftBehind.length}`, 'hello' + leftBehind],
			['Transfer-Encoding: chunked\r\nTransfer-Encoding: chunked', '5\r\nhello\r\n0\r\n\r\n' + leftBehind],
			['Transfer-Encoding: \r\nContent-Length: 5', 'hello' + leftBehind],
			[`Content-Length: \r\nContent-Length: ${5 + leftBehind.length}`, 'hello' + leftBehind]
		];
		for (const [framing, body] of framings) {
			const conn = await wire();
			try {
				conn.socket.write(`${line}\r\nHost: 127.0.0.1\r\n${framing}\r\n\r\n${body}`);
				await until(() => conn.closed, 3000);
				expect(statuses(conn.text), framing).toEqual([400]);
				expect(conn.text, framing).toMatch(/\r\nconnection: close\r\n/i);
			} finally { conn.socket.destroy(); }
		}
	});

	// uWS checks its receive timeout every 4 s, so the 10 s it arms fires 8 to
	// 12 s later: a body still arriving is sure to be read on while 160 KiB of
	// it come within every 8 s, 20 KiB/s. These clients keep 24 KiB/s for
	// longer than two such periods, and every one gets its answer.
	it('drains for a client that keeps the pace, before and after a body reader exists', async () => {
		const total = 600 * KiB;
		const step = 12 * KiB;
		const heads = [
			`POST /body-budget/star*/path HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`,
			`POST /body-budget/a#b HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`,
			`POST /body-budget/large/x?ignore=1 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${total}\r\n\r\n`
		];
		const conns = [];
		try {
			for (const head of heads) {
				const conn = await wire();
				conn.socket.write(head);
				conns.push(conn);
			}
			for (let sent = 0; sent < total; sent += step) {
				for (const conn of conns) conn.socket.write(Buffer.alloc(step));
				await pause(500);
			}
			await until(() => conns.every(conn => statuses(conn.text).length === 1), 5000);
			expect(conns.map(conn => statuses(conn.text)[0])).toEqual([413, 400, 200]);
			for (const conn of conns) {
				expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
				expect(conn.closed).toBe(false);
			}
		} finally { for (const conn of conns) conn.socket.destroy(); }
	}, 45000);

	it('answers a refused body sent after 100 Continue, and keeps the connection', async () => {
		const conn = await wire();
		try {
			conn.socket.write('POST /body-budget/star*/path HTTP/1.1\r\nHost: 127.0.0.1\r\nExpect: 100-continue\r\nContent-Length: 100\r\n\r\n');
			await until(() => conn.text.includes('100 Continue'));
			await settle();
			expect(statuses(conn.text)).toEqual([100]);
			conn.socket.write('a'.repeat(100));
			await until(() => conn.text.endsWith('Content Too Large'));
			expect(statuses(conn.text)).toEqual([100, 413]);
			await nextOnSameConnection(conn);
		} finally { conn.socket.destroy(); }
	});

	it('rejects an HTTP/1.0 request in the native parser before reading the body', async () => {
		const result = await raw(`POST /body-budget/small HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Length: ${SMALL + 1}\r\n\r\n`, [], 3000);
		expect([400, 505]).toContain(result.status);
		expect(result.closed).toBe(true);
	});

	it('accepts small multipart and a larger chunked upload on its own route', async () => {
		const data = new FormData(); data.append('file', new Blob(['small']), 'small.bin');
		const small = await fetch(server.httpUrl + '/body-budget/small', { method: 'POST', headers: { origin: server.httpUrl }, body: data });
		expect(small.status).toBe(200); expect(await small.text()).toBe('5');
		const { request, response } = upload('/body-budget/large/video', { 'transfer-encoding': 'chunked' });
		try {
			const chunk = Buffer.alloc(64 * 1024, 66);
			for (let i = 0; i < 64; i++) await write(request, chunk);
			request.end();
			expect(await response).toMatchObject({ status: 200, body: String(4 * MiB) });
		} finally { request.destroy(); }
	});

	it('applies method selection and both reserved HTTP lanes', async () => {
		// The auth lane checks a present Origin against the variant's allowlist
		// before its body budget, and Sec-Fetch-Site does not stand in for it, so
		// these uploads carry the one origin the list admits.
		for (const path of ['/body-budget/method', '/__ws/auth', '/__realtime/body']) {
			const { request, response } = upload(path, { origin: 'http://allowed.test', 'transfer-encoding': 'chunked' });
			try { request.end(Buffer.alloc(2048)); expect((await response).status).toBe(413); }
			finally { request.destroy(); }
		}
		const result = await fetch(server.httpUrl + '/body-budget/method', { method: 'PUT', headers: { origin: server.httpUrl }, body: '012345678901' });
		expect(result.status).toBe(200); expect(await result.text()).toBe('12');
	});

	// Each request is refused after its body reader was installed, while
	// body chunks are still arriving: the reader must neither touch the ended
	// response (an exception inside the native callback) nor write into the
	// request state handed back to the pool.
	it.each([
		['the SSR lane, refused by URL', 'POST /body-budget/large/x HTTP/1.1\r\nHost: [1:2:3]\r\nTransfer-Encoding: chunked\r\n\r\n', 400],
		['the SSR lane, refused by method', 'X(Y /body-budget/large/x HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n', 400],
		['the auth lane', 'POST /__ws/auth HTTP/1.1\r\nHost: [1:2:3]\r\nSec-Fetch-Site: same-origin\r\nTransfer-Encoding: chunked\r\n\r\n', 413],
		['the admin lane', 'X(Y /__realtime/body HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n', 413]
	])('survives a body still arriving after %s refused the request', async (_lane, head, status) => {
		// These bytes cross the 1 KiB budget of the auth and admin lanes. The
		// answer waits for the rest of the body, read and discarded.
		const bounded = await raw(Buffer.concat([Buffer.from(head), chunked(Buffer.alloc(2048, 65)), Buffer.from('0\r\n\r\n')]));
		expect(bounded.status).toBe(status);
		expect(bounded.closed).toBe(false);
		expect(bounded.after).toBe('');
		// Three pooled request states to hand out, so a state never handed
		// back shows as a shorter pool: three requests held at once.
		const warm = [1, 2, 3].map(() => {
			const id = randomUUID();
			const exchange = upload('/body-budget/large/warm?hold=1&id=' + id, { 'content-length': '1' });
			exchange.request.end('x');
			return { id, ...exchange };
		});
		await until(() => warm.every(w => entry(w.id)?.release));
		for (const w of warm) entry(w.id).release();
		for (const w of warm) expect((await w.response).status).toBe(200);
		const pooled = shared.statePool.length;
		expect(pooled).toBeGreaterThanOrEqual(3);
		const chunk = chunked(Buffer.alloc(40000, 65));
		const results = await Promise.all([1, 2, 3].map(() => raw(head, [chunk, chunk, chunk, '0\r\n\r\n'])));
		for (const result of results) {
			expect(result.status).toBe(status);
			expect(result.closed).toBe(false);
			expect(result.after).toBe('');
		}
		await pause(50);
		expect(shared.statePool.length).toBeGreaterThanOrEqual(pooled);
		await stillServing();
	});

	it('stops reading four uploads while their consumers hold them, then resumes every one intact', async () => {
		const pending = [];
		const chunk = Buffer.alloc(64 * 1024, 67);
		try {
			for (let n = 0; n < 4; n++) {
				const id = randomUUID();
				const stream = upload('/body-budget/large/video?hold=1&measure=1&id=' + id, { 'transfer-encoding': 'chunked' });
				pending.push({ ...stream, id });
			}
			await until(() => pending.every(p => entry(p.id)?.release));
			for (const p of pending) p.written = 0;
			const writes = pending.map(async p => {
				for (let i = 0; i < 240; i++) { await write(p.request, chunk); p.written += chunk.byteLength; }
				p.request.end();
			});
			for (const promise of writes) promise.catch(() => {});
			// What a paused request still holds depends on socket buffer sizes
			// the test cannot know. What it can know: once the server stops
			// reading, TCP flow control stalls the client well short of its
			// 15 MiB, and stays stalled while the consumer holds the body.
			await pause(500);
			const first = pending.map(p => p.written);
			await pause(500);
			const second = pending.map(p => p.written);
			expect(second).toEqual(first);
			for (const bytes of second) expect(bytes).toBeLessThan(15 * MiB);
			for (const p of pending) entry(p.id).release();
			await Promise.all(writes);
			for (const p of pending) expect(await p.response).toMatchObject({ status: 200, body: String(15 * MiB) });
			// The pause is asked for only once the stream queue is full.
			for (const p of pending) expect(entry(p.id).queued).toBeGreaterThanOrEqual(BODY_QUEUE);
		} finally {
			for (const p of pending) { entry(p.id)?.release?.(); p.request.destroy(); }
		}
	}, 20000);

	it.each(['ignore', 'cancel'])('answers a paused %s body with a declared length once the rest has arrived, and keeps the connection', async mode => {
		const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
		const id = randomUUID();
		const { request, response } = upload('/body-budget/large/video?hold=1&' + mode + '=1&id=' + id,
			{ 'content-length': String(256 * KiB) }, 'POST', agent);
		let answered = false;
		response.then(() => { answered = true; }, () => {});
		try {
			await until(() => entry(id)?.release);
			await write(request, Buffer.alloc(128 * KiB));
			await pause(25);
			entry(id).release();
			await until(() => entry(id).finished);
			await settle();
			// The rest of a body nobody reads is read and discarded first.
			expect(answered).toBe(false);
			request.end(Buffer.alloc(128 * KiB));
			const result = await response;
			expect(result).toMatchObject({ status: 200, body: mode === 'ignore' ? 'ignored' : 'cancelled' });
			expect(result.headers.connection).not.toBe('close');
			const next = upload('/body-budget/large/video', { 'content-length': '2' }, 'POST', agent);
			next.request.end('ok');
			expect(await next.response).toMatchObject({ status: 200, body: '2' });
		} finally { request.destroy(); agent.destroy(); }
	});

	it.each(['ignore', 'cancel'])('answers a paused chunked %s body once the rest has arrived, and keeps the connection', async mode => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/video?hold=1&${mode}=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
			conn.socket.write(chunked(Buffer.alloc(128 * KiB)));
			await until(() => entry(id)?.release);
			await pause(50);
			entry(id).release();
			await until(() => entry(id).finished);
			await settle();
			expect(conn.text).toBe('');
			conn.socket.write('0\r\n\r\n');
			await until(() => conn.text.endsWith(mode === 'ignore' ? 'ignored' : 'cancelled'));
			expect(conn.text).toMatch(/^HTTP\/1\.1 200\b/);
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			await nextOnSameConnection(conn);
		} finally { conn.socket.destroy(); }
	});

	// An application can return its answer and read the body on. The answer
	// goes out once the body has arrived, so the connection it keeps never
	// carries an unfinished body past its response.
	it('answers a route that returned before reading its body once that body has arrived', async () => {
		const id = randomUUID();
		const agent = keepAlive();
		const { request, response } = upload('/body-budget/large/bg?background=1&id=' + id, { 'transfer-encoding': 'chunked' }, 'POST', agent);
		let answered = false;
		response.then(() => { answered = true; }, () => {});
		try {
			await write(request, Buffer.alloc(64 * KiB, 1));
			await until(() => entry(id)?.answered);
			await settle();
			expect(answered).toBe(false);
			for (let i = 0; i < 15; i++) await write(request, Buffer.alloc(64 * KiB, 2));
			request.end();
			const result = await response;
			expect(result).toMatchObject({ status: 202, body: 'accepted' });
			expect(result.headers.connection).not.toBe('close');
			await until(() => entry(id).finished);
			expect(entry(id)).toMatchObject({ bytes: 16 * 64 * KiB, error: null });
		} finally { request.destroy(); agent.destroy(); }
	});

	it('closes behind such an answer when its client waits for it before sending the rest', async () => {
		await withHeldTimers(WAIT_LIMIT_MS, async (waits) => {
			const id = randomUUID();
			const agent = keepAlive();
			const { request, response } = upload('/body-budget/large/bg?background=1&id=' + id, { 'transfer-encoding': 'chunked' }, 'POST', agent);
			try {
				await write(request, Buffer.alloc(64 * KiB, 1));
				await until(() => entry(id)?.answered);
				await until(() => waits.size === 1);
				[...waits][0].fire();
				expect(await response).toMatchObject({ status: 202, body: 'accepted', headers: { connection: 'close' } });
				await until(() => entry(id).finished);
				expect(entry(id).error).toBe('Request body not read');
			} finally { request.destroy(); agent.destroy(); }
		});
	});

	// A reader that waits a timer turn after every chunk, as one writing each
	// chunk somewhere would. While its answer waits for the body, the socket is
	// paused under it like any other slow reader's.
	it.each([
		['a paced upload', async (request) => { for (let i = 0; i < 64; i++) { await write(request, Buffer.alloc(16 * KiB, 2)); await pause(5); } }, 65 * 16 * KiB],
		['a burst', async (request) => { await write(request, Buffer.alloc(4 * MiB, 2)); }, 16 * KiB + 4 * MiB]
	])('reads %s through for a reader that waits a timer turn per chunk', async (_case, send, total) => {
		const id = randomUUID();
		const agent = keepAlive();
		const { request, response } = upload('/body-budget/large/slow?slowreader=1&id=' + id, { 'transfer-encoding': 'chunked' }, 'POST', agent);
		request.setTimeout(30000);
		try {
			await write(request, Buffer.alloc(16 * KiB, 1));
			await until(() => entry(id)?.answered);
			await send(request);
			request.end();
			expect(await response).toMatchObject({ status: 202, body: 'accepted' });
			await until(() => entry(id).finished, 20000);
			expect(entry(id)).toMatchObject({ bytes: total, error: null });
		} finally { request.destroy(); agent.destroy(); }
	}, 30000);

	it('streams a response while reading a large body without stalling either direction', async () => {
		const id = randomUUID();
		const size = 12 * MiB;
		let echoedBeforeReading = null;
		const started = Date.now();
		const echoed = await new Promise((resolve, reject) => {
			const request = http.request(server.httpUrl + '/body-budget/large/echo?echo=1&id=' + id,
				{ method: 'POST', headers: { origin: server.httpUrl, 'transfer-encoding': 'chunked' }, agent: false }, result => {
					// Leave the response unread for a while, so the server's writes
					// back up while it is still receiving the body.
					result.pause();
					setTimeout(() => { echoedBeforeReading = entry(id).bytes; result.resume(); }, 1000);
					let bytes = 0;
					result.on('data', chunk => { bytes += chunk.byteLength; });
					result.once('end', () => resolve(bytes));
					result.once('error', reject);
				});
			request.on('error', reject);
			request.setTimeout(15000, () => request.destroy(new Error('Duplex exchange stalled')));
			(async () => {
				const chunk = Buffer.alloc(64 * KiB, 68);
				for (let sent = 0; sent < size; sent += chunk.byteLength) await write(request, chunk);
				request.end();
			})().catch(reject);
		});
		expect(echoed).toBe(size);
		// The case exists only if the route could not echo everything while
		// this client was not reading: its response writes were held back.
		expect(echoedBeforeReading).toBeLessThan(size);
		expect(entry(id)).toMatchObject({ bytes: size, error: null });
		// Without a stall: a socket paused under a backed-up response would only
		// recover when the pause limit (10 s in handler/ssr.js) resumes it.
		expect(Date.now() - started).toBeLessThan(8000);
	}, 30000);

	it('cuts a response already under way short when the body it reads passes the budget', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/capped?echo=1&swallow=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
			conn.socket.write(chunked(Buffer.alloc(32 * KiB, 69)));
			// The response is under way: now send the body past its budget.
			await until(() => conn.text.includes('\r\n\r\n'));
			for (let i = 0; i < 16 && !conn.closed; i++) {
				conn.socket.write(chunked(Buffer.alloc(32 * KiB, 69)));
				await pause(5);
			}
			await until(() => conn.closed);
			expect(conn.text).toMatch(/^HTTP\/1\.1 200\b/);
			// The 200 was already on the wire, so no 413 can follow it, not even
			// inside the body: the response is cut short rather than ended as if
			// it were complete, though the application swallowed the failure and
			// finished it.
			const body = conn.text.slice(conn.text.indexOf('\r\n\r\n') + 4);
			expect(body).not.toContain('Content Too Large');
			expect(body).not.toContain('swallowed');
			expect(body.endsWith('0\r\n\r\n')).toBe(false);
			await until(() => entry(id).finished);
			expect(entry(id).error).toBe('Payload too large');
		} finally { conn.socket.destroy(); }
		await stillServing();
	});

	it('ends a pending body read when the client disconnects', async () => {
		const id = randomUUID();
		const { request } = upload('/body-budget/large/video?id=' + id, { 'transfer-encoding': 'chunked' });
		await write(request, Buffer.alloc(128));
		await until(() => globalThis.__bodyBudgetRequests?.has(id));
		request.destroy();
		await until(() => entry(id).finished);
		expect(entry(id).aborted).toBe(true);
	});

	it('keeps every client whose unread body stays paused past the native idle timeout', async () => {
		// uWS arms its 10 s idle timeout from the bytes it reads, in 4 s ticks,
		// so it would fire 8 to 12 s after arming; staggering four uploads by a
		// second puts at least one of them early in that window.
		const total = 15 * MiB;
		const chunk = Buffer.alloc(64 * KiB);
		const held = [];
		try {
			for (let n = 0; n < 4; n++) {
				const item = { id: randomUUID(), written: 0 };
				item.result = new Promise((resolve, reject) => {
					item.request = http.request(server.httpUrl + '/body-budget/large/video?hold=1&id=' + item.id,
						{ method: 'POST', headers: { origin: server.httpUrl, 'transfer-encoding': 'chunked' }, agent: false }, response => {
							let body = '';
							response.on('data', data => { body += data; });
							response.once('end', () => resolve({ status: response.statusCode, body }));
							response.once('error', reject);
						});
					item.request.on('error', reject);
				});
				item.result.catch(() => {});
				item.writing = (async () => {
					while (item.written < total) { await write(item.request, chunk); item.written += chunk.byteLength; }
					item.request.end();
				})();
				item.writing.catch(() => {});
				held.push(item);
				await pause(1000);
			}
			// Held unread past the point where an armed idle timeout would
			// already have closed every one of them.
			await pause(10500);
			// Every client is still held back by its paused socket: what the
			// pause limits let through in the meantime is a few read passes.
			for (const item of held) expect(item.written).toBeLessThan(total);
			for (const item of held) entry(item.id).release();
			for (const item of held) expect(await item.result).toEqual({ status: 200, body: String(total) });
		} finally {
			for (const item of held) { entry(item.id)?.release?.(); item.request?.destroy(); }
		}
	}, 40000);

	it('notices a client that closes while its unread body is paused', async () => {
		await withHeldTimers(PAUSE_LIMIT_MS, async (limits) => {
			const id = randomUUID();
			const conn = await wire();
			try {
				conn.socket.write(`POST /body-budget/large/video?signal=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
				// Exactly the stream's queue, so the request pauses.
				conn.socket.write(chunked(Buffer.alloc(BODY_QUEUE)));
				await until(() => entry(id)?.release);
				await until(() => limits.size === 1);
				// Bytes, then a clean close behind them, all waiting for the
				// paused socket: the pause limit reads the bytes, and the close
				// only shows on the poll after that read.
				await new Promise(resolve => conn.socket.write(chunked(Buffer.alloc(32 * KiB)), resolve));
				conn.socket.end();
				await settle();
				expect(entry(id).finished).toBe(false);
				[...limits][0].fire();
				await until(() => entry(id).finished);
				expect(entry(id).aborted).toBe(true);
				await until(() => conn.closed, 2000);
			} finally {
				entry(id)?.release?.();
				conn.socket.destroy();
			}
		});
	});

	// A small declared body nobody reads: the answer waits for its declared
	// rest, so the connection can be kept, and closes once the rest is slow.
	it('keeps the connection of a small declared body nobody read once its rest arrives', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/x?ignore=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100\r\n\r\n` + 'a'.repeat(50));
			await until(() => entry(id)?.answered);
			await settle();
			expect(conn.text).toBe('');
			conn.socket.write('a'.repeat(50));
			await until(() => conn.text.endsWith('ignored'));
			await settle();
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			expect(conn.closed).toBe(false);
		} finally { conn.socket.destroy(); }
	});

	it('closes after answering a declared body it never read once the rest stops coming', async () => {
		await withHeldTimers(WAIT_LIMIT_MS, async (waits) => {
			// SvelteKit refuses a cross-site form POST without reading its body.
			const conn = await wire();
			try {
				conn.socket.write('POST /body-budget/large/form HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://elsewhere.test\r\n' +
					'Content-Type: application/x-www-form-urlencoded\r\nContent-Length: 100\r\n\r\n' + 'a'.repeat(50));
				await until(() => waits.size === 1);
				await settle();
				expect(conn.text).toBe('');
				[...waits][0].fire();
				await until(() => conn.closed);
				expect(conn.text).toMatch(/^HTTP\/1\.1 403\b/);
				expect(conn.text).toMatch(/\r\nconnection: close\r\n/i);
			} finally { conn.socket.destroy(); }
		});
	});

	// A backslash reaches the adapter on every supported version. The URL
	// parser would turn it into a path separator without the Host check.
	// A space is refused by the native parser itself from v20.70.0.
	const hostChecks = (name, line, extra = '') => ['bad host', 'a\\other'].map(host => [
		name + ' (' + host + ')', line + ' HTTP/1.1\r\nHost: ' + host + '\r\n' + extra, 400, host
	]);
	const refusals = [
		...hostChecks('the SSR lane Host check', 'POST /body-budget/large/x'),
		['the request target check', 'POST /body-budget/a#b HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400],
		['the forbidden method check', 'TRACE /body-budget/x HTTP/1.1\r\nHost: 127.0.0.1\r\n', 405],
		['the repeated header check', 'POST /body-budget/x HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://a.test\r\nOrigin: http://b.test\r\n', 400],
		['the exact mount check', 'POST /healthz/__data.json HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400],
		['the resolved exact mount check', 'POST /x/../healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400],
		['the resolved admin prefix check', 'POST /x/../__realtime/body HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400],
		['the decoded exact mount check', 'POST /%68ealthz HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400],
		['the decoded admin prefix check', 'POST /%5f%5frealtime/body HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400],
		...(process.platform === 'win32' ? [['the reserved file name check', 'POST /body-budget/a:b HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400]] : []),
		['the auth lane origin check', 'POST /__ws/auth HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://elsewhere.test\r\n', 403],
		...hostChecks('the auth lane Host check', 'POST /__ws/auth', 'Sec-Fetch-Site: same-origin\r\n'),
		['the auth lane repeated header check', 'POST /__ws/auth HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://a.test\r\nOrigin: http://b.test\r\n', 400],
		['the auth lane method check', 'PUT /__ws/auth HTTP/1.1\r\nHost: 127.0.0.1\r\n', 405],
		// uWebSockets routes the request line as sent, so a lower-case post
		// reaches the auth path's refusal rather than its POST route.
		['the auth lane, for a request line spelling post', 'post /__ws/auth HTTP/1.1\r\nHost: 127.0.0.1\r\nSec-Fetch-Site: same-origin\r\n', 405],
		...['POST', 'GET', 'HEAD'].flatMap(method => [
			...hostChecks(`the admin lane Host check for ${method}`, `${method} /__realtime/body`),
			[`the admin lane URL check for ${method}`, `${method} /__realtime/body HTTP/1.1\r\nHost: [1:2:3]\r\n`, 400],
			[`the admin lane path check for ${method}`, `${method} /__realtime/../x HTTP/1.1\r\nHost: 127.0.0.1\r\n`, 400]
		]),
		['the admin lane target check', 'POST /__realtime/body#x HTTP/1.1\r\nHost: 127.0.0.1\r\n', 400],
		['the admin lane repeated header check', 'POST /__realtime/body HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://a.test\r\nOrigin: http://b.test\r\n', 400],
		['the admin lane method check', 'TRACE /__realtime/body HTTP/1.1\r\nHost: 127.0.0.1\r\n', 405]
	];
	it.each(refusals)('answers a refusal by %s with and without a body', async (_lane, head, status, host) => {
		if (host === 'bad host' && await nativeHostError(host) !== null) {
			for (const framing of ['Transfer-Encoding: chunked\r\n', 'Content-Length: 100\r\n', '', `Content-Length: ${DRAIN_ALLOWANCE + 1}\r\n`]) {
				const result = await raw(head + framing + '\r\n', [], 3000);
				expect(result.status, framing).toBe(status);
				expect(result.text, framing).toMatch(/\r\nconnection: close\r\n/i);
				expect(result.closed, framing).toBe(true);
			}
			return;
		}
		// Adapter refusals drain the body and keep the connection.
		for (const [framing, payload] of [
			['Transfer-Encoding: chunked\r\n', Buffer.concat([chunked(Buffer.alloc(16 * KiB)), Buffer.from('0\r\n\r\n')])],
			['Content-Length: 100\r\n', Buffer.alloc(100, 49)]
		]) {
			const conn = await wire();
			try {
				conn.socket.write(head + framing + '\r\n');
				conn.socket.write(payload.subarray(0, payload.length >> 1));
				await settle();
				expect(conn.text, framing).toBe('');
				// The rest, and a next request behind it in the same write.
				conn.socket.write(Buffer.concat([payload.subarray(payload.length >> 1), Buffer.from('GET /healthz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n')]));
				await until(() => conn.closed || statuses(conn.text).length === 2);
				expect(statuses(conn.text), framing).toEqual([status, 200]);
				expect(conn.text, framing).not.toMatch(/\r\nconnection: close\r\n/i);
				expect(conn.closed, framing).toBe(false);
			} finally { conn.socket.destroy(); }
		}
		const without = await raw(head + '\r\n');
		expect(without.status).toBe(status);
		expect(without.text).not.toMatch(/\r\nconnection: close\r\n/i);
		expect(without.closed).toBe(false);
		expect(without.after).toBe('');
		// A declared body past the drain limit is not read: the refusal goes
		// out at once and closes the connection.
		const past = await raw(head + `Content-Length: ${DRAIN_ALLOWANCE + 1}\r\n\r\n`);
		expect(past.status).toBe(status);
		expect(past.text).toMatch(/\r\nconnection: close\r\n/i);
		expect(past.closed).toBe(true);
	});

	// No Content-Length and no Transfer-Encoding: no body, so nothing is
	// unfinished when a Request that cannot be built is answered at once.
	it.each([
		['the SSR lane', 'X(Y /body-budget/large/x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'],
		['the auth lane', 'POST /__ws/auth HTTP/1.1\r\nHost: [1:2:3]\r\nSec-Fetch-Site: same-origin\r\n\r\n'],
		['the admin lane', 'X(Y /__realtime/body HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n']
	])('keeps the connection of a request without a body refused by %s', async (_lane, head) => {
		const result = await raw(head);
		expect(result.status).toBe(400);
		expect(result.text).not.toMatch(/\r\nconnection: close\r\n/i);
		expect(result.closed).toBe(false);
		expect(result.after).toBe('');
	});

	// SvelteKit's Node adapter gives a request without a length or chunked
	// framing, or with a zero length, a null body; so does every lane here.
	it.each([
		['the SSR lane', 'POST', '/body-budget/large/x?hasbody=1', ''],
		['the SSR lane', 'PUT', '/body-budget/large/x?hasbody=1', ''],
		['the SSR lane', 'DELETE', '/body-budget/large/x?hasbody=1', ''],
		['the auth lane', 'POST', '/__ws/auth?hasbody', 'Sec-Fetch-Site: same-origin\r\n'],
		['the admin lane', 'POST', '/__realtime/body?hasbody', ''],
		['the admin lane', 'PUT', '/__realtime/body?hasbody', ''],
		['the admin lane', 'DELETE', '/__realtime/body?hasbody', '']
	])('hands %s a null body for a %s that frames none', async (_lane, method, target, extra) => {
		for (const [framing, payload, expected] of [
			['Content-Length: 0\r\n', '', 'false'],
			['', '', 'false'],
			['Content-Length: 3\r\n', 'abc', 'true']
		]) {
			const result = await raw(`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${extra}${framing}\r\n${payload}`);
			expect(result.status, framing).toBe(200);
			expect(result.text.endsWith('\r\n\r\n' + expected), framing).toBe(true);
			expect(result.closed, framing).toBe(false);
			expect(result.after, framing).toBe('');
		}
	});

	it('sends one Connection header when it closes behind an application that set its own', async () => {
		await withHeldTimers(WAIT_LIMIT_MS, async (waits) => {
			const id = randomUUID();
			const conn = await wire();
			try {
				conn.socket.write(`POST /body-budget/large/video?ignore=1&connhdr=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
				conn.socket.write(chunked(Buffer.alloc(16 * KiB)));
				await until(() => entry(id)?.answered);
				await until(() => waits.size === 1);
				[...waits][0].fire();
				await until(() => conn.closed);
				expect(conn.text).toMatch(/^HTTP\/1\.1 200\b/);
				expect(headerBlock(conn.text).match(/^connection:.*$/gim)).toEqual(['Connection: close']);
			} finally { conn.socket.destroy(); }
		});
	});

	it('holds no more than its queue and the read in progress when the client paces its upload', async () => {
		const id = randomUUID();
		const total = 8 * MiB;
		const { request, response } = upload('/body-budget/large/video?hold=1&measure=1&id=' + id, { 'transfer-encoding': 'chunked' });
		request.setTimeout(60000);
		try {
			await until(() => entry(id)?.release);
			let written = 0;
			const writing = (async () => {
				const chunk = Buffer.alloc(16 * KiB, 70);
				while (written < total) { await write(request, chunk); written += chunk.byteLength; await pause(2); }
				request.end();
			})();
			writing.catch(() => {});
			// Small writes arrive a few at a time, so the read that crosses the
			// queue is small too; the pause then stalls the client.
			await stalled(() => written);
			expect(written).toBeLessThan(total);
			entry(id).release();
			await writing;
			expect(await response).toMatchObject({ status: 200, body: String(total) });
			const queued = entry(id).queued;
			expect(queued).toBeGreaterThanOrEqual(BODY_QUEUE);
			expect(queued).toBeLessThanOrEqual(BODY_QUEUE + 256 * KiB);
		} finally {
			entry(id)?.release?.();
			request.destroy();
		}
	}, 45000);

	it('keeps the signal live if the client disconnects after completing a discarded upload', async () => {
		const conn = await wire();
		const id = randomUUID();
		const body = Buffer.alloc(96 * KiB);
		try {
			conn.socket.write(`POST /body-budget/large/first?respondFirst=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${body.length}\r\n\r\n`);
			await until(() => conn.text.includes('started:'));
			await writeAll(conn, body);
			conn.socket.destroy();
			await until(() => entry(id)?.cancelled);
			expect(entry(id).aborted).toBe(false);
		} finally {
			entry(id)?.release?.();
			conn.socket.destroy();
		}
	});

	it.each([false, true])('respects request reader ownership while streaming the response (locked %s)', async (locked) => {
		const id = randomUUID();
		const agent = keepAlive();
		const size = 256 * KiB;
		let request;
		try {
			const outcome = await new Promise((resolve, reject) => {
				request = http.request(server.httpUrl + '/body-budget/large/first?respondFirst=1&id=' + id + (locked ? '&lockFirst=1' : ''),
					{ method: 'POST', headers: { origin: server.httpUrl, 'transfer-encoding': 'chunked' }, agent }, result => {
						let text = '';
						let sending = null;
						result.on('data', data => {
							text += data;
							if (sending) return;
							// The response has started: only now send the body,
							// which the application leaves unread until released.
							sending = (async () => {
								const started = Date.now();
								const chunk = Buffer.alloc(64 * KiB, 71);
								for (let sent = 0; sent < size; sent += chunk.byteLength) await write(request, chunk);
								const elapsed = Date.now() - started;
								request.end();
								await pause(200);
								entry(id).release?.();
								return { elapsed };
							})();
							sending.catch(reject);
						});
						result.once('end', async () => resolve({ text, ...(await sending) }));
						result.once('error', reject);
					});
				request.on('error', reject);
				request.flushHeaders();
			});
			expect(outcome.elapsed).toBeLessThan(5000);
			expect(outcome.text).toBe(locked ? 'started:' + size : 'started:error:Request body not read');
			if (locked) expect(entry(id).queued).toBe(size);
		} finally {
			entry(id)?.release?.();
			request?.destroy();
			agent.destroy();
		}
	}, 30000);

	it('keeps backpressure across pause limits and restarts the limit on every read', async () => {
		await withHeldTimers(PAUSE_LIMIT_MS, async (limits) => {
			const id = randomUUID();
			const agent = keepAlive();
			const chunk = Buffer.alloc(MiB, 72);
			const total = 3 * chunk.byteLength;
			const { request, response } = upload('/body-budget/large/cycle?step=1&id=' + id, { 'transfer-encoding': 'chunked' }, 'POST', agent);
			request.setTimeout(60000);
			try {
				request.write(chunk);
				await until(() => entry(id)?.step);
				// Send each block only after the previous pause is visible, so
				// socket buffer capacity cannot complete the body between pauses.
				await until(() => limits.size === 1);
				const first = [...limits][0];
				// One read resumes the socket and drops that limit; the next
				// pause starts a limit of its own.
				await entry(id).step();
				expect(entry(id).bytes).toBeGreaterThan(0);
				expect(limits.has(first)).toBe(false);
				request.write(chunk);
				await until(() => limits.size === 1);
				// That limit runs out: the socket is read again, and paused
				// again while the queue is still full.
				const second = [...limits][0];
				request.write(chunk);
				await settle();
				expect(limits.has(second)).toBe(true);
				second.fire();
				await until(() => limits.size === 1);
				expect(limits.has(second)).toBe(false);
				entry(id).release();
				request.end();
				expect(await response).toMatchObject({ status: 200, body: String(total) });
			} finally {
				entry(id)?.release?.();
				request.destroy();
				agent.destroy();
			}
		});
	}, 60000);

	// The wait is measured in what the client delivers: 160 KiB per period
	// starts the next one, and a period short of it ends the wait.
	it('restarts the wait of a held answer only once enough of the rest has come', async () => {
		await withHeldTimers(WAIT_LIMIT_MS, async (waits) => {
			const id = randomUUID();
			const conn = await wire();
			try {
				conn.socket.write(`POST /body-budget/large/x?nocontent=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
				conn.socket.write(chunked(Buffer.alloc(512)));
				await until(() => entry(id)?.answered);
				await until(() => waits.size === 1);
				const first = [...waits][0];
				// Less than a period's worth leaves the period running.
				conn.socket.write(chunked(Buffer.alloc(100 * KiB)));
				await settle();
				expect(waits.has(first)).toBe(true);
				// Past it, a new period starts, counted from nothing.
				conn.socket.write(chunked(Buffer.alloc(100 * KiB)));
				await until(() => !waits.has(first));
				expect(waits.size).toBe(1);
				const second = [...waits][0];
				conn.socket.write(chunked(Buffer.alloc(100 * KiB)));
				await settle();
				expect(waits.has(second)).toBe(true);
				// The rest arrives: the wait ends, and the answer keeps the connection.
				conn.socket.write('0\r\n\r\n');
				await until(() => conn.text.startsWith('HTTP/1.1 204'));
				expect(waits.size).toBe(0);
				await settle();
				expect(conn.closed).toBe(false);
			} finally { conn.socket.destroy(); }
		});
	});

	it('drops an answer that cannot close, with its connection, once the rest stops coming', async () => {
		await withHeldTimers(WAIT_LIMIT_MS, async (waits) => {
			const id = randomUUID();
			const inFlight = shared.counters.inFlightCount;
			const conn = await wire();
			try {
				conn.socket.write(`POST /body-budget/large/x?nocontent=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
				conn.socket.write(chunked(Buffer.alloc(512)));
				await until(() => entry(id)?.answered);
				await until(() => waits.size === 1);
				[...waits][0].fire();
				await until(() => conn.closed);
				expect(conn.text).toBe('');
				await until(() => shared.counters.inFlightCount === inFlight);
			} finally { conn.socket.destroy(); }
		});
	});

	it.each([
		['with Content-Length: 0', 'Content-Length: 0\r\n'],
		['without framing', '']
	])('leaves the signal of a POST %s alone when its client goes away', async (_case, framing) => {
		const id = randomUUID();
		const socket = net.connect(server.port, '127.0.0.1', () => {
			socket.write(`POST /body-budget/large/x?signal=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\n${framing}\r\n`);
		});
		socket.on('error', () => {});
		try {
			await until(() => entry(id)?.release);
			socket.destroy();
			await pause(500);
			// Its whole body had arrived: nothing it still runs is cut short.
			expect(entry(id).finished).toBe(false);
			entry(id).release();
			await until(() => entry(id).finished);
			expect(entry(id).aborted).toBe(false);
		} finally {
			entry(id)?.release?.();
			socket.destroy();
		}
	});

	it.each([
		['with Content-Length: 0', 'Content-Length: 0\r\n'],
		['without framing', '']
	])('leaves the signal of an admin POST %s alone when its client goes away', async (_case, framing) => {
		delete globalThis.__adminSignalAborted;
		const socket = net.connect(server.port, '127.0.0.1', () => {
			socket.write(`POST /__realtime/body?signal=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n${framing}\r\n`);
		});
		socket.on('error', () => {});
		await pause(100);
		socket.destroy();
		await until(() => globalThis.__adminSignalAborted !== undefined);
		expect(globalThis.__adminSignalAborted).toBe(false);
	});

	// Answers that cannot carry Connection: close wait for the unread rest,
	// so no remainder is left behind on a kept connection.
	it.each([
		['the auth lane implicit 204', '/__ws/auth?implicit&id=', 'Sec-Fetch-Site: same-origin\r\n', 204],
		['the auth lane Response 204', '/__ws/auth?nocontent&id=', 'Sec-Fetch-Site: same-origin\r\n', 204],
		['an SSR 204', '/body-budget/large/x?nocontent=1&id=', '', 204],
		['an SSR 304 without a length', '/body-budget/large/x?notmodified=&id=', '', 304],
		['the admin lane Response 204', '/__realtime/body?nocontent&id=', '', 204]
	])('holds %s until the unread body has arrived', async (_case, target, extra, status) => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST ${target}${id} HTTP/1.1\r\nHost: 127.0.0.1\r\n${extra}Transfer-Encoding: chunked\r\n\r\n`);
			conn.socket.write(chunked(Buffer.alloc(512)));
			await until(() => entry(id)?.answered);
			await settle();
			expect(conn.text).toBe('');
			conn.socket.write('0\r\n\r\n');
			await until(() => conn.text.startsWith(`HTTP/1.1 ${status}`));
			await settle();
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			expect(conn.closed).toBe(false);
		} finally { conn.socket.destroy(); }
	});

	it('holds the end of a streamed response until the unread body has arrived', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/x?streamed=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
			conn.socket.write(chunked(Buffer.alloc(16 * KiB)));
			await until(() => entry(id)?.answered);
			await settle();
			expect((conn.text.match(/part;/g) ?? []).length).toBe(2);
			expect(conn.text.endsWith('0\r\n\r\n')).toBe(false);
			conn.socket.write('0\r\n\r\n');
			await until(() => conn.text.endsWith('0\r\n\r\n'));
			await settle();
			expect(conn.closed).toBe(false);
		} finally { conn.socket.destroy(); }
	});

	it('hands the request state back when the client leaves a held answer', async () => {
		const id = randomUUID();
		const inFlight = shared.counters.inFlightCount;
		const signals = shared.requestSignals.size;
		const conn = await wire();
		conn.socket.write(`POST /body-budget/large/x?nocontent=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
		conn.socket.write(chunked(Buffer.alloc(512)));
		await until(() => entry(id)?.answered);
		await settle();
		expect(shared.counters.inFlightCount).toBe(inFlight + 1);
		const available = shared.statePool.length;
		conn.socket.resetAndDestroy();
		await until(() => shared.counters.inFlightCount === inFlight);
		expect(shared.requestSignals.size).toBe(signals);
		expect(shared.statePool.length).toBe(available + 1);
		expect(shared.statePool.every(state => state.body === null && state.signal === null)).toBe(true);
	});

	it('answers 413 in place of a held answer whose body passes its budget, once the rest has arrived', async () => {
		const id = randomUUID();
		const inFlight = shared.counters.inFlightCount;
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/capped?nocontent=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
			conn.socket.write(chunked(Buffer.alloc(512)));
			await until(() => entry(id)?.answered);
			await settle();
			expect(conn.text).toBe('');
			conn.socket.write(chunked(Buffer.alloc(300 * KiB)));
			// The request is done for the lane; the 413 waits on its own.
			await until(() => shared.counters.inFlightCount === inFlight);
			await settle();
			expect(conn.text).toBe('');
			conn.socket.write('0\r\n\r\n');
			await until(() => conn.text.endsWith('Content Too Large'));
			expect(statuses(conn.text)).toEqual([413]);
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			await nextOnSameConnection(conn);
		} finally { conn.socket.destroy(); }
	});

	// After any backpressure uWebSockets leaves the response's socket with no
	// timeout of its own, so only the adapter's bound ends this wait.
	it('closes a streamed response whose end waits for a body that stopped after backpressure', async () => {
		await withHeldTimers(WAIT_LIMIT_MS, async (waits) => {
			const id = randomUUID();
			const inFlight = shared.counters.inFlightCount;
			const signals = shared.requestSignals.size;
			const conn = await wire();
			try {
				// Read nothing, so the response backs up behind full socket buffers.
				conn.socket.pause();
				conn.socket.write(`POST /body-budget/large/x?flood=128&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100000\r\n\r\n` + 'a'.repeat(100));
				await until(() => entry(id)?.pulled > 0);
				const pulled = await stalled(() => entry(id).pulled);
				expect(pulled).toBeLessThan(128);
				// Now read everything: the writable events drain the response.
				conn.socket.resume();
				await until(() => entry(id).answered, 20000);
				await until(() => waits.size === 1);
				await settle();
				expect(conn.closed).toBe(false);
				expect(shared.counters.inFlightCount).toBe(inFlight + 1);
				[...waits][0].fire();
				await until(() => conn.closed);
				// Cut short, never ended as if complete.
				expect(conn.text.endsWith('0\r\n\r\n')).toBe(false);
				await until(() => shared.counters.inFlightCount === inFlight);
				expect(shared.requestSignals.size).toBe(signals);
			} finally { conn.socket.destroy(); }
		});
	}, 60000);

	// Rebuilding a Request locks the original body and reads one chunk of it.
	// The answer waits for the rest, and closes the connection once it is
	// clear the rest is not coming or not read.
	it('closes behind a rebuilt request whose body nobody reads when the client waits for the answer', async () => {
		await withHeldTimers(WAIT_LIMIT_MS, async (waits) => {
			const id = randomUUID();
			const conn = await wire();
			try {
				conn.socket.write(`POST /body-budget/large/x?rebuild=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n` +
					'4000\r\n' + 'a'.repeat(16 * KiB) + '\r\n');
				await until(() => entry(id)?.rebuilt);
				await until(() => waits.size === 1);
				await settle();
				expect(conn.text).toBe('');
				[...waits][0].fire();
				await until(() => conn.text.includes('refused'));
				expect(conn.text).toMatch(/^HTTP\/1\.1 403\b/);
				expect(conn.text).toMatch(/\r\nconnection: close\r\n/i);
				await until(() => conn.closed);
				conn.socket.write('0\r\n\r\n');
				expect(await entry(id).rebuilt.arrayBuffer().then(() => 'read in full', error => 'failed: ' + error.message)).toBe('failed: Request body not read');
			} finally { conn.socket.destroy(); }
		});
	});

	it('answers a rebuilt request whose body nobody reads once the client has sent the rest', async () => {
		await withHeldTimers(PAUSE_LIMIT_MS, async (limits) => {
			const id = randomUUID();
			const conn = await wire();
			try {
				conn.socket.write(`POST /body-budget/large/x?rebuild=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n` +
					'4000\r\n' + 'a'.repeat(16 * KiB) + '\r\n');
				await until(() => entry(id)?.answered);
				// The queue fills and the socket pauses under a reader that takes
				// nothing; the pause runs out with nothing taken, so it has stopped.
				conn.socket.write(chunked(Buffer.alloc(64 * KiB)));
				await until(() => limits.size === 1);
				await settle();
				expect(conn.text).toBe('');
				[...limits][0].fire();
				expect(await entry(id).rebuilt.arrayBuffer().then(() => 'read in full', error => 'failed: ' + error.message)).toBe('failed: Request body not read');
				// The rest is discarded, and the answer waits for it.
				conn.socket.write(chunked(Buffer.alloc(64 * KiB)));
				await settle();
				expect(conn.text).toBe('');
				conn.socket.write('0\r\n\r\n');
				await until(() => conn.text.endsWith('refused'));
				expect(conn.text).toMatch(/^HTTP\/1\.1 403\b/);
				expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
				await nextOnSameConnection(conn);
			} finally { conn.socket.destroy(); }
		});
	});

	// A reader that took what it wanted and stopped: its answer waits, the
	// socket stays paused under it, and a pause limit with nothing taken fails
	// the read. The rest is then discarded, and the answer waits for it.
	it('discards the rest behind a reader that stopped once a pause runs out with nothing read', async () => {
		await withHeldTimers(PAUSE_LIMIT_MS, async (limits) => {
			const id = randomUUID();
			const conn = await wire();
			try {
				conn.socket.write(`POST /body-budget/large/x?stopped=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
				let written = 0;
				const writing = (async () => {
					const chunk = chunked(Buffer.alloc(64 * KiB, 73));
					while (written < 8 * MiB && !conn.closed) {
						await new Promise(resolve => conn.socket.write(chunk, resolve));
						written += 64 * KiB;
					}
				})();
				writing.catch(() => {});
				await until(() => entry(id)?.release);
				await stalled(() => written);
				expect(limits.size).toBe(1);
				entry(id).release();
				await until(() => entry(id).answered);
				await settle();
				expect(conn.text).toBe('');
				[...limits][0].fire();
				expect(await entry(id).reader.read().then(() => 'read', error => error.message)).toBe('Request body not read');
				await writing;
				expect(written).toBe(8 * MiB);
				expect(conn.text).toBe('');
				conn.socket.write('0\r\n\r\n');
				await until(() => conn.text.endsWith('stopped'));
				expect(conn.text).toMatch(/^HTTP\/1\.1 200\b/);
				expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
				await nextOnSameConnection(conn);
			} finally { entry(id)?.release?.(); conn.socket.destroy(); }
		});
	});

	// A response under way cannot be paused under, so a body whose reader
	// stopped is failed once a read pass leaves its queue full, and the end of
	// that response waits for the rest to be discarded.
	it('fails the body of a streamed response its reader stopped reading, and ends the response once the rest arrived', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/x?streamedstopped=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`);
			conn.socket.write(chunked(Buffer.alloc(512)));
			await until(() => entry(id)?.answered);
			conn.socket.write(chunked(Buffer.alloc(128 * KiB)));
			expect(await entry(id).reader.closed.then(() => 'complete', error => error.message)).toBe('Request body not read');
			await settle();
			expect(conn.text.endsWith('0\r\n\r\n')).toBe(false);
			conn.socket.write('0\r\n\r\n');
			await until(() => conn.text.endsWith('0\r\n\r\n'));
			await settle();
			expect(conn.closed).toBe(false);
		} finally { conn.socket.destroy(); }
	});

	it('answers 413 when a body passes its budget while its early answer waits, and keeps serving', async () => {
		const id = randomUUID();
		const agent = keepAlive();
		const { request, response } = upload('/body-budget/large/capped?background=1&id=' + id, { 'transfer-encoding': 'chunked' }, 'POST', agent);
		try {
			await write(request, Buffer.alloc(16 * KiB));
			await until(() => entry(id)?.answered);
			for (let i = 0; i < 8 && !request.destroyed; i++) request.write(Buffer.alloc(64 * KiB));
			request.end();
			const result = await response;
			expect(result.status).toBe(413);
			expect(result.headers.connection).not.toBe('close');
			await until(() => entry(id).finished);
			expect(entry(id).error).toBe('Payload too large');
		} finally { request.destroy(); agent.destroy(); }
		await stillServing();
	});

	it('discards the rest of a body its reader cancelled and keeps the connection', async () => {
		const id = randomUUID();
		const head = `POST /body-budget/large/x?lockcancel=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n`;
		const result = await raw(head, [chunked(Buffer.alloc(16 * KiB)), '0\r\n\r\n']);
		expect(result.status).toBe(200);
		expect(result.closed).toBe(false);
		expect(result.after).toBe('');
	});

	it.each([
		['chunked', 'Transfer-Encoding: chunked', chunked(Buffer.alloc(100)), '0\r\n\r\n'],
		['large declared', 'Content-Length: 100000', Buffer.alloc(100), Buffer.alloc(100000 - 100)]
	])('answers a held answer after its %s reader cancels once the rest has arrived', async (_case, framing, payload, rest) => {
		const id = randomUUID();
		const inFlight = shared.counters.inFlightCount;
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/x?stopped=1&unread=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\n${framing}\r\n\r\n`);
			conn.socket.write(payload);
			await until(() => entry(id)?.release);
			entry(id).release();
			await until(() => entry(id).answered);
			await settle();
			expect(conn.text).toBe('');
			await entry(id).reader.cancel();
			await settle();
			expect(conn.text).toBe('');
			conn.socket.write(rest);
			await until(() => conn.text.endsWith('stopped'));
			expect(conn.text).toMatch(/^HTTP\/1\.1 200\b/);
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			await until(() => shared.counters.inFlightCount === inFlight);
			await nextOnSameConnection(conn);
		} finally { entry(id)?.release?.(); conn.socket.destroy(); }
	});

	it('keeps waiting for a small declared body after its held reader cancels', async () => {
		const id = randomUUID();
		const conn = await wire();
		try {
			conn.socket.write(`POST /body-budget/large/x?stopped=1&unread=1&id=${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 200\r\n\r\n` + 'a'.repeat(100));
			await until(() => entry(id)?.release);
			entry(id).release();
			await until(() => entry(id).answered);
			await settle();
			await entry(id).reader.cancel();
			await settle();
			expect(conn.text).toBe('');
			conn.socket.write('b'.repeat(100));
			await until(() => conn.text.endsWith('stopped'));
			expect(conn.text).toMatch(/^HTTP\/1\.1 200\b/);
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			expect(conn.closed).toBe(false);
		} finally { entry(id)?.release?.(); conn.socket.destroy(); }
	});

	// Every answer that can carry the close flag waits for an unread body
	// still coming and keeps the connection, as it does behind a body that
	// arrived in full.
	it.each([
		['an SSR response', 'POST /body-budget/large/x?ignore=1', 200],
		['an SSR redirect without a body', 'POST /body-budget/large/x?redirect=1', 303],
		['an SSR 304 with a declared length', 'POST /body-budget/large/x?notmodified=5', 304],
		['an SSR empty stream', 'POST /body-budget/large/x?empty=1', 200],
		['an SSR locked response body', 'POST /body-budget/large/x?locked=1', 500],
		['an SSR network error response', 'POST /body-budget/large/x?neterror=1', 500],
		['the auth lane 401', 'POST /__ws/auth?deny', 401],
		['the auth lane Response without a body', 'POST /__ws/auth?redirect', 303],
		['the auth lane Response', 'POST /__ws/auth?respond', 200],
		['the auth lane Response with its own Connection header', 'POST /__ws/auth?conn', 200],
		['the auth lane failure', 'POST /__ws/auth?throw', 500],
		['the admin lane Response', 'POST /__realtime/body?respond', 200],
		['the admin lane Response without a body', 'POST /__realtime/body?redirect', 303],
		['the admin lane Response with its own Connection header', 'POST /__realtime/body?conn', 200],
		['the admin lane non-Response', 'POST /__realtime/body?bad', 500],
		['the admin lane Response whose body fails', 'POST /__realtime/body?badbody', 500],
		['the admin lane failure', 'POST /__realtime/body?throw', 500]
	])('answers %s once a body still coming has arrived', async (_case, line, status) => {
		const head = `${line} HTTP/1.1\r\nHost: 127.0.0.1\r\nSec-Fetch-Site: same-origin\r\n`;
		const conn = await wire();
		try {
			conn.socket.write(head + 'Transfer-Encoding: chunked\r\n\r\n');
			conn.socket.write(chunked(Buffer.alloc(512)));
			await pause(100);
			expect(conn.text).toBe('');
			conn.socket.write('0\r\n\r\n');
			await until(() => statuses(conn.text).length === 1);
			expect(statuses(conn.text)).toEqual([status]);
			expect(conn.text).not.toMatch(/\r\nconnection: close\r\n/i);
			await settle();
			expect(conn.closed).toBe(false);
		} finally { conn.socket.destroy(); }
		const arrived = await raw(head + 'Content-Length: 5\r\n\r\n12345');
		expect(arrived.status).toBe(status);
		expect(arrived.text).not.toMatch(/\r\nconnection: close\r\n/i);
		expect(arrived.closed).toBe(false);
		expect(arrived.after).toBe('');
		const chunkedArrived = await raw(head + 'Transfer-Encoding: chunked\r\n\r\n5\r\n12345\r\n0\r\n\r\n');
		expect(chunkedArrived.status).toBe(status);
		expect(chunkedArrived.text).not.toMatch(/\r\nconnection: close\r\n/i);
		expect(chunkedArrived.closed).toBe(false);
		expect(chunkedArrived.after).toBe('');
	});

	it.each([
		['the auth lane', 'POST /__ws/auth'],
		['the admin lane', 'POST /__realtime/body']
	])('refuses a declared body over the budget of %s once it has arrived, and closes past the drain limit', async (_case, line) => {
		const head = `${line} HTTP/1.1\r\nHost: 127.0.0.1\r\nSec-Fetch-Site: same-origin\r\n`;
		const drained = await raw(head + 'Content-Length: 2000\r\n\r\n', [Buffer.alloc(2000)]);
		expect(drained.status).toBe(413);
		expect(drained.text).not.toMatch(/\r\nconnection: close\r\n/i);
		expect(drained.closed).toBe(false);
		expect(drained.after).toBe('');
		// 1 KiB budget: past it and the allowance, nothing is read.
		const past = await raw(head + `Content-Length: ${KiB + DRAIN_ALLOWANCE + 1}\r\n\r\n`);
		expect(past.status).toBe(413);
		expect(past.closed).toBe(true);
	});

	// Last: it stops the server under the remaining requests.
	it('forgets a paused socket that is closed under it', async () => {
		const id = randomUUID();
		const { request } = upload('/body-budget/large/video?signal=1&id=' + id, { 'transfer-encoding': 'chunked' });
		try {
			await until(() => entry(id)?.release);
			for (let i = 0; i < 16; i++) request.write(Buffer.alloc(64 * KiB));
			await pause(300);
			// Stopping closes the application's sockets, and uWS reports the
			// close to the abort callback. Touching the response it has just
			// invalidated would throw out of that callback before it aborts the
			// request signal.
			const stopping = server;
			server = null;
			await stopping.stop();
			await until(() => entry(id).finished, 2000);
			expect(entry(id).aborted).toBe(true);
		} finally {
			entry(id)?.release?.();
			request.destroy();
		}
	});
});
