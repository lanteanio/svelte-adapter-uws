import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { OpenSockets } from '../src/runtime/utils/open-sockets.js';

describe('the collection of open sockets', () => {
	it('answers like a Set, also when sockets come and go during a walk', () => {
		let seed = 7;
		const random = (/** @type {number} */ below) => {
			seed = (seed * 48271) % 2147483647;
			return seed % below;
		};
		const pool = Array.from({ length: 300 }, (_, id) => ({ id }));
		const sockets = new OpenSockets();
		const set = new Set();
		const agree = (/** @type {unknown} */ one, /** @type {unknown} */ two) => {
			if (one !== two) throw new Error('the collection differs from a Set');
		};
		const change = () => {
			const ws = pool[random(pool.length)];
			if (random(5) < 2) {
				sockets.add(ws);
				set.add(ws);
			} else agree(sockets.delete(ws), set.delete(ws));
			agree(sockets.size, set.size);
			agree(sockets.has(ws), set.has(ws));
		};
		let steps = 0;
		for (let round = 0; round < 400; round++) {
			if (round % 50 === 0) for (const ws of pool) {
				sockets.add(ws);
				set.add(ws);
			}
			for (let i = random(90); i > 0; i--) change();
			const expected = set[Symbol.iterator]();
			for (const ws of sockets) {
				agree(ws, expected.next().value);
				// Fewer sockets come than go, so a walk ends.
				for (let i = random(3); i > 0; i--) change();
				steps++;
			}
			agree(expected.next().done, true);
			expect([...sockets]).toEqual([...set]);
			const again = set[Symbol.iterator](), walk = sockets.walk();
			for (let record = walk.next(); record !== null; record = walk.next()) {
				agree(record.ws, again.next().value);
				for (let i = random(3); i > 0; i--) change();
				steps++;
			}
			agree(again.next().done, true);
		}
		expect(steps).toBeGreaterThan(20_000);
	});

	it('starts again after clear, and a finished walk stays finished', () => {
		const sockets = new OpenSockets(), a = {}, b = {}, seen = [];
		sockets.add(a).add(b);
		const walk = sockets[Symbol.iterator](), records = sockets.walk();
		expect(walk.next().value).toBe(a);
		expect(records.next()?.ws).toBe(a);
		sockets.clear();
		expect([sockets.size, sockets.has(a), sockets.has(b)]).toEqual([0, false, false]);
		expect(walk.next().done).toBe(true);
		expect(records.next()).toBe(null);
		sockets.add(b);
		expect(walk.next().done).toBe(true);
		expect(records.next()).toBe(null);
		sockets.forEach((ws) => seen.push(ws));
		expect(seen).toEqual([b]);
	});

	it('knows only the socket itself and holds it in one collection at a time', () => {
		const sockets = new OpenSockets(), ws = {};
		sockets.add(ws);
		for (const other of [undefined, null, 1, 'ws', {}, new Proxy(ws, {}), Object.create(ws)]) {
			expect(sockets.has(other)).toBe(false);
			expect(sockets.delete(other)).toBe(false);
		}
		const second = new OpenSockets();
		expect(second.has(ws)).toBe(false);
		expect(() => second.add(ws)).toThrow('another collection');
		sockets.delete(ws);
		expect([...second.add(ws)]).toEqual([ws]);
	});
});

// A table that V8 keeps would hold the sockets in it: each of these weighs 8 kB.
it('lets go of closed connections with the next young collection', () => {
	const probe = `
		import v8 from 'node:v8';
		import { topicSubscribers, wsConnections } from './src/runtime/handler/state.js';
		const old = () => v8.getHeapSpaceStatistics().filter((space) => space.space_name === 'old_space').reduce((sum, space) => sum + space.space_used_size, 0);
		const open = [];
		let id = 0;
		const connect = () => {
			const ws = { payload: new Array(1000).fill(id) }, topics = topicSubscribers.createRegistry();
			wsConnections.add(ws);
			topicSubscribers.attach(ws, topics);
			topics.add('everybody');
			topics.add('user:' + id++);
			open.push(ws);
		};
		const close = () => {
			const ws = open.shift();
			wsConnections.delete(ws);
			topicSubscribers.detach(ws);
		};
		for (let i = 0; i < 40; i++) connect();
		for (let i = 0; i < 40; i++) { connect(); close(); }
		gc(); gc();
		const before = old();
		for (let i = 0; i < 4000; i++) {
			connect();
			close();
			if (i % 200 === 0) gc({ type: 'minor' });
		}
		gc({ type: 'minor' });
		console.log(old() - before);
	`;
	const grown = Number(execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', probe], { cwd: new URL('..', import.meta.url), encoding: 'utf8' }));
	expect(grown).toBeLessThan(4_000_000);
});
