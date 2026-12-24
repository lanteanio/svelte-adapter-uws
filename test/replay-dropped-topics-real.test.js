// What a replay buffer keeps of a topic it dropped past maxTopics, against the
// platform of the built server, createTestServer and vite dev.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { serverSurfaces } from './helpers/server-surfaces.js';
import { connectRealClient } from './helpers/real-runtime.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { createReplay as otherCopy } from '../src/plugins/replay/server.js?copy';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { replayServers } from '../src/runtime/utils/epoch.js';
import { setOperationalEventSink } from '../src/observability.js';

const DAY = 86_400_000;

describe.each(serverSurfaces)('a replay topic dropped past maxTopics on %s', (surface, boot) => {
	let server, platform, run = 0;
	const clients = [];
	beforeAll(async () => {
		server = await boot();
		platform = server.platform;
	}, 400000);
	afterAll(() => server?.stop());
	afterEach(() => {
		for (const client of clients.splice(0)) client.close();
		resetRuntimeEnv();
	});

	/** A buffer with a place for one topic, so an event on another one drops it, and what it stamped last. */
	function rig(options, create = createReplay) {
		const replay = create({ maxTopics: 1, ...options }), prefix = surface + ++run + '-';
		const say = (topic, data, seq, target = platform) => {
			let stamp;
			const seen = Object.create(target);
			seen.publish = (t, event, row, options) => { stamp = options; return target.publish(t, event, row, options); };
			const result = replay.publish(seen, prefix + topic, 'said', data, seq && { seq });
			expect(result).toMatchObject({ outcome: 'committed', seq: stamp.seq });
			return stamp;
		};
		/** The numbers replay() sends, then how it ends. */
		const answer = (topic, since, epoch, event) => {
			const sent = [], recording = Object.create(platform);
			recording.send = (_ws, _topic, name, data) => { sent.push(name === 'msg' ? data.seq : data?.truncated ? 'truncated' : name); return 1; };
			replay.replay({ getUserData: () => ({}) }, prefix + topic, since, recording, undefined, epoch, event);
			return sent;
		};
		return { replay, say, answer, of: (topic) => prefix + topic };
	}
	/** Let time pass for the buffer only. */
	function clock() {
		let ahead = 0;
		setRuntimeEnv({ clock: { monotonic: () => performance.now() + ahead } });
		return (ms) => { ahead += ms; };
	}
	async function subscriber(topic) {
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		client.send({ type: 'subscribe', topic, ref: 1 });
		return { client, epoch: (await client.waitFor((f) => f?.type === 'subscribed', 5000)).parsed.epoch };
	}

	it('goes on with the number and the epoch of every topic, for the clients too', async () => {
		const { replay, say, of } = rig({ maxTopics: 100 });
		const { client, epoch: acked } = await subscriber(of('board-0'));
		const known = new Map(Array.from({ length: 600 }, (_, i) => ['board-' + i, say('board-' + i, 0)]));
		for (let i = 0; i < 150; i++) {
			const name = 'board-' + (i * 377 + (i >> 2)) % 600, { seq, epoch } = known.get(name);
			expect(say(name, i)).toEqual({ seq: seq + 1, epoch });
			known.get(name).seq++;
		}
		for (const [name, { seq, epoch }] of known) {
			expect(replay.seq(of(name))).toBe(seq);
			expect(replay.currentEpoch(of(name))).toBe(epoch);
			expect(replay.cachedEpoch(of(name))).toBe(epoch);
			expect(platform.topicEpoch(of(name))).toBe(epoch);
			expect(replay.read(of(name), seq, epoch)).toEqual({ events: [], seq, epoch, complete: true });
		}
		const { seq, epoch } = say('board-0', 'last');
		const { parsed } = await client.waitFor((f) => f?.data === 'last', 5000);
		// The frames of vite dev carry a number of their own and no epoch.
		if (surface !== 'Vite dev') expect(parsed).toMatchObject({ seq, epoch: acked });
		expect(epoch).toBe(acked);
	});

	it('lets only the last number pass, and a read does not bring the topic back', () => {
		const { replay, say, answer, of } = rig();
		say('room', 1);
		say('room', 2);
		const { seq, epoch } = say('room', 3), room = of('room');
		say('other', 1);
		expect(seq).toBe(3);
		for (let reads = 0; reads < 2; reads++) {
			expect(answer('room', 3, epoch)).toEqual(['end']);
			expect(answer('room', 3)).toEqual(['end']);
			expect(answer('room', 3, epoch, 'said')).toEqual(['end']);
			// A number that platform.publish() gave to another event.
			expect(answer('room', 3, epoch, 'typing')).toEqual(['truncated']);
			for (const since of [0, 1, 2, 4]) expect(answer('room', since, epoch)).toEqual(['truncated']);
			expect(answer('room', 3, epoch + 1)).toEqual(['rehydrate']);
			for (const since of [0, 1, 2]) {
				expect(replay.read(room, since, epoch)).toEqual({ events: [], seq: 3, epoch, complete: false });
				expect(replay.since(room, since, epoch)).toBeNull();
			}
			expect(replay.since(room, 3, epoch)).toEqual([]);
			expect(replay.since(room, 2)).toEqual([]);
		}
		expect(replay.since(of('other'), 0)).toHaveLength(1);
		expect(say('room', 4)).toEqual({ seq: 4, epoch });
		expect(answer('room', 3, epoch)).toEqual([4, 'end']);
		expect(answer('room', 2, epoch)).toEqual([4, 'truncated']);
		expect(replay.since(room, 3, epoch)).toHaveLength(1);
		expect(replay.since(room, 2, epoch)).toBeNull();
		// It counts again, so the other one had to go.
		expect(replay.since(of('other'), 0)).toEqual([]);
	});

	it('keeps the numbering of the caller and raises its floor', () => {
		const { replay, say, answer, of } = rig();
		say('log', 1, 10);
		say('log', 2, 20);
		const { epoch } = say('log', 3, 30), log = of('log');
		say('other', 1);
		expect(replay.read(log, 30)).toMatchObject({ seq: 30, epoch, complete: true });
		expect(replay.read(log, 29)).toMatchObject({ events: [], seq: 30, complete: false });
		expect(answer('log', 30, epoch)).toEqual(['end']);
		expect(answer('log', 20, epoch)).toEqual(['truncated']);
		expect(replay.since(log, 20, epoch)).toBeNull();
		expect(() => replay.publish(platform, log, 'said', 0)).toThrow(expect.objectContaining({ code: 'REPLAY_SEQ_MODE' }));
		expect(() => replay.publish(platform, log, 'said', 0, { seq: 30 })).toThrow(expect.objectContaining({ code: 'REPLAY_SEQ_NOT_INCREASING' }));
		expect(say('log', 4, 45)).toEqual({ seq: 45, epoch });
		expect(replay.read(log, 30)).toMatchObject({ seq: 45, complete: true, events: [{ seq: 45 }] });
		expect(replay.read(log, 29)).toMatchObject({ complete: false });
		expect(replay.since(log, 30, epoch)).toHaveLength(1);
		expect(replay.since(log, 29, epoch)).toBeNull();
		// The platform refused a message: the last one kept is still the one a client names.
		say('other', 1);
		const refusing = Object.assign(Object.create(platform), { publish() { throw new Error('refused'); } });
		expect(replay.publish(refusing, log, 'edited', 5, { seq: 50 })).toMatchObject({ outcome: 'indeterminate' });
		expect(answer('log', 45, epoch, 'said')).toEqual(['end']);
		expect(answer('log', 45, epoch, 'edited')).toEqual(['truncated']);
		// 'other' is dropped now, and the buffer goes on numbering it.
		expect(() => replay.publish(platform, of('other'), 'said', 0, { seq: 9 })).toThrow(expect.objectContaining({ code: 'REPLAY_SEQ_MODE' }));
	});

	it.each(['clearTopic', 'clear'])('starts a new epoch on %s(), also while the topic is dropped', async (reset) => {
		const { replay, say, answer, of } = rig(), room = of('room');
		say('room', 1);
		const { epoch } = say('room', 2);
		say('other', 1);
		// What a page that loads now takes its rows for.
		const shown = replay.currentEpoch(room);
		replay[reset](room);
		expect(replay.seq(room)).toBe(0);
		expect(answer('room', 2, epoch)).toEqual(['rehydrate']);
		const { epoch: acked } = await subscriber(room);
		if (acked !== undefined) expect(acked).not.toBe(epoch);
		const next = say('room', 3);
		expect(next).toEqual({ seq: 1, epoch: platform.topicEpoch(room) });
		expect([epoch, shown]).not.toContain(next.epoch);
		expect(replay.read(room, 1, epoch)).toMatchObject({ complete: false, events: [] });
		expect(replay.since(of('other'), 0)).toEqual([]);
		// The numbering can change as well.
		say('log', 1, 10);
		say('other', 2);
		replay[reset](of('log'));
		expect(say('log', 2).seq).toBe(1);
	});

	it('forgets a dropped topic after a day, whoever asks first', () => {
		const pass = clock();
		for (const ask of ['publish', 'seq', 'read', 'since', 'cachedEpoch', 'another drop']) {
			const { replay, say, of } = rig(), room = of('room');
			say('room', 1);
			const { epoch } = say('room', 2);
			say('other', 1);
			pass(DAY - 1000);
			expect(replay.read(room, 2, epoch).complete).toBe(true);
			pass(1000);
			if (ask === 'seq') expect(replay.seq(room)).toBe(0);
			else if (ask === 'read') expect(replay.read(room, 2, epoch)).toMatchObject({ seq: 0, complete: false });
			else if (ask === 'since') expect(replay.since(room, 2, epoch)).toBeNull();
			else if (ask === 'cachedEpoch') expect(replay.cachedEpoch(room)).not.toBe(epoch);
			else if (ask === 'another drop') {
				say('third', 1);
				expect(platform.topicEpoch(room)).not.toBe(epoch);
			}
			const next = say('room', 3);
			expect(next.seq).toBe(1);
			expect(next.epoch).not.toBe(epoch);
		}
	});

	it('does not forget a topic in use for a drop from before clear()', () => {
		const pass = clock(), { replay, say, of } = rig({ maxTopics: 2 });
		for (const topic of ['room', 'x', 'y']) say(topic, 1);
		replay.clear();
		for (const topic of ['room', 'z', 'room']) say(topic, 2);
		pass(DAY);
		say('w', 3);
		expect(replay.since(of('room'), 0)).toHaveLength(2);
	});

	it('remembers 10,000 dropped topics and forgets the ones dropped first', () => {
		const { replay, say, of } = rig();
		const first = say('t-0', 0), second = say('t-1', 0);
		for (let i = 2; i <= 10_001; i++) say('t-' + i, 0);
		expect(replay.seq(of('t-0'))).toBe(0);
		expect(replay.currentEpoch(of('t-0'))).not.toBe(first.epoch);
		expect(say('t-1', 1)).toEqual({ seq: 2, epoch: second.epoch });
	});

	it('leaves the topic as it was when the platform throws on its next message, under another epoch', () => {
		const { replay, say, of } = rig({ maxTopics: 2 }), room = of('room');
		say('room', 1);
		const { epoch } = say('room', 2);
		say('x', 1);
		say('y', 1);
		const failing = { publish() { say('new', 1); throw new Error('after sending'); } };
		expect(replay.publish(Object.assign(Object.create(platform), failing), room, 'said', 3)).toMatchObject({ outcome: 'indeterminate', seq: 3 });
		// A client with the uncertain message must not pass for current later on.
		const { seq, epoch: next } = replay.read(room, 0);
		expect([seq, next === epoch]).toEqual([2, false]);
		// The new topic took the place of x. No other one had to go for the failed message.
		expect(['x', 'y', 'new'].map((topic) => replay.since(of(topic), 0).length)).toEqual([0, 1, 1]);
		expect(say('room', 3)).toEqual({ seq: 3, epoch: next });
	});

	it('gives up the number of a message whose topic was dropped before the platform threw', () => {
		for (const seqs of [[undefined, undefined], [10, 20]]) {
			const { replay, say, answer, of } = rig(), room = of('room');
			const { seq, epoch } = say('room', 1, seqs[0]);
			const dropping = Object.assign(Object.create(platform), { publish(...args) {
				platform.publish(...args);
				say('other', 1);
				throw new Error('after sending');
			} });
			expect(replay.publish(dropping, room, 'said', 2, seqs[1] && { seq: seqs[1] })).toMatchObject({ outcome: 'indeterminate', persisted: false });
			expect(replay.read(room, seq)).toMatchObject({ seq, events: [] });
			if (seqs[0]) expect(replay.read(room, seq).complete).toBe(true);
			else expect(answer('room', 2, epoch)).toEqual(['rehydrate']);
			const next = say('room', 'again', seqs[1]);
			expect(next.seq).toBe(seqs[1] ?? 2);
			if (!seqs[0]) expect(next.epoch).not.toBe(epoch);
			expect(replay.read(room, seq, next.epoch)).toMatchObject({ complete: true, events: [{ data: 'again' }] });
		}
	});

	it('gives no epoch and number out twice when two buffers share a dropped topic', () => {
		const a = rig(), b = rig({}, otherCopy), topic = 'shared-' + run, sent = [];
		const seen = Object.assign(Object.create(platform), { publish(name, event, data, options) {
			if (name === topic) sent.push([options.epoch, options.seq]);
			return platform.publish(name, event, data, options);
		} });
		const last = [];
		for (let round = 0; round < 6; round++) for (const [i, { replay, say }] of [a, b].entries()) {
			const before = last[i];
			replay.publish(seen, topic, 'said', round);
			last[i] = sent.at(-1);
			if (before) expect(last[i]).toEqual([before[0], before[1] + 1]);
			expect(replay.currentEpoch(topic)).toBe(platform.topicEpoch(topic));
			if (round % 2) say('other', round);
		}
		expect(new Set(sent.map(String)).size).toBe(12);
	});

	it('warns once when dropped topics keep getting messages, and not about quiet ones', () => {
		replayServers.droppedReported = false;
		const records = [], pass = clock();
		const dispose = setOperationalEventSink((record) => { if (record.event === 'replay.dropped-topics-in-use') records.push(record); });
		try {
			const { say } = rig({ maxTopics: 12 });
			for (let i = 0; i < 40; i++) say('order-' + i, 0);
			for (let i = 0; i < 11; i++) say('order-' + i, 1);
			pass(3_600_000);
			for (let i = 0; i < 11; i++) say('order-' + (20 + i), 1);
			expect(records).toEqual([]);
			for (let i = 0; i < 40; i++) say('order-' + i, 2);
			const other = rig({ maxTopics: 3 }, otherCopy);
			for (let i = 0; i < 60; i++) other.say('order-' + i % 6, i);
			expect(records).toMatchObject([{ severity: 'warn', component: 'plugins.replay', attributes: { maxTopics: 12 } }]);
		} finally {
			dispose();
		}
	});
});
