import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { WS_TOPIC_IDS } from '../src/runtime/utils.js';
import { gameAnnouncementReceipt, gameDeliveryReceipt, gameRoomUsesJson, markGameRoomJson } from '../src/runtime/handler/game-ingress.js';
import { allocWireId, parseBinaryFrame, retireWireId } from '../src/runtime/wire.js';
import { decodeValue } from '../src/runtime/wire-value.js';
import { gameFallbackProbe, installGameFallbackPolicy } from './fixture/src/lib/server/game-fallback-probe.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

async function connect(url) {
	const ws = new WebSocket(url);
	const rooms = new Map();
	const events = [];
	const records = [];
	ws.on('message', (raw, binary) => {
		if (binary) {
			const frame = parseBinaryFrame(raw);
			if (!frame || frame.schemaVersion !== 1) return;
			const [event, data] = decodeValue(frame.payload);
			events.push([rooms.get(frame.topicId), frame.seq, event, data, 'binary']);
		} else {
			const frame = JSON.parse(raw);
			if (frame.type === 'wire-id') rooms.set(frame.id, frame.topic);
			if (frame.event === 'move') events.push([frame.topic, frame.seq, frame.event, frame.data, 'json']);
			records.push(frame);
		}
	});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return { ws, events, records, send(value) { ws.send(JSON.stringify(value)); } };
}

async function until(predicate) {
	const end = Date.now() + 4000;
	while (!predicate()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for game room delivery');
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

const surfaces = [
	['production', async () => { const s = await startRealRuntime({ env: { GAME_ROOM_FALLBACK_PROBE: '1' } }); return { url: s.wsUrl, stop: () => s.stop() }; }],
	['createTestServer', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const s = await createTestServer({ handler: {
			init({ platform }) { installGameFallbackPolicy(platform); },
			message(ws, { msg, platform }) { if (msg.type === 'game-fallback-probe') return gameFallbackProbe(ws, platform, msg); }
		} });
		return { url: s.wsUrl, stop: () => s.close() };
	}]
];
for (const [name, boot] of surfaces) {
	(hasUWS ? describe : describe.skip)('game room fallback on ' + name, () => {
		let server;
		beforeAll(async () => { server = await boot(); }, 400000);
		afterAll(async () => { await server?.stop(); });

		it.each(['refused', 'announce', 'queued', 'held-refusal', 'held-success'])('%s keeps each room and subscriber independent', async mode => {
			const topic = 'game-room-' + mode;
			const target = await connect(server.url);
			const observer = await connect(server.url);
			try {
				for (const peer of [target, observer]) {
					peer.send({ type: 'hello', caps: ['game.fanout:1'] });
					peer.send({ type: 'subscribe', topic, ref: 1 });
					peer.send({ type: 'subscribe', topic: topic + '-other', ref: 2 });
					await until(() => peer.records.filter(f => f.type === 'subscribed').length === 2);
				}
				target.send({ type: 'game-fallback-probe', topic, mode });
				await until(() => target.records.some(f => f.event === 'probe-finished') && observer.events.length === 3);
				const success = mode === 'queued' || mode === 'held-success';
				const expected = [[topic, 1, 'move', 1, 'binary'], [topic, 2, 'move', 2, 'binary'], [topic + '-other', 1, 'move', 3, 'binary']];
				expect(observer.events).toEqual(expected);
				if (!success) {
					expected[1][4] = 'json';
					if (mode === 'announce') expected[0][4] = 'json';
					else expected.shift();
				}
				expect(target.events).toEqual(expected);
				const report = target.records.find(f => f.event === 'probe-finished').data;
				expect(report.held).toBe(mode.startsWith('held-'));
				expect(report.attempts).toBeGreaterThan(0);
			} finally { target.ws.terminate(); observer.ws.terminate(); }
		});
	});
}

it('re-decides the next held room record as JSON after an earlier native refusal', async () => {
	const gate = createDeliveryAuthorization();
	const ud = {};
	const topic = 'game-room-held-pair';
	allocWireId(ud, WS_TOPIC_IDS, topic);
	const decisions = [];
	let resolve;
	const held = new Promise(done => { resolve = done; });
	gate.configure((_ws, frame) => {
		decisions.push([frame.binary, frame.event, frame.data]);
		return decisions.length === 1 ? held : true;
	});
	const sends = [];
	const ws = {
		getBufferedAmount: () => 0,
		send(payload, binary) {
			sends.push(binary ? 'refused compact' : JSON.parse(payload));
			return binary ? 2 : 1;
		}
	};
	for (const seq of [1, 2]) {
		const envelope = JSON.stringify({ topic, event: 'move', data: seq, seq });
		const receipt = gameDeliveryReceipt(ud, topic, seq, envelope);
		expect(gate.send(ws, Uint8Array.of(seq), true, false, topic, null, receipt)).toBe(0);
	}
	resolve(true);
	await new Promise(done => setImmediate(done));
	expect(sends).toEqual(['refused compact', { topic, event: 'move', data: 2, seq: 2 }]);
	expect(decisions).toEqual([[true, null, undefined], [false, 'move', 2]]);
	expect(gate.holding).toBe(0);
});

it('retains the room flag within its single connection mapping when an announcement is retired', () => {
	const ud = {};
	const room = 'arena';
	const first = allocWireId(ud, WS_TOPIC_IDS, room);
	retireWireId(ud, WS_TOPIC_IDS, room);
	markGameRoomJson(ud, room, 1);
	for (let i = 0; i < 3; i++) {
		const next = allocWireId(ud, WS_TOPIC_IDS, room);
		expect(next.isNew).toBe(true);
		expect(next.id).toBeGreaterThan(first.id);
		retireWireId(ud, WS_TOPIC_IDS, room);
		expect(gameRoomUsesJson(ud, room)).toBe(true);
		expect(ud[WS_TOPIC_IDS].byName.size).toBe(1);
	}
	expect(gameRoomUsesJson(ud, 'arena-other')).toBe(false);
	expect(gameRoomUsesJson({}, room)).toBe(false);
});

it('discards late data and announcement receipts after connection cleanup', () => {
	const ud = {};
	const topic = 'game-room-closed';
	const { id } = allocWireId(ud, WS_TOPIC_IDS, topic);
	const binding = gameAnnouncementReceipt(ud, topic, id);
	const frame = gameDeliveryReceipt(ud, topic, 1, '{}');
	ud[WS_TOPIC_IDS] = undefined;
	binding.onDrop();
	frame.onDrop();
	expect(frame.useGameEnvelope()).toBe(false);
	expect(ud[WS_TOPIC_IDS]).toBeUndefined();
});

it('charges a held fallback envelope and preserves compact records preceding a refused offer', async () => {
	const gate = createDeliveryAuthorization();
	const topic = 'game-room-bounded-hold';
	const ud = {};
	allocWireId(ud, WS_TOPIC_IDS, topic);
	let release;
	const held = new Promise(done => { release = done; });
	gate.configure(() => held, { maxPendingBytes: 1024 });
	const transmitted = [];
	const ws = {
		getBufferedAmount: () => 0,
		send(payload, binary) { transmitted.push([payload, binary]); return 1; }
	};
	const compact = Uint8Array.of(1);
	const envelope = JSON.stringify({ topic, event: 'status', data: 'ordinary'.repeat(100), seq: 1 });
	expect(gate.send(ws, compact, true, false, topic, null, gameDeliveryReceipt(ud, topic, 1, envelope))).toBe(0);
	// The compact bytes fit. The retained JSON and its future parse consume
	// the budget, so a second offer is refused while the earlier one drains.
	expect(gate.send(ws, Uint8Array.of(2), true, false, topic)).toBe(2);
	markGameRoomJson(ud, topic, 2);
	release(true);
	await new Promise(done => setImmediate(done));
	expect(transmitted).toEqual([[compact, true]]);
	expect(gameRoomUsesJson(ud, topic, 3)).toBe(true);
	expect(gate.holding).toBe(0);
});

it('retires a held wire-id and authorizes every queued game as JSON after the announce is refused', async () => {
	const gate = createDeliveryAuthorization();
	const topic = 'game-room-held-announce';
	const ud = {};
	const { id } = allocWireId(ud, WS_TOPIC_IDS, topic);
	const decisions = [];
	let release;
	const held = new Promise(done => { release = done; });
	gate.configure((_ws, frame) => {
		decisions.push([frame.binary, frame.event]);
		return frame.event === 'wait' ? held : true;
	});
	const sent = [];
	const ws = {
		getBufferedAmount: () => 0,
		send(payload, binary) {
			expect(binary).toBe(false);
			const frame = JSON.parse(payload);
			sent.push(frame);
			return frame.type === 'wire-id' ? 2 : 1;
		}
	};
	const trigger = JSON.stringify({ topic, event: 'wait', data: null });
	expect(gate.send(ws, trigger)).toBe(0);
	const announce = { type: 'wire-id', topic, id };
	expect(gate.control(ws, JSON.stringify(announce), false, gameAnnouncementReceipt(ud, topic, id))).toBe(0);
	const expected = [1, 2].map(seq => ({ topic, event: 'move', data: seq, seq }));
	for (const frame of expected) {
		expect(gate.send(ws, Uint8Array.of(frame.seq), true, false, topic, null,
			gameDeliveryReceipt(ud, topic, frame.seq, JSON.stringify(frame)))).toBe(0);
	}
	release(true);
	await new Promise(done => setImmediate(done));
	expect(sent).toEqual([JSON.parse(trigger), announce, ...expected]);
	expect(decisions).toEqual([[false, 'wait'], [false, 'move'], [false, 'move']]);
	expect(allocWireId(ud, WS_TOPIC_IDS, topic)).toEqual({ id: id + 2, isNew: true });
	expect(gameRoomUsesJson(ud, topic)).toBe(true);
	expect(gate.holding).toBe(0);
});

(hasUWS ? describe : describe.skip)('timed test-server game delivery', () => {
	it.each(['announce', 'data'])('rechecks the room after an earlier delayed %s is refused', async refusal => {
		const { createTestServer } = await import('../src/testing.js');
		let native;
		const s = await createTestServer({ handler: { open(ws) { native = ws; } } });
		const peer = await connect(s.wsUrl);
		try {
			const topic = 'timed-' + refusal;
			peer.send({ type: 'hello', caps: ['game.fanout:1'] });
			peer.send({ type: 'subscribe', topic, ref: 1 });
			await until(() => peer.records.some(frame => frame.type === 'subscribed'));
			const original = native.send;
			let refused = false;
			native.send = function (payload, binary, compress) {
				if (!refused && (refusal === 'announce' ? !binary && String(payload).startsWith('{"type":"wire-id"') : binary)) {
					refused = true;
					return 2;
				}
				return original.call(this, payload, binary, compress);
			};
			s.platform.__chaos({ scenario: 'slow-drain', delayMs: 20 });
			s.platform.publishGame(null, topic, 'move', 1);
			s.platform.publishGame(null, topic, 'move', 2);
			await until(() => peer.events.some(entry => entry[3] === 2));
			expect(refused).toBe(true);
			const expected = [[topic, 2, 'move', 2, 'json']];
			if (refusal === 'announce') expected.unshift([topic, 1, 'move', 1, 'json']);
			expect(peer.events).toEqual(expected);
		} finally { peer.ws.terminate(); await s.close(); }
	});

	it('drains queued compact game frames as JSON on a real uWS socket after a frame drops with empty buffer', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let native;
		const s = await createTestServer({
			maxBackpressure: 1024,
			closeOnBackpressureLimit: false,
			handler: { open(ws) { native = ws; } }
		});
		const peer = await connect(s.wsUrl);
		try {
			const topic = 'real-empty-buf-drop';
			peer.send({ type: 'hello', caps: ['game.fanout:1'] });
			peer.send({ type: 'subscribe', topic, ref: 1 });
			await until(() => peer.records.some(frame => frame.type === 'subscribed'));

			let release;
			const held = new Promise(done => { release = done; });
			let calls = 0;
			s.platform.authorizeDelivery(() => (++calls === 1 ? held : true), { maxPendingBytes: 65536 });

			const original = native.send;
			let refusedFirst = false;
			native.send = function (payload, binary, compress) {
				if (!refusedFirst && binary) {
					refusedFirst = true;
					return 2;
				}
				return original.call(this, payload, binary, compress);
			};
			try {
				s.platform.publishGame(null, topic, 'move', 'dropped-compact');
				s.platform.publishGame(null, topic, 'move', 'queued-second');
				expect(native.getBufferedAmount()).toBe(0);
				release(true);

				await until(() => peer.events.length === 1);
			} finally {
				native.send = original;
			}
			expect(refusedFirst).toBe(true);
			expect(peer.events).toEqual([[topic, 2, 'move', 'queued-second', 'json']]);
			// Socket remains alive and unwedged for subsequent publishes.
			s.platform.publishGame(null, topic, 'move', 'still-open');
			await until(() => peer.events.length === 2);
			expect(peer.events[1]).toEqual([topic, 3, 'move', 'still-open', 'json']);
		} finally { peer.ws.terminate(); await s.close(); }
	});

	it('retires and falls back a shared wire-id allocated by a non-game codec when its held announce is refused', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let native;
		const s = await createTestServer({ handler: { open(ws) { native = ws; } } });
		const peer = await connect(s.wsUrl);
		try {
			const room = 'shared-wid-room';
			const other = 'shared-wid-other';
			const customCodec = {
				capability: 'custom.stateless:1',
				schemaVersion: 99,
				encode: () => Uint8Array.of(42)
			};
			peer.send({ type: 'hello', caps: ['custom.stateless:1', 'game.fanout:1'] });
			peer.send({ type: 'subscribe', topic: room, ref: 1 });
			peer.send({ type: 'subscribe', topic: other, ref: 2 });
			await until(() => peer.records.filter(frame => frame.type === 'subscribed').length === 2);

			let release;
			const held = new Promise(done => { release = done; });
			s.platform.authorizeDelivery((_ws, delivery) => (delivery.event === 'hold' ? held : true), { maxPendingBytes: 65536 });

			// Hold queue with an ordinary publish, then allocate room wire-id via
			// the non-game codec and share that pending id with publishGame.
			s.platform.publish(room, 'hold', 0);
			s.platform.publishWire(room, 'tick', { n: 1 }, customCodec);
			const allocated = allocWireId(native.getUserData(), WS_TOPIC_IDS, room);
			expect(allocated.isNew).toBe(false);
			s.platform.publishGame(null, room, 'move', 1);
			s.platform.publishGame(null, other, 'move', 9);

			const original = native.send;
			let refusedAnnounce = false;
			native.send = function (payload, binary, compress) {
				if (!refusedAnnounce && !binary && typeof payload === 'string' && payload.includes('"type":"wire-id"') && payload.includes(JSON.stringify(room))) {
					refusedAnnounce = true;
					return 2;
				}
				return original.call(this, payload, binary, compress);
			};
			try {
				release(true);
				await until(() => peer.events.length === 2);
			} finally {
				native.send = original;
			}
			expect(refusedAnnounce).toBe(true);
			expect(gameRoomUsesJson(native.getUserData(), room)).toBe(true);
			expect(gameRoomUsesJson(native.getUserData(), other)).toBe(false);
			expect(allocWireId(native.getUserData(), WS_TOPIC_IDS, room)).toEqual({ id: allocated.id + 4, isNew: true });
			expect(peer.events).toEqual([
				[room, 3, 'move', 1, 'json'],
				[other, 1, 'move', 9, 'binary']
			]);
			s.platform.publishGame(null, room, 'move', 2);
			await until(() => peer.events.length === 3);
			expect(peer.events[2]).toEqual([room, 4, 'move', 2, 'json']);
		} finally { peer.ws.terminate(); await s.close(); }
	});

	it('triggers game room JSON fallback for deferred publishGame calls issued inside a policy callback', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let native;
		const s = await createTestServer({ handler: { open(ws) { native = ws; } } });
		const peer = await connect(s.wsUrl);
		try {
			const room = 'deferred-policy-room';
			peer.send({ type: 'hello', caps: ['game.fanout:1'] });
			peer.send({ type: 'subscribe', topic: room, ref: 1 });
			await until(() => peer.records.some(frame => frame.type === 'subscribed'));

			const original = native.send;
			let refusedCompact = false;
			native.send = function (payload, binary, compress) {
				if (!refusedCompact && binary) {
					refusedCompact = true;
					return 2;
				}
				return original.call(this, payload, binary, compress);
			};

			let emitted = false;
			s.platform.authorizeDelivery((_ws, delivery) => {
				if (!emitted && delivery.event === 'trigger') {
					emitted = true;
					s.platform.publishGame(null, room, 'move', 1);
					s.platform.publishGame(null, room, 'move', 2);
				}
				return true;
			});

			try {
				s.platform.publish(room, 'trigger', 0);
				await until(() => peer.events.length === 1);
			} finally {
				native.send = original;
			}
			expect(refusedCompact).toBe(true);
			expect(gameRoomUsesJson(native.getUserData(), room)).toBe(true);
			expect(peer.events).toEqual([[room, 3, 'move', 2, 'json']]);
		} finally { peer.ws.terminate(); await s.close(); }
	});

	it('does not deliver to the first indexed member when topicEpoch unsubscribes it before send in production', async () => {
		const runtime = await startRealRuntime({ variant: 'default' });
		const outDir = path.resolve(process.cwd(), 'test/fixture', variantOut('default'));
		const { platform } = await import(pathToFileURL(path.join(outDir, 'handler/platform.js')).href);
		const { topicSubscribers } = await import(pathToFileURL(path.join(outDir, 'handler/state.js')).href);
		const first = await connect(runtime.wsUrl);
		const second = await connect(runtime.wsUrl);
		const room = 'game-unsub-first-' + Date.now();
		const origTopicEpoch = platform.topicEpoch;
		try {
			first.send({ type: 'subscribe', topic: room, ref: 1 });
			await until(() => first.records.some(frame => frame.type === 'subscribed' && frame.topic === room));
			second.send({ type: 'subscribe', topic: room, ref: 2 });
			await until(() => second.records.some(frame => frame.type === 'subscribed' && frame.topic === room));

			const members = topicSubscribers.members(room);
			expect(members.length).toBe(2);
			const firstWs = members[0];
			let unsubbed = false;
			platform.topicEpoch = function (t) {
				if (!unsubbed && t === room) {
					unsubbed = true;
					platform.unsubscribe(firstWs, room);
				}
				return origTopicEpoch.call(this, t);
			};

			const res = platform.publishGame(null, room, 'move', { ok: 1 });
			expect(unsubbed).toBe(true);
			expect(res.delivered).toBe(1);
			await until(() => second.events.length === 1);
			await new Promise(resolve => setTimeout(resolve, 40));
			expect(first.events).toEqual([]);
			expect(second.events).toEqual([[room, 1, 'move', { ok: 1 }, 'json']]);
		} finally {
			platform.topicEpoch = origTopicEpoch;
			first.ws.terminate();
			second.ws.terminate();
			await runtime.stop();
		}
	}, 400000);
});
