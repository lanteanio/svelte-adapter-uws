import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { decodeValue } from '../src/runtime/wire-value.js';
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
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe.skipIf(!hasUWS)('production unarmed game fanout first-member unsubscribe', () => {
	it('skips the first indexed member on the unarmed fast path when topicEpoch unsubscribes it', async () => {
		const runtime = await startRealRuntime({ variant: 'default' });
		const outDir = path.resolve(process.cwd(), 'test/fixture', variantOut('default'));
		const { platform } = await import(pathToFileURL(path.join(outDir, 'handler/platform.js')).href);
		const { topicSubscribers } = await import(pathToFileURL(path.join(outDir, 'handler/state.js')).href);
		const { deliveryAuthorization } = await import(pathToFileURL(path.join(outDir, 'handler/delivery-authorization.js')).href);
		const first = await connect(runtime.wsUrl);
		const second = await connect(runtime.wsUrl);
		const room = 'game-unarmed-unsub-' + Date.now();
		const origTopicEpoch = platform.topicEpoch;
		try {
			// Guard against false-green: this test MUST run with deliveryAuthorization unarmed
			// so publishGameToRoom exercises its direct indexedMembers fast path.
			expect(deliveryAuthorization.armed).toBe(false);

			first.send({ type: 'subscribe', topic: room, ref: 1 });
			await until(() => first.records.some((frame) => frame.type === 'subscribed' && frame.topic === room));
			second.send({ type: 'subscribe', topic: room, ref: 2 });
			await until(() => second.records.some((frame) => frame.type === 'subscribed' && frame.topic === room));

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
			await new Promise((resolve) => setTimeout(resolve, 40));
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
