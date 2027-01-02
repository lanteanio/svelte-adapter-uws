// What one turn of the event loop publishes past the first messages waits for its
// end and goes out together. No client may notice: not by the order, not by a
// message that is missing, not by what a call answers.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as browserClient from '../src/client.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { openTurnClient, playRandom } from './helpers/turn-client.js';

const BATCH = ['batch'], HOIST = ['batch', 'batch.hoist:1'];
const range = (/** @type {number} */ count, from = 0) => Array.from({ length: count }, (_, i) => i + from);
const publishes = (/** @type {number} */ count, topic = 't0', from = 0, what = 'pub') => range(count, from).map((n) => [what, null, topic, n]);
/** Without the sequence numbers. @param {string[]} list */
const plain = (list) => list.map((line) => line.split(' #')[0]);
const events = (/** @type {number} */ count, topic = 't0', from = 0) => range(count, from).map((n) => `${topic} ${n}`);

describe.runIf(hasUWS)('publishes of one turn on the built server', () => {
	/** @type {any} */
	let server;
	/** @type {any} */
	let driver;
	/** @type {any[]} */
	let open = [];
	let names = 0, stopped = false;

	/** @param {string[] | undefined} caps @param {string[]} [topics] */
	async function reader(caps, topics = ['t0']) {
		const name = 'r' + ++names, client = await openTurnClient(server.wsUrl, { caps, topics, name });
		open.push(client);
		client.name = name;
		return client;
	}

	/** Runs the steps in one message hook and returns when every reader has what it gets. @param {any[]} steps @param {any[]} readers */
	async function run(steps, ...readers) {
		const mark = 'mark' + ++names;
		driver.send({ steps });
		driver.send({ steps: readers.map(({ name }) => ['send', name, '', mark]) });
		for (const one of readers) {
			await one.until(() => one.closed || one.got.at(-1) === 'own ' + mark);
			if (one.closed) continue;
			one.got.pop();
			one.frames.pop();
		}
		expect(driver.control.filter((/** @type {any} */ one) => one.kind === 'wrong')).toEqual([]);
	}

	/** Runs `use` in the message hook and answers what it returns. @param {(platform: any, clients: Map<string, any>) => any} use */
	function inside(use) {
		return new Promise((resolve, reject) => {
			globalThis.__turnPublishes = (/** @type {any} */ _ws, /** @type {any} */ platform, /** @type {any} */ clients) => {
				try { resolve(use(platform, clients)); } catch (error) { reject(error); }
			};
			driver.send({ call: true });
		});
	}
	const built = (/** @type {string} */ file) => import(pathToFileURL(path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('turnpublishes'), 'handler', file)).href);

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'turnpublishes' });
		driver = await openTurnClient(server.wsUrl);
	}, 400_000);
	afterEach(async () => {
		if (stopped) return;
		for (const client of open) client.close();
		open = [];
		while (await inside((_platform, clients) => clients.size) !== 0) await new Promise((resolve) => setTimeout(resolve, 5));
	});
	afterAll(async () => { delete globalThis.__turnPublishes; driver?.close(); await server?.stop(); });

	it('go out in few frames to a client that can read them, and one by one to any other', async () => {
		const readers = [await reader(undefined), await reader(BATCH), await reader(HOIST)];
		await run(publishes(300), ...readers);
		for (const one of readers) expect(plain(one.got)).toEqual(events(300));
		expect(readers[0].frames).toEqual(Array(300).fill(1));
		for (const { frames } of readers.slice(1)) {
			expect(frames.filter((/** @type {number} */ size) => size === 1).length).toBeLessThanOrEqual(32);
			expect(frames.filter((/** @type {number} */ size) => size > 1).length).toBe(1);
		}
	});

	it('wait as soon as a reader was sent 16 KiB', async () => {
		const one = await reader(HOIST);
		await run(publishes(60, 't0', 0, 'kilo'), one);
		expect(plain(one.got)).toEqual(events(60));
		expect(one.frames.filter((/** @type {number} */ size) => size === 1).length).toBeLessThanOrEqual(15);
	});

	it('do not wait while every reader still has room, however many there are in all', async () => {
		const readers = await Promise.all(range(20).map((i) => reader(HOIST, ['t' + i])));
		await run(range(400).map((n) => ['pub', null, 't' + n % 20, n]), ...readers);
		for (const [i, one] of readers.entries()) {
			expect(plain(one.got)).toEqual(range(20).map((k) => `t${i} ${k * 20 + i}`));
			expect(one.frames).toEqual(Array(20).fill(1));
		}
	});

	it('cost no timer when a turn publishes only a few', async () => {
		const one = await reader(HOIST);
		const scheduled = (/** @type {number} */ count) => inside((platform) => {
			const real = globalThis.setImmediate;
			let calls = 0;
			globalThis.setImmediate = /** @type {any} */ ((/** @type {any[]} */ ...args) => { calls++; return real(.../** @type {[any]} */ (args)); });
			try { for (const n of range(count)) platform.publish('t0', 'e', { n }); } finally { globalThis.setImmediate = real; }
			return calls;
		});
		expect(await scheduled(1)).toBe(0);
		expect(await scheduled(12)).toBe(0);
		expect(await scheduled(40)).toBe(1);
		await one.until(() => one.got.length === 53);
	});

	it('keep the order of everything that happens to a socket meanwhile', async () => {
		const seeds = range(40, 1);
		let count = 0;
		for (const seed of seeds) {
			const played = await playRandom(server.wsUrl, seed);
			expect(played.wrong, 'seed ' + seed).toEqual([]);
			count += played.count;
		}
		expect(count).toBeGreaterThan(20_000);
	}, 120_000);

	it('reach those who were on the topic when it was published, and nobody else', async () => {
		const [stays, leaves, joins] = [await reader(HOIST), await reader(HOIST), await reader(BATCH, [])];
		await run([
			...publishes(50), ['unsub', leaves.name, 't0'], ['sub', joins.name, 't0'], ...publishes(50, 't0', 50),
			['leave', joins.name, 't0'], ['join', leaves.name, 't0'], ...publishes(50, 't0', 100)
		], stays, leaves, joins);
		expect(plain(stays.got)).toEqual(events(150));
		expect(plain(leaves.got)).toEqual([...events(50), ...events(50, 't0', 100)]);
		expect(plain(joins.got)).toEqual(events(50, 't0', 50));
	});

	it('answer whether anybody is on the topic', async () => {
		const one = await reader(HOIST, ['t0', 't1']);
		// Each step compares the answer with what the transport says.
		await run([...publishes(50), ['pub', null, 'empty', 1], ['pub', null, 't1', 2], ['unsub', one.name, 't1'], ['pub', null, 't1', 3], ['count', null, 't0'], ['count', null, 't1']], one);
		expect(plain(one.got)).toEqual([...events(50), 't1 2']);
	});

	for (const [step, end] of [['end', 'closed 4001'], ['close', 'closed 1006']]) {
		it(`all arrive before the server closes the connection with ws.${step}()`, async () => {
			const readers = [await reader(undefined), await reader(HOIST)], stays = await reader(HOIST);
			await run([...publishes(200), ...readers.map(({ name }) => [step, name, '']), ...publishes(50, 't0', 200)], ...readers, stays);
			// The close hooks publish as well.
			const got = (/** @type {any} */ one) => plain(one.got).filter((line) => !line.includes('left'));
			for (const one of readers) expect(got(one)).toEqual([...events(200), end]);
			expect(got(stays)).toEqual(events(250));
		});
	}

	it('leave a compressed message alone', async () => {
		const one = await reader(HOIST);
		await run([...publishes(40), ...publishes(20, 't0', 40, 'zip'), ...publishes(40, 't0', 60)], one);
		expect(plain(one.got)).toEqual(events(100));
		expect(one.frames.filter((/** @type {number} */ size) => size > 1)).toEqual([expect.any(Number), 40]);
		expect(one.frames.at(-2)).toBe(1);
	});

	it('come in the order of their topics for a reader of several', async () => {
		const [both, second] = [await reader(HOIST, ['t0', 't1', 't2']), await reader(undefined, ['t1'])];
		const order = range(300).map((n) => ['pub', null, 't' + (n * 7 + (n >> 3)) % 3, n]);
		await run(order, both, second);
		expect(plain(both.got)).toEqual(order.map(([, , topic, n]) => `${topic} ${n}`));
		expect(plain(second.got)).toEqual(order.filter(([, , topic]) => topic === 't1').map(([, , topic, n]) => `${topic} ${n}`));
	});

	it('reach a socket that joined without the adapter, in order', async () => {
		const [known, stranger] = [await reader(HOIST, ['t0', 't1']), await reader(HOIST, [])];
		await inside((_platform, clients) => {
			const { ws } = clients.get(stranger.name), { subscribe } = Object.getPrototypeOf(Object.getPrototypeOf(ws));
			for (const topic of ['t0', 't1']) subscribe.call(ws, topic);
		});
		// The hook of the fixture asks the transport, so it knows about that one.
		const order = [...publishes(40), ...range(20).map((n) => ['pub', null, 't' + n % 2, 40 + n])];
		await run([...order, ['raw', stranger.name, '', 'after'], ['pub', null, 't0', 60]], known, stranger);
		expect(plain(known.got)).toEqual([...order, [0, 0, 't0', 60]].map(([, , topic, n]) => `${topic} ${n}`));
		expect(plain(stranger.got)).toEqual([...order.map(([, , topic, n]) => `${topic} ${n}`), 'raw after', 't0 60']);
	});

	it('stay before those a delivery policy decides on', async () => {
		const one = await reader(HOIST);
		const { deliveryAuthorization } = await built('delivery-authorization.js');
		try {
			await inside((platform) => {
				for (const n of range(60)) platform.publish('t0', 'e', { n });
				platform.authorizeDelivery((/** @type {any} */ _ws, /** @type {any} */ { data }) => {
					// A publish of the policy comes after the message it decides on.
					if (data.n === 60) platform.publish('t0', 'e', { n: 'policy' });
					return true;
				});
				for (const n of range(3, 60)) platform.publish('t0', 'e', { n });
			});
			await one.until(() => one.got.some((/** @type {string} */ line) => line.startsWith('t0 62')));
		} finally { deliveryAuthorization.reset(); }
		expect(plain(one.got)).toEqual([...events(60), 't0 60', 't0 policy', 't0 61', 't0 62']);
	});

	it('are counted one by one when a reader loses them', async () => {
		const { counters } = await built('state.js'), lost = [];
		const readers = [await reader(HOIST), await reader(HOIST)];
		for (const { ws } of readers) ws._socket.pause();
		// The sampler sets the numbers back once a second, so add up what is added.
		const sums = { droppedFramesWindow: 0, droppedBytesWindow: 0 };
		for (const name of Object.keys(sums)) {
			let value = counters[name];
			Object.defineProperty(counters, name, { configurable: true, enumerable: true, get: () => value, set(next) { if (next > value) sums[name] += next - value; value = next; } });
		}
		for (const from of range(10)) {
			await inside((platform) => { for (const n of range(2000, from * 2000)) platform.publish('t0', 'e', { n, p: 'k'.repeat(1000) }, { compress: false }); });
			for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
		}
		for (const { ws } of readers) ws._socket.resume();
		// The first that arrives afterwards says that all before it are there.
		await new Promise((resolve) => setTimeout(resolve, 100));
		await inside((platform) => platform.publish('t0', 'e', { n: 'last' }));
		for (const one of readers) {
			await one.until(() => plain(one.got).includes('t0 last'));
			lost.push(20_001 - one.got.filter((/** @type {string} */ line) => line.startsWith('t0 ')).length);
		}
		const { droppedFramesWindow: frames, droppedBytesWindow: bytes } = sums;
		for (const name of Object.keys(sums)) Object.defineProperty(counters, name, { configurable: true, enumerable: true, writable: true, value: counters[name] });
		// The transport stops at the first it drops of what it held for the turn itself.
		expect(lost[0]).toBeGreaterThan(1000);
		expect(frames).toBeLessThanOrEqual(lost[0] + lost[1]);
		expect(frames).toBeGreaterThan(lost[0] + lost[1] - 2 * 10 * 32);
		expect(bytes / frames).toBeGreaterThan(1000);
		expect(bytes / frames).toBeLessThan(1100);
	}, 60_000);

	it('reach the client of this package, event by event', async () => {
		const connection = browserClient.connect({ url: server.wsUrl });
		/** @type {any[]} */
		const got = [], all = [];
		try {
			connection.on('t0').subscribe((/** @type {any} */ value) => { if (value) got.push(value); });
			connection.on('t1').subscribe(() => {});
			connection.events.subscribe((/** @type {any} */ value) => { if (value) all.push(value.topic + value.data.n); });
			while (await inside((platform) => platform.subscribers('t1')) === 0) await new Promise((resolve) => setTimeout(resolve, 5));
			await run(range(300).map((n) => ['pub', null, 't' + n % 2, n]));
			for (const until = Date.now() + 10_000; all.length < 300 && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 5));
		} finally { connection.close(); }
		expect(all).toEqual(range(300).map((n) => `t${n % 2}${n}`));
		expect(got.map(({ event, data }) => [event, data.n])).toEqual(range(150).map((n) => ['e', n * 2]));
	});

	it('of the shutdown hook all arrive before the close', async () => {
		const readers = [await reader(undefined, ['bye']), await reader(HOIST, ['bye'])];
		stopped = true;
		await server.stop();
		for (const one of readers) {
			await one.until(() => one.closed);
			expect(one.got).toEqual([...events(200, 'bye'), 'closed 1001']);
		}
	});
});
