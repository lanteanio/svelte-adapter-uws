// Every path that is measured. One entry says who connects, what is sent and
// what has to come back. The runner and the load processes both read this file.
//
//   name, group   the row in the table
//   build         which build of the app answers: plain, hooks or deflate
//   env           extra environment of the server
//   only, without adapters or servers that take part, or do not
//   connections   how many clients take part
//   hello(i)      what client i sends first. A frame with a "ref" is answered.
//   warm          seconds to run first
//   again         how much of a measurement to run before each one, 1 by default
//   until         a piece of the frame that makes a client ready, if not those answers
//
// Without `fan` every client asks, waits for the answer and asks again:
//   http          the request, or a function that builds request number n
//   send(i, n, t) the frame of client i for piece of work n
//   expect        data frames that answer it, 1 by default
//   asking        only so many of the clients ask, the others are just there
//
// With `fan` a few senders work at a fixed `rate` and everybody else reads:
//   senders       how many, 1 by default
//   per           messages that one piece of work makes, 1 by default
//   frames        data frames each reader gets for it, `per` by default
//   free          the server may put messages together, so nobody counts them

import { clientFrame, digits } from './lib.mjs';

const text = (/** @type {object} */ value) => clientFrame(JSON.stringify(value));
const fill = (/** @type {number} */ bytes) => 'x'.repeat(bytes);
const subscribe = (/** @type {string} */ topic, ref = 1) => JSON.stringify({ type: 'subscribe', topic, ref });
const batchCapable = '{"type":"hello","caps":["batch"]}';
const reads = { hello: () => [subscribe('bench')] };
/** A message of about `bytes` bytes that carries its number and its time. */
const message = (/** @type {string} */ op, /** @type {number} */ bytes, more = {}) =>
	(/** @type {number} */ _i, /** @type {number} */ n, /** @type {string} */ t) => text({ op, n: digits(n, 8), t, p: fill(Math.max(1, bytes - 60)), ...more });

const raw = clientFrame(JSON.stringify({ op: 'raw', p: fill(100 - 17) }));
const rawLarge = clientFrame(JSON.stringify({ op: 'raw', p: fill(65536 - 17) }));
const binary = clientFrame(Buffer.alloc(100, 7), 2), binaryLarge = clientFrame(Buffer.alloc(65536, 7), 2);
const quiet = text({ op: 'none', p: fill(80) });
const browser = 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8\r\nAccept-Encoding: gzip, deflate, br, zstd\r\n' +
	'Accept-Language: en-US,en;q=0.9\r\nUser-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36\r\n';
const many = Array.from({ length: 24 }, (_, i) => `X-Header-${i}: value-${i}-${fill(20)}\r\n`).join('');

/** @type {any[]} */
const http = [
	{ name: 'static file, 1 KB', http: { url: '/1k.txt' } },
	{ name: 'static file, 10 KB', http: { url: '/10k.txt' } },
	{ name: 'static file, 1 MB', http: { url: '/1m.txt' }, connections: 8 },
	{ name: 'static file, browser headers, br', http: { url: '/10k.txt', headers: browser } },
	{ name: 'static file, 304', http: { url: '/10k.txt' }, etag: true, status: 304 },
	{ name: 'static file, range of 1 KB', http: { url: '/1m.txt', headers: 'Range: bytes=5000-6023\r\n' }, status: 206 },
	{ name: 'static file, 10 in a pipeline', http: { url: '/1k.txt' }, pipeline: 10 },
	{ name: 'static file, one connection each', http: { url: '/1k.txt' }, once: true },
	{ name: 'static file, TLS', http: { url: '/10k.txt' }, tls: true },
	{ name: 'TLS handshake and a static file', http: { url: '/1k.txt' }, tls: true, once: true, connections: 16 },
	{ name: 'prerendered page', http: { url: '/prerendered' } },
	{ name: 'page, small', http: (/** @type {number} */ n) => ({ url: '/?v=' + n }) },
	{ name: 'page, small, browser headers', http: (/** @type {number} */ n) => ({ url: '/?v=' + n, headers: browser + 'Cookie: session=abcdef\r\n' }) },
	{ name: 'page, same address for all', http: { url: '/rows' } },
	{ name: 'page, 50 rows', http: (/** @type {number} */ n) => ({ url: '/rows?v=' + n }) },
	{ name: 'page, 2000 rows', http: (/** @type {number} */ n) => ({ url: '/rows?n=2000&v=' + n }), connections: 8 },
	{ name: 'streamed answer, 10 parts', http: (/** @type {number} */ n) => ({ url: '/stream?v=' + n }) },
	{ name: 'JSON answer', http: (/** @type {number} */ n) => ({ url: '/json?v=' + n }) },
	{ name: 'JSON answer, 24 more headers', http: (/** @type {number} */ n) => ({ url: '/json?v=' + n, headers: browser + many }) },
	{ name: 'POST, 1 KB', http: { method: 'POST', url: '/body', body: JSON.stringify({ text: fill(1000) }) } },
	{ name: 'POST, 100 KB', http: { method: 'POST', url: '/body', body: JSON.stringify({ text: fill(100_000) }) }, connections: 8 },
	{ name: 'page not found', http: (/** @type {number} */ n) => ({ url: '/nothing-' + n }), status: 404 }
// A rendered page runs so much code that the compiler needs 100,000 of them.
].map((path) => ({ ...(/static|prerendered|handshake/.test(path.name) ? { group: 'HTTP' } : { group: 'pages', warm: 25, again: 2 }), ...path }));

/** @type {any[]} */
const connect = [
	{ name: 'connect and close', churn: true },
	{ name: 'connect and close, with hooks', churn: true, build: 'hooks' },
	{ name: 'connect, 500 at once', churn: true, width: 500, build: 'hooks' },
	{ name: 'connect, subscribe and close', churn: true, hello: () => [subscribe('bench')] },
	{ name: 'connect, subscribe and close, with hooks', churn: true, build: 'hooks', hello: () => [subscribe('bench')] }
].map((path) => ({ group: 'connect', ...path }));

const change = (/** @type {number} */ i, /** @type {number} */ n) => Buffer.concat([
	text({ type: 'subscribe', topic: 'room:' + i + ':' + n, ref: n + 1 }), text({ type: 'unsubscribe', topic: 'room:' + i + ':' + n })
]);
const changeMany = (/** @type {number} */ i) => {
	const topics = Array.from({ length: 50 }, (_, k) => 'room:' + i + ':' + k);
	return Buffer.concat([text({ type: 'subscribe-batch', topics, ref: 1 }), ...topics.map((topic) => text({ type: 'unsubscribe', topic }))]);
};
/** @type {any[]} */
const topics = [
	{ name: 'subscribe and unsubscribe', send: change },
	{ name: 'subscribe and unsubscribe, with hooks', send: change, build: 'hooks' },
	{ name: 'subscribe to 50 topics in one frame', send: changeMany, expect: 50 },
	{ name: 'subscribe to 50 topics in one frame, with hooks', send: changeMany, expect: 50, build: 'hooks' },
	{ name: 'resume', send: () => text({ type: 'resume', sessionId: '00000000-0000-4000-8000-000000000000', lastSeenSeqs: { bench: 5 } }), build: 'hooks', hello: () => [subscribe('bench')] }
].map((path) => ({ group: 'subscribe', ...path }));

/** @type {any[]} */
const messages = [
	{ name: 'echo with ws.send, 100 bytes', send: () => raw },
	{ name: 'echo with ws.send, 64 KB', send: () => rawLarge, connections: 8 },
	{ name: 'echo, binary, 100 bytes', send: () => binary },
	{ name: 'echo, binary, 64 KB', send: () => binaryLarge, connections: 8 },
	{ name: 'echo with platform.send, 100 bytes', send: message('send', 100) },
	{ name: 'echo with platform.send, 100 bytes, with hooks', send: message('send', 100), build: 'hooks' },
	{ name: 'echo with platform.send, 10 KB', send: message('send', 10_240) },
	{ name: '20 messages in, one answer', send: () => Buffer.concat([...Array(19).fill(quiet), raw]), per: 20 },
	{ name: 'echo with sendCoalesced', send: message('coalesced', 100) },
	{
		name: 'request and reply', send: message('request', 100), /** @param {any} connection @param {Buffer} bytes @param {number} at @param {number} size */
		onFrame(connection, bytes, at, size) {
			if (bytes.toString('latin1', at, at + 17) !== '{"type":"request"') return false;
			const { ref } = JSON.parse(bytes.toString('utf8', at, at + size));
			connection.socket.write(text({ type: 'reply', ref, data: { ok: true } }));
			return true;
		}
	},
	{ name: 'sendTo, one of 1000 connections', send: message('sendTo', 100), connections: 1000, asking: 1, hello: (/** @type {number} */ i) => i === 0 ? ['{"op":"choose"}'] : [] },
	{ name: 'echo, TLS', send: () => raw, tls: true }
].map((path) => ({ group: 'messages in', ...path }));

const burst = (/** @type {number} */ count, /** @type {number} */ bytes, op = 'publish') => (/** @type {number} */ i, /** @type {number} */ n, /** @type {string} */ t) =>
	Buffer.concat(Array.from({ length: count }, (_, k) => message(op, bytes)(i, n * count + k, t)));
const timer = (/** @type {number} */ k, /** @type {number} */ bytes) => (/** @type {number} */ ops, /** @type {number} */ rate) =>
	text({ op: 'timer', k, every: Math.round(1000 / rate), ticks: ops, n: 0, p: fill(bytes - 50) });
/** @type {any[]} */
const fan = [
	{ name: 'publish, nobody reads', fan: undefined, send: (/** @type {number} */ i, /** @type {number} */ n, /** @type {string} */ t) => Buffer.concat([...Array.from({ length: 19 }, () => message('nobody', 100)(i, n, t)), raw]), per: 20 },
	{ name: 'publish to 1 reader', connections: 1, rate: 4000 },
	{ name: 'publish to 10 readers', connections: 10, rate: 4000 },
	{ name: 'publish to 50 readers', connections: 50, rate: 1000 },
	{ name: 'publish to 50 readers, 1 KB', connections: 50, rate: 1000, send: message('publish', 1024) },
	{ name: 'publish to 50 readers, with hooks', connections: 50, rate: 1000, build: 'hooks' },
	{ name: 'publish to 1000 readers', connections: 1000, rate: 50 },
	{ name: 'publish to 10000 readers', connections: 10_000, rate: 5, slowStart: true },
	{ name: 'publish to 50 readers from a request', connections: 50, rate: 1000, status: 204, http: (/** @type {number} */ n, /** @type {string} */ t) => ({ method: 'POST', url: '/publish', body: JSON.stringify({ n: digits(n, 8), t, p: fill(40) }) }) },
	{ name: 'publish to 50 readers from a subscribe hook', connections: 50, rate: 1000, build: 'hooks', send: (/** @type {number} */ _i, /** @type {number} */ n, /** @type {string} */ t) => text({ type: 'subscribe', topic: `join:${digits(n, 8)}:${t}:${fill(40)}`, ref: n + 1 }) },
	{ name: '20 messages in one turn to 50 readers', connections: 50, rate: 60, per: 20, send: burst(20, 100) },
	{ name: '100 messages in one turn to 50 readers', connections: 50, rate: 20, per: 100, send: burst(100, 100) },
	{ name: '20 messages from a timer to 50 readers', connections: 50, rate: 60, per: 20, timer: timer(20, 100) },
	{ name: '100 messages from a timer to 50 readers', connections: 50, rate: 20, per: 100, timer: timer(100, 100) },
	{ name: 'publishBatched, 20 messages to 50 readers', connections: 50, rate: 60, per: 20, frames: 1, hello: () => [batchCapable, subscribe('bench')], send: message('batched', 100, { k: 20 }) },
	{ name: 'publishBatched, readers without batches', connections: 50, rate: 60, per: 20, send: message('batched', 100, { k: 20 }) },
	{ name: 'batch, 20 messages to 50 readers', connections: 50, rate: 60, per: 20, send: message('batch', 100, { k: 20 }) },
	{ name: '1000 topics with one reader each', connections: 1000, rate: 4000, spread: true, send: message('topics', 100, { of: 1000 }), hello: (/** @type {number} */ i) => [subscribe('bench:' + i)] },
	{ name: 'publish to 50 readers, 5 of them do not read', connections: 50, slow: 5, rate: 1000, send: message('publish', 1024) },
	{ name: 'publish to 50 readers, compressed, 1 KB', connections: 50, rate: 200, build: 'deflate', deflate: true, send: message('publish', 1024) }
].map((path) => ({ group: 'publish', fan: true, ...reads, send: message('publish', 100), ...path }));

const observed = (/** @type {string} */ topic) => () => [subscribe(topic)];
/** @type {any[]} */
const plugins = [
	{ name: 'presence, 50 see one join and leave', rate: 500, free: true, timed: false, hello: () => ['{"op":"observe"}'], until: '"entered"', send: (/** @type {number} */ _i, /** @type {number} */ n) => text({ op: n % 2 === 0 ? 'join' : 'leave' }) },
	{ name: 'cursors, 20 move at 60 Hz, 50 see them', senders: 20, rate: 1200, free: true, timed: false, hello: observed('__cursor:room'), send: (/** @type {number} */ _i, /** @type {number} */ n) => text({ op: 'cursor', x: n % 1000, y: n % 700 }) },
	{ name: 'group, publish to 50 members', rate: 1000, hello: () => ['{"op":"enter"}'], until: '"entered"', send: message('group', 100) },
	{ name: 'replay, publish to 50 readers', rate: 1000, hello: observed('bench'), send: message('record', 100) },
	{ name: 'throttle, 1000 messages a second', rate: 1000, free: true, hello: observed('bench'), send: message('slowly', 100) },
	{ name: 'replay, 100 missed messages to one', fan: undefined, connections: 8, hello: (/** @type {number} */ i) => i === 0 ? ['{"op":"fill"}'] : [], send: message('past', 60), expect: 101 },
	{ name: 'queue, one task for each message', fan: undefined, connections: 32, send: message('queue', 100) },
	{ name: 'rate limit for each message', fan: undefined, connections: 32, send: message('limit', 100) }
].map((path) => ({ group: 'plugins', build: 'plugins', fan: true, connections: 50, ...path }));

const wire = [
	{ name: 'publishWire, 50 readers of binary frames', hello: () => ['{"type":"hello","caps":["bench.place:1"]}', subscribe('bench')], send: message('place', 100) },
	{ name: 'publishWire, readers without binary frames', hello: observed('bench'), send: message('place', 100) },
	{ name: 'shared document, one types and 50 see it', hello: () => ['{"type":"hello","caps":["crdt.protocol:1"]}', subscribe('__crdt:page')], send: () => text({ op: 'type' }) }
].map((path) => ({ group: 'wire', build: 'wire', fan: true, timed: false, connections: 50, rate: 1000, without: ['uws-old', 'bare', 'floor'], ...path }));

const two = { CLUSTER_WORKERS: '2' };
/** @type {any[]} */
const workers = [
	{ name: 'two workers, echo with platform.send', fan: undefined, connections: 32, send: message('send', 100) },
	{ name: 'two workers, publish to 50 readers', connections: 50, rate: 1000 },
	{ name: 'two workers, 20 messages in one turn to 50 readers', connections: 50, rate: 60, per: 20, send: burst(20, 100, 'share') },
	{ name: 'two workers, 1000 topics with one reader each', connections: 1000, rate: 4000, spread: true, send: message('share', 100, { of: 1000 }), hello: (/** @type {number} */ i) => [subscribe('bench:' + i)] },
	{ name: 'two workers, publish, nobody reads', fan: undefined, send: (/** @type {number} */ i, /** @type {number} */ n, /** @type {string} */ t) => Buffer.concat([...Array.from({ length: 19 }, () => message('nobody', 100, { share: 1 })(i, n, t)), raw]), per: 20 }
].map((path) => ({ group: 'workers', only: ['svelte-adapter-uws', 'svelte-adapter-ws'], fan: true, env: two, ...reads, send: message('share', 100), ...path }));

/** Connections that only stay open: what does one of them cost? @type {any[]} */
export const standing = [
	{ name: 'a connection', connections: 5000, per: 1 },
	{ name: 'a connection, with hooks', connections: 5000, per: 1, build: 'hooks' },
	{ name: 'a subscription to a shared topic', connections: 1000, per: 20, hello: () => Array.from({ length: 20 }, (_, k) => subscribe('shared:' + k, k + 1)) },
	{ name: 'a subscription to a topic of its own', connections: 1000, per: 20, hello: (/** @type {number} */ i) => Array.from({ length: 20 }, (_, k) => subscribe('own:' + i + ':' + k, k + 1)) },
	{ name: 'an idle HTTP connection', connections: 2000, per: 1, http: { url: '/1k.txt' } }
];

// The least that a path can cost is measured with floor.c. Where that program
// does not know a path, it is the sum of others that move the same bytes. `json`
// is the size of a message that has to be read and written once.
const echoed = 'echo with platform.send, 100 bytes', turn = '20 messages in one turn to 50 readers', fifty = 'publish to 50 readers';
/** @type {Record<string, string[]>} */
const least = {
	'static file, one connection each': ['connect and close', 'static file, 1 KB'],
	'connect and close, with hooks': ['connect and close'],
	'connect, 500 at once': ['connect and close'],
	'connect, subscribe and close, with hooks': ['connect, subscribe and close'],
	'subscribe and unsubscribe': [echoed],
	'subscribe and unsubscribe, with hooks': [echoed],
	'subscribe to 50 topics in one frame': ['echo with platform.send, 10 KB'],
	'subscribe to 50 topics in one frame, with hooks': ['echo with platform.send, 10 KB'],
	resume: [echoed],
	'echo with sendCoalesced': [echoed],
	'request and reply': [echoed, echoed],
	'sendTo, one of 1000 connections': [echoed],
	'publish to 50 readers from a request': [fifty, 'JSON answer'],
	'publish to 50 readers from a subscribe hook': [fifty, echoed],
	'20 messages from a timer to 50 readers': [turn],
	'100 messages from a timer to 50 readers': ['100 messages in one turn to 50 readers'],
	'publishBatched, 20 messages to 50 readers': [turn],
	'publishBatched, readers without batches': [turn],
	'batch, 20 messages to 50 readers': [turn],
	'1000 topics with one reader each': ['publish to 1 reader'],
	'presence, 50 see one join and leave': [turn],
	'cursors, 20 move at 60 Hz, 50 see them': [turn],
	'group, publish to 50 members': [fifty],
	'replay, publish to 50 readers': [fifty],
	'replay, 100 missed messages to one': ['echo with platform.send, 10 KB'],
	'publishWire, 50 readers of binary frames': [fifty],
	'publishWire, readers without binary frames': [fifty],
	'shared document, one types and 50 see it': [fifty],
	'queue, one task for each message': [echoed],
	'rate limit for each message': [echoed],
	'two workers, echo with platform.send': [echoed],
	'two workers, publish to 50 readers': [fifty],
	'two workers, 20 messages in one turn to 50 readers': [turn],
	'two workers, 1000 topics with one reader each': ['publish to 1 reader'],
	'two workers, publish, nobody reads': ['publish, nobody reads']
};
/** @param {any} path */
const size = ({ group, name, json }) => json ?? (/^publish|^group|^workers/.test(group) || name.includes('platform.send') ? (name.includes('10 KB') ? 10_240 : name.includes('1 KB') || name.includes('do not read') ? 1024 : 100) : 0);

export const paths = [...http, ...connect, ...topics, ...messages, ...fan, ...plugins, ...wire, ...workers].map((path) => ({ least: least[path.name], ...path, json: size(path) }));
