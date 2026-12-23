// A publish from a timer or an immediate leaves for the other workers in the
// same turn, also when nothing else wakes the thread or keeps it alive.

import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';

const relay = new URL('../src/runtime/handler/relay.js', import.meta.url).href;

/** Runs `publish` in an otherwise idle worker and resolves with what it sent and its exit code. */
function idleWorker(publish, { ring, busy }) {
	const worker = new Worker(`import(${JSON.stringify(relay)}).then(({ batchRelay, setRelayRingWriter, closeRelayRingWriter }) => {
		const { parentPort } = require('node:worker_threads');
		if (${ring}) {
			let frames = 0;
			setRelayRingWriter({
				closed: false,
				write() { frames++; return true; },
				notify() { parentPort.postMessage({ frames, late: Date.now() - sent }); },
				close() { this.closed = true; }
			});
		}
		if (${busy}) setTimeout(() => {}, 1500);
		let sent = 0;
		const send = () => { sent = Date.now(); batchRelay('room', JSON.stringify({ sent }), false, null); };
		setTimeout(() => { ${publish} }, 100);
	})`, { eval: true });
	const batches = [];
	worker.on('message', (message) => batches.push(message.late === undefined
		? { frames: message.messages.length, late: Date.now() - JSON.parse(message.messages[0].envelope).sent }
		: message));
	return new Promise((resolve, reject) => {
		worker.once('error', reject);
		worker.once('exit', (code) => resolve({ code, batches }));
	});
}

const cases = ['ring', 'postMessage'].flatMap((lane) => ['timer', 'immediate'].flatMap((from) => [true, false].map((busy) => ({ lane, from, busy }))));

it.each(cases)('$lane, from a $from, with a longer timer: $busy', async ({ lane, from, busy }) => {
	const publish = 'send(); send();';
	const { code, batches } = await idleWorker(from === 'timer' ? publish : `setImmediate(() => { ${publish} })`, { ring: lane === 'ring', busy });
	expect(batches).toEqual([{ frames: 2, late: expect.any(Number) }]);
	expect(batches[0].late).toBeLessThan(300);
	expect(code).toBe(0);
});

it('a worker whose relay has closed sends nothing more and exits', async () => {
	expect(await idleWorker('send(); closeRelayRingWriter(); send();', { ring: true, busy: false })).toEqual({ code: 0, batches: [] });
});
