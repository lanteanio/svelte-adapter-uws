import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startRealRuntime } from './real-runtime.js';

// Candidate payload shapes: plain nested arrays overflow V8's recursive
// JSON.stringify path, while indexed-property objects force V8 builds with the
// iterative FastJsonStringifier to bail out to the recursive slow path.
const shapes = [
	(d) => '['.repeat(d) + '0' + ']'.repeat(d),
	(d) => '{"999999":' + '['.repeat(d) + '0' + ']'.repeat(d) + '}',
	(d) => '['.repeat(d) + '{"0":0}' + ']'.repeat(d)
];

// Find a nesting shape and depth whose JSON game frame stays under the 8 KiB
// control cap, parses cleanly with JSON.parse, and overflows JSON.stringify on
// this worker's reduced V8 stack.
let depth = 0;
let deepDataFrame = '';
let deepIdFrame = '';
outer: for (const build of shapes) {
	for (const candidate of [3500, 3000, 2500, 2000, 1500, 1200, 1000, 800]) {
		const payload = build(candidate);
		const dataFrame = `{"type":"game","event":"move","data":${payload},"id":11}`;
		const idFrame = `{"type":"game","event":"move","data":0,"id":${payload}}`;
		if (Buffer.byteLength(dataFrame) >= 8192 || Buffer.byteLength(idFrame) >= 8192) continue;
		let parsed;
		try {
			parsed = JSON.parse(dataFrame);
		} catch {
			continue;
		}
		let overflowed = false;
		try {
			JSON.stringify(parsed.data);
		} catch (err) {
			overflowed = err instanceof RangeError;
		}
		if (overflowed) {
			depth = candidate;
			deepDataFrame = dataFrame;
			deepIdFrame = idFrame;
			break outer;
		}
	}
}
assert.ok(depth > 0, 'reduced stack must let JSON.parse succeed while JSON.stringify throws RangeError under 8 KiB');

async function connect(wsUrl) {
	const ws = new WebSocket(wsUrl);
	const messages = [];
	let closed = null;
	ws.on('message', (raw, isBinary) => {
		if (!isBinary) {
			try { messages.push(JSON.parse(raw.toString())); } catch { /* not JSON */ }
		}
	});
	ws.on('close', (code) => { closed = code; });
	ws.on('error', () => {});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return {
		ws,
		messages,
		closed: () => closed,
		send: (frame) => ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
		async until(predicate, label, ms = 4000) {
			const deadline = Date.now() + ms;
			while (!predicate()) {
				if (Date.now() > deadline) throw new Error(label + ' deadline');
				await new Promise((r) => setTimeout(r, 10));
			}
		}
	};
}

const server = await startRealRuntime();
let sender;
let peer;
try {
	const topic = 'arena:reduced-stack-depth';
	sender = await connect(server.wsUrl);
	peer = await connect(server.wsUrl);
	peer.send({ type: 'subscribe', topic, ref: 1 });
	await peer.until(() => peer.messages.some((m) => m?.type === 'subscribed' && m.ref === 1), 'peer subscribed');
	sender.send({ type: 'game-grant', topic });
	await sender.until(() => sender.messages.some((m) => m?.event === 'game-granted'), 'sender granted');

	sender.send(deepDataFrame);
	await sender.until(() => sender.messages.filter((m) => m?.type === 'game-denied').length >= 1, 'deep data denied');
	const firstDenial = sender.messages.find((m) => m?.type === 'game-denied');
	assert.deepEqual(firstDenial, { type: 'game-denied', reason: 'INVALID', id: 11 });

	sender.send(deepIdFrame);
	await sender.until(() => sender.messages.filter((m) => m?.type === 'game-denied').length >= 2, 'deep id denied');
	const secondDenial = sender.messages.filter((m) => m?.type === 'game-denied')[1];
	assert.deepEqual(secondDenial, { type: 'game-denied', reason: 'INVALID' });

	assert.equal(sender.closed(), null, 'sender socket stays open');
	sender.send({ type: 'game', event: 'move', data: { ok: true }, id: 12 });
	await peer.until(() => peer.messages.some((m) => m?.topic === topic && m?.event === 'move'), 'valid follow-up move');
	const delivered = peer.messages.filter((m) => m && !m.type && m.topic === topic);
	const epoch = peer.messages.find(m => m.type === 'subscribed' && m.ref === 1).epoch;
	assert.ok(Number.isSafeInteger(epoch));
	assert.deepEqual(delivered, [{ topic, event: 'move', data: { ok: true }, seq: 1, epoch, id: 12 }]);
	console.log('GAME_DEPTH_OK', depth);
} finally {
	sender?.ws.terminate();
	peer?.ws.terminate();
	await server.stop();
}
