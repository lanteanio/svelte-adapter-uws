// How many small messages a second one worker hands to everybody who reads a
// topic, and how late, by the place they are published from: the message hook
// (`message`), a message hook that also answers its sender (`ack`), a timer, an
// HTTP handler and a subscribe hook. Real built servers, real sockets, a fixed
// rate whatever the server answers (open arrival); the time of a message runs
// from the moment it was due.
//
//   node bench/hook-publish/run.mjs old=<build> new=<build> again=<old build> bun=<build>@<path to bun>
//
// A build is what `npx vite build` leaves for the app beside this file, see
// bench/README.md. After an @ stands the program that starts it, when that is not
// this Node. The builds take turns in every round; the same one twice shows the
// noise. The first seconds of a step count with it, so compare p99 only in steps
// of several seconds. From the environment:
//
//   SOURCES=message,ack,timer,http,subscribe  RATES=1000,...,128000  ROUNDS=3
//   TOPICS=1  how many topics the messages go to in turn; every reader is on all of them
//   RECEIVERS=50 SENDERS=4 BYTES=100 SECONDS=2 WARM=3
//   READERS=3 READING=50  processes that read, and how many connections of each are checked
//   SERVER_PREFIX='taskset -c 4'  LOAD_PREFIX='taskset -c 5-7'  SERVER_LOG=<file>  PORT=9145
//   CAPS=batch,batch.hoist:1  what the readers announce; nothing, like a plain WebSocket, without it
//   PERF=1  adds what one delivered message costs: system calls that write, and
//           instructions in the process and in the kernel (Linux, perf, root)

import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const { env } = process;
const list = (text, fallback) => (text ?? fallback).split(',');
const RECEIVERS = Number(env.RECEIVERS ?? 50), SENDERS = Number(env.SENDERS ?? 4), BYTES = Number(env.BYTES ?? 100);
const SECONDS = Number(env.SECONDS ?? 2), WARM = Number(env.WARM ?? 3), ROUNDS = Number(env.ROUNDS ?? 3), READERS = Number(env.READERS ?? 3), READING = Number(env.READING ?? 50), PORT = Number(env.PORT ?? 9145);
const TOPICS = Number(env.TOPICS ?? 1);
const micros = () => { const [seconds, nanos] = process.hrtime(); return seconds * 1e6 + nanos / 1e3; };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One bucket per percent of a time in microseconds.
const bucket = (time) => time <= 1 ? 0 : Math.min(2599, Math.round(Math.log(time) * 100));
function percentile(counts, share) {
	let left = counts.reduce((sum, count) => sum + count, 0) * share;
	for (let i = 0; i < counts.length; i++) if (counts[i] > 0 && (left -= counts[i]) <= 0) return Math.exp(i / 100) / 1000;
	return NaN;
}

function frame(text) {
	const body = Buffer.from(text), long = body.length >= 126;
	const head = long ? Buffer.from([0x81, 254, body.length >> 8, body.length & 255, 0, 0, 0, 0]) : Buffer.from([0x81, 128 | body.length, 0, 0, 0, 0]);
	return Buffer.concat([head, body]);
}

const EMPTY = Buffer.alloc(0), pool = Buffer.allocUnsafe(1048576);

/** A WebSocket without a library: that would take more time here than the server needs to send. */
function open(onFrame) {
	return new Promise((resolve, reject) => {
		let rest = EMPTY, ready = false;
		// One buffer for all: what is left of a frame is copied below.
		const onread = { buffer: pool, callback(length, buffer) { read(buffer.subarray(0, length)); return true; } };
		const socket = net.connect({ port: PORT, host: '127.0.0.1', noDelay: true, onread }, () => socket.write(
			`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
			'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'));
		socket.on('error', reject);
		socket.on('close', () => { socket.gone = true; });
		const read = (chunk) => {
			if (socket.unread) return;
			const bytes = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
			let at = 0;
			if (!ready) {
				const end = bytes.indexOf('\r\n\r\n');
				if (end === -1) { rest = Buffer.from(bytes); return; }
				if (bytes.toString('latin1', 9, 12) !== '101') { reject(new Error(bytes.toString('latin1', 0, end))); return; }
				ready = true;
				at = end + 4;
				resolve(socket);
			}
			const time = micros();
			while (bytes.length - at >= 4) {
				let size = bytes[at + 1], body = at + 2;
				if (size === 126) { size = bytes.readUInt16BE(body); body += 2; }
				else if (size === 127) { if (bytes.length - at < 10) break; size = Number(bytes.readBigUInt64BE(body)); body += 8; }
				if (body + size > bytes.length) break;
				if ((bytes[at] & 15) === 8) socket.code = bytes.readUInt16BE(body);
				else onFrame?.(bytes, body, size, socket, time);
				at = body + size;
			}
			rest = at === bytes.length ? EMPTY : Buffer.from(bytes.subarray(at));
		};
	});
}

// ---- what reads -----------------------------------------------------------
async function readers(count) {
	let first = 0, expected = 0, counts = new Uint32Array(2600), frames = 0, disordered = 0, last = 0, offset = -1, tail = -1;
	const MARK = Buffer.from('"n":"'), SEQ = Buffer.from('"seq":'), EVENTS = Buffer.from('"events":[');
	const digits = (bytes, at, length) => { let value = 0; for (let i = at; i < at + length; i++) value = value * 10 + bytes[i] - 48; return value; };
	// Some read what they get, spread over the order they joined in, the others only
	// take it: a thousand that read would need more processors than the server.
	const every = Math.max(1, Math.floor(count / READING));
	const sockets = await Promise.all(Array.from({ length: count }, async (_, i) => {
		let joined;
		const subscribed = new Promise((resolve) => { joined = resolve; });
		// All events have one length up to their sequence number: `offset` is where
		// the number of the message stands in an event, `tail` the sequence number.
		const socket = await open((bytes, at, size, own, time) => {
			const end = at + size;
			if (offset === -1) {
				const found = bytes.subarray(at, end).indexOf(MARK);
				if (found === -1) { if (bytes.toString('latin1', at, end).includes('"subscribed"')) joined(); return; }
				offset = found;
				tail = bytes.subarray(at, end).indexOf(SEQ);
			}
			let next = at;
			// A frame for a client that knows `batch`: {"type":"batch",...,"events":[event,event,...]}
			if (bytes[at + 3] === 0x79) {
				const list = bytes.subarray(at, at + 200).indexOf(EVENTS);
				if (list === -1) return;
				next = at + list + EVENTS.length;
			}
			while (next < end - 20) {
				let hoisted = 0;
				if (next + offset + 5 > end || bytes.compare(MARK, 0, 5, next + offset, next + offset + 5) !== 0) {
					const found = bytes.subarray(next, end).indexOf(MARK);
					if (found === -1) return;
					hoisted = found - offset;
				}
				const head = next + offset + hoisted, n = digits(bytes, head + 5, 12);
				// The sequence number of the topic says whether all came, and in order.
				let digit = next + tail + hoisted + 6, seq = 0;
				for (; bytes[digit] > 47 && bytes[digit] < 58; digit++) seq = seq * 10 + bytes[digit] - 48;
				if (n >= first) {
					const topic = n % TOPICS;
					if (own.seqs[topic] !== undefined && seq !== own.seqs[topic] + 1) disordered++;
					own.seqs[topic] = seq;
					frames++;
					counts[bucket(time - digits(bytes, head + 24, 16))]++;
					last = time;
				}
				// Behind it stands the epoch, or the end.
				next = digit;
				while (next < end && bytes[next] !== 0x7d) next++;
				next += 2;
			}
		});
		if (env.CAPS) socket.write(frame(JSON.stringify({ type: 'hello', wireRevision: 1, caps: env.CAPS.split(',') })));
		socket.seqs = [];
		for (let i = 1; i < TOPICS; i++) socket.write(frame(`{"type":"subscribe","topic":"bench${i}"}`));
		socket.write(frame(`{"type":"subscribe","topic":"bench${TOPICS > 1 ? 0 : ''}","ref":1}`));
		await subscribed;
		socket.unread = i % every !== 0;
		return socket;
	}));
	const reading = Math.ceil(count / every);
	process.on('message', async (order) => {
		if (order.expect) {
			({ first, count: expected } = order.expect);
			counts = new Uint32Array(2600);
			frames = disordered = 0;
			for (const socket of sockets) socket.seqs = [];
			process.send({ ok: true });
		} else {
			const until = micros() + order.wait * 1e6;
			while (frames < expected * reading && micros() < until && !sockets.some((socket) => socket.gone)) await sleep(10);
			process.send({ last, counts: [...counts], missing: expected * reading - frames, reading, disordered, gone: sockets.filter((socket) => socket.gone).length });
		}
	});
	process.send({ ok: true });
}

// ---- what sends -----------------------------------------------------------
async function sender(source) {
	let answer;
	const control = await open((bytes, at, size) => {
		const text = bytes.toString('latin1', at, at + size);
		if (text.includes('"cpu"')) answer(JSON.parse(text).data);
	});
	const cpu = () => new Promise((resolve) => { answer = resolve; control.write(frame('{"cmd":"cpu"}')); });
	const http = source === 'http';
	const sockets = http ? [] : await Promise.all(Array.from({ length: SENDERS }, () => open()));
	const idle = [], waiting = [];
	if (http) for (let i = 0; i < 64; i++) {
		const socket = net.connect({ port: PORT, host: '127.0.0.1', noDelay: true });
		socket.on('data', (chunk) => {
			if (!chunk.includes('204')) console.error('an answer that is not 204: ' + chunk.toString('latin1', 0, 300));
			if (waiting.length > 0) socket.write(waiting.shift()); else idle.push(socket);
		});
		socket.on('close', () => { console.error('the server closed an HTTP connection'); });
		idle.push(socket);
	}
	// V8 keeps every string of up to ten characters that JSON.parse meets, so a number is longer.
	const text = (n, due) => {
		const end = TOPICS > 1 ? `","to":"bench${n % TOPICS}"}` : '"}';
		const head = `{"n":"${String(n).padStart(12, '0')}","t":"${String(Math.round(due)).padStart(16, '0')}",` + (source === 'ack' ? '"ack":1,' : '') + '"p":"';
		return head + 'x'.repeat(Math.max(0, BYTES - head.length - end.length)) + end;
	};
	const write = (n, due, grouped) => {
		if (http) {
			const body = text(n, due);
			const request = `POST /publish HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nOrigin: http://127.0.0.1:${PORT}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
			// In turn: the server closes a connection that is idle for ten seconds.
			const socket = idle.shift();
			if (socket) socket.write(request); else waiting.push(request);
			return;
		}
		const own = grouped[n % sockets.length];
		if (source !== 'subscribe') { own.push(frame(text(n, due))); return; }
		const topic = `join:${String(n).padStart(12, '0')}:${String(Math.round(due)).padStart(16, '0')}:${'x'.repeat(BYTES - 51)}`;
		own.push(frame(`{"type":"subscribe","topic":"${topic}","ref":1}`), frame(`{"type":"unsubscribe","topic":"${topic}"}`));
	};
	process.on('message', async (order) => {
		if (order === 'cpu') { process.send(await cpu()); return; }
		const { first, rate, count } = order;
		if (source === 'timer') {
			control.write(frame(JSON.stringify({ cmd: 'timer', now: micros(), rate, every: 10, count, first, pad: 'x'.repeat(BYTES - 51) })));
			await sleep(count / rate * 1000);
		} else {
			const start = micros() + 5000;
			for (let n = 0; n < count;) {
				const grouped = sockets.map(() => []);
				for (const time = micros(); n < count && start + n * 1e6 / rate <= time; n++) write(first + n, start + n * 1e6 / rate, grouped);
				grouped.forEach((frames, i) => { if (frames.length > 0) sockets[i].write(frames.length === 1 ? frames[0] : Buffer.concat(frames)); });
				await new Promise((resolve) => setImmediate(resolve));
			}
			for (let i = 0; http && idle.length < 64 && i < 400; i++) await sleep(10);
			if (http && idle.length < 64) console.error(`${waiting.length + 64 - idle.length} requests without an answer`);
		}
		process.send({ ok: true });
	});
	process.send(await cpu());
}

// ---- what compares --------------------------------------------------------
/** @type {Set<import('node:child_process').ChildProcess>} */
const running = new Set();
process.on('exit', () => { for (const child of running) child.kill('SIGKILL'); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

const run = (prefix, runtime, args, options) => {
	const words = [...(prefix ? prefix.split(' ') : []), runtime, ...args];
	const child = spawn(words[0], words.slice(1), options);
	running.add(child);
	child.on('exit', () => running.delete(child));
	return child;
};
const ask = (child, order) => new Promise((resolve, reject) => {
	const exited = (code) => reject(new Error('a load process ended with ' + code));
	child.once('exit', exited);
	child.once('message', (answer) => { child.off('exit', exited); resolve(answer); });
	if (order !== undefined) child.send(order);
});

async function measure({ build, runtime }, source, rates) {
	const log = env.SERVER_LOG ? openSync(env.SERVER_LOG, 'a') : 'ignore';
	const server = run(env.SERVER_PREFIX, runtime, [path.join(build, 'index.js')], {
		env: { ...env, PORT: String(PORT), HOST: '127.0.0.1', ORIGIN: `http://127.0.0.1:${PORT}` }, stdio: ['ignore', log, log]
	});
	const load = (...args) => run(env.LOAD_PREFIX, process.execPath, [self, ...args], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
	const children = [];
	const rows = [];
	try {
		for (let tries = 0; ; tries++) {
			const up = await new Promise((resolve) => net.connect(PORT, '127.0.0.1').on('connect', function () { this.destroy(); resolve(true); }).on('error', () => resolve(false)));
			if (server.exitCode !== null) throw new Error('the server of ' + build + ' ended; is port ' + PORT + ' in use?');
			if (up) break;
			if (tries === 200) throw new Error('the server of ' + build + ' did not start');
			await sleep(50);
		}
		for (let i = 0; i < READERS; i++) children.push(load('readers', String(Math.ceil((RECEIVERS - i) / READERS))));
		await Promise.all(children.map((child) => ask(child)));
		const sending = load('sender', source);
		children.push(sending);
		const { pid } = await ask(sending);
		const reading = children.slice(0, READERS);
		let next = 1;
		// The first step warms up.
		for (const [step, rate] of [rates[0], ...rates].entries()) {
			const seconds = step === 0 ? WARM : SECONDS, count = Math.round(rate * seconds);
			await Promise.all(reading.map((child) => ask(child, { expect: { first: next, count } })));
			const before = await ask(sending, 'cpu');
			const trace = env.PERF ? spawn('perf', ['stat', '-x', ',', '-e', ['sendto', 'sendmsg', 'write', 'writev'].map((name) => 'syscalls:sys_enter_' + name).join() + ',instructions:u,instructions:k', '-p', String(pid)], { stdio: ['ignore', 'ignore', 'pipe'] }) : null;
			let traced = '';
			trace?.stderr.on('data', (chunk) => { traced += chunk; });
			if (trace) await sleep(200);
			const started = micros();
			await ask(sending, { first: next, rate, count });
			const answers = await Promise.all(reading.map((child) => ask(child, { wait: 4 })));
			const took = (Math.max(...answers.map((answer) => answer.last)) - started) / 1e6;
			if (trace) { trace.kill('SIGINT'); await new Promise((resolve) => trace.on('close', resolve)); }
			const gone = answers.reduce((sum, answer) => sum + answer.gone, 0);
			const after = gone > 0 ? null : await ask(sending, 'cpu');
			next += count;
			const counts = new Float64Array(2600);
			for (const answer of answers) answer.counts.forEach((value, i) => { counts[i] += value; });
			const sum = (key) => answers.reduce((total, answer) => total + answer[key], 0);
			const perDelivery = (event) => trace ? traced.split('\n').filter((line) => line.includes(event)).reduce((total, line) => total + (Number(line.split(',')[0]) || 0), 0) / (count * RECEIVERS) : NaN;
			rows.push({
				rate, p50: percentile(counts, 0.5), p99: percentile(counts, 0.99),
				carried: Math.min(rate, (count - sum('missing') / sum('reading')) / Math.max(seconds, took - 0.01)),
				cpu: after === null ? NaN : (after.user + after.system - before.user - before.system) / count,
				writes: perDelivery('sys_enter'), user: perDelivery('instructions:u'), kernel: perDelivery('instructions:k'),
				missing: sum('missing'), disordered: sum('disordered'), gone
			});
			if (step > 0 && (sum('missing') > 0 || gone > 0 || rows.at(-1).carried < rate * 0.7)) break;
		}
	} finally {
		for (const child of children) child.kill('SIGKILL');
		const ended = new Promise((resolve) => server.on('close', resolve));
		server.kill('SIGKILL');
		await ended;
	}
	return rows.slice(1);
}

async function main() {
	const arms = process.argv.slice(2).map((text) => {
		const [name, target] = text.split('='), [build, runtime] = target.split('@');
		return { name, build: path.resolve(build), runtime: runtime ?? process.execPath };
	});
	const rates = list(env.RATES, '1000,2000,4000,8000,16000,32000,64000,128000').map(Number);
	console.log(`${RECEIVERS} readers, ${BYTES} bytes, ${SENDERS} senders, ${SECONDS} s a step, ${ROUNDS} rounds, Node ${process.version}`);
	for (const source of list(env.SOURCES, 'message,ack,timer,http,subscribe')) {
		const results = new Map(arms.map((arm) => [arm, []]));
		for (let round = 0; round < ROUNDS; round++) {
			for (let i = 0; i < arms.length; i++) {
				const arm = arms[(i + round) % arms.length];
				results.get(arm).push(await measure(arm, source, rates));
			}
		}
		console.log(`\npublished from: ${source}\n` + ['rate/s', 'arm', 'carried/s', 'p50 ms', 'p99 ms', 'CPU us/msg', 'not delivered', 'out of order', ...(env.PERF ? ['writes/delivery', 'instructions', 'in the kernel'] : [])].join(' | '));
		const middle = (values, digits) => {
			const sorted = values.filter((value) => !Number.isNaN(value)).sort((a, b) => a - b);
			if (sorted.length === 0) return '-';
			const [low, mid, high] = [sorted[0], sorted[sorted.length >> 1], sorted.at(-1)].map((value) => value.toFixed(digits));
			return low === high ? mid : `${mid} (${low}-${high})`;
		};
		rates.forEach((rate, step) => {
			for (const arm of arms) {
				const rows = results.get(arm).map((round) => round[step]).filter(Boolean);
				if (rows.length === 0) { console.log(`${rate} | ${arm.name} | stopped before`); continue; }
				const take = (key, digits) => middle(rows.map((row) => row[key]), digits);
				console.log([rate, arm.name, take('carried', 0), take('p50', 3), take('p99', 3), take('cpu', 1), take('missing', 0), take('disordered', 0), ...(env.PERF ? [take('writes', 3), take('user', 0), take('kernel', 0)] : [])].join(' | '));
			}
		});
	}
}

if (process.argv[2] === 'readers') await readers(Number(process.argv[3]));
else if (process.argv[2] === 'sender') await sender(process.argv[3]);
else await main();
