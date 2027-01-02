// The bounds of the publishes that wait for the end of a turn, against a transport
// that only notes what it is told. What clients see is in turn-publishes-real.test.js.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSubscriberIndex } from '../src/runtime/handler/subscriber-index.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { guardSocketReceiver } from '../src/runtime/utils/socket-receiver.js';
import { turnLoad } from '../src/runtime/utils/socket-record.js';
import { BATCH, HOIST, PLAIN, createTurnPublishes } from '../src/runtime/utils/turn-publishes.js';

const KB = 1024;
const turnOver = () => new Promise((resolve) => setImmediate(resolve));

/**
 * @param {{ reads?: number[], maxBackpressure?: number }} [options] what the client of each reader reads
 */
function setup({ reads = [HOIST], maxBackpressure = KB * KB } = {}) {
	/** What left, in order: who it went to, or the topic, and the payload. @type {any[][]} */
	const left = [];
	const topics = new Map();
	class Socket {
		unsent = 0;
		getUserData() { return this; }
		isSubscribed(/** @type {string} */ topic) { return topics.get(topic)?.has(this) === true; }
		getTopics() { return [...topics.keys()].filter((topic) => topics.get(topic).has(this)); }
		subscribe(/** @type {string} */ topic) { if (!topics.has(topic)) topics.set(topic, new Set()); topics.get(topic).add(this); return true; }
		unsubscribe(/** @type {string} */ topic) { return topics.get(topic).delete(this); }
		cork(/** @type {() => void} */ callback) { callback(); }
		send(/** @type {any} */ payload) { left.push([this, String(payload)]); return 1; }
		getBufferedAmount() { return this.unsent; }
	}
	const connections = new Set(), index = createSubscriberIndex(connections);
	const turn = createTurnPublishes({ index, load: turnLoad, reads: (ws) => ws.reads, batching: () => reads.some((kind) => kind !== PLAIN), maxBackpressure });
	const readers = reads.map((kind) => {
		const ws = /** @type {any} */ (new Socket()), registry = index.createRegistry();
		ws.reads = kind;
		guardSocketReceiver(ws, turn);
		connections.add(ws);
		index.attach(ws, registry);
		ws.join = (/** @type {string} */ topic) => { ws.subscribe(topic); registry.add(topic); };
		ws.join('room');
		return ws;
	});
	const app = {
		publish(/** @type {string} */ topic, /** @type {any} */ payload) { left.push([topic, payload]); return (topics.get(topic)?.size ?? 0) > 0; },
		numSubscribers: (/** @type {string} */ topic) => topics.get(topic)?.size ?? 0
	};
	const over = turn.over(app);
	const publish = (/** @type {number} */ n, size = 100, topic = 'room', compress = false) =>
		over.publish(topic, `{"topic":"${topic}","event":"e","data":{"n":${n},"p":"${'x'.repeat(size)}"}}`, false, compress, topic);
	return { left, turn, readers, publish, texts: () => left.map(([, payload]) => payload) };
}

/** The numbers in all frames, in order. @param {string[]} texts */
const numbers = (texts) => texts.flatMap((text) => [...text.matchAll(/"n":(\d+)/g)].map(([, n]) => Number(n)));
const range = (/** @type {number} */ count) => Array.from({ length: count }, (_, i) => i);

describe('publishes that wait for the end of the turn', () => {
	afterEach(() => { vi.restoreAllMocks(); resetRuntimeEnv(); });

	for (const [name, kind] of /** @type {const} */ ([['plain', PLAIN], ['batch', BATCH], ['hoist', HOIST]])) {
		it(`leave at most 32 messages to the transport inside the turn (${name})`, async () => {
			await turnOver();
			const { left, publish, texts } = setup({ reads: [kind] });
			for (const n of range(200)) expect(publish(n)).toBe(true);
			expect(left.length).toBe(32);
			await turnOver();
			expect(left.length).toBe(kind === PLAIN ? 200 : 33);
			expect(numbers(texts())).toEqual(range(200));
			if (kind === PLAIN) return;
			const batch = JSON.parse(texts().at(-1));
			expect(batch.events.length).toBe(168);
			expect([batch.topic, batch.events[0].topic]).toEqual(kind === HOIST ? ['room', undefined] : [undefined, 'room']);
		});
	}

	it('start afresh in the next turn', async () => {
		await turnOver();
		const { left, publish } = setup();
		// Up to three messages are taken for some of the turn before.
		for (const turn of range(50)) {
			for (const n of range(29)) publish(turn * 29 + n);
			expect(left.length).toBe((turn + 1) * 29);
			await turnOver();
		}
	});

	it('tell the turns apart in a Node that does not count them', async () => {
		vi.spyOn(performance, 'nodeTiming', 'get').mockReturnValue(/** @type {any} */ ({}));
		const { left, publish, texts } = setup();
		for (const n of range(100)) publish(n);
		expect(left.length).toBe(32);
		await turnOver();
		await turnOver();
		expect(numbers(texts())).toEqual(range(100));
		for (const n of range(31)) publish(n);
		expect(left.length).toBe(33 + 31);
	});

	it('make no frame longer than half of what a reader may have unsent', async () => {
		const { left, publish, texts } = setup({ maxBackpressure: 16 * KB });
		for (const n of range(200)) publish(n);
		for (let turn = 0; numbers(texts()).length < 200; turn++) {
			expect(turn).toBeLessThan(40);
			await turnOver();
		}
		expect(numbers(texts())).toEqual(range(200));
		expect(Math.max(...texts().map((text) => text.length))).toBeLessThan(8 * KB + 100);
		expect(left.length).toBeLessThan(50);
	});

	it('make no longer one either when a send brings them out early', () => {
		const { readers: [ws], publish, texts } = setup({ maxBackpressure: 16 * KB });
		for (const n of range(200)) publish(n);
		ws.send('after');
		expect(numbers(texts())).toEqual(range(200));
		expect(texts().at(-1)).toBe('after');
		expect(Math.max(...texts().map((text) => text.length))).toBeLessThan(8 * KB + 100);
	});

	it('give a reader that gets too much at once the time of single writes, and no more', () => {
		let time = 0;
		setRuntimeEnv({ clock: { monotonic: () => time } });
		/** @type {number[]} */
		const sent = [];
		vi.spyOn(Atomics, 'wait').mockImplementation((_array, _index, _value, ms) => { time += /** @type {number} */ (ms); sent.push(ws.unsent); return 'timed-out'; });
		const { readers: [ws, other], publish, texts, left } = setup({ reads: [HOIST, HOIST] });
		for (const n of range(10_000)) publish(n, 1000);
		// It takes nothing at all.
		Object.defineProperty(ws, 'unsent', { get: () => 600 * KB + texts().reduce((sum, text) => sum + text.length, 0) });
		ws.send('after');
		expect(texts().at(-1)).toBe('after');
		for (const one of [ws, other]) expect(numbers(left.filter(([to]) => to === 'room' || to === one || one.isPrototypeOf(to)).map(([, text]) => text))).toEqual(range(10_000));
		// 12 microseconds for each message: a publish and two writes.
		expect(time).toBeGreaterThan(105);
		expect(time).toBeLessThanOrEqual(120);
		// Only a write shows whether the reader took something, so they are small ones.
		expect(Math.max(...sent.slice(1).map((bytes, i) => bytes - sent[i]))).toBeLessThan(200 * KB);
	});

	it('have no such bound when there is none', async () => {
		const { publish, texts } = setup({ maxBackpressure: 0 });
		for (const n of range(200)) publish(n, 1000);
		await turnOver();
		expect(numbers(texts())).toEqual(range(200));
	});

	it('do not pile up without an end inside one turn', () => {
		const { publish, texts } = setup();
		let most = 0;
		for (const n of range(30_000)) {
			publish(n, 1000);
			if (n % 100 === 99) most = Math.max(most, n + 1 - numbers(texts().slice(-1)).at(-1) - 1);
		}
		// 16 MB of messages of about 1 KB.
		expect(most).toBeGreaterThan(10_000);
		expect(most).toBeLessThan(17_000);
		const out = numbers(texts());
		expect(out).toEqual(range(out.length));
	});

	it('send a burst bit by bit while a reader is busy, and wait no longer for one that takes nothing', async () => {
		let time = 0;
		setRuntimeEnv({ clock: { monotonic: () => time } });
		const { readers: [ws, other], publish, texts, turn } = setup({ reads: [HOIST, HOIST] });
		for (const n of range(3000)) publish(n, 1000);
		const direct = texts().length;
		await turnOver();
		const sent = () => numbers(texts()).length;
		const part = sent();
		expect(part).toBeLessThan(1200);
		// It still has more than half of its limit to send: nobody gets more for now.
		ws.unsent = 600 * KB;
		await turnOver();
		expect(sent()).toBe(part);
		ws.unsent = 0;
		await turnOver();
		const second = sent();
		expect(second).toBeGreaterThan(part);
		ws.unsent = 600 * KB;
		for (; turn.waiting > 0; time++) await turnOver();
		// 500 messages with 4 microseconds for the publish and for each of two writes, once.
		expect(time).toBeGreaterThan(5);
		expect(time).toBeLessThan(25);
		expect(sent()).toBe(2 * 3000 - direct);
		expect(other.unsent).toBe(0);
	});

	it('count a dropped frame as the events it carried', async () => {
		const { readers: [ws], publish, turn } = setup();
		/** @type {any[]} */
		const reports = [];
		const prototype = Object.getPrototypeOf(Object.getPrototypeOf(ws));
		for (const n of range(100)) publish(n);
		vi.spyOn(prototype, 'send').mockImplementation((payload) => {
			// The transport reports a message of its own first.
			reports.push(turn.dropped({ byteLength: 77 }), turn.dropped({ byteLength: Buffer.byteLength(/** @type {string} */ (payload)) }));
			return 2;
		});
		await turnOver();
		expect(reports).toEqual([{ byteLength: 77 }, { events: 68, byteLength: range(100).slice(32).reduce((sum, n) => sum + `{"topic":"room","event":"e","data":{"n":${n},"p":""}}`.length + 100, 0) }]);
	});
});
