// node --expose-gc bench/ssr-waiter-memory.mjs
// Boot the fixture and call its built SSR handler. Each transport refuses
// its first tryEnd and holds onWritable until after the memory sample.
// On Node 22/Linux, 64 waiters and their leader held 33 MiB of ArrayBuffers
// when Response copied each BufferSource, and 512 KiB with shared bytes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { startRealRuntime } from '../test/helpers/real-runtime.js';
import { variantOut } from '../test/fixture/variants.js';

if (!globalThis.gc) throw new Error('Run with --expose-gc');
const waiters = 64;
const bytes = 512 * 1024;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const expected = hash('context=leader accept=text/plain'.padEnd(bytes, '.'));
const runtime = await startRealRuntime();

async function memory() {
	for (let i = 0; i < 3; i++) { globalThis.gc(); await tick(); }
	return process.memoryUsage();
}

try {
	const { handleSSR } = await import(new URL('../test/fixture/' + variantOut('default') + '/handler/ssr.js', import.meta.url));
	const target = '/ssr-share?cc=public&full=1';
	const stats = async () => (await fetch(runtime.httpUrl + '/ssr-share?stats=1')).json();
	const warm = await fetch(runtime.httpUrl + target, { headers: { accept: 'text/plain', 'x-delay': '0' } });
	await warm.arrayBuffer();
	const renders = (await stats()).renders;
	const before = await memory();
	const host = new URL(runtime.httpUrl).host;
	const states = [];
	const drains = [];
	const requests = [];
	const buffers = new WeakSet();
	let unique = 0, pending = 0, verified = 0;
	for (let id = 0; id <= waiters; id++) {
		const state = { aborted: false };
		states.push(state);
		let waiting = false;
		const transport = {
			cork(callback) { callback(); },
			writeStatus() { return this; },
			writeHeader() { return this; },
			tryEnd(chunk, length) {
				assert.equal(length, bytes);
				assert.equal(hash(chunk), expected);
				if (waiting) { verified++; return [true, true]; }
				if (!buffers.has(chunk.buffer)) { buffers.add(chunk.buffer); unique++; }
				waiting = true;
				return [false, false];
			},
			onWritable(callback) { pending++; drains[id] = callback; }
		};
		requests.push(handleSSR(transport, 'GET', target, {
			host, accept: 'text/plain', 'x-context': id ? 'waiter' : 'leader'
		}, '127.0.0.1', state));
	}
	const deadline = Date.now() + 10000;
	while (pending < requests.length) {
		if (Date.now() > deadline) throw new Error('only ' + pending + ' / ' + requests.length + ' writes are pending');
		await tick();
	}
	const held = await memory();
	assert.equal((await stats()).renders - renders, 1, 'all requests joined one render');
	// Abort one waiter through the same cancellation callback as a native
	// disconnect, then hash the bytes of every surviving request at drain.
	states[1].aborted = true;
	states[1].cancelResponse();
	for (const [id, drain] of drains.entries()) if (id !== 1) drain(0);
	await Promise.all(requests);
	assert.equal(verified, requests.length - 1);
	console.log(JSON.stringify({ waiters, bytes, pending, unique, verified,
		arrayBufferDelta: held.arrayBuffers - before.arrayBuffers,
		externalDelta: held.external - before.external, rssDelta: held.rss - before.rss }));
} finally {
	await runtime.stop();
}
