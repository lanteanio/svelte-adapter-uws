// A granted client's `game` frame whose event is not a valid name, on the built
// production handler, createTestServer and Vite dev. The event is chosen by the
// client and the envelope writer throws on a quote, backslash, control
// character or unpaired surrogate, so the frame must be refused with
// `game-denied` INVALID before it gets that far: the sender stays connected,
// nothing reaches the room, and the room's next frame still takes seq 1.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { checkGameSerialization, checkGameJsonParity } from './fixture/src/lib/server/game-serialization-check.js';
import { buildBinaryFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { encodeValue, decodeValue } from '../src/runtime/wire-value.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

/** The built default fixture's `game-grant` probe, for the in-process surfaces. */
const handler = {
	message(ws, { data, platform }) {
		const msg = JSON.parse(Buffer.from(data).toString());
		if (msg?.type === 'game-serialization-check') {
			checkGameSerialization(ws, platform, msg.topic);
			return;
		}
		if (msg?.type === 'game-json-parity-check') {
			checkGameJsonParity(ws, platform, msg.topic);
			return;
		}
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
	const binary = [];
	let closed = null;
	ws.on('message', (raw, isBinary) => {
		if (isBinary) binary.push(parseBinaryFrame(raw));
		else { try { messages.push(JSON.parse(raw.toString())); } catch { /* not JSON */ } }
	});
	ws.on('close', (code) => { closed = code; });
	ws.on('error', () => {});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return {
		ws,
		messages,
		binary,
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

		it('keeps bounded scalar ids across JSON and negotiated binary game inputs', async () => {
			const topic = 'arena:input-id:' + (++room);
			const sender = await connect(server.wsUrl, server.wsOptions);
			const peer = await connect(server.wsUrl, server.wsOptions);
			try {
				peer.send({ type: 'subscribe', topic, ref: 1 });
				await peer.until(() => peer.messages.some(m => m.type === 'subscribed' && m.ref === 1), 'subscribe');
				sender.send({ type: 'game-grant', topic });
				await sender.until(() => sender.messages.some(m => m.event === 'game-granted'), 'grant');
				sender.send({ type: 'hello', caps: ['wire.ingress:1'] });
				await sender.until(() => sender.messages.some(m => m.type === 'ingress-ok'), 'ingress hello');
				sender.send({ type: 'ingress-bind', id: 3, kind: 'game:1' });
				await sender.until(() => sender.messages.some(m => m.type === 'ingress-bound' && m.id === 3), 'bind');
				sender.send({ type: 'game', event: 'move', data: 0, id: { label: 'draft' } });
				sender.ws.send(buildBinaryFrame(1, 3, 1, encodeValue(['move', 0, false])));
				await sender.until(() => sender.messages.filter(m => m.type === 'game-denied').length === 2, 'id refusals');
				expect(sender.messages.filter(m => m.type === 'game-denied')).toEqual(Array(2).fill({ type: 'game-denied', reason: 'INVALID' }));
				sender.send({ type: 'game', event: 'move', data: 1, id: 2.5 });
				sender.ws.send(buildBinaryFrame(1, 3, 2, encodeValue(['move', 2, 'input-2'])));
				await peer.until(() => peer.messages.filter(m => m.topic === topic && m.event === 'move').length === 2, 'two moves');
				expect(peer.messages.filter(m => m.event === 'move').map(m => [m.seq, m.id, m.data])).toEqual([[1, 2.5, 1], [2, 'input-2', 2]]);
			} finally { sender.ws.terminate(); peer.ws.terminate(); }
		});

		it('drops a binary frame with ill-formed UTF-8 without a word and relays the next one with its U+FEFF', async () => {
			const topic = 'arena:utf8:' + (++room);
			const sender = await connect(server.wsUrl, server.wsOptions);
			const peer = await connect(server.wsUrl, server.wsOptions);
			try {
				peer.send({ type: 'subscribe', topic, ref: 1 });
				await peer.until(() => peer.messages.some(m => m.type === 'subscribed' && m.ref === 1), 'subscribe');
				sender.send({ type: 'game-grant', topic });
				await sender.until(() => sender.messages.some(m => m.event === 'game-granted'), 'grant');
				sender.send({ type: 'hello', caps: ['wire.ingress:1'] });
				sender.send({ type: 'ingress-bind', id: 3, kind: 'game:1' });
				await sender.until(() => sender.messages.some(m => m.type === 'ingress-bound' && m.id === 3), 'bind');
				const bad = encodeValue(['move', 'caf\u00e9']);
				bad[bad.indexOf(0xc3) + 1] = 0x28;
				sender.ws.send(buildBinaryFrame(1, 3, 1, bad));
				sender.ws.send(buildBinaryFrame(1, 3, 2, encodeValue(['move', '\ufeffcaf\u00e9'])));
				await peer.until(() => peer.messages.some(m => m.event === 'move'), 'move');
				expect(peer.messages.filter(m => m.event === 'move').map(m => [m.seq, m.data])).toEqual([[1, '\ufeffcaf\u00e9']]);
				expect(sender.messages.filter(m => m.type === 'game-denied')).toEqual([]);
				expect(sender.closed()).toBeNull();
			} finally { sender.ws.terminate(); peer.ws.terminate(); }
		});

		it('preserves subsequent application publication after a bounded serializer refusal', async () => {
			const topic = 'arena:app-serialization:' + (++room);
			const sender = await connect(server.wsUrl, server.wsOptions);
			const peer = await connect(server.wsUrl, server.wsOptions);
			const other = await connect(server.wsUrl, server.wsOptions);
			try {
				other.send({ type: 'hello', caps: ['game.fanout:1'] });
				other.send({ type: 'subscribe', topic: topic + ':lobby', ref: 7 });
				await other.until(() => other.messages.some(m => m.type === 'subscribed' && m.ref === 7), 'other room');
				peer.send({ type: 'subscribe', topic, ref: 1 });
				peer.send({ type: 'subscribe', topic: topic + ':batch', ref: 2 });
				await peer.until(() => peer.messages.filter(m => m.type === 'subscribed').length === 2, 'subscriptions');
				sender.send({ type: 'game-serialization-check', topic });
				await sender.until(() => sender.messages.some(m => m.event === 'application-serialization-checked'), 'application result');
				await peer.until(() => peer.messages.some(m => m.event === 'accepted-game'), 'subsequent game');
				expect(sender.messages.find(m => m.event === 'application-serialization-checked').data).toEqual({ gameRejected: true, batchRejected: true, calls: 1, compactReads: 0, seq: 1 });
				expect(peer.messages.filter(m => m.event).map(m => [m.event, m.data])).toEqual([['accepted-batch', 1], ['accepted-game', { x: 1 }]]);
			} finally { sender.ws.terminate(); peer.ws.terminate(); other.ws.terminate(); }
		});

		it('sends the same serialized values to JSON and compact-capable peers', async () => {
			const topic = 'arena:json-form:' + (++room);
			const sender = await connect(server.wsUrl, server.wsOptions);
			const jsonPeer = await connect(server.wsUrl, server.wsOptions);
			const compactPeer = await connect(server.wsUrl, server.wsOptions);
			try {
				compactPeer.send({ type: 'hello', caps: ['game.fanout:1'] });
				for (const peer of [jsonPeer, compactPeer]) peer.send({ type: 'subscribe', topic, ref: 1 });
				await Promise.all([jsonPeer.until(() => jsonPeer.messages.some(m => m.type === 'subscribed' && m.ref === 1), 'JSON subscribe'), compactPeer.until(() => compactPeer.messages.some(m => m.type === 'subscribed' && m.ref === 1), 'compact subscribe')]);
				sender.send({ type: 'game-json-parity-check', topic });
				await sender.until(() => sender.messages.some(m => m.event === 'game-json-parity-checked'), 'publish result');
				await jsonPeer.until(() => jsonPeer.messages.filter(m => m.topic === topic && m.event).length === 4, 'JSON events');
				const jsonEvents = jsonPeer.messages.filter(m => m.topic === topic && m.event);
				expect(jsonEvents.map(m => [m.seq, m.event, m.data])).toEqual([
					[1, 'serialized', { user: { id: 1 }, nested: [{ id: 2 }], at: '2026-01-02T03:04:05.000Z', url: 'https://example.test/a' }],
					[2, 'array', [{ id: 4 }]], [3, 'plain', { dx: 1 }], [4, 'bytes', { 0: 7, 1: 8 }]
				]);
				if (surface === 'Vite dev') {
					await compactPeer.until(() => compactPeer.messages.filter(m => m.topic === topic && m.event).length === 4, 'Vite JSON events');
					expect(compactPeer.messages.filter(m => m.topic === topic && m.event).map(m => m.data)).toEqual(jsonEvents.map(m => m.data));
					expect(compactPeer.binary).toHaveLength(0);
				} else {
					await compactPeer.until(() => compactPeer.messages.filter(m => m.topic === topic && m.event).length === 2 && compactPeer.binary.length === 2, 'compact and fallback events');
					expect(compactPeer.messages.filter(m => m.topic === topic && m.event).map(m => m.data)).toEqual(jsonEvents.slice(0, 2).map(m => m.data));
					expect(compactPeer.binary.map(f => [f.seq, decodeValue(f.payload)])).toEqual([
						[3, ['plain', { dx: 1 }]], [4, ['bytes', Uint8Array.of(7, 8)]]
					]);
				}
				expect(JSON.stringify(compactPeer.messages)).not.toContain('passwordHash');
			} finally { sender.ws.terminate(); jsonPeer.ws.terminate(); compactPeer.ws.terminate(); }
		});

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
				const epoch = peer.messages.find(m => m.type === 'subscribed' && m.ref === 1).epoch;
				expect(epoch).toEqual(expect.any(Number));
				expect(peer.messages.filter((m) => m && !m.type && m.topic === topic)).toEqual([{ topic, event: 'move', data: { dx: 1 }, seq: 1, epoch, id: 9 }]);
				expect(sender.closed()).toBe(null);
			} finally {
				sender.ws.terminate();
				peer.ws.terminate();
			}
		});
	});
}

const execFileAsync = promisify(execFile);

(hasUWS ? describe : describe.skip)('deeply nested JSON game frames on a reduced-stack built worker', () => {
	it('refuses frames that overflow JSON.stringify without exiting the worker or consuming seq', async () => {
		const helper = fileURLToPath(new URL('./helpers/game-depth-child.mjs', import.meta.url));
		const { stdout } = await execFileAsync(process.execPath, ['--stack-size=256', helper], {
			timeout: 120000,
			maxBuffer: 4 * 1024 * 1024
		});
		expect(stdout).toMatch(/GAME_DEPTH_OK \d+/);
	}, 120000);
});
