import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS } from './helpers/real-runtime.js';
import { createReplay } from '../src/plugins/replay/server.js';

function recordingPlatform() {
	return {
		calls: [],
		publish(topic, event, data, options) {
			this.calls.push({ topic, event, data, options });
			return true;
		}
	};
}

describe('replay.publish', () => {
	it('keeps returned rows and outcomes stable across wraparound and rollback', () => {
		const replay = createReplay({ size: 1 });
		const platform = recordingPlatform();
		const first = replay.publish(platform, 'chat', 'first', 10);
		const history = replay.since('chat', 0);
		const snapshot = replay.read('chat', 0, replay.currentEpoch('chat'));
		replay.publish(platform, 'chat', 'second', 20);
		platform.publish = () => { throw Error('refused'); };
		const refused = replay.publish(platform, 'chat', 'third', 30);
		expect(refused).toMatchObject({ outcome: 'indeterminate', seq: 3 });
		expect(first).toMatchObject({ outcome: 'committed', seq: 1 });
		expect(history).toEqual([{ seq: 1, topic: 'chat', event: 'first', data: 10 }]);
		expect(snapshot.events).toEqual(history);
		expect(replay.since('chat', 0)).toEqual([{ seq: 2, topic: 'chat', event: 'second', data: 20 }]);
	});

	it('reports a single commit directly from publish', () => {
		const replay = createReplay();
		const platform = recordingPlatform();
		const outcome = replay.publish(platform, 'chat', 'created', { id: 1 });

		expect(outcome).toEqual({
			outcome: 'committed', persisted: true, broadcasted: true, phase: 'complete', seq: 1
		});
		expect(platform.calls).toHaveLength(1);
		expect(replay.publish(platform, 'chat', 'created', { id: 2 })).toMatchObject({
			outcome: 'committed', seq: 2, broadcasted: true
		});
		expect(replay).not.toHaveProperty('publishOutcome');
		expect(platform.calls).toHaveLength(2);
	});

	it('keeps a false fan-out answer committed and durable', () => {
		const replay = createReplay();
		const platform = recordingPlatform();
		platform.publish = function (topic, event, data, options) {
			this.calls.push({ topic, event, data, options });
			return false;
		};

		expect(replay.publish(platform, 'quiet', 'created', 'a')).toEqual({
			outcome: 'committed', persisted: true, broadcasted: false, phase: 'complete', seq: 1
		});
		expect(replay.publish(platform, 'quiet', 'created', 'b')).toMatchObject({ outcome: 'committed', broadcasted: false });
		expect(replay.since('quiet', 0).map((message) => message.data)).toEqual(['a', 'b']);
	});

	it('reports the attempted caller seq even when a nested publish advances the topic', () => {
		const replay = createReplay();
		const platform = recordingPlatform();
		const original = platform.publish;
		platform.publish = function (topic, event, data, options) {
			const result = original.call(this, topic, event, data, options);
			if (event === 'outer') replay.publish(platform, 'feed', 'inner', 'i', { seq: 9 });
			return result;
		};

		expect(replay.publish(platform, 'feed', 'outer', 'o', { seq: 5 })).toEqual({
			outcome: 'committed', persisted: true, broadcasted: true, phase: 'complete', seq: 5
		});
		expect(replay.since('feed', 0).map((message) => [message.event, message.seq])).toEqual([
			['outer', 5], ['inner', 9]
		]);
	});

	it('keeps caller-input refusals as throws without attempting fan-out', () => {
		const replay = createReplay();
		const platform = recordingPlatform();
		expect(() => replay.publish(platform, 'feed', 'created', 'a', { seq: 0 })).toThrow(TypeError);
		expect(() => replay.publish(platform, 'feed', 'created', 'a', { seq: 1, extra: true })).toThrow(TypeError);
		expect(platform.calls).toHaveLength(0);
		expect(replay.seq('feed')).toBe(0);
	});

	it('distinguishes rollback from partial transport after platform.publish throws', () => {
		const replay = createReplay();
		const error = new Error('transport failed after delivery');
		let fail = true;
		const platform = recordingPlatform();
		const original = platform.publish;
		platform.publish = function (topic, event, data, options) {
			original.call(this, topic, event, data, options);
			if (fail) throw error;
			return true;
		};

		const outcome = replay.publish(platform, 'chat', 'created', 'a');
		expect(outcome).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 1, error
		});
		expect(outcome.error).toBe(error);
		expect(replay.seq('chat')).toBe(0);
		expect(replay.since('chat', 0)).toEqual([]);
		expect(platform.calls).toHaveLength(1);

		fail = false;
		expect(replay.publish(platform, 'chat', 'created', 'b')).toMatchObject({ outcome: 'committed', broadcasted: true });
		expect(replay.seq('chat')).toBe(1);
		const [uncertain, next] = platform.calls;
		expect(next.options.epoch).not.toBe(uncertain.options.epoch);
		expect(replay.read('chat', 1, uncertain.options.epoch).complete).toBe(false);
	});

	it('does not relabel a retained row as safe to retry when a nested publish precedes the throw', () => {
		const replay = createReplay();
		const error = new Error('outer transport failed');
		const platform = recordingPlatform();
		const original = platform.publish;
		platform.publish = function (topic, event, data, options) {
			original.call(this, topic, event, data, options);
			if (event === 'outer') {
				replay.publish(platform, 'feed', 'inner', 'i', { seq: 9 });
				throw error;
			}
			return true;
		};

		expect(replay.publish(platform, 'feed', 'outer', 'o', { seq: 5 })).toEqual({
			outcome: 'fanout-failed', persisted: true, broadcasted: null, phase: 'fanout', seq: 5, error
		});
		expect(platform.calls.map((call) => call.event)).toEqual(['outer', 'inner']);
		expect(replay.since('feed', 0).map((message) => [message.event, message.seq])).toEqual([
			['outer', 5], ['inner', 9]
		]);
	});

	it('reports failure to allocate a ring before attempting delivery', () => {
		// This length is outside the JS array range and fails without allocating.
		const replay = createReplay({ size: 2 ** 32 });
		const platform = recordingPlatform();
		expect(replay.publish(platform, 'chat', 'created', 'a', { seq: 5 })).toEqual({
			outcome: 'storage-rejected', persisted: false, broadcasted: false, phase: 'storage', error: expect.any(RangeError)
		});
		expect(replay.seq('chat')).toBe(0);
		expect(replay.since('chat', 0)).toEqual([]);
		expect(platform.calls).toEqual([]);
	});

	it.each([true, false])('does not claim a row overwritten by a nested publish, new topic %s', (fresh) => {
		const replay = createReplay({ size: 1 });
		const error = new Error('fan-out failed');
		const platform = recordingPlatform();
		if (!fresh) replay.publish(platform, 'chat', 'seed', 0);
		const result = replay.publish({
			publish() {
				replay.publish(platform, 'chat', 'inner', 2);
				throw error;
			}
		}, 'chat', 'outer', 1);
		expect(result).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: fresh ? 1 : 2, error
		});
		expect(replay.since('chat', 0).map((m) => m.event)).toEqual(['inner']);
	});

	it('covers existing-topic success, rollback, full-ring caller-floor rollback, and nested fanout-failed', () => {
		const replay = createReplay({ size: 2 });
		const platform = recordingPlatform();
		expect(replay.publish(platform, 'feed', 'a', 1, { seq: 10 })).toEqual({
			outcome: 'committed', persisted: true, broadcasted: true, phase: 'complete', seq: 10
		});
		expect(replay.publish(platform, 'feed', 'b', 2, { seq: 20 })).toEqual({
			outcome: 'committed', persisted: true, broadcasted: true, phase: 'complete', seq: 20
		});

		// Full-ring overwrite throws -> restores slot, seq, start, len, AND caller floor!
		const boom = new Error('existing-topic throw');
		const original = platform.publish;
		let mode = 'throw';
		platform.publish = function (topic, event, data, options) {
			if (mode === 'throw') throw boom;
			if (mode === 'nested-throw' && event === 'outer') {
				original.call(this, topic, event, data, options);
				replay.publish(platform, 'feed', 'inner', 4, { seq: 40 });
				throw boom;
			}
			return original.call(this, topic, event, data, options);
		};

		const rolled = replay.publish(platform, 'feed', 'c', 3, { seq: 30 });
		expect(rolled).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 30, error: boom
		});
		expect(replay.seq('feed')).toBe(20);
		expect(replay.read('feed', 9).complete).toBe(true);
		expect(replay.since('feed', 0).map((m) => [m.event, m.seq])).toEqual([['a', 10], ['b', 20]]);

		// Nested publish on existing topic keeps row in same generation -> fanout-failed.
		mode = 'nested-throw';
		const retained = replay.publish(platform, 'feed', 'outer', 3, { seq: 30 });
		expect(retained).toEqual({
			outcome: 'fanout-failed', persisted: true, broadcasted: null, phase: 'fanout', seq: 30, error: boom
		});
		expect(replay.since('feed', 0).map((m) => [m.event, m.seq])).toEqual([['outer', 30], ['inner', 40]]);
	});

	it('reports indeterminate (persisted: false) when clearTopic, clear, or eviction removes the generation during a throw', () => {
		const boom = new Error('transport error after clear');
		// 1. New topic cleared and replaced during throw.
		const r1 = createReplay();
		const p1 = {
			publish(_topic, event) {
				if (event === 'first') {
					r1.clearTopic('room');
					r1.publish(recordingPlatform(), 'room', 'replacement', 'r');
					throw boom;
				}
				return true;
			}
		};
		expect(r1.publish(/** @type {any} */ (p1), 'room', 'first', 'x')).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 1, error: boom
		});
		expect(r1.since('room', 0).map((m) => m.event)).toEqual(['replacement']);

		// 2. Existing topic cleared during throw.
		const r2 = createReplay();
		const ok = recordingPlatform();
		r2.publish(ok, 'room', 'seed', 1);
		const p2 = {
			publish() {
				r2.clear();
				throw boom;
			}
		};
		expect(r2.publish(/** @type {any} */ (p2), 'room', 'second', 2)).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 2, error: boom
		});
		expect(r2.seq('room')).toBe(0);

		// 3. Existing topic evicted via maxTopics during throw.
		const r3 = createReplay({ maxTopics: 1 });
		r3.publish(ok, 'room', 'seed', 1);
		const p3 = {
			publish(_topic, event) {
				if (event === 'second') {
					r3.publish(ok, 'other', 'evict', 9);
					throw boom;
				}
				return true;
			}
		};
		expect(r3.publish(/** @type {any} */ (p3), 'room', 'second', 2)).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 2, error: boom
		});
		expect(r3.read('room', 0)).toMatchObject({ seq: 1, events: [] });
	});

	it('throws synchronously on missing/invalid platform, mutated cached platform, sequence refusals, and uncopyable data', () => {
		const replay = createReplay();
		expect(() => replay.publish(/** @type {any} */ (null), 'chat', 'a', 1)).toThrow(TypeError);
		expect(() => replay.publish(/** @type {any} */ (undefined), 'chat', 'a', 1)).toThrow(TypeError);
		expect(() => replay.publish(/** @type {any} */ ({}), 'chat', 'a', 1)).toThrow(TypeError);
		expect(() => replay.publish(/** @type {any} */ ('chat'), 'created', 'a', 1)).toThrow(TypeError);
		expect(replay.seq('chat')).toBe(0);

		// Previously cached platform whose publish method is deleted or replaced by a throwing getter.
		const cached = recordingPlatform();
		expect(replay.publish(cached, 'chat', 'ok', 1).outcome).toBe('committed');
		delete /** @type {any} */ (cached).publish;
		expect(() => replay.publish(cached, 'chat', 'deleted', 2)).toThrow(TypeError);
		expect(replay.seq('chat')).toBe(1);

		const getterErr = new Error('accessor boom');
		Object.defineProperty(cached, 'publish', {
			configurable: true,
			get() { throw getterErr; }
		});
		expect(() => replay.publish(cached, 'chat', 'getter', 3)).toThrow(getterErr);
		expect(replay.seq('chat')).toBe(1);

		// Sequence mode and non-increasing refusals throw before touching platform.
		const p = recordingPlatform();
		expect(() => replay.publish(p, 'chat', 'mixed', 1, { seq: 5 })).toThrow(expect.objectContaining({ code: 'REPLAY_SEQ_MODE' }));
		expect(replay.publish(p, 'custom', 'a', 1, { seq: 5 }).outcome).toBe('committed');
		expect(() => replay.publish(p, 'custom', 'b', 2)).toThrow(expect.objectContaining({ code: 'REPLAY_SEQ_MODE' }));
		expect(() => replay.publish(p, 'custom', 'c', 3, { seq: 5 })).toThrow(expect.objectContaining({ code: 'REPLAY_SEQ_NOT_INCREASING' }));

		// Uncopyable data (cyclic object with throwing toJSON / symbol-only non-cloneable) throws before attempt.
		const cyclic = /** @type {any} */ ({ fn: () => {} });
		cyclic.self = cyclic;
		expect(() => replay.publish(p, 'custom', 'bad', cyclic, { seq: 6 })).toThrow(TypeError);
		expect(replay.seq('custom')).toBe(5);
	});
});

const itUWS = hasUWS ? it : it.skip;

itUWS('separates a serialization failure from a transport error after real delivery', { timeout: 30000 }, async () => {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer();
	const replay = createReplay();
	const ws = new WebSocket(server.wsUrl);
	const frames = [];
	ws.on('message', (bytes, isBinary) => { if (!isBinary) frames.push(JSON.parse(bytes.toString())); });
	try {
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'feed', ref: 1 }));
		await expect.poll(() => frames.some((frame) => frame.type === 'subscribed')).toBe(true);

		const full = createReplay({ size: 2 ** 32 });
		const rejected = full.publish(server.platform, 'feed', 'created', { id: 0 });
		expect(rejected).toEqual({
			outcome: 'storage-rejected', persisted: false, broadcasted: false, phase: 'storage', error: expect.any(RangeError)
		});
		const refused = replay.publish(server.platform, 'feed', 'created', 1n);
		expect(refused).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 1
		});
		expect(refused.error).toBeInstanceOf(TypeError);
		const badJson = new Error('invalid data');
		class Row { toJSON() { throw badJson; } }
		const invalid = replay.publish(server.platform, 'feed', 'created', new Row());
		expect(invalid).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 1, error: badJson
		});
		expect(invalid.error).toBe(badJson);
		expect(replay.seq('feed')).toBe(0);

		expect(replay.publish(server.platform, 'feed', 'created', { id: 2 })).toEqual({
			outcome: 'committed', persisted: true, broadcasted: true, phase: 'complete', seq: 1
		});
		const error = new Error('delivery receipt lost');
		const before = replay.currentEpoch('feed');
		const wrapped = {
			publish(...args) {
				server.platform.publish(...args);
				throw error;
			}
		};
		const uncertain = replay.publish(wrapped, 'feed', 'created', { id: 3 });
		expect(uncertain).toEqual({
			outcome: 'indeterminate', persisted: false, broadcasted: null, phase: 'fanout', seq: 2, error
		});
		expect(replay.seq('feed')).toBe(1);
		// The recipient observed seq 2 before the wrapper lost the receipt.
		// Missing the replacement seq 2 must force a fresh snapshot on resume.
		const after = replay.publish(server.platform, 'feed', 'created', { id: 4 });
		expect(after).toMatchObject({ outcome: 'committed', seq: 2 });
		expect(server.platform.topicEpoch('feed')).not.toBe(before);
		expect(replay.read('feed', 2, before).complete).toBe(false);
		expect(replay.since('feed', 0).map((m) => m.data.id)).toEqual([2, 4]);

		// A second topic isolates this committed failure from the uncertain seq.
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'retained', ref: 2 }));
		await expect.poll(() => frames.some((f) => f.type === 'subscribed' && f.topic === 'retained')).toBe(true);
		const unavailable = {
			publish() {
				replay.publish(server.platform, 'retained', 'next', 2);
				throw error;
			}
		};
		const stored = replay.publish(unavailable, 'retained', 'missing', 1);
		expect(stored).toEqual({
			outcome: 'fanout-failed', persisted: true, broadcasted: null, phase: 'fanout', seq: 1, error
		});
		expect(replay.since('retained', 0).map((m) => m.event)).toEqual(['missing', 'next']);
		server.platform.publish('feed', 'barrier', null, { seq: false });
		await expect.poll(() => frames.some((frame) => frame.event === 'barrier')).toBe(true);
		expect(frames.filter((frame) => frame.topic === 'retained' && frame.event).map((f) => f.event)).toEqual(['next']);
		expect(frames.filter((frame) => frame.event === 'created')).toEqual([
			{ topic: 'feed', event: 'created', data: { id: 2 }, seq: 1, epoch: before },
			{ topic: 'feed', event: 'created', data: { id: 3 }, seq: 2, epoch: before },
			{ topic: 'feed', event: 'created', data: { id: 4 }, seq: 2, epoch: server.platform.topicEpoch('feed') }
		]);
	} finally {
		ws.terminate();
		await server.close();
	}
});
