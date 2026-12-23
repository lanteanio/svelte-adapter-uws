// A topic the application numbers itself: replay.publish(platform, topic,
// event, data, { seq }) stores and stamps the caller's seq instead of the
// buffer's counter, so a stream that serves both the replay buffer and its own
// fromSeq source reads one sequence space. The first publish of a buffer
// generation decides how the topic is numbered; mixing the two is refused at
// the call, and so is a seq that does not increase, before anything is stored,
// sent or evicted. Application numbering may have holes, so completeness is
// judged by what the buffer has lost (its floor), not by consecutive numbers.

import { beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS } from './helpers/real-runtime.js';
import { WS_SYNC_TOPIC_EPOCH } from '../src/runtime/utils/ws-symbols.js';
import * as replayModule from '../src/plugins/replay/server.js';

const { createReplay } = replayModule;

/** A platform that records every publish and send, options included. */
function recordingPlatform() {
	const platform = {
		/** @type {{ topic: string, event: string, data: unknown, options: any }[]} */
		published: [],
		/** @type {{ topic: string, event: string, data: any }[]} */
		sent: [],
		epochBumps: 0,
		publish(topic, event, data, options) { platform.published.push({ topic, event, data, options }); return true; },
		send(ws, topic, event, data) { platform.sent.push({ topic, event, data }); return 1; },
		bumpTopicEpoch() { platform.epochBumps++; }
	};
	return platform;
}

/** Throw-site identity: the class, the code, and the message. */
function refusal(fn) {
	try { fn(); } catch (err) { return { type: err.constructor.name, code: err.code, message: String(err.message) }; }
	return null;
}

/** Data neither structuredClone nor the JSON fallback can copy. */
const uncopyable = () => ({ fn() {}, big: 1n });

describe('replay features', () => {
	it('declares exactly the shipped capabilities, frozen', () => {
		expect(replayModule.features).toEqual({ callerSeq: true });
		expect(Object.isFrozen(replayModule.features)).toBe(true);
		expect(() => { /** @type {any} */ (replayModule.features).callerSeq = false; }).toThrow(TypeError);
		expect(replayModule.features.callerSeq).toBe(true);
		const replay = createReplay();
		expect(replay.features).toBe(replayModule.features);
		expect(() => { replay.features = {}; }).toThrow(TypeError);
		expect(replay.features.callerSeq).toBe(true);
	});

	it('chooses numbering on the installed provider, including wrappers', () => {
		const platform = recordingPlatform();
		const current = createReplay();
		const other = createReplay();
		const legacy = {
			publish(p, t, e, data, options) {
				expect(options).toBeUndefined();
				return other.publish(p, t, e, data);
			}
		};
		let installed = current;
		const forwarding = {
			get features() { return installed.features; },
			publish(...args) { return installed.publish(...args); }
		};
		const opaque = { publish: current.publish };

		function write(buffer, topic) {
			const options = buffer.features?.callerSeq === true ? { seq: 42 } : undefined;
			buffer.publish(platform, topic, 'row', null, options);
		}
		write(forwarding, 'provided');
		installed = legacy;
		expect(forwarding.features).toBeUndefined();
		write(forwarding, 'older');
		write(opaque, 'opaque');
		expect(platform.published.map((p) => p.options.seq)).toEqual([42, 1, 1]);
		expect(current.seq('provided')).toBe(42);
		expect(other.seq('older')).toBe(1);
		expect(current.seq('opaque')).toBe(1);
	});
});

describe('replay.publish with a caller seq', () => {
	/** @type {ReturnType<typeof createReplay>} */
	let replay;
	/** @type {ReturnType<typeof recordingPlatform>} */
	let platform;
	beforeEach(() => {
		replay = createReplay({ size: 4 });
		platform = recordingPlatform();
	});

	it('stores and stamps the caller seq, numbers and bigints alike', () => {
		expect(replay.publish(platform, 'feed', 'created', { id: 1 }, { seq: 10 })).toMatchObject({ outcome: 'committed', seq: 10, broadcasted: true });
		replay.publish(platform, 'feed', 'created', { id: 2 }, { seq: 12n });
		expect(platform.published.map((p) => p.options)).toEqual([
			{ seq: 10, epoch: expect.any(Number) },
			{ seq: 12, epoch: expect.any(Number) }
		]);
		expect(replay.seq('feed')).toBe(12);
		expect(replay.since('feed', 0).map((m) => m.seq)).toEqual([10, 12]);
	});

	it('leaves buffer-numbered publishes as they were', () => {
		replay.publish(platform, 'chat', 'msg', 'a');
		replay.publish(platform, 'chat', 'msg', 'b', {});
		replay.publish(platform, 'chat', 'msg', 'c', { seq: undefined });
		replay.publish(platform, 'chat', 'msg', 'd', null);
		expect(platform.published.map((p) => p.options)).toEqual([
			{ seq: 1, epoch: expect.any(Number) },
			{ seq: 2, epoch: expect.any(Number) },
			{ seq: 3, epoch: expect.any(Number) },
			{ seq: 4, epoch: expect.any(Number) }
		]);
	});

	it('refuses a seq that does not increase, before storing or sending anything', () => {
		replay.publish(platform, 'feed', 'created', 'a', { seq: 7 });
		for (const seq of [7, 6, 1]) {
			const r = refusal(() => replay.publish(platform, 'feed', 'created', 'late', { seq }));
			expect(r?.type, String(seq)).toBe('RangeError');
			expect(r?.code).toBe('REPLAY_SEQ_NOT_INCREASING');
			expect(r?.message).toContain(`seq ${seq} is not above`);
			expect(r?.message).toContain('current seq 7');
		}
		expect(platform.published).toHaveLength(1);
		expect(replay.seq('feed')).toBe(7);
		expect(replay.since('feed', 0).map((m) => m.data)).toEqual(['a']);
	});

	it('refuses mixing the two numberings on one topic, both ways', () => {
		replay.publish(platform, 'caller', 'e', 1, { seq: 5 });
		const noSeq = refusal(() => replay.publish(platform, 'caller', 'e', 2));
		expect(noSeq?.type).toBe('Error');
		expect(noSeq?.code).toBe('REPLAY_SEQ_MODE');
		expect(noSeq?.message).toContain('numbered by the caller (current seq 5)');

		replay.publish(platform, 'counter', 'e', 1);
		const withSeq = refusal(() => replay.publish(platform, 'counter', 'e', 2, { seq: 9 }));
		expect(withSeq?.type).toBe('Error');
		expect(withSeq?.code).toBe('REPLAY_SEQ_MODE');
		expect(withSeq?.message).toContain("numbered by the buffer's counter (current seq 1)");
		expect(withSeq?.message).toContain('caller seq 9 is refused');

		expect(platform.published).toHaveLength(2);
		expect(replay.seq('caller')).toBe(5);
		expect(replay.seq('counter')).toBe(1);
	});

	it('names neither the topic nor a refused value that could carry request data', () => {
		const topic = 'user:alice@example.com:inbox';
		replay.publish(platform, topic, 'e', 1, { seq: 5 });
		const messages = [
			refusal(() => replay.publish(platform, topic, 'e', 2)),
			refusal(() => replay.publish(platform, topic, 'e', 2, { seq: 5 })),
			refusal(() => replay.publish(platform, topic, 'e', 2, { seq: 'secret-token' })),
			refusal(() => replay.publish(platform, topic, 'e', 2, 'secret-token'))
		].map((r) => r?.message ?? '');
		for (const message of messages) {
			expect(message).not.toBe('');
			expect(message).not.toContain('alice');
			expect(message).not.toContain('secret-token');
		}
		expect(messages[2]).toContain('received a string');
		expect(messages[3]).toContain('received a string');
	});

	it('refuses a seq the wire cannot carry, with the explicit-seq texts of the platform', () => {
		for (const seq of [0, -1, 1.5, Number.NaN, Infinity, '7', true, false, null, {}, 0n, -3n]) {
			const r = refusal(() => replay.publish(platform, 'feed', 'e', 1, { seq }));
			expect(r?.type, String(seq)).toBe('TypeError');
			expect(r?.message).toContain('publish seq must be a positive integer');
		}
		for (const seq of [2 ** 53, 2n ** 53n]) {
			const r = refusal(() => replay.publish(platform, 'feed', 'e', 1, { seq }));
			expect(r?.type, String(seq)).toBe('TypeError');
			expect(r?.message).toContain('safe-integer range');
		}
		expect(platform.published).toHaveLength(0);
		expect(replay.seq('feed')).toBe(0);
	});

	it('refuses options that are not a plain object holding only seq', () => {
		class Options { constructor() { this.seq = 5; } }
		for (const options of [42, 'x', true, [], [7], () => {}, new Map([['seq', 5]]), new Options(), Object.create({ seq: 5 })]) {
			const r = refusal(() => replay.publish(platform, 'feed', 'e', 1, /** @type {any} */ (options)));
			expect(r?.type, String(options)).toBe('TypeError');
			expect(r?.message).toContain('publish options must be a plain object such as { seq }');
		}
		const hidden = { seq: 4 };
		Object.defineProperty(hidden, 'relay', { value: false, enumerable: false });
		for (const [options, key] of [...['relay', 'compress', 'jitterMs'].map((k) => [{ seq: 4, [k]: 1 }, k]), [hidden, 'relay']]) {
			const r = refusal(() => replay.publish(platform, 'feed', 'e', 1, /** @type {any} */ (options)));
			expect(r?.type, key).toBe('TypeError');
			expect(r?.message).toContain(`publish options accept only seq; received an unknown option "${key}" (a platform.publish option)`);
		}
		// Any other key stays unnamed: options spread from request data would
		// carry request-chosen names.
		for (const options of [{ sequence: 42 }, { seq: 4, alice: 1 }, { seq: 4, ['user@example.com']: 1 }, { seq: 4, [Symbol('relay')]: false }]) {
			const r = refusal(() => replay.publish(platform, 'feed', 'e', 1, /** @type {any} */ (options)));
			expect(r?.type).toBe('TypeError');
			expect(r?.message).toContain('publish options accept only seq; received an unknown option');
			for (const name of ['sequence', 'alice', 'example.com']) expect(r?.message).not.toContain(name);
		}
		expect(platform.published).toHaveLength(0);
		expect(replay.seq('feed')).toBe(0);
	});

	it('enumerates a proxy once and retains own-key order for hidden properties and symbols', () => {
		const seen = [];
		const options = new Proxy({ get seq() { seen.push('seq'); return 3; } }, {
			ownKeys(target) { seen.push('keys'); return Reflect.ownKeys(target); }
		});
		expect(replay.publish(platform, 'feed', 'e', null, options)).toMatchObject({ seq: 3 });
		expect(seen).toEqual(['keys', 'seq']);

		const hidden = Object.create(null);
		Object.defineProperties(hidden, { seq: { value: 4 }, relay: { value: false }, [Symbol()]: { value: true } });
		expect(() => replay.publish(platform, 'feed', 'e', null, hidden)).toThrow('unknown option "relay"');
		const reordered = new Proxy(hidden, { ownKeys: target => Reflect.ownKeys(target).reverse() });
		const error = refusal(() => replay.publish(platform, 'feed', 'e', null, reordered));
		expect(error?.message).toMatch(/unknown option$/);
		const valid = Object.defineProperty({}, 'seq', { value: 4 });
		expect(replay.publish(platform, 'feed', 'e', null, valid)).toMatchObject({ seq: 4 });
	});

	it('reads only an own seq, so a polluted prototype cannot switch the numbering', () => {
		replay.publish(platform, 'feed', 'e', 1, Object.create(null));
		/** @type {any} */ (Object.prototype).seq = 60;
		try {
			replay.publish(platform, 'feed', 'e', 2, {});
		} finally {
			delete (/** @type {any} */ (Object.prototype)).seq;
		}
		expect(platform.published.map((p) => p.options)).toEqual([
			{ seq: 1, epoch: expect.any(Number) },
			{ seq: 2, epoch: expect.any(Number) }
		]);
	});

	it('changes nothing when the data cannot be copied, on either numbering', () => {
		replay.publish(platform, 'feed', 'e', 1, { seq: 3 });
		expect(() => replay.publish(platform, 'feed', 'e', uncopyable(), { seq: 4 })).toThrow();
		expect(replay.seq('feed')).toBe(3);
		replay.publish(platform, 'feed', 'e', 2, { seq: 4 });

		replay.publish(platform, 'chat', 'e', 1);
		expect(() => replay.publish(platform, 'chat', 'e', uncopyable())).toThrow();
		expect(replay.seq('chat')).toBe(1);
		replay.publish(platform, 'chat', 'e', 2);

		expect(platform.published.map((p) => p.options)).toEqual([
			{ seq: 3, epoch: expect.any(Number) },
			{ seq: 4, epoch: expect.any(Number) },
			{ seq: 1, epoch: expect.any(Number) },
			{ seq: 2, epoch: expect.any(Number) }
		]);
		expect(replay.since('chat', 0).map((m) => m.data)).toEqual([1, 2]);
	});

	it('changes nothing when platform.publish throws, on either numbering', () => {
		const small = createReplay({ size: 4, maxTopics: 2 });
		const refusing = recordingPlatform();
		let refuse = false;
		const publish = refusing.publish;
		refusing.publish = (...args) => {
			if (refuse) throw new TypeError('the platform refused');
			return publish(...args);
		};
		small.publish(refusing, 'feed', 'e', 1, { seq: 3 });
		small.publish(refusing, 'chat', 'e', 1);
		refuse = true;
		expect(small.publish(refusing, 'feed', 'e', 2, { seq: 4 })).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		expect(small.publish(refusing, 'chat', 'e', 2)).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		expect(small.publish(refusing, 'other', 'e', 1, { seq: 9 })).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		refuse = false;
		expect(small.seq('feed')).toBe(3);
		expect(small.seq('chat')).toBe(1);
		expect(small.seq('other')).toBe(0);
		expect(refusing.epochBumps).toBe(0);
		small.publish(refusing, 'feed', 'e', 2, { seq: 4 });
		small.publish(refusing, 'chat', 'e', 2);
		expect(small.since('feed', 0).map((m) => m.seq)).toEqual([3, 4]);
		expect(small.since('chat', 0).map((m) => m.seq)).toEqual([1, 2]);
		// The refused 'other' left nothing behind: a counter publish to it is no
		// mode refusal, and making room for it evicts exactly one topic.
		small.publish(refusing, 'other', 'e', 1);
		expect(small.seq('other')).toBe(1);
		expect(refusing.epochBumps).toBe(0);
		expect(small.since('feed', 0)).toEqual([]);
		expect(small.seq('chat')).toBe(2);
	});

	it('keeps both messages when a publish made while serializing preceded the throw', () => {
		const nesting = recordingPlatform();
		let depth = 0;
		const publish = nesting.publish;
		nesting.publish = (...args) => {
			if (args[1] !== 'outer') return publish(...args);
			depth++;
			try {
				// What a toJSON could do while the platform serializes the data.
				replay.publish(nesting, 'feed', 'inner', 'i', { seq: 8 });
			} finally {
				depth--;
			}
			throw new TypeError('the platform refused');
		};
		replay.publish(nesting, 'feed', 'e', 'a', { seq: 5 });
		expect(replay.publish(nesting, 'feed', 'outer', 'o', { seq: 7 })).toMatchObject({
			outcome: 'fanout-failed', persisted: true, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		expect(depth).toBe(0);
		expect(replay.seq('feed')).toBe(8);
		expect(replay.since('feed', 0).map((m) => m.seq)).toEqual([5, 7, 8]);
	});

	it('restores a full ring when platform.publish throws', () => {
		const two = createReplay({ size: 2 });
		const refusing = recordingPlatform();
		let refuse = false;
		const publish = refusing.publish;
		refusing.publish = (...args) => {
			if (refuse) throw new TypeError('the platform refused');
			return publish(...args);
		};
		two.publish(refusing, 'feed', 'e', 'a', { seq: 5 });
		two.publish(refusing, 'feed', 'e', 'b', { seq: 6 });
		two.publish(refusing, 'chat', 'e', 'a');
		two.publish(refusing, 'chat', 'e', 'b');
		refuse = true;
		expect(two.publish(refusing, 'feed', 'e', 'c', { seq: 7 })).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		expect(two.publish(refusing, 'chat', 'e', 'c')).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		expect(two.since('feed', 0).map((m) => m.data)).toEqual(['a', 'b']);
		expect(two.since('chat', 0).map((m) => m.data)).toEqual(['a', 'b']);
		// The floor is back on 4, so a cursor at 4 still reads as complete.
		expect(two.read('feed', 4)).toMatchObject({ complete: true, seq: 6 });
		expect(two.read('chat', 0, two.currentEpoch('chat'))).toMatchObject({ complete: true, seq: 2 });
	});

	it('leaves a topic another publish replaced inside the failed call alone', () => {
		const nesting = recordingPlatform();
		const publish = nesting.publish;
		nesting.publish = (...args) => {
			if (args[1] !== 'outer') return publish(...args);
			replay.clearTopic('fresh');
			replay.publish(nesting, 'fresh', 'inner', 'i', { seq: 9 });
			throw new TypeError('the platform refused');
		};
		expect(replay.publish(nesting, 'fresh', 'outer', 'o', { seq: 7 })).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		expect(replay.seq('fresh')).toBe(9);
		expect(replay.since('fresh', 0).map((m) => m.data)).toEqual(['i']);
	});

	it.each(['normal', 'replace', 'rotate', 'throw'])('rechecks a live delivery after the epoch sync getter can %s', (action) => {
		const topic = 'sync-getter-' + action;
		const next = createReplay();
		let epoch = 0xe1234567;
		const provider = {
			...platform,
			topicEpoch() { return epoch; },
			[WS_SYNC_TOPIC_EPOCH](_topic, stamp) { epoch = stamp; }
		};
		replay.publish(provider, topic, 'seed', 1);
		const original = epoch;
		let reads = 0;
		const calls = [];
		const wrapped = {
			...provider,
			get [WS_SYNC_TOPIC_EPOCH]() {
				reads++;
				if (action === 'replace') next.publish(provider, topic, 'new', 3);
				if (action === 'rotate') {
					const failed = { ...provider, publish() { throw new Error('fan-out failed'); } };
					replay.publish(failed, topic, 'uncertain', 3);
				}
				if (action === 'throw') throw new Error('unavailable');
				return function (name, stamp) {
					calls.push([this === wrapped, name, stamp]);
					epoch = stamp;
				};
			}
		};
		expect(replay.publish(wrapped, topic, 'outer', 2)).toMatchObject({ outcome: 'committed', seq: 2 });
		expect(reads).toBe(1);
		expect(calls).toEqual(action === 'normal' ? [[true, topic, original]] : []);
		if (action === 'replace' || action === 'rotate') expect(epoch).not.toBe(original);
		expect(epoch).toBe((action === 'replace' ? next : replay).currentEpoch(topic));
	});

	it('restores partial and wrapped odd-sized rings and refreshes topic recency on writes', () => {
		const buffer = createReplay({ size: 3, maxTopics: 2 });
		const failed = { publish() { throw new Error('refused'); } };
		const send = (target, id) => buffer.publish(target, 'odd', 'row', id, { seq: id * 10 });
		send(platform, 1);
		expect(send(failed, 2).outcome).toBe('indeterminate');
		expect(buffer.read('odd', 9)).toMatchObject({ complete: true, seq: 10 });
		for (let i = 2; i <= 5; i++) send(platform, i);
		expect(send(failed, 6).outcome).toBe('indeterminate');
		expect(buffer.read('odd', 20)).toMatchObject({ complete: true, seq: 50 });
		expect(buffer.since('odd', 0).map(row => row.data)).toEqual([3, 4, 5]);
		buffer.publish(platform, 'idle', 'row', 1);
		send(platform, 6);
		buffer.publish(platform, 'new', 'row', 1);
		expect(buffer.since('idle', 0)).toEqual([]);
		expect(buffer.since('odd', 0).map(row => row.data)).toEqual([4, 5, 6]);
		expect(buffer.read('odd', 20).complete).toBe(false);
		expect(buffer.read('odd', 30).complete).toBe(true);
	});

	it('rejects a stale or mixed sequence before a platform getter can clear the topic', () => {
		replay.publish(platform, 'feed', 'seed', 1, { seq: 40 });
		const clearing = {
			get publish() {
				replay.clearTopic('feed');
				return platform.publish;
			}
		};
		expect(refusal(() => replay.publish(clearing, 'feed', 'late', 2, { seq: 25 }))?.code).toBe('REPLAY_SEQ_NOT_INCREASING');
		expect(refusal(() => replay.publish(clearing, 'feed', 'mixed', 3))?.code).toBe('REPLAY_SEQ_MODE');
		expect(replay.seq('feed')).toBe(40);
		expect(platform.published.map((p) => p.event)).toEqual(['seed']);
	});

	it.each([25, 40])('keeps the write made by a platform epoch lookup before caller seq %i', (seq) => {
		const buffer = createReplay({ maxTopics: 1 });
		const provider = {
			...platform,
			[WS_SYNC_TOPIC_EPOCH]() {},
			topicEpoch(topic) {
				buffer.publish(platform, topic, 'inner', 1, { seq: 30 });
				return 123;
			}
		};
		const write = () => buffer.publish(provider, 'feed', 'outer', 2, { seq });
		if (seq === 25) expect(refusal(write)?.code).toBe('REPLAY_SEQ_NOT_INCREASING');
		else expect(write()).toMatchObject({ outcome: 'committed', seq: 40 });
		const expected = seq === 25 ? [30] : [30, 40];
		expect(buffer.since('feed', 0).map((m) => m.seq)).toEqual(expected);
		expect(platform.published.map((p) => p.options.seq)).toEqual(expected);
		buffer.publish(platform, 'other', 'evict', 3);
		expect(buffer.since('feed', 0)).toEqual([]);
	});

	it('avoids a second platform epoch lookup when the first publishes through the same provider', () => {
		let reads = 0;
		const provider = {
			...platform,
			[WS_SYNC_TOPIC_EPOCH]() {},
			topicEpoch(topic) {
				if (++reads === 1) replay.publish(provider, topic, 'inner', 1);
				return 456;
			}
		};
		expect(replay.publish(provider, 'feed', 'outer', 2)).toMatchObject({ outcome: 'committed', seq: 2 });
		expect(reads).toBe(1);
		expect(platform.published.map((p) => p.options)).toEqual([
			{ seq: 1, epoch: replay.currentEpoch('feed') },
			{ seq: 2, epoch: replay.currentEpoch('feed') }
		]);
	});

	it('does not consult the platform epoch when storage cannot be allocated', () => {
		const buffer = createReplay({ size: 2 ** 32 });
		let reads = 0;
		const provider = {
			...platform,
			[WS_SYNC_TOPIC_EPOCH]() {},
			topicEpoch() { reads++; return 321; }
		};
		expect(buffer.publish(provider, 'feed', 'row', 1).outcome).toBe('storage-rejected');
		expect(reads).toBe(0);
	});

	it('preserves a replacement published while bumping the retired topic epoch', () => {
		let epoch = 321;
		const provider = {
			...platform,
			[WS_SYNC_TOPIC_EPOCH](_topic, next) { epoch = next; },
			topicEpoch() { return epoch; },
			bumpTopicEpoch(topic) {
				epoch = 654;
				replay.publish(provider, topic, 'replacement', 2);
			}
		};
		replay.publish(provider, 'feed', 'seed', 1);
		replay.clearTopic('feed');
		expect(replay.since('feed', 0).map((m) => m.event)).toEqual(['replacement']);
		expect(epoch).toBe(replay.currentEpoch('feed'));
	});

	it.each([true, false])('keeps a replacement generation after successful fan-out, new topic %s', (fresh) => {
		let epoch = 789;
		const provider = {
			...platform,
			[WS_SYNC_TOPIC_EPOCH](_topic, next) { epoch = next; },
			topicEpoch() { return epoch; },
			publish(topic, event, data, options) {
				const result = platform.publish(topic, event, data, options);
				if (event === 'outer') {
					if (fresh) replay.clearTopic(topic);
					else replay.clear();
					replay.publish(provider, topic, 'replacement', 2);
				}
				return result;
			}
		};
		if (!fresh) replay.publish(provider, 'feed', 'seed', 0);
		expect(replay.publish(provider, 'feed', 'outer', 1).outcome).toBe('committed');
		expect(replay.since('feed', 0).map((m) => m.event)).toEqual(['replacement']);
		expect(epoch).toBe(replay.currentEpoch('feed'));
		expect(epoch).not.toBe(platform.published[0].options.epoch);
	});

	it.each([
		[25, 'REPLAY_SEQ_NOT_INCREASING'],
		[40, 'PLATFORM_REFUSED']
	])('revalidates sequence %i and its rollback floor after a new platform accessor', (outer, code) => {
		const one = createReplay({ size: 1 });
		one.publish(platform, 'feed', 'e', 'first', { seq: 10 });
		let accessed = false;
		const replacement = {
			get publish() {
				if (!accessed) {
					accessed = true;
					one.publish(platform, 'feed', 'e', 'from accessor', { seq: 30 });
				}
				return () => { throw Object.assign(new Error('outer refused'), { code: 'PLATFORM_REFUSED' }); };
			}
		};
		const attempt = () => one.publish(replacement, 'feed', 'e', 'outer', { seq: outer });
		if (code === 'PLATFORM_REFUSED') {
			expect(attempt()).toMatchObject({ outcome: 'indeterminate', persisted: false, error: { code } });
		} else {
			expect(refusal(attempt)).toMatchObject({ code });
		}
		expect(one.read('feed', 9).complete).toBe(false);
		expect(one.read('feed', 10)).toMatchObject({ complete: true, seq: 30, events: [{ seq: 30, data: 'from accessor' }] });
	});

	it('copies the data before it reads the topic, so a getter that publishes cannot break the order', () => {
		replay.publish(platform, 'feed', 'e', 'a', { seq: 5 });
		const sneaky = { get value() { replay.publish(platform, 'feed', 'e', 'inner', { seq: 8 }); return 1; } };
		const r = refusal(() => replay.publish(platform, 'feed', 'e', sneaky, { seq: 7 }));
		expect(r).toMatchObject({ type: 'RangeError', code: 'REPLAY_SEQ_NOT_INCREASING' });
		expect(replay.since('feed', 0).map((m) => m.seq)).toEqual([5, 8]);

		const counted = { get value() { replay.publish(platform, 'chat', 'e', 'inner'); return 1; } };
		replay.publish(platform, 'chat', 'e', counted);
		expect(replay.since('chat', 0).map((m) => m.seq)).toEqual([1, 2]);
		expect(platform.published.filter((p) => p.topic === 'chat').map((p) => p.options.seq)).toEqual([1, 2]);
	});

	it('knows the platform of a first publish that is still running', () => {
		const clearing = recordingPlatform();
		const publish = clearing.publish;
		clearing.publish = (...args) => {
			replay.clearTopic('feed');
			return publish(...args);
		};
		replay.publish(clearing, 'feed', 'e', 1, { seq: 3 });
		expect(clearing.epochBumps).toBe(1);
	});

	it('keeps the last real platform when a publish is handed none', () => {
		replay.publish(platform, 'feed', 'e', 1, { seq: 3 });
		expect(() => replay.publish(/** @type {any} */ (undefined), 'feed', 'e', 2, { seq: 4 })).toThrow(TypeError);
		expect(() => replay.publish(/** @type {any} */ ('feed'), 'feed', 'e', 2, { seq: 4 })).toThrow(TypeError);
		expect(replay.seq('feed')).toBe(3);
		replay.clearTopic('feed');
		expect(platform.epochBumps).toBe(1);
	});

	it('evicts nothing for a topic whose failed first publish another publish ran inside', () => {
		const small = createReplay({ size: 4, maxTopics: 2 });
		const nesting = recordingPlatform();
		const publish = nesting.publish;
		nesting.publish = (...args) => {
			if (args[1] !== 'outer') return publish(...args);
			small.publish(nesting, 'b', 'inner', 'i');
			throw new TypeError('the platform refused');
		};
		small.publish(nesting, 'z', 'e', 1);
		expect(small.publish(nesting, 't', 'outer', 'o')).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		// t never counted against maxTopics, so making room for b evicted nothing.
		expect(nesting.epochBumps).toBe(0);
		expect(small.seq('z')).toBe(1);
		expect(small.seq('b')).toBe(1);
		expect(small.seq('t')).toBe(0);
	});

	it('still makes room for a new topic that a publish nested in its failed first publish kept', () => {
		const small = createReplay({ size: 4, maxTopics: 2 });
		const nesting = recordingPlatform();
		const publish = nesting.publish;
		nesting.publish = (...args) => {
			if (args[1] !== 'outer') return publish(...args);
			small.publish(nesting, 'b', 'inner', 'i');
			small.publish(nesting, 't', 'inner', 'i');
			throw new TypeError('the platform refused');
		};
		small.publish(nesting, 'z', 'e', 1);
		expect(small.publish(nesting, 't', 'outer', 'o')).toMatchObject({
			outcome: 'fanout-failed', persisted: true, broadcasted: null, error: expect.objectContaining({ message: 'the platform refused' })
		});
		// t was kept (its inner publish stands), so the least recently used z
		// makes room and the buffer is back at maxTopics.
		expect(small.seq('t')).toBe(2);
		expect(small.seq('b')).toBe(1);
		expect(small.since('z', 0)).toEqual([]);
		expect(nesting.epochBumps).toBe(0);
	});

	it('gives a publish nested in platform.publish on an existing topic the next seq', () => {
		const nesting = recordingPlatform();
		const publish = nesting.publish;
		nesting.publish = (...args) => {
			if (args[1] === 'outer' && args[0] === 'chat') replay.publish(nesting, 'chat', 'inner', 'i');
			if (args[1] === 'outer' && args[0] === 'feed') replay.publish(nesting, 'feed', 'inner', 'i', { seq: 9 });
			return publish(...args);
		};
		replay.publish(nesting, 'chat', 'e', 'a');
		replay.publish(nesting, 'feed', 'e', 'a', { seq: 5 });
		replay.publish(nesting, 'chat', 'outer', 'o');
		replay.publish(nesting, 'feed', 'outer', 'o', { seq: 7 });
		expect(replay.since('chat', 0).map((m) => [m.event, m.seq])).toEqual([['e', 1], ['outer', 2], ['inner', 3]]);
		expect(replay.since('feed', 0).map((m) => [m.event, m.seq])).toEqual([['e', 5], ['outer', 7], ['inner', 9]]);
		expect(replay.seq('chat')).toBe(3);
		expect(replay.seq('feed')).toBe(9);
	});

	it('never evicts a topic whose first publish is still running, nor for it', () => {
		const small = createReplay({ size: 4, maxTopics: 2 });
		const nesting = recordingPlatform();
		const publish = nesting.publish;
		nesting.publish = (...args) => {
			if (args[1] === 'outer') {
				small.publish(nesting, 'z', 'inner', 'i');
				small.publish(nesting, 'b', 'inner', 'i');
				small.publish(nesting, 'c', 'inner', 'i');
			}
			return publish(...args);
		};
		small.publish(nesting, 'z', 'e', 1);
		small.publish(nesting, 't', 'outer', 'o');
		// t was the least recently used throughout, but its publish succeeded:
		// z made room for c while t was in flight, and b made room for t.
		expect(small.seq('t')).toBe(1);
		expect(small.seq('c')).toBe(1);
		expect(small.since('z', 0)).toEqual([]);
		expect(small.since('b', 0)).toEqual([]);
		expect(nesting.epochBumps).toBe(0);
	});

	it('keeps every in-flight topic across nested first publishes', () => {
		const small = createReplay({ size: 2, maxTopics: 1 });
		const nesting = recordingPlatform();
		const publish = nesting.publish;
		nesting.publish = (...args) => {
			if (args[0] === 'outer') {
				expect(small.publish(nesting, 'middle', 'e', 'b')).toMatchObject({
					outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'middle refused' })
				});
				expect(small.seq('outer')).toBe(1);
				throw new TypeError('outer refused');
			}
			if (args[0] === 'middle') {
				small.publish(nesting, 'inner', 'e', 'c');
				expect(small.seq('outer')).toBe(1);
				expect(small.seq('middle')).toBe(1);
				throw new TypeError('middle refused');
			}
			// Put the protected topics ahead of the only candidate for eviction.
			if (args[0] === 'inner') small.seq('old');
			return publish(...args);
		};
		small.publish(nesting, 'old', 'e', 'a');
		expect(small.publish(nesting, 'outer', 'e', 'b')).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.objectContaining({ message: 'outer refused' })
		});
		expect(small.since('old', 0)).toEqual([]);
		expect(small.seq('outer')).toBe(0);
		expect(small.seq('middle')).toBe(0);
		expect(small.since('inner', 0).map((entry) => entry.data)).toEqual(['c']);
		expect(nesting.epochBumps).toBe(0);
	});

	it('leaves the eviction order alone for a publish the buffer itself refuses', () => {
		const small = createReplay({ size: 4, maxTopics: 2 });
		small.publish(platform, 'a', 'e', 1, { seq: 5 });
		small.publish(platform, 'b', 'e', 1);
		expect(() => small.publish(platform, 'a', 'e', 2, { seq: 5 })).toThrow(RangeError);
		expect(() => small.publish(platform, 'a', 'e', 2)).toThrow(Error);
		small.publish(platform, 'c', 'e', 1);
		// a is still the least recently used, so c's arrival evicts a, not b.
		expect(small.since('a', 0)).toEqual([]);
		expect(small.seq('b')).toBe(1);
	});

	it('evicts nothing for a publish it refuses', () => {
		const small = createReplay({ size: 4, maxTopics: 1 });
		small.publish(platform, 'a', 'e', 1);
		const epochOfA = small.currentEpoch('a');
		const refused = [
			() => small.publish(platform, 'b', 'e', 1, { seq: 0 }),
			() => small.publish(platform, 'b', 'e', 1, { seq: '5' }),
			() => small.publish(platform, 'b', 'e', 1, /** @type {any} */ (42)),
			() => small.publish(platform, 'b', 'e', 1, /** @type {any} */ ({ sequence: 5 })),
			() => small.publish(platform, 'b', 'e', uncopyable(), { seq: 5 }),
			() => small.publish(platform, 'b', 'e', uncopyable())
		];
		for (const publish of refused) {
			expect(publish).toThrow();
			expect(small.since('a', 0)).toHaveLength(1);
			expect(small.currentEpoch('a')).toBe(epochOfA);
			expect(small.seq('b')).toBe(0);
			expect(platform.epochBumps).toBe(0);
		}
		expect(platform.published).toHaveLength(1);
		// A refusal decided nothing about b: its first valid publish does.
		small.publish(platform, 'b', 'e', 2, { seq: 5 });
		expect(small.seq('b')).toBe(5);
		expect(small.read('b', 4)).toMatchObject({ complete: true });
		expect(small.since('a', 0)).toEqual([]);
	});

	it('starts each generation empty: a caller topic continues above its seq, a counter topic restarts', () => {
		replay.publish(platform, 'a', 'e', 1, { seq: 3 });
		replay.publish(platform, 'b', 'e', 1);
		replay.clear();
		replay.publish(platform, 'a', 'e', 2, { seq: 40 });
		replay.publish(platform, 'b', 'e', 2);
		expect(replay.seq('a')).toBe(40);
		expect(replay.seq('b')).toBe(1);

		const small = createReplay({ size: 4, maxTopics: 1 });
		small.publish(platform, 'x', 'e', 1, { seq: 7 });
		small.publish(platform, 'y', 'e', 1);
		small.publish(platform, 'x', 'e', 2, { seq: 100 });
		expect(small.seq('x')).toBe(100);
		expect(small.read('x', 7)).toMatchObject({ complete: true });
		expect(small.read('x', 6)).toMatchObject({ complete: false });
	});

	describe('read() on a caller-numbered topic', () => {
		it('is complete for a cursor at or above the floor, holes and all', () => {
			for (const seq of [5, 9, 20]) replay.publish(platform, 'feed', 'e', seq, { seq });
			// Before the first publish nothing is known: the floor is 4.
			expect(replay.read('feed', 4)).toMatchObject({ complete: true, seq: 20 });
			expect(replay.read('feed', 4).events.map((m) => m.seq)).toEqual([5, 9, 20]);
			expect(replay.read('feed', 5).events.map((m) => m.seq)).toEqual([9, 20]);
			expect(replay.read('feed', 7)).toMatchObject({ complete: true });
			expect(replay.read('feed', 7).events.map((m) => m.seq)).toEqual([9, 20]);
			expect(replay.read('feed', 20)).toMatchObject({ complete: true, events: [] });
			expect(replay.read('feed', 3)).toMatchObject({ complete: false });
		});

		it('moves the floor past every seq the ring overwrote', () => {
			for (const seq of [10, 20, 30, 40, 50]) replay.publish(platform, 'feed', 'e', seq, { seq });
			// size 4: 10 is gone, so a cursor below 10 cannot be continued.
			expect(replay.read('feed', 10)).toMatchObject({ complete: true });
			expect(replay.read('feed', 10).events.map((m) => m.seq)).toEqual([20, 30, 40, 50]);
			expect(replay.read('feed', 9)).toMatchObject({ complete: false });
			expect(replay.read('feed', 15)).toMatchObject({ complete: true });
		});

		it('keeps one message in a ring of one, with the floor on the one before', () => {
			const one = createReplay({ size: 1 });
			one.publish(platform, 'feed', 'e', 'a', { seq: 5 });
			one.publish(platform, 'feed', 'e', 'b', { seq: 9 });
			expect(one.read('feed', 5)).toMatchObject({ complete: true });
			expect(one.read('feed', 5).events.map((m) => m.data)).toEqual(['b']);
			expect(one.read('feed', 4)).toMatchObject({ complete: false });
			one.replay({}, 'feed', 5, platform);
			one.replay({}, 'feed', 4, platform);
			expect(platform.sent.filter((s) => s.event === 'end').map((s) => s.data)).toEqual([null, { truncated: true }]);
		});

		it('ignores the epoch argument, and keeps the existing cursor guards', () => {
			replay.publish(platform, 'feed', 'e', 1, { seq: 8 });
			const current = replay.currentEpoch('feed');
			expect(replay.read('feed', 7, current)).toMatchObject({ complete: true });
			expect(replay.read('feed', 7, current + 1)).toMatchObject({ complete: true });
			expect(replay.read('feed', 7)).toMatchObject({ complete: true });
			for (const bad of [-1, 1.5, Number.NaN, 9]) expect(replay.read('feed', bad).complete, String(bad)).toBe(false);
		});

		it('answers incomplete for a vacant topic and after the generation restarts', () => {
			expect(replay.read('feed', 0)).toMatchObject({ complete: false });
			replay.publish(platform, 'feed', 'e', 1, { seq: 8 });
			replay.clearTopic('feed');
			expect(replay.read('feed', 8)).toMatchObject({ complete: false });
			replay.publish(platform, 'feed', 'e', 2, { seq: 12 });
			// The new generation's floor is 11: the old cursor 8 cannot be continued.
			expect(replay.read('feed', 8)).toMatchObject({ complete: false });
			expect(replay.read('feed', 11)).toMatchObject({ complete: true });
		});

		it('continues a cursor across a generation when the numbering continues', () => {
			replay.publish(platform, 'feed', 'e', 1, { seq: 8 });
			replay.clearTopic('feed');
			replay.publish(platform, 'feed', 'e', 2, { seq: 9 });
			expect(replay.read('feed', 8)).toMatchObject({ complete: true });
			expect(replay.read('feed', 8).events.map((m) => m.seq)).toEqual([9]);
		});

		it('keeps requiring the epoch on a buffer-numbered topic', () => {
			replay.publish(platform, 'chat', 'e', 1);
			replay.publish(platform, 'chat', 'e', 2);
			expect(replay.read('chat', 1)).toMatchObject({ complete: false });
			expect(replay.read('chat', 1, replay.currentEpoch('chat'))).toMatchObject({ complete: true });
		});
	});

	describe('since() on a caller-numbered topic', () => {
		it('honours a given epoch, which read() ignores', () => {
			for (const seq of [5, 9]) replay.publish(platform, 'feed', 'e', seq, { seq });
			const current = replay.currentEpoch('feed');
			expect(replay.since('feed', 5, current)?.map((m) => m.seq)).toEqual([9]);
			expect(replay.since('feed', 5, current + 1)).toBeNull();
			expect(replay.since('feed', 5)?.map((m) => m.seq)).toEqual([9]);
			expect(replay.read('feed', 5, current + 1)).toMatchObject({ complete: true });
		});
	});

	describe('the client replay of a caller-numbered topic', () => {
		const ends = () => platform.sent.filter((s) => s.event === 'end').map((s) => s.data);
		const msgs = () => platform.sent.filter((s) => s.event === 'msg').map((s) => s.data.seq);

		it('does not report truncation across holes', () => {
			for (const seq of [5, 9, 20]) replay.publish(platform, 'feed', 'e', seq, { seq });
			replay.replay({}, 'feed', 5, platform);
			expect(msgs()).toEqual([9, 20]);
			expect(ends()).toEqual([null]);
		});

		it('does not report truncation for a cursor at the floor after the ring overwrote', () => {
			for (const seq of [10, 20, 30, 40, 50]) replay.publish(platform, 'feed', 'e', seq, { seq });
			// 10 is gone and the oldest held is 20: the next seq after 10 was 20,
			// so nothing a cursor at 10 needs is lost.
			replay.replay({}, 'feed', 10, platform);
			expect(msgs()).toEqual([20, 30, 40, 50]);
			expect(ends()).toEqual([null]);
		});

		it('reports truncation below the floor', () => {
			for (const seq of [10, 20, 30, 40, 50]) replay.publish(platform, 'feed', 'e', seq, { seq });
			replay.replay({}, 'feed', 9, platform);
			expect(ends()).toEqual([{ truncated: true }]);
		});

		it('reports truncation for a cursor past the topic seq, as read() does', () => {
			for (const seq of [5, 9, 20]) replay.publish(platform, 'feed', 'e', seq, { seq });
			replay.replay({}, 'feed', 25, platform, 'r1');
			expect(msgs()).toEqual([]);
			expect(ends()).toEqual([{ reqId: 'r1', truncated: true }]);
			expect(replay.read('feed', 25)).toMatchObject({ complete: false });
		});

		it('honours a given epoch: a stale one rehydrates with nothing replayed', () => {
			for (const seq of [5, 9]) replay.publish(platform, 'feed', 'e', seq, { seq });
			const current = replay.currentEpoch('feed');
			replay.replay({}, 'feed', 5, platform, null, current);
			replay.replay({}, 'feed', 5, platform, null, current + 1);
			expect(msgs()).toEqual([9]);
			expect(ends()).toEqual([null]);
			expect(platform.sent.at(-1)).toMatchObject({ event: 'rehydrate', data: { epoch: replay.currentEpoch('feed') } });
		});

		it('reports truncation for a cursor past the seq of a buffer-numbered topic too', () => {
			replay.publish(platform, 'chat', 'e', 1);
			replay.replay({}, 'chat', 1, platform);
			replay.replay({}, 'chat', 5, platform);
			expect(ends()).toEqual([null, { truncated: true }]);
		});

		it.each([['its own numbers', undefined], ['the caller\'s numbers', 10]])('checks the name of the last seen message on a topic with %s', (_, step) => {
			for (const n of [1, 2, 3, 4]) replay.publish(platform, 'feed', n === 2 ? 'moved' : 'said', n, step && { seq: n * step });
			const at = n => n * (step ?? 1);
			const epoch = replay.currentEpoch('feed');
			replay.replay({}, 'feed', at(2), platform, null, epoch, 'moved');
			replay.replay({}, 'feed', at(4), platform, null, epoch, 'said');
			replay.replay({}, 'feed', at(2), platform, null, epoch, 'typing');
			expect(ends()).toEqual([null, null, { truncated: true }]);
			if (!step) return;
			replay.replay({}, 'feed', 25, platform, null, epoch, 'said');
			expect(ends().at(-1)).toEqual({ truncated: true });
		});

		it('sends a plain end for a topic that holds nothing, unless the epoch says it restarted', () => {
			replay.publish(platform, 'feed', 'e', 1, { seq: 12 });
			const before = replay.currentEpoch('feed');
			replay.clearTopic('feed');
			replay.replay({}, 'feed', 8, platform);
			replay.replay({}, 'feed', 8, platform, null, before);
			expect(ends()).toEqual([null]);
			expect(platform.sent.at(-1)).toMatchObject({ event: 'rehydrate', data: { epoch: replay.currentEpoch('feed') } });
			expect(replay.read('feed', 8)).toMatchObject({ complete: false });
		});
	});

	it('bumps the transport epoch on a generation change exactly as before', () => {
		replay.publish(platform, 'feed', 'e', 1, { seq: 8 });
		const before = replay.currentEpoch('feed');
		replay.clearTopic('feed');
		expect(platform.epochBumps).toBe(1);
		expect(replay.currentEpoch('feed')).not.toBe(before);
	});
});

const itUWS = hasUWS ? it : it.skip;

itUWS('puts the caller seq on the wire and sends nothing for a refused publish', { timeout: 30000 }, async () => {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer();
	const replay = createReplay({ size: 10 });
	const ws = new WebSocket(server.wsUrl);
	/** @type {any[]} */
	const frames = [];
	ws.on('message', (bytes, isBinary) => { if (!isBinary) frames.push(JSON.parse(bytes.toString())); });
	try {
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'feed', ref: 1 }));
		await expect.poll(() => frames.some((f) => f.type === 'subscribed')).toBe(true);
		replay.publish(server.platform, 'feed', 'created', { id: 1 }, { seq: 41 });
		const lower = refusal(() => replay.publish(server.platform, 'feed', 'created', { id: 2 }, { seq: 41 }));
		expect(lower).toMatchObject({ type: 'RangeError', code: 'REPLAY_SEQ_NOT_INCREASING' });
		const mixed = refusal(() => replay.publish(server.platform, 'feed', 'created', { id: 3 }));
		expect(mixed).toMatchObject({ type: 'Error', code: 'REPLAY_SEQ_MODE' });
		expect(mixed?.message).toContain('current seq 41');
		// The copy keeps a bigint, but the envelope cannot carry it: the platform
		// refuses, and the buffer must not have used up 57 or stored the message.
		expect(replay.publish(server.platform, 'feed', 'created', { id: 1n }, { seq: 57 })).toMatchObject({
			outcome: 'indeterminate', persisted: false, broadcasted: null, error: expect.any(TypeError)
		});
		expect(replay.seq('feed')).toBe(41);
		replay.publish(server.platform, 'feed', 'created', { id: 4 }, { seq: 57 });
		server.platform.publish('feed', 'barrier', null, { seq: false });
		await expect.poll(() => frames.some((f) => f.event === 'barrier')).toBe(true);
		expect(frames.filter((f) => f.event === 'created')).toEqual([
			{ topic: 'feed', event: 'created', data: { id: 1 }, seq: 41, epoch: server.platform.topicEpoch('feed') },
			{ topic: 'feed', event: 'created', data: { id: 4 }, seq: 57, epoch: server.platform.topicEpoch('feed') }
		]);
		expect(replay.since('feed', 0).map((m) => m.data)).toEqual([{ id: 1 }, { id: 4 }]);
	} finally {
		ws.terminate();
		await server.close();
	}
});

itUWS('gives a publish made from inside platform.publish the next seq, on either numbering', { timeout: 30000 }, async () => {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer();
	const replay = createReplay({ size: 10 });
	// A delivery policy runs while the outer frame is delivered, inside
	// platform.publish, and publishes again through the same buffer.
	server.platform.authorizeDelivery((_ws, delivery) => {
		if (delivery.event === 'outer' && delivery.topic === 'chat') replay.publish(server.platform, 'chat', 'inner', 2);
		if (delivery.event === 'outer' && delivery.topic === 'feed') replay.publish(server.platform, 'feed', 'inner', 2, { seq: 11 });
		return true;
	});
	const ws = new WebSocket(server.wsUrl);
	/** @type {any[]} */
	const frames = [];
	ws.on('message', (bytes, isBinary) => { if (!isBinary) frames.push(JSON.parse(bytes.toString())); });
	try {
		await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
		for (const topic of ['chat', 'feed']) ws.send(JSON.stringify({ type: 'subscribe', topic, ref: topic }));
		await expect.poll(() => frames.filter((f) => f.type === 'subscribed').length).toBe(2);
		replay.publish(server.platform, 'chat', 'outer', 1);
		replay.publish(server.platform, 'feed', 'outer', 1, { seq: 10 });
		await expect.poll(() => frames.filter((f) => f.event === 'inner').length).toBe(2);
		const seqs = (topic) => frames.filter((f) => f.topic === topic && f.event).map((f) => [f.event, f.seq]);
		expect(seqs('chat')).toEqual([['outer', 1], ['inner', 2]]);
		expect(seqs('feed')).toEqual([['outer', 10], ['inner', 11]]);
		expect(replay.since('chat', 0).map((m) => m.seq)).toEqual([1, 2]);
		expect(replay.since('feed', 0).map((m) => m.seq)).toEqual([10, 11]);
		expect(replay.seq('feed')).toBe(11);
	} finally {
		ws.terminate();
		await server.close();
	}
});
