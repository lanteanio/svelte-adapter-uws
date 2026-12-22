// The in-memory replay buffer keeps what the live frame carried: the JSON form
// of the data, taken at the publish.

import { describe, it, expect } from 'vitest';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { createReplay } from '../src/plugins/replay/server.js';

class User {
	constructor(id, name) { this.id = id; this.name = name; this.passwordHash = 'secret-hash'; }
	toJSON() { return { id: this.id, name: this.name }; }
}

/** A platform that builds the live frame the way the server does. */
function framePlatform() {
	const live = [];
	const sent = [];
	return {
		live, sent,
		publish(_topic, _event, data) { live.push(JSON.stringify(data ?? null)); return true; },
		send(_ws, _topic, event, data) { sent.push(JSON.parse(JSON.stringify({ event, data }))); return 1; }
	};
}

describe('the data of a replayed event', () => {
	it.each([
		['an instance whose toJSON hides a field', () => new User(1, 'Ada')],
		['such an instance in an object and in an array', () => ({ owner: new User(1, 'Ada'), members: [new User(2, 'Bo')] })],
		['a list whose toJSON hides an entry', () => Object.assign([1, 'secret'], { toJSON: () => [1] })],
		['a Buffer', () => Buffer.from('ab')],
		['a Date', () => new Date(0)],
		['undefined', () => undefined],
		['numbers without a JSON form', () => [NaN, -0, Infinity]],
		['a plain object', () => ({ text: 'hi', at: new Date(0), gone: undefined, list: [undefined, , null, [true]] })],
		['a Map in an object without a prototype', () => Object.assign(Object.create(null), { map: new Map([[1, 2]]) })],
		['an own __proto__ field', () => JSON.parse('{"__proto__":{"admin":true}}')],
		['a function in an object and a toJSON that returns nothing', () => ({ run() {}, gone: { toJSON() {} } })],
		['a string', () => 'hi "there"']
	])('has the JSON of the live frame for %s', (_name, make) => {
		const platform = framePlatform();
		const replay = createReplay();
		replay.publish(platform, 'feed', 'created', make());
		const [live] = platform.live;

		expect(JSON.stringify(replay.since('feed', 0)[0].data)).toBe(live);
		expect(JSON.stringify(replay.read('feed', 0, replay.currentEpoch('feed')).events[0].data)).toBe(live);
		replay.replay({}, 'feed', 0, platform);
		expect(JSON.stringify(platform.sent[0].data.data)).toBe(live);
	});

	it('does not follow later changes to the published object', () => {
		const platform = framePlatform();
		const replay = createReplay({ size: 2 });
		const post = { title: 'first' };
		for (const title of ['first', 'second', 'third']) {
			post.title = title;
			replay.publish(platform, 'feed', 'edited', post);
		}
		expect(replay.since('feed', 0).map((row) => row.data)).toEqual([{ title: 'second' }, { title: 'third' }]);
	});

	it('keeps no field of an object whose toJSON throws, also when a nested publish keeps its row', () => {
		const failure = new Error('no JSON today');
		class Broken extends User { toJSON() { throw failure; } }
		const platform = framePlatform();
		const replay = createReplay();
		const publish = platform.publish;
		platform.publish = (topic, event, data) => {
			if (event === 'broken') replay.publish(platform, topic, 'nested', { id: 2 });
			return publish(topic, event, data);
		};
		expect(replay.publish(platform, 'feed', 'broken', new Broken(1, 'Ada'))).toMatchObject({ outcome: 'fanout-failed', persisted: true, seq: 1, error: failure });
		expect(replay.since('feed', 0).map((row) => row.data)).toEqual([null, { id: 2 }]);
	});

	it.skipIf(!hasUWS)('is the same for a client that stayed connected and one that recovers', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const replay = createReplay();
		const server = await createTestServer({ handler: {
			resume(ws, { lastSeenSeqs, platform }) {
				for (const [topic, seq] of Object.entries(lastSeenSeqs)) replay.replay(ws, topic, seq, platform);
			}
		} });
		const stayed = await connectRealClient(server.wsUrl);
		const returned = await connectRealClient(server.wsUrl);
		try {
			stayed.send({ type: 'subscribe', topic: 'users', ref: 1 });
			expect(await stayed.waitFor((f) => f?.type === 'subscribed', 5000)).not.toBeNull();
			replay.publish(server.platform, 'users', 'created', new User(1, 'Ada'));
			const live = await stayed.waitFor((f) => f?.event === 'created', 5000);

			returned.send({ type: 'subscribe', topic: 'users', ref: 1, recover: { offset: 0 } });
			const replayed = await returned.waitFor((f) => f?.topic === '__replay:users' && f.event === 'msg', 5000);
			expect(replayed.parsed.data.data).toEqual({ id: 1, name: 'Ada' });
			expect(replayed.parsed.data.data).toEqual(live.parsed.data);
			expect(replayed.raw).not.toContain('secret-hash');
		} finally {
			stayed.close(); returned.close();
			await server.close();
		}
	});
});
