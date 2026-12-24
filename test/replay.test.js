import { describe, it, expect, beforeEach, onTestFinished } from 'vitest';
import { createReplay } from '../src/plugins/replay/server.js';

describe('replay plugin - server', () => {
	/** @type {ReturnType<typeof createReplay>} */
	let replay;

	/** @type {{ published: Array<{ topic: string, event: string, data: unknown }>, sent: Array<{ topic: string, event: string, data: unknown }> }} */
	let mockPlatform;

	beforeEach(() => {
		replay = createReplay({ size: 5 });
		mockPlatform = {
			published: [],
			sent: [],
			publish(topic, event, data) {
				mockPlatform.published.push({ topic, event, data });
				return true;
			},
			send(ws, topic, event, data) {
				mockPlatform.sent.push({ topic, event, data });
				return 1;
			}
		};
	});

	describe('createReplay', () => {
		it('returns a replay buffer with the expected API', () => {
			expect(typeof replay.publish).toBe('function');
			expect(typeof replay.seq).toBe('function');
			expect(typeof replay.since).toBe('function');
			expect(typeof replay.replay).toBe('function');
			expect(typeof replay.clear).toBe('function');
			expect(typeof replay.clearTopic).toBe('function');
		});

		it('validates size option', () => {
			expect(() => createReplay({ size: 0 })).toThrow('positive integer');
			expect(() => createReplay({ size: -1 })).toThrow('positive integer');
			expect(() => createReplay({ size: 1.5 })).toThrow('positive integer');
			expect(() => createReplay({ size: 'abc' })).toThrow('positive integer');
		});

		it('validates maxTopics option', () => {
			expect(() => createReplay({ maxTopics: 0 })).toThrow('positive integer');
			expect(() => createReplay({ maxTopics: -1 })).toThrow('positive integer');
		});
	});

	describe('publish', () => {
		it('calls platform.publish with the same arguments', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });

			expect(mockPlatform.published).toEqual([
				{ topic: 'chat', event: 'created', data: { id: 1 } }
			]);
		});

		it('includes the platform result in the committed outcome', () => {
			const result = replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			expect(result).toEqual({ outcome: 'committed', phase: 'complete', persisted: true, broadcasted: true, seq: 1 });
		});

		it('stamps the buffer authoritative seq onto the broadcast publish', () => {
			// The buffer allocates its own per-topic seq; that exact value must ride
			// the broadcast frame (the 4th publish arg) so the wire seq and the replay
			// seq are one space. Without it platform.publish would allocate an
			// independent in-memory seq and a resuming client would gap-fill its live
			// _lastSeq against a divergent offset, duplicating or dropping events.
			const calls = [];
			const capturing = {
				publish(topic, event, data, options) { calls.push({ topic, event, data, options }); return true; }
			};
			replay.publish(capturing, 'chat', 'created', { id: 1 });
			replay.publish(capturing, 'chat', 'created', { id: 2 });

			const epoch = replay.currentEpoch('chat');
			expect(calls[0].options).toEqual({ seq: 1, epoch });
			expect(calls[1].options).toEqual({ seq: 2, epoch });
			// The stamped seq equals the buffer's own seq for the topic.
			expect(calls[1].options.seq).toBe(replay.seq('chat'));
		});

		it('snapshots data so mutations do not affect buffered messages', () => {
			const obj = { n: 1 };
			replay.publish(mockPlatform, 'chat', 'created', obj);
			obj.n = 999;

			const messages = replay.since('chat', 0);
			expect(messages[0].data.n).toBe(1);
		});

		it('snapshots nested objects', () => {
			const obj = { user: { name: 'Alice' } };
			replay.publish(mockPlatform, 'chat', 'joined', obj);
			obj.user.name = 'Bob';

			const messages = replay.since('chat', 0);
			expect(messages[0].data.user.name).toBe('Alice');
		});

		it('handles primitive data without cloning', () => {
			replay.publish(mockPlatform, 'chat', 'count', 42);
			replay.publish(mockPlatform, 'chat', 'label', 'hello');
			replay.publish(mockPlatform, 'chat', 'flag', null);

			const messages = replay.since('chat', 0);
			expect(messages[0].data).toBe(42);
			expect(messages[1].data).toBe('hello');
			expect(messages[2].data).toBeNull();
		});

		it('increments the sequence number', () => {
			expect(replay.seq('chat')).toBe(0);
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			expect(replay.seq('chat')).toBe(1);
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });
			expect(replay.seq('chat')).toBe(2);
		});

		it('tracks sequences independently per topic', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });
			replay.publish(mockPlatform, 'todos', 'created', { id: 1 });

			expect(replay.seq('chat')).toBe(2);
			expect(replay.seq('todos')).toBe(1);
		});
	});

	describe('seq', () => {
		it('returns 0 for unknown topics', () => {
			expect(replay.seq('nonexistent')).toBe(0);
		});
	});

	describe('since', () => {
		it('returns all messages after a sequence number', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 3 });

			const missed = replay.since('chat', 1);
			expect(missed).toHaveLength(2);
			expect(missed[0]).toEqual({ seq: 2, topic: 'chat', event: 'created', data: { id: 2 } });
			expect(missed[1]).toEqual({ seq: 3, topic: 'chat', event: 'created', data: { id: 3 } });
		});

		it('returns empty array when caught up', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			expect(replay.since('chat', 1)).toEqual([]);
		});

		it('returns empty array for unknown topics', () => {
			expect(replay.since('nonexistent', 0)).toEqual([]);
		});

		it('returns all messages when since is 0', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });

			const missed = replay.since('chat', 0);
			expect(missed).toHaveLength(2);
		});
	});

	describe('ring buffer', () => {
		it('overwrites oldest messages when full', () => {
			// Buffer size is 5
			for (let i = 1; i <= 7; i++) {
				replay.publish(mockPlatform, 'chat', 'created', { id: i });
			}

			expect(replay.seq('chat')).toBe(7);

			// Since 0 should only return what fits in the buffer (seq 3-7)
			const all = replay.since('chat', 0);
			expect(all).toHaveLength(5);
			expect(all[0].seq).toBe(3);
			expect(all[0].data).toEqual({ id: 3 });
			expect(all[4].seq).toBe(7);
			expect(all[4].data).toEqual({ id: 7 });
		});

		it('handles since value pointing to evicted messages', () => {
			for (let i = 1; i <= 7; i++) {
				replay.publish(mockPlatform, 'chat', 'created', { id: i });
			}

			// seq 1 was evicted, but since(1) should return everything in the buffer
			const missed = replay.since('chat', 1);
			expect(missed).toHaveLength(5);
			expect(missed[0].seq).toBe(3);
		});

		it('works correctly at exact buffer boundary', () => {
			for (let i = 1; i <= 5; i++) {
				replay.publish(mockPlatform, 'chat', 'created', { id: i });
			}

			const all = replay.since('chat', 0);
			expect(all).toHaveLength(5);
			expect(all[0].seq).toBe(1);
			expect(all[4].seq).toBe(5);
		});
	});

	describe('replay', () => {
		it('sends missed messages on __replay:{topic} then end marker', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 3 });

			const fakeWs = {};
			replay.replay(fakeWs, 'chat', 1, mockPlatform);

			// Should have sent 2 replay messages + 1 end marker
			expect(mockPlatform.sent).toHaveLength(3);

			// First missed message
			expect(mockPlatform.sent[0]).toEqual({
				topic: '__replay:chat',
				event: 'msg',
				data: { seq: 2, event: 'created', data: { id: 2 } }
			});

			// Second missed message
			expect(mockPlatform.sent[1]).toEqual({
				topic: '__replay:chat',
				event: 'msg',
				data: { seq: 3, event: 'created', data: { id: 3 } }
			});

			// End marker
			expect(mockPlatform.sent[2]).toEqual({
				topic: '__replay:chat',
				event: 'end',
				data: null
			});
		});

		it('sends only end marker when caught up', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });

			const fakeWs = {};
			replay.replay(fakeWs, 'chat', 1, mockPlatform);

			expect(mockPlatform.sent).toHaveLength(1);
			expect(mockPlatform.sent[0]).toEqual({
				topic: '__replay:chat',
				event: 'end',
				data: null
			});
		});

		it('sends only end marker for unknown topics', () => {
			const fakeWs = {};
			replay.replay(fakeWs, 'nonexistent', 0, mockPlatform);

			expect(mockPlatform.sent).toHaveLength(1);
			expect(mockPlatform.sent[0]).toEqual({
				topic: '__replay:nonexistent',
				event: 'end',
				data: null
			});
		});

		it('does not affect the publish history', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			mockPlatform.published = [];

			replay.replay({}, 'chat', 0, mockPlatform);

			// replay should not publish - only send to the one client
			expect(mockPlatform.published).toEqual([]);
		});

		it('end marker has null data when replay is complete (not truncated)', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });

			const fakeWs = {};
			replay.replay(fakeWs, 'chat', 0, mockPlatform);

			const end = mockPlatform.sent.find((s) => s.event === 'end');
			expect(end.data).toBeNull();
		});

		it('end marker has truncated:true when sinceSeq predates the buffer', () => {
			// Buffer size is 5; publish 7 messages so seq 1 and 2 are evicted
			for (let i = 1; i <= 7; i++) {
				replay.publish(mockPlatform, 'chat', 'created', { id: i });
			}
			mockPlatform.sent = [];

			// Client asks for since=1, oldest retained is seq=3 (gap: seq 2 is missing)
			const fakeWs = {};
			replay.replay(fakeWs, 'chat', 1, mockPlatform);

			const end = mockPlatform.sent.find((s) => s.event === 'end');
			expect(end.data).toEqual({ truncated: true });
		});

		it('end marker has null data when sinceSeq is exactly one before the oldest retained', () => {
			// Publish 7, oldest retained is seq 3. sinceSeq=2 means "give me after 2" -> oldest=3, no gap.
			for (let i = 1; i <= 7; i++) {
				replay.publish(mockPlatform, 'chat', 'created', { id: i });
			}
			mockPlatform.sent = [];

			// sinceSeq=2, oldest=3: oldestSeq(3) > sinceSeq+1(3) is false -> not truncated
			replay.replay({}, 'chat', 2, mockPlatform);

			const end = mockPlatform.sent.find((s) => s.event === 'end');
			expect(end.data).toBeNull();
		});
	});

	describe('replay with reqId', () => {
		it('embeds reqId in each msg event', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });

			replay.replay({}, 'chat', 0, mockPlatform, 42);

			const msgs = mockPlatform.sent.filter((s) => s.event === 'msg');
			expect(msgs).toHaveLength(2);
			expect(msgs[0].data).toEqual({ reqId: 42, seq: 1, event: 'created', data: { id: 1 } });
			expect(msgs[1].data).toEqual({ reqId: 42, seq: 2, event: 'created', data: { id: 2 } });
		});

		it('embeds reqId in end event when not truncated', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });

			replay.replay({}, 'chat', 1, mockPlatform, 'abc');

			const end = mockPlatform.sent.find((s) => s.event === 'end');
			expect(end.data).toEqual({ reqId: 'abc' });
		});

		it('embeds reqId in end event when truncated', () => {
			for (let i = 1; i <= 7; i++) {
				replay.publish(mockPlatform, 'chat', 'created', { id: i });
			}
			mockPlatform.sent = [];

			replay.replay({}, 'chat', 1, mockPlatform, 99);

			const end = mockPlatform.sent.find((s) => s.event === 'end');
			expect(end.data).toEqual({ reqId: 99, truncated: true });
		});

		it('embeds reqId in end event for unknown topics', () => {
			replay.replay({}, 'nonexistent', 0, mockPlatform, 7);

			expect(mockPlatform.sent).toHaveLength(1);
			expect(mockPlatform.sent[0]).toEqual({
				topic: '__replay:nonexistent',
				event: 'end',
				data: { reqId: 7 }
			});
		});

		it('omitting reqId keeps original null-data end for non-truncated', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });

			replay.replay({}, 'chat', 1, mockPlatform);

			const end = mockPlatform.sent.find((s) => s.event === 'end');
			expect(end.data).toBeNull();
		});

		it('two concurrent requests for same topic produce independent responses', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'chat', 'created', { id: 2 });

			// Simulate two onReplay() instances sending simultaneous requests
			const ws1 = {};
			const ws2 = {};
			const platform1 = { sent: [], publish() {} };
			const platform2 = { sent: [], publish() {} };
			platform1.send = (ws, topic, event, data) => platform1.sent.push({ topic, event, data });
			platform2.send = (ws, topic, event, data) => platform2.sent.push({ topic, event, data });

			replay.replay(ws1, 'chat', 0, platform1, 1);
			replay.replay(ws2, 'chat', 0, platform2, 2);

			// Each platform receives its own reqId
			const msgs1 = platform1.sent.filter((s) => s.event === 'msg');
			const msgs2 = platform2.sent.filter((s) => s.event === 'msg');

			expect(msgs1.every((m) => m.data.reqId === 1)).toBe(true);
			expect(msgs2.every((m) => m.data.reqId === 2)).toBe(true);

			const end1 = platform1.sent.find((s) => s.event === 'end');
			const end2 = platform2.sent.find((s) => s.event === 'end');
			expect(end1.data.reqId).toBe(1);
			expect(end2.data.reqId).toBe(2);
		});
	});

	describe('clear / clearTopic', () => {
		it('clear resets everything', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'todos', 'created', { id: 1 });

			replay.clear();

			expect(replay.seq('chat')).toBe(0);
			expect(replay.seq('todos')).toBe(0);
			expect(replay.since('chat', 0)).toEqual([]);
		});

		it('clearTopic resets only that topic', () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, 'todos', 'created', { id: 1 });

			replay.clearTopic('chat');

			expect(replay.seq('chat')).toBe(0);
			expect(replay.seq('todos')).toBe(1);
		});
	});

	describe('maxTopics eviction', () => {
		it('evicts oldest topic when maxTopics is reached', () => {
			const small = createReplay({ size: 10, maxTopics: 3 });

			small.publish(mockPlatform, 'topic-a', 'x', 1);
			small.publish(mockPlatform, 'topic-b', 'x', 2);
			small.publish(mockPlatform, 'topic-c', 'x', 3);

			// All three should exist
			expect(small.seq('topic-a')).toBe(1);
			expect(small.seq('topic-b')).toBe(1);
			expect(small.seq('topic-c')).toBe(1);

			// Adding a 4th should evict topic-a (least recently used)
			small.publish(mockPlatform, 'topic-d', 'x', 4);

			expect(small.since('topic-a', 0)).toEqual([]); // evicted
			expect(small.seq('topic-b')).toBe(1);
			expect(small.seq('topic-c')).toBe(1);
			expect(small.seq('topic-d')).toBe(1);
		});

		it('LRU: accessing a topic keeps it alive while cold topics are evicted', () => {
			const small = createReplay({ size: 10, maxTopics: 3 });

			small.publish(mockPlatform, 'topic-a', 'x', 1);
			small.publish(mockPlatform, 'topic-b', 'x', 2);
			small.publish(mockPlatform, 'topic-c', 'x', 3);

			// Touch topic-a by reading its seq - marks it as recently used
			small.seq('topic-a');

			// Adding topic-d should evict topic-b (oldest untouched) not topic-a
			small.publish(mockPlatform, 'topic-d', 'x', 4);

			expect(small.seq('topic-a')).toBe(1); // still alive (was touched)
			expect(small.since('topic-b', 0)).toEqual([]); // evicted (was cold)
			expect(small.seq('topic-c')).toBe(1);
			expect(small.seq('topic-d')).toBe(1);
		});

		it('LRU: publishing to an existing topic keeps it alive', () => {
			const small = createReplay({ size: 10, maxTopics: 3 });

			small.publish(mockPlatform, 'topic-a', 'x', 1);
			small.publish(mockPlatform, 'topic-b', 'x', 2);
			small.publish(mockPlatform, 'topic-c', 'x', 3);

			// Publish another message to topic-a, making it the most recently used
			small.publish(mockPlatform, 'topic-a', 'x', 99);

			// Adding topic-d should evict topic-b (now the LRU), not topic-a
			small.publish(mockPlatform, 'topic-d', 'x', 4);

			expect(small.seq('topic-a')).toBe(2); // still alive, seq incremented
			expect(small.since('topic-b', 0)).toEqual([]); // evicted
			expect(small.seq('topic-c')).toBe(1);
			expect(small.seq('topic-d')).toBe(1);
		});

		it('keeps the active eviction order when an epoch bump clears and reuses topics', async () => {
			const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/runtime/runtime.js');
			onTestFinished(resetRuntimeEnv);
			let now = 0;
			setRuntimeEnv({ clock: { monotonic: () => now } });
			const small = createReplay({ size: 2, maxTopics: 2 });
			const forgotten = [];
			let replaced = false;
			const platform = {
				publish() { return true; },
				bumpTopicEpoch(topic) {
					forgotten.push(topic);
					if (replaced) return;
					replaced = true;
					small.clear();
					small.publish(platform, 'a', 'x', 1);
					small.publish(platform, 'b', 'x', 2);
				}
			};

			small.publish(platform, 'a', 'x', 1);
			small.publish(platform, 'b', 'x', 2);
			small.publish(platform, 'c', 'x', 3); // drops a
			now += 86_400_000;
			small.publish(platform, 'd', 'x', 3); // drops b and forgets a
			expect(forgotten[0]).toBe('a');
			expect(small.seq('c')).toBe(0);

			// Reading a live topic here changes recency and can hide a stale head.
			small.publish(platform, 'd', 'x', 4);
			expect(small.since('a', 0)).toEqual([]);
			expect(small.seq('b')).toBe(1);
			expect(small.seq('d')).toBe(1);
		});

		it('evicts the oldest new topic on overflow after clear', () => {
			const small = createReplay({ size: 2, maxTopics: 2 });
			const platform = { publish() { return true; } };
			for (const topic of ['a', 'b']) small.publish(platform, topic, 'x', 1);
			small.clear();
			for (const topic of ['x', 'y', 'z']) small.publish(platform, topic, 'x', 1);
			expect(small.since('x', 0)).toEqual([]);
			expect(small.seq('y')).toBe(1);
			expect(small.seq('z')).toBe(1);
		});
	});

	describe('default options', () => {
		it('works with no options', () => {
			const r = createReplay();
			const p = {
				publish() { return true; },
				send() { return 1; }
			};

			// Should handle 1000 messages without issue
			for (let i = 0; i < 1000; i++) {
				r.publish(p, 'test', 'msg', i);
			}
			expect(r.seq('test')).toBe(1000);
			expect(r.since('test', 999)).toHaveLength(1);
		});
	});

	describe('sinceSeq input validation (defense-in-depth)', () => {
		beforeEach(() => {
			// Fill a small buffer so a buggy "dump everything" path would
			// return non-empty results.
			for (let i = 0; i < 5; i++) replay.publish(mockPlatform, 'chat', 'msg', { i });
		});

		it('since() rejects negative sinceSeq (returns [] instead of dumping the buffer)', () => {
			expect(replay.since('chat', -1)).toEqual([]);
			expect(replay.since('chat', -100)).toEqual([]);
			expect(replay.since('chat', Number.NEGATIVE_INFINITY)).toEqual([]);
		});

		it('since() rejects NaN / non-finite sinceSeq', () => {
			expect(replay.since('chat', NaN)).toEqual([]);
			expect(replay.since('chat', Infinity)).toEqual([]);
		});

		it('since() rejects non-integer sinceSeq (fractional)', () => {
			expect(replay.since('chat', 1.5)).toEqual([]);
		});

		it('since() rejects non-number sinceSeq', () => {
			expect(replay.since('chat', /** @type {any} */ ('0'))).toEqual([]);
			expect(replay.since('chat', /** @type {any} */ (null))).toEqual([]);
			expect(replay.since('chat', /** @type {any} */ (undefined))).toEqual([]);
		});

		it('since() still accepts 0 (resume from start)', () => {
			expect(replay.since('chat', 0)).toHaveLength(5);
		});

		it('replay() with negative sinceSeq sends only an end marker (no buffer dump)', () => {
			const ws = {};
			replay.replay(ws, 'chat', -1, mockPlatform, 'req1');
			const replayFrames = mockPlatform.sent.filter((s) => s.topic === '__replay:chat');
			// Only the end marker; zero 'msg' frames.
			expect(replayFrames.filter((f) => f.event === 'msg')).toHaveLength(0);
			const end = replayFrames.find((f) => f.event === 'end');
			expect(end).toBeDefined();
			expect(end.data).toEqual({ reqId: 'req1' });
		});

		it('replay() with NaN sinceSeq sends only end marker', () => {
			const ws = {};
			replay.replay(ws, 'chat', NaN, mockPlatform, 'req2');
			const msgFrames = mockPlatform.sent.filter((s) => s.topic === '__replay:chat' && s.event === 'msg');
			expect(msgFrames).toHaveLength(0);
		});

		it('replay() with 0 still resumes from start', () => {
			const ws = {};
			replay.replay(ws, 'chat', 0, mockPlatform, 'req3');
			const msgFrames = mockPlatform.sent.filter((s) => s.topic === '__replay:chat' && s.event === 'msg');
			expect(msgFrames).toHaveLength(5);
		});
	});

	describe('sequence generation', () => {
		/** A platform that records which topics it was asked to re-epoch. */
		function epochPlatform() {
			const bumped = [];
			return {
				bumped,
				publish() { return true; },
				send() { return 1; },
				bumpTopicEpoch(topic) { bumped.push(topic); return bumped.length; }
			};
		}

		it('is stable while the sequence continues, and survives the first publish of an empty topic', () => {
			const before = replay.currentEpoch('chat');
			expect(Number.isInteger(before)).toBe(true);
			replay.publish(mockPlatform, 'chat', 'created', 1);
			replay.publish(mockPlatform, 'chat', 'created', 2);
			expect(replay.currentEpoch('chat')).toBe(before);
			expect(replay.cachedEpoch('chat')).toBe(before);
		});

		it('changes when clearTopic restarts the sequence, and since() answers a stale cursor with null', () => {
			replay.publish(mockPlatform, 'chat', 'created', 'a');
			replay.publish(mockPlatform, 'chat', 'created', 'b');
			replay.publish(mockPlatform, 'chat', 'created', 'c');
			const cursor = { seq: 1, epoch: replay.currentEpoch('chat') };
			replay.clearTopic('chat');
			for (const d of ['x', 'y', 'z']) replay.publish(mockPlatform, 'chat', 'created', d);
			expect(replay.seq('chat')).toBe(3);
			expect(replay.currentEpoch('chat')).not.toBe(cursor.epoch);
			// Without the epoch the restarted sequence passes for a continuation.
			expect(replay.since('chat', cursor.seq).map((m) => m.data)).toEqual(['y', 'z']);
			expect(replay.since('chat', cursor.seq, cursor.epoch)).toBeNull();
			expect(replay.since('chat', 1, replay.currentEpoch('chat')).map((m) => m.data)).toEqual(['y', 'z']);
		});

		it('changes when clear() restarts every sequence', () => {
			replay.publish(mockPlatform, 'a', 'e', 1);
			replay.publish(mockPlatform, 'b', 'e', 1);
			const a = replay.currentEpoch('a');
			const b = replay.currentEpoch('b');
			replay.clear();
			expect(replay.currentEpoch('a')).not.toBe(a);
			expect(replay.currentEpoch('b')).not.toBe(b);
		});

		it('since() answers null once the buffer dropped messages after the cursor, also after the next ones', () => {
			const small = createReplay({ size: 5, maxTopics: 1 });
			small.publish(mockPlatform, 'a', 'e', 1);
			small.publish(mockPlatform, 'a', 'e', 2);
			const cursor = { seq: 1, epoch: small.currentEpoch('a') };
			small.publish(mockPlatform, 'b', 'e', 1); // drops a
			small.publish(mockPlatform, 'a', 'e', 'new-1');
			small.publish(mockPlatform, 'a', 'e', 'new-2');
			expect(small.since('a', cursor.seq).map((m) => m.data)).toEqual(['new-1', 'new-2']);
			expect(small.since('a', cursor.seq, cursor.epoch)).toBeNull();
			// A client that has message 2 missed nothing that is gone.
			expect(small.since('a', 2, cursor.epoch).map((m) => m.data)).toEqual(['new-1', 'new-2']);
		});

		it.each([['a counter', (i) => i, 2], ['numbers of the caller', (i) => i * 10, 20]])('since() answers null when the ring overflowed past the cursor, with %s', (_name, seqOf, edge) => {
			const small = createReplay({ size: 3 });
			const own = seqOf(1) !== 1;
			for (let i = 1; i <= 5; i++) small.publish(mockPlatform, 'a', 'e', i, own ? { seq: seqOf(i) } : undefined);
			const epoch = small.currentEpoch('a');
			expect(small.since('a', edge, epoch).map((m) => m.data)).toEqual([3, 4, 5]);
			expect(small.since('a', edge - 1, epoch)).toBeNull();
			expect(small.since('a', edge - 1).map((m) => m.data)).toEqual([3, 4, 5]);
			expect(small.since('a', seqOf(5), epoch)).toEqual([]);
		});

		it('does not move for a clearTopic of a topic that holds nothing', () => {
			const empty = replay.currentEpoch('never');
			replay.clearTopic('never');
			expect(replay.currentEpoch('never')).toBe(empty);
		});

		it('differs between buffer instances, so a restarted process matches no old cursor', () => {
			const seen = new Set();
			for (let i = 0; i < 8; i++) seen.add(createReplay().currentEpoch('chat'));
			expect(seen.size).toBe(8);
		});

		it('keeps a cursor read on an empty topic valid when its first publish evicts another topic', () => {
			const small = createReplay({ size: 5, maxTopics: 2 });
			small.publish(mockPlatform, 'x', 'e', 1);
			small.publish(mockPlatform, 'y', 'e', 1);
			const cursor = { seq: small.seq('room'), epoch: small.currentEpoch('room') };
			small.publish(mockPlatform, 'room', 'e', 'first'); // evicts x
			expect(small.since('room', cursor.seq, cursor.epoch)?.map((m) => m.data)).toEqual(['first']);
			expect(small.read('room', cursor.seq, cursor.epoch).complete).toBe(true);
		});

		it('never repeats a generation within a buffer, across many restarts', () => {
			const seen = new Set();
			for (let i = 0; i < 2000; i++) {
				replay.publish(mockPlatform, 'chat', 'e', i);
				const epoch = replay.currentEpoch('chat');
				expect(seen.has(epoch)).toBe(false);
				seen.add(epoch);
				replay.clearTopic('chat');
			}
		});

		it('does not reveal how many restarts happened between two reads', () => {
			const steps = new Set();
			let before = replay.currentEpoch('chat');
			for (let i = 0; i < 50; i++) {
				replay.publish(mockPlatform, 'chat', 'e', i);
				replay.clearTopic('chat');
				const after = replay.currentEpoch('chat');
				steps.add((after - before) >>> 0);
				before = after;
			}
			expect(steps.size, 'one restart is not a fixed step').toBeGreaterThan(40);
		});

		it('never repeats a generation even when the RNG repeats itself', async () => {
			const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/runtime/runtime.js');
			let flip = 0;
			setRuntimeEnv({ rng: { u32: () => (flip ^= 1) ? 5 : 6 } });
			try {
				const r = createReplay();
				const seen = new Set();
				for (let i = 0; i < 6; i++) {
					r.publish(mockPlatform, 't', 'e', i);
					seen.add(r.currentEpoch('t'));
					r.clearTopic('t');
				}
				expect(seen.size).toBe(6);
			} finally { resetRuntimeEnv(); }
		});

		it('is reproducible under a seeded runtime RNG', async () => {
			const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/runtime/runtime.js');
			const run = () => {
				let n = 7;
				setRuntimeEnv({ rng: { u32: () => (n = Math.imul(n, 1664525) + 1013904223 >>> 0) } });
				try {
					const r = createReplay({ maxTopics: 1 });
					const out = [r.currentEpoch('a')];
					r.publish(mockPlatform, 'a', 'e', 1);
					r.publish(mockPlatform, 'b', 'e', 1);
					out.push(r.currentEpoch('a'), r.currentEpoch('b'));
					return out;
				} finally { resetRuntimeEnv(); }
			};
			expect(run()).toEqual(run());
		});

		it('re-epochs the topic on the platform on every restart', () => {
			const platform = epochPlatform();
			const small = createReplay({ size: 5, maxTopics: 1 });
			small.publish(platform, 'a', 'e', 1);
			small.publish(platform, 'b', 'e', 1); // evicts a, whose sequence goes on
			expect(platform.bumped).toEqual([]);
			small.clearTopic('b');
			small.clearTopic('b'); // already empty: nothing restarted
			expect(platform.bumped).toEqual(['b']);
			small.clearTopic('a');
			expect(platform.bumped).toEqual(['b', 'a']);
			small.publish(platform, 'c', 'e', 1);
			small.publish(platform, 'd', 'e', 1);
			small.clear();
			expect(platform.bumped).toEqual(['b', 'a', 'c', 'd']);
		});

		it('replay() answers a stale epoch with rehydrate and no messages, and a current one as before', () => {
			replay.publish(mockPlatform, 'chat', 'created', 'a');
			const stale = replay.currentEpoch('chat');
			replay.clearTopic('chat');
			replay.publish(mockPlatform, 'chat', 'created', 'x');
			replay.publish(mockPlatform, 'chat', 'created', 'y');
			replay.replay({}, 'chat', 1, mockPlatform, 7, stale);
			expect(mockPlatform.sent).toEqual([{ topic: '__replay:chat', event: 'rehydrate', data: { reqId: 7, epoch: replay.currentEpoch('chat') } }]);
			mockPlatform.sent.length = 0;
			replay.replay({}, 'chat', 1, mockPlatform, undefined, stale);
			expect(mockPlatform.sent).toEqual([{ topic: '__replay:chat', event: 'rehydrate', data: { epoch: replay.currentEpoch('chat') } }]);
			mockPlatform.sent.length = 0;
			replay.replay({}, 'chat', 1, mockPlatform, 8, replay.currentEpoch('chat'));
			expect(mockPlatform.sent.map((f) => f.event)).toEqual(['msg', 'end']);
			expect(mockPlatform.sent[0].data).toEqual({ reqId: 8, seq: 2, event: 'created', data: 'y' });
			expect(mockPlatform.sent[1].data).toEqual({ reqId: 8 });
		});
	});

	describe('read', () => {
		const data = (r) => r.events.map((m) => m.data);

		it('answers a current-generation cursor with the run, the counter and the generation, complete', () => {
			for (const d of ['a', 'b', 'c']) replay.publish(mockPlatform, 'chat', 'e', d);
			const epoch = replay.currentEpoch('chat');
			const r = replay.read('chat', 1, epoch);
			expect(data(r)).toEqual(['b', 'c']);
			expect(r).toMatchObject({ seq: 3, epoch, complete: true });
			expect(replay.read('chat', 3, epoch)).toEqual({ events: [], seq: 3, epoch, complete: true });
			expect(replay.read('chat', 0, epoch).complete).toBe(true);
		});

		it('is complete for an empty topic read at seq 0 in its generation', () => {
			const epoch = replay.currentEpoch('empty');
			expect(replay.read('empty', 0, epoch)).toEqual({ events: [], seq: 0, epoch, complete: true });
		});

		it('is incomplete without an epoch, still returning the buffered run', () => {
			for (const d of ['a', 'b']) replay.publish(mockPlatform, 'chat', 'e', d);
			const r = replay.read('chat', 1);
			expect(data(r)).toEqual(['b']);
			expect(r.complete).toBe(false);
			expect(r.epoch).toBe(replay.currentEpoch('chat'));
		});

		it('is incomplete and empty for a cursor from another generation', () => {
			for (const d of ['a', 'b', 'c']) replay.publish(mockPlatform, 'chat', 'e', d);
			const stale = replay.currentEpoch('chat');
			replay.clearTopic('chat');
			for (const d of ['x', 'y', 'z']) replay.publish(mockPlatform, 'chat', 'e', d);
			expect(replay.read('chat', 1, stale)).toEqual({ events: [], seq: 3, epoch: replay.currentEpoch('chat'), complete: false });
		});

		it('is incomplete and empty for a cursor past the counter, where since() answers an empty run', () => {
			for (const d of ['a', 'b']) replay.publish(mockPlatform, 'chat', 'e', d);
			const epoch = replay.currentEpoch('chat');
			expect(replay.since('chat', 5)).toEqual([]);
			expect(replay.read('chat', 5, epoch)).toEqual({ events: [], seq: 2, epoch, complete: false });
		});

		it('is incomplete when the ring buffer no longer holds the message after the cursor', () => {
			for (let i = 1; i <= 8; i++) replay.publish(mockPlatform, 'chat', 'e', i);
			const epoch = replay.currentEpoch('chat');
			const r = replay.read('chat', 2, epoch);
			expect(data(r)).toEqual([4, 5, 6, 7, 8]);
			expect(r.complete).toBe(false);
			expect(replay.read('chat', 3, epoch).complete).toBe(true);
		});

		it('is incomplete and empty for a malformed cursor', () => {
			replay.publish(mockPlatform, 'chat', 'e', 1);
			const epoch = replay.currentEpoch('chat');
			for (const bad of [-1, 1.5, NaN, '0', null, undefined]) {
				expect(replay.read('chat', /** @type {any} */ (bad), epoch)).toEqual({ events: [], seq: 1, epoch, complete: false });
			}
		});
	});

	describe('handleReplay and hooks.message', () => {
		const SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
		const makeSocket = (topics = []) => {
			const ud = { [SUBSCRIPTIONS]: new Set(topics) };
			return { getUserData: () => ud };
		};

		it('fails closed with denied when platform has no checkSubscribe', async () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			const denial = await replay.handleReplay(makeSocket(['chat']), 'chat', 0, mockPlatform, 5);
			expect(denial).toBe('FORBIDDEN');
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:chat', event: 'denied', data: { code: 'FORBIDDEN', reqId: 5 } }
			]);
		});

		it('omits reqId on denied when the request omitted it and echoes denial reason from checkSubscribe', async () => {
			replay.publish(mockPlatform, 'vip', 'secret', 'x');
			const authPlatform = {
				...mockPlatform,
				checkSubscribe: async () => 'UNAUTHENTICATED'
			};
			const denial = await replay.handleReplay(makeSocket(['vip']), 'vip', 0, authPlatform);
			expect(denial).toBe('UNAUTHENTICATED');
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:vip', event: 'denied', data: { code: 'UNAUTHENTICATED' } }
			]);
		});

		it('denies unheld ordinary topics FORBIDDEN without invoking checkSubscribe', async () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			let calls = 0;
			const authPlatform = {
				...mockPlatform,
				checkSubscribe: async () => { calls++; return null; }
			};
			const denial = await replay.handleReplay(makeSocket(), 'chat', 0, authPlatform, 7);
			expect(denial).toBe('FORBIDDEN');
			expect(calls).toBe(0);
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:chat', event: 'denied', data: { code: 'FORBIDDEN', reqId: 7 } }
			]);
		});

		it('re-checks membership after checkSubscribe resolves for ordinary and non-plugin __ topics', async () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			replay.publish(mockPlatform, '__signal:room', 'ping', { id: 2 });
			const ws = makeSocket(['chat', '__signal:room']);
			const authPlatform = {
				...mockPlatform,
				checkSubscribe: async (_ws, topic) => {
					ws.getUserData()[SUBSCRIPTIONS].delete(topic);
					return null;
				}
			};
			expect(await replay.handleReplay(ws, 'chat', 0, authPlatform, 11)).toBe('FORBIDDEN');
			expect(await replay.handleReplay(ws, '__signal:room', 0, authPlatform, 12)).toBe('INVALID_TOPIC');
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:chat', event: 'denied', data: { code: 'FORBIDDEN', reqId: 11 } },
				{ topic: '__replay:__signal:room', event: 'denied', data: { code: 'INVALID_TOPIC', reqId: 12 } }
			]);
		});

		it('strips oversized string reqIds while keeping bounded reqIds', async () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			const authPlatform = {
				...mockPlatform,
				checkSubscribe: async () => null
			};
			const longId = 'x'.repeat(257);
			const maxId = 'y'.repeat(256);
			expect(await replay.handleReplay(makeSocket(), 'chat', 0, authPlatform, longId)).toBe('FORBIDDEN');
			expect(await replay.handleReplay(makeSocket(['chat']), 'chat', 0, authPlatform, longId)).toBeNull();
			expect(await replay.handleReplay(makeSocket(['chat']), 'chat', 0, authPlatform, maxId)).toBeNull();
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:chat', event: 'denied', data: { code: 'FORBIDDEN' } },
				{ topic: '__replay:chat', event: 'msg', data: { seq: 1, event: 'created', data: { id: 1 } } },
				{ topic: '__replay:chat', event: 'end', data: null },
				{ topic: '__replay:chat', event: 'msg', data: { reqId: maxId, seq: 1, event: 'created', data: { id: 1 } } },
				{ topic: '__replay:chat', event: 'end', data: { reqId: maxId } }
			]);
		});

		it('bounds concurrent in-flight replays per connection while a subscribe is pending', async () => {
			const { beginPendingSubscribe, settlePendingSubscribe } = await import('../src/runtime/utils/ws-symbols.js');
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			const ws = makeSocket();
			const ud = ws.getUserData();
			const token = beginPendingSubscribe(ud, 'chat', false);
			const authPlatform = {
				...mockPlatform,
				checkSubscribe: async () => null
			};

			const pending = [];
			for (let i = 0; i < 64; i++) {
				pending.push(replay.handleReplay(ws, 'chat', 0, authPlatform, 'ok-' + i));
			}
			// Excess concurrent replays fail immediately with RATE_LIMITED without awaiting.
			const excess1 = await replay.handleReplay(ws, 'chat', 0, authPlatform, 'over-1');
			const excess2 = await replay.handleReplay(ws, 'chat', 0, authPlatform, 'over-2');
			expect(excess1).toBe('RATE_LIMITED');
			expect(excess2).toBe('RATE_LIMITED');
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:chat', event: 'denied', data: { code: 'RATE_LIMITED', reqId: 'over-1' } },
				{ topic: '__replay:chat', event: 'denied', data: { code: 'RATE_LIMITED', reqId: 'over-2' } }
			]);

			mockPlatform.sent.length = 0;
			ud[SUBSCRIPTIONS].add('chat');
			settlePendingSubscribe(ud, 'chat', token, true);
			const results = await Promise.all(pending);
			expect(results.every((r) => r === null)).toBe(true);
			expect(mockPlatform.sent.filter((f) => f.event === 'end')).toHaveLength(64);

			// Counter released in finally so subsequent replays succeed.
			mockPlatform.sent.length = 0;
			expect(await replay.handleReplay(ws, 'chat', 0, authPlatform, 'after')).toBeNull();
			expect(mockPlatform.sent.map((f) => f.event)).toEqual(['msg', 'end']);
		});

		it('refuses __replay:* and unheld __* system topics with INVALID_TOPIC', async () => {
			const authPlatform = {
				...mockPlatform,
				checkSubscribe: async () => null
			};
			expect(await replay.handleReplay(makeSocket(['__replay:chat']), '__replay:chat', 0, authPlatform, 1)).toBe('INVALID_TOPIC');
			expect(await replay.handleReplay(makeSocket(), '__signal:other', 0, authPlatform, 2)).toBe('INVALID_TOPIC');
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:__replay:chat', event: 'denied', data: { code: 'INVALID_TOPIC', reqId: 1 } },
				{ topic: '__replay:__signal:other', event: 'denied', data: { code: 'INVALID_TOPIC', reqId: 2 } }
			]);
		});

		it('hooks.message handles replay frames and ignores unrelated frames', async () => {
			replay.publish(mockPlatform, 'chat', 'created', { id: 1 });
			const authPlatform = {
				...mockPlatform,
				checkSubscribe: async (_ws, topic, opts) => (topic === 'chat' && opts?.requireGrant === true ? null : 'FORBIDDEN')
			};
			const ws = makeSocket(['chat']);
			expect(replay.hooks.message(ws, { msg: { type: 'other', topic: 'chat' }, platform: authPlatform })).toBeUndefined();
			expect(replay.hooks.message(ws, {
				msg: { type: 'replay', topic: 'chat', since: 0, reqId: 9 },
				platform: authPlatform
			})).toBe(true);
			await new Promise((r) => setTimeout(r, 10));
			expect(mockPlatform.sent).toEqual([
				{ topic: '__replay:chat', event: 'msg', data: { reqId: 9, seq: 1, event: 'created', data: { id: 1 } } },
				{ topic: '__replay:chat', event: 'end', data: { reqId: 9 } }
			]);
		});
	});
});
