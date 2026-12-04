import { describe, it, expect } from 'vitest';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { createRelayOrdinalStreams, MAX_RELAY_STREAMS } from '../src/runtime/utils/relay-streams.js';
import { createOriginStreamRegistry, rememberEvictedRelaySequence, recordOriginStream, takeConfirmedGaps, GAP_CONFIRM_MS } from '../src/runtime/handler/state.js';

const count = streams => [...streams.values()].reduce((sum, origins) => sum + origins.size, 0);
const clock = () => 1000;
const record = (streams, topic, origin, ord, birth = 300, onResync) => recordOriginStream(streams, topic, origin, ord, birth, 200, clock, onResync);
const drain = (streams, onResync) => takeConfirmedGaps(streams, 10000, GAP_CONFIRM_MS, onResync);

describe('bounded relay diagnostic streams', () => {
	it('holds 100k sender topics inside its exact budget and changes generation on return', () => {
		let reads = 0;
		const sender = createRelayOrdinalStreams(MAX_RELAY_STREAMS, () => { reads++; return 100; });
		const first = { ...sender.next('first') };
		expect(sender.next('first').ord).toBe(2);
		expect(reads).toBe(1);
		for (let i = 0; i < 100000; i++) {
			sender.next('topic:' + i);
			if (sender.size() > MAX_RELAY_STREAMS) throw new Error('Outbound stream cap exceeded');
		}
		const resumed = sender.next('first');
		expect(sender.size()).toBe(MAX_RELAY_STREAMS);
		expect(resumed.ord).toBe(1);
		expect(resumed.birth).toBe(first.birth);
		expect(resumed.generation).toBeGreaterThan(first.generation);
	});

	it.each(['topics', 'origins'])('holds 100k receiver %s inside a total stream budget', lane => {
		const streams = createOriginStreamRegistry();
		let resets = 0;
		const reset = () => { resets++; };
		for (let i = 0; i < 100000; i++) {
			const topic = lane === 'topics' ? 'topic:' + i : 'one-topic';
			const origin = lane === 'topics' ? 1 : i;
			record(streams, topic, origin, 1, 300 + i, reset);
			record(streams, topic, origin, 2, 300 + i, reset);
			if (streams.size > MAX_RELAY_STREAMS) throw new Error('Topic cap exceeded');
		}
		expect(count(streams)).toBe(MAX_RELAY_STREAMS);
		expect(resets).toBe(100000 - MAX_RELAY_STREAMS);
		expect(drain(streams)).toEqual([]);
	});

	it('keeps a continuous feed while periodic reports rotate through both registries', () => {
		let now = 300;
		const sender = createRelayOrdinalStreams(3, () => ++now);
		const receiver = createOriginStreamRegistry(3);
		const resets = [];
		const record = (topic, stamp) => {
			recordOriginStream(receiver, topic, 1, stamp.ord, stamp.birth, 200, clock,
				(name) => resets.push(name), stamp.generation);
		};
		const first = sender.next('feed');
		const generation = first.generation;
		record('feed', first);
		for (let n = 1; n <= 12; n++) {
			const batch = sender.beginBatch(['feed', 'report:' + n]);
			batch.commit();
			const [feed, report] = batch.entries;
			expect(feed).toMatchObject({ generation, ord: n + 1 });
			record('feed', feed);
			record('report:' + n, report);
		}
		expect(sender.size()).toBe(3);
		expect(count(receiver)).toBe(3);
		expect(receiver.get('feed').get(1).w).toBe(13);
		expect(resets).not.toContain('feed');
		expect(drain(receiver)).toEqual([]);
	});

	it('does not retain empty topic maps when origins are evicted', () => {
		const streams = createOriginStreamRegistry(1);
		for (let i = 0; i < 100; i++) record(streams, 'topic:' + i, i, 1);
		expect(streams.size).toBe(1);
		expect(count(streams)).toBe(1);
	});

	it('keeps retired sequence evidence only on its resident topic group, across origins', () => {
		const streams = createOriginStreamRegistry(2);
		const resets = [];
		const reset = (topic, previouslySequenced) => resets.push([topic, previouslySequenced]);
		record(streams, 'room', 1, 1, 300, reset);
		record(streams, 'room', 2, 1, 301, reset);
		rememberEvictedRelaySequence(streams, 'room');
		record(streams, 'plain', 3, 1, 302, reset);
		record(streams, 'later', 4, 1, 303, reset);
		record(streams, 'last', 5, 1, 304, reset);
		expect(resets).toEqual([['room', true], ['room', true], ['plain', false]]);
		expect(streams.has('room')).toBe(false);
	});

	it('resynchronizes an evicted hole instead of consuming its evidence silently', () => {
		const streams = createOriginStreamRegistry(1);
		const reset = [];
		const onResync = topic => reset.push(topic);
		record(streams, 'lost', 1, 1, 300, onResync);
		record(streams, 'lost', 1, 3, 300, onResync);
		record(streams, 'other', 1, 1, 400, onResync);
		expect(reset).toEqual(['lost']);
		expect(drain(streams)).toEqual([]);
	});

	it('does not invent loss when an old delivered frame follows receiver eviction', () => {
		const streams = createOriginStreamRegistry(1);
		const reset = [];
		const onResync = topic => reset.push(topic);
		for (let ord = 1; ord <= 10; ord++) record(streams, 'room', 1, ord, 300, onResync);
		record(streams, 'other', 1, 1, 400, onResync);
		record(streams, 'room', 1, 1, 300, onResync); // delayed old generation's duplicate
		record(streams, 'room', 1, 11, 300, onResync);
		const before = reset.length;
		expect(drain(streams, onResync)).toEqual([]);
		expect(reset.length).toBe(before + 1); // ambiguity is an explicit resync
		record(streams, 'room', 1, 13, 300, onResync);
		expect(drain(streams, onResync)).toEqual([{ topic: 'room', origin: 1, from: 12, to: 12, count: 1 }]);
	});

	it('changes generation on sender reopening and ignores delayed old metadata', () => {
		const streams = createOriginStreamRegistry(4);
		const resets = [];
		const onResync = topic => resets.push(topic);
		for (const ord of [1, 2, 3]) record(streams, 'room', 1, ord, 300, onResync);
		record(streams, 'room', 1, 1, 400, onResync);
		record(streams, 'room', 1, 99, 300, onResync);
		record(streams, 'room', 1, 3, 400, onResync);
		expect(resets).toEqual(['room']);
		expect(streams.get('room').get(1).birth).toBe(400);
		expect(drain(streams)).toEqual([{ topic: 'room', origin: 1, from: 2, to: 2, count: 1 }]);
	});

	it('keeps a lost prefix in a known new sender generation provable', () => {
		const streams = createOriginStreamRegistry(2);
		record(streams, 'room', 1, 1, 300);
		record(streams, 'room', 1, 3, 400);
		expect(drain(streams)).toEqual([{ topic: 'room', origin: 1, from: 1, to: 2, count: 2 }]);
	});

	it('finishes registry admission before a resync callback can reenter it', () => {
		const streams = createOriginStreamRegistry(1);
		record(streams, 'a', 1, 1);
		let nested = false;
		record(streams, 'b', 1, 1, 400, () => {
			if (!nested) { nested = true; record(streams, 'c', 1, 1, 500); }
		});
		expect(count(streams)).toBe(1);
		expect(streams.has('c')).toBe(true);
	});

	it('bounds the real synchronous and deferred relay senders with a shared budget', async () => {
		const relayUrl = new URL('../src/runtime/handler/relay.js', import.meta.url).href;
		const stateUrl = new URL('../src/runtime/handler/state.js', import.meta.url).href;
		const ringUrl = new URL('../src/runtime/relay-ring.js', import.meta.url).href;
		const worker = new Worker(`
			const { parentPort } = require('node:worker_threads');
			(async () => {
				const [relay, state, ring] = await Promise.all([import(${JSON.stringify(relayUrl)}), import(${JSON.stringify(stateUrl)}), import(${JSON.stringify(ringUrl)})]);
				state.streamTracking.enabled = true;
				const observed = [];
				relay.setRelayRingWriter({ write(frame) {
					const message = ring.decodeRelayFrame(frame);
					if (message.type === 'publish-batched') for (const event of message.events) { if (event.topic === 'first') observed.push({ ord: event.ord, birth: event.birth, generation: event.generation }); }
					else if (message.topic === 'first') observed.push({ ord: message.ord, birth: message.birth, generation: message.generation });
				}, notify() {} });
				relay.relayBatched([{ topic: 'first', env: '{}', seq: null }], false);
				for (let i = 0; i < 100000; i++) relay.relayBatched([{ topic: 'topic:' + i, env: '{}', seq: null }], false);
				relay.batchRelay('first', '{}', false, null);
				setTimeout(() => parentPort.postMessage(observed), 30);
			})();
		`, { eval: true });
		try {
			const [observed] = await once(worker, 'message', { signal: AbortSignal.timeout(15000) });
			expect(observed.map(item => item.ord)).toEqual([1, 1]);
			expect(observed[1].generation).toBeGreaterThan(observed[0].generation);
			expect(observed[1].birth).toBeGreaterThanOrEqual(observed[0].birth);
		} finally { await worker.terminate(); }
	}, 20000);
	it('retains replaced-generation history across eviction and alternating restoration', () => {
		const streams = createOriginStreamRegistry(1);
		for (let ord = 1; ord <= 100; ord++) record(streams, 'room', 1, ord, 300);
		record(streams, 'room', 1, 1, 400);
		record(streams, 'other', 1, 1, 500);
		record(streams, 'room', 1, 50, 300);
		expect(drain(streams)).toEqual([]);
		record(streams, 'room', 1, 1, 400);
		record(streams, 'room', 1, 101, 400);
		expect(drain(streams)).toEqual([]);
	});

	it('never advances physical birth to distinguish generations at a frozen clock', () => {
		const sender = createRelayOrdinalStreams(1, () => 100);
		sender.next('first');
		const room = sender.next('room');
		for (let i = 1; i < 5; i++) sender.next('room');
		const streams = createOriginStreamRegistry(1);
		recordOriginStream(streams, 'room', 1, room.ord, room.birth, 100, clock, undefined, room.generation);
		expect(room.birth).toBe(100);
		expect(drain(streams)).toEqual([]);
		const early = createOriginStreamRegistry(1);
		recordOriginStream(early, 'room', 1, room.ord, room.birth, 99, clock, undefined, room.generation);
		expect(drain(early)).toEqual([{ topic: 'room', origin: 1, from: 1, to: 4, count: 4 }]);
		const priorGeneration = room.generation;
		sender.next('other');
		const reopened = sender.next('room');
		expect(reopened.birth).toBe(100);
		expect(reopened.generation).toBeGreaterThan(priorGeneration);
	});

	it('remembers delivered metadata ignored from an old generation before later restoration', () => {
		const streams = createOriginStreamRegistry(1);
		const rec = (topic, ord, generation) => recordOriginStream(streams, topic, 1, ord, 300, 200, clock, undefined, generation);
		for (let ord = 1; ord <= 100; ord++) rec('room', ord, 1);
		rec('room', 1, 2);
		rec('room', 200, 1);
		rec('other', 1, 3);
		rec('room', 201, 1);
		expect(drain(streams)).toEqual([]);
		rec('room', 203, 1);
		expect(drain(streams)).toEqual([{ topic: 'room', origin: 1, from: 202, to: 202, count: 1 }]);
	});

	it.each(['ring-codec', 'postMessage'])('keeps physical time separate from generation on the %s sender lane', async mode => {
		const relayUrl = new URL('../src/runtime/handler/relay.js', import.meta.url).href;
		const stateUrl = new URL('../src/runtime/handler/state.js', import.meta.url).href;
		const ringUrl = new URL('../src/runtime/relay-ring.js', import.meta.url).href;
		const runtimeUrl = new URL('../src/runtime/runtime.js', import.meta.url).href;
		const worker = new Worker(`
			const { parentPort } = require('node:worker_threads');
			(async () => {
				const [relay, state, ring, runtime] = await Promise.all([import(${JSON.stringify(relayUrl)}), import(${JSON.stringify(stateUrl)}), import(${JSON.stringify(ringUrl)}), import(${JSON.stringify(runtimeUrl)})]);
				runtime.setRuntimeEnv({ clock: { processMonotonic: () => 100 } }, { force: true });
				state.streamTracking.enabled = true;
				const decoded = [];
				if (${JSON.stringify(mode)} === 'ring-codec') relay.setRelayRingWriter({ write(frame) { decoded.push(ring.decodeRelayFrame(frame)); }, notify() {} });
				relay.relayBatched([{ topic: 'room', env: '{}', seq: null }], false);
				relay.relayBatched(Array.from({ length: 4097 }, (_, i) => ({ topic: 'churn:' + i, env: '{}', seq: null })), false);
				relay.batchRelay('room', '{}', false, null);
				setTimeout(() => parentPort.postMessage({ type: 'done', decoded }), 30);
			})();
		`, { eval: true });
		const messages = [];
		let timeout;
		try {
			await new Promise((resolve, reject) => {
				timeout = setTimeout(() => reject(new Error('Generation sender did not finish')), 15000);
				worker.on('error', reject);
				worker.on('message', message => {
					if (message.type === 'done') { messages.push(...message.decoded); resolve(); }
					else messages.push(message);
				});
			});
			const rooms = [];
			for (const message of messages) {
				if (message.type === 'publish-batched') rooms.push(...message.events.filter(event => event.topic === 'room'));
				else if (message.type === 'publish-batch') rooms.push(...message.messages.filter(event => event.topic === 'room'));
				else if (message.topic === 'room') rooms.push(message);
			}
			expect(rooms).toHaveLength(2);
			expect(rooms.map(room => room.birth)).toEqual([100, 100]);
			expect(rooms.map(room => room.ord)).toEqual([1, 1]);
			expect(rooms[1].generation).toBeGreaterThan(rooms[0].generation);
		} finally { clearTimeout(timeout); await worker.terminate(); }
	}, 20000);

	it('keeps a demonstrably new stream prefix provable across origins with different generation counts', () => {
		const streams = createOriginStreamRegistry(1);
		recordOriginStream(streams, 'old', 9, 100, 300, 200, clock, undefined, 100);
		recordOriginStream(streams, 'other', 9, 1, 400, 200, clock, undefined, 101);
		recordOriginStream(streams, 'new', 1, 3, 500, 200, clock, undefined, 1);
		expect(drain(streams)).toEqual([{ topic: 'new', origin: 1, from: 1, to: 2, count: 2 }]);
	});

	for (const plain of [false, true]) for (const reverse of [false, true]) for (const laterBirth of [300, 400]) it('resynchronizes mixed formats without inventing loss: ' + JSON.stringify({ plain, reverse, laterBirth }), () => {
		const streams = plain ? new Map() : createOriginStreamRegistry(1);
		const resets = [];
		const reset = topic => resets.push(topic);
		const first = reverse ? 1 : undefined;
		const second = reverse ? undefined : 1;
		for (let ord = 1; ord <= 100; ord++) recordOriginStream(streams, 'room', 1, ord, 300, 200, clock, reset, first);
		recordOriginStream(streams, 'room', 1, 50, laterBirth, 200, clock, reset, second);
		expect(drain(streams, reset)).toEqual([]);
		expect(resets).toContain('room');
		expect(streams.get('room').get(1).generation).toBe(second);
		recordOriginStream(streams, 'room', 1, 101, laterBirth, 200, clock, reset, second);
		const before = resets.length;
		expect(drain(streams, reset)).toEqual([]);
		expect(resets.length).toBeGreaterThan(before);
		recordOriginStream(streams, 'room', 1, 103, laterBirth, 200, clock, reset, second);
		expect(drain(streams, reset)).toEqual([{ topic: 'room', origin: 1, from: 102, to: 102, count: 1 }]);
	});

	it.each([false, true])('preserves opposite-format history after receiver eviction: reverse %s', reverse => {
		const streams = createOriginStreamRegistry(1);
		const resets = [];
		const reset = topic => resets.push(topic);
		for (let ord = 1; ord <= 100; ord++) recordOriginStream(streams, 'room', 1, ord, 300, 200, clock, reset, reverse ? 1 : undefined);
		recordOriginStream(streams, 'other', 1, 1, 400, 200, clock, reset, reverse ? 2 : undefined);
		recordOriginStream(streams, 'room', 1, 50, 300, 200, clock, reset, reverse ? undefined : 1);
		expect(drain(streams, reset)).toEqual([]);
		expect(resets).toContain('room');
	});

	it('carries delivered bounds through repeated format switches', () => {
		const streams = createOriginStreamRegistry(2);
		const reset = () => {};
		for (let ord = 1; ord <= 100; ord++) recordOriginStream(streams, 'room', 1, ord, 300, 200, clock, reset);
		for (const [ord, generation] of [[50, 1], [75, undefined], [101, 1]]) {
			recordOriginStream(streams, 'room', 1, ord, 300, 200, clock, reset, generation);
			expect(drain(streams, reset)).toEqual([]);
		}
		recordOriginStream(streams, 'room', 1, 103, 300, 200, clock, reset, 1);
		expect(drain(streams, reset)).toEqual([{ topic: 'room', origin: 1, from: 102, to: 102, count: 1 }]);
	});

	it.each([false, true])('keeps mixed-format delivered floors through saturated hole retention: reverse %s', reverse => {
		const streams = createOriginStreamRegistry(2);
		const resets = [];
		const reset = topic => resets.push(topic);
		for (let ord = 1; ord <= 1000; ord++) recordOriginStream(streams, 'room', 1, ord, 300, 200, clock, reset, reverse ? 1 : undefined);
		recordOriginStream(streams, 'room', 1, 1, 300, 200, clock, reset, reverse ? undefined : 1);
		for (let ord = 2000; ord <= 2400; ord += 2) recordOriginStream(streams, 'room', 1, ord, 300, 200, clock, reset, reverse ? undefined : 1);
		expect(streams.get('room').get(1).saturated).toBe(true);
		expect(drain(streams, reset)).toEqual([{ topic: 'room', origin: 1, from: 1001, to: 1999, count: 999 }]);
		expect(resets).toContain('room');
	});

	it('finishes a gap drain before resync callbacks can add streams to the registry', () => {
		const streams = createOriginStreamRegistry(1);
		for (let ord = 1; ord <= 10; ord++) recordOriginStream(streams, 'room', 1, ord, 300, 200, clock);
		recordOriginStream(streams, 'room', 1, 1, 300, 200, clock, undefined, 1);
		recordOriginStream(streams, 'room', 1, 12, 300, 200, clock, undefined, 1);
		let calls = 0;
		const gaps = drain(streams, () => {
			if (++calls > 3) throw new Error('A resync callback reentered the active drain');
			const topic = 'callback:' + calls;
			recordOriginStream(streams, topic, 1, 1, 300, 200, clock, undefined, 2 + calls);
			recordOriginStream(streams, topic, 1, 100, 300, 200, clock, undefined, 2 + calls);
		});
		expect(calls).toBe(1);
		expect(gaps).toEqual([{ topic: 'room', origin: 1, from: 11, to: 11, count: 1 }]);
		expect(drain(streams)).toEqual([{ topic: 'callback:1', origin: 1, from: 13, to: 99, count: 87 }]);
	});

});
