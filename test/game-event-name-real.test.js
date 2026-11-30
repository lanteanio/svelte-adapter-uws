// A granted client's `game` frame whose event is not a valid name, on the built
// production handler, createTestServer and Vite dev. The event is chosen by the
// client and the envelope writer throws on a quote, backslash, control
// character or unpaired surrogate, so the frame must be refused with
// `game-denied` INVALID before it gets that far: the sender stays connected,
// nothing reaches the room, and the room's next frame still takes seq 1.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

/** The built default fixture's `game-grant` probe, for the in-process surfaces. */
const handler = {
	message(ws, { data, platform }) {
		const msg = JSON.parse(Buffer.from(data).toString());
		if (msg?.type === 'game-grant') {
			platform.grantPublish(ws, msg.topic);
			platform.send(ws, 'probe', 'game-granted', { topic: msg.topic });
		}
	}
};

const SURFACES = [
	['the built production handler', hasUWS, async () => {
		const server = await startRealRuntime();
		return { wsUrl: server.wsUrl, stop: () => server.stop() };
	}],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const test = await createTestServer({ handler });
		return { wsUrl: test.wsUrl, stop: () => test.close() };
	}],
	['Vite dev', true, async () => {
		const dev = await bootViteDev({ handler });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', wsOptions: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
	}]
];

async function connect(wsUrl, wsOptions) {
	const ws = new WebSocket(wsUrl, wsOptions);
	const messages = [];
	let closed = null;
	ws.on('message', (raw, isBinary) => { if (!isBinary) { try { messages.push(JSON.parse(raw.toString())); } catch { /* not JSON */ } } });
	ws.on('close', (code) => { closed = code; });
	ws.on('error', () => {});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return {
		ws,
		messages,
		closed: () => closed,
		send: (frame) => ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
		async until(predicate, label, ms = 3000) {
			const deadline = Date.now() + ms;
			while (!predicate()) {
				if (Date.now() > deadline) throw new Error(label + ' deadline');
				await new Promise((r) => setTimeout(r, 10));
			}
		}
	};
}

let room = 0;

for (const [surface, available, boot] of SURFACES) {
	(available ? describe : describe.skip)('game frames with an invalid event name on ' + surface, () => {
		let server;
		beforeAll(async () => { server = await boot(); }, 400000);
		afterAll(async () => { await server?.stop(); });

		it.each([
			['a quote', '{"type":"game","event":"a\\"b","data":null,"id":8}'],
			['a backslash', '{"type":"game","event":"a\\\\b","data":null,"id":8}'],
			['a control character', '{"type":"game","event":"\\n","data":null,"id":8}'],
			['an unpaired surrogate', '{"type":"game","event":"\\ud800","data":null,"id":8}']
		])('refuses an event with %s and keeps serving', async (_label, frame) => {
			const topic = 'arena:' + (++room);
			const sender = await connect(server.wsUrl, server.wsOptions);
			const peer = await connect(server.wsUrl, server.wsOptions);
			try {
				peer.send({ type: 'subscribe', topic, ref: 1 });
				await peer.until(() => peer.messages.some((m) => m?.type === 'subscribed' && m.ref === 1), 'peer subscribed');
				sender.send({ type: 'game-grant', topic });
				await sender.until(() => sender.messages.some((m) => m?.event === 'game-granted'), 'grant');
				sender.send(frame);
				await sender.until(() => sender.messages.some((m) => m?.type === 'game-denied'), 'game-denied');
				expect(sender.messages.find((m) => m?.type === 'game-denied')).toEqual({ type: 'game-denied', reason: 'INVALID', id: 8 });
				// The same connection and the room still work, and nothing above
				// reached the room or took its seq.
				sender.send({ type: 'game', event: 'move', data: { dx: 1 }, id: 9 });
				await peer.until(() => peer.messages.some((m) => m?.event === 'move'), 'fan-out');
				expect(peer.messages.filter((m) => m && !m.type && m.topic === topic)).toEqual([{ topic, event: 'move', data: { dx: 1 }, seq: 1, id: 9 }]);
				expect(sender.closed()).toBe(null);
			} finally {
				sender.ws.terminate();
				peer.ws.terminate();
			}
		});
	});
}
