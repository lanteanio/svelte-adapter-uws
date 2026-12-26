// What an authority keeps of documents nobody has open while persist.store
// fails: everything for a minute, then up to a share of the heap, with the
// largest going first.

import v8 from 'node:v8';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

// A server with a small heap, so that the documents of these cases can be small.
vi.spyOn(v8, 'getHeapStatistics').mockReturnValue({ ...v8.getHeapStatistics(), heap_size_limit: 128 * 1024 * 1024 });
const LIMIT = 1024 * 1024;
const LARGE = Math.ceil(LIMIT / 3.5); // four of them exceed the limit
const MINUTE = 60_000;
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe('documents nobody has open while the store fails', () => {
	const authorities = [], dropped = [], events = [];
	const down = async () => { throw new Error('read-only database'); };
	let store, clients = 0;

	const serve = (options) => {
		const authority = createCrdtAuthority({
			maxDocumentBytes: 4 * LARGE,
			maxUpdateBytes: 4 * LARGE,
			persist: { store: (...args) => store(...args) },
			onError: (error, { topic }) => { if (/dropped/.test(error.message)) dropped.push(topic); },
			...options
		});
		authorities.push(authority);
		return authority;
	};
	const edit = (authority, topic, bytes = 8, key = 'file') => {
		const doc = new Y.Doc();
		// Yjs draws a random id, and one in 16 is stored a byte shorter. Documents
		// meant to be equally large would differ, and another one would go first.
		doc.clientID = 2 ** 31 + clients++;
		doc.getMap('root').set(key, new Uint8Array(bytes));
		authority.applyUpdate(topic, Y.encodeStateAsUpdate(doc), { source: 'cluster' });
	};
	const leave = async (authority, topic, bytes) => {
		await authority.acquire(topic);
		edit(authority, topic, bytes);
		authority.release(topic);
		await settle();
	};
	/** One document more than fits. */
	const fill = async (authority, bytes = LARGE) => {
		const names = Array.from({ length: Math.ceil(LIMIT / bytes) + 1 }, (_, i) => 'attachment' + i);
		for (const name of names) await leave(authority, name, bytes);
		return names;
	};

	beforeEach(() => {
		vi.useFakeTimers();
		installFakeRuntimeClock();
		dropped.length = events.length = 0;
		store = down;
		setOperationalEventSink((event) => { events.push(event); });
	});
	afterEach(() => {
		for (const authority of authorities.splice(0)) authority.destroy();
		setOperationalEventSink(null);
		releaseRuntimeClock();
		vi.useRealTimers();
	});

	it('drops nothing in the first minute, then the largest first, across authorities', async () => {
		const notes = serve(), files = serve();
		for (let i = 0; i < 20; i++) await leave(notes, 'note' + i);
		await vi.advanceTimersByTimeAsync(30_000);
		const names = await fill(files);
		await leave(files, 'middle', LARGE >> 1);
		await vi.advanceTimersByTimeAsync(MINUTE - 5000);
		expect(dropped).toEqual([]);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(dropped.length).toBeGreaterThan(0);
		expect(dropped.every((name) => names.includes(name))).toBe(true);
		expect(files.has('middle')).toBe(true);
		expect(notes.size()).toBe(20);
		expect(events).toEqual([]); // onError was told
		const stored = [];
		store = async (topic) => { stored.push(topic); };
		await vi.advanceTimersByTimeAsync(10_000);
		expect(stored.filter((topic) => topic.startsWith('note'))).toHaveLength(20);
		expect(notes.size() + files.size()).toBe(0);
	});

	it('keeps one document that is larger than the limit, and the small ones next to it', async () => {
		const authority = serve();
		for (let i = 0; i < 20; i++) await leave(authority, 'note' + i);
		await leave(authority, 'huge', Math.ceil(LIMIT * 1.1));
		await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
		expect(authority.size()).toBe(21);
		expect(dropped).toEqual([]);
	});

	/** A store that is down for everything but the page, whose writes the test settles. */
	const holdPage = () => {
		const writes = [];
		store = (topic, _bytes, { signal }) => topic === 'page'
			? new Promise((resolve, reject) => { writes.push({ signal, resolve, refuse: () => reject(new Error('read-only database')) }); })
			: down();
		return writes;
	};

	it('never drops one that is being written', async () => {
		const authority = serve();
		await leave(authority, 'page', 2 * LARGE); // tried every 10 s, counted at 60 s
		await vi.advanceTimersByTimeAsync(11_000);
		await fill(authority); // counted at 71 s
		await vi.advanceTimersByTimeAsync(54_000);
		const writes = holdPage();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(dropped.length).toBeGreaterThan(0);
		expect(dropped).not.toContain('page');
		expect(writes.map(({ signal }) => signal.aborted)).toEqual([false]);
		writes[0].resolve();
		await settle();
		expect(authority.has('page')).toBe(false);
	});

	it('counts what was edited while the write was under way', async () => {
		const authority = serve();
		await leave(authority, 'page');
		for (const name of ['a', 'b', 'c']) await leave(authority, name, LARGE);
		await vi.advanceTimersByTimeAsync(MINUTE + 5000);
		const writes = holdPage();
		await vi.advanceTimersByTimeAsync(10_000);
		edit(authority, 'page', 2 * LARGE, 'relayed');
		expect(dropped).toEqual([]);
		writes[0].refuse();
		await vi.advanceTimersByTimeAsync(600);
		expect(dropped).toEqual(['page']);
	});

	it('drops no small one in the place of a large one that is being written, and the large one after it', async () => {
		const authority = serve();
		for (const name of ['a', 'b', 'c']) await leave(authority, name, LARGE);
		await vi.advanceTimersByTimeAsync(15_000);
		for (let i = 0; i < 8; i++) await leave(authority, 'note' + i, LARGE / 10); // with these it is too much
		await vi.advanceTimersByTimeAsync(50_000);
		const writes = [];
		store = (topic) => topic.startsWith('note') ? down() : new Promise((_resolve, reject) => { writes.push(reject); });
		await vi.advanceTimersByTimeAsync(14_000);
		expect(dropped).toEqual([]);
		expect(writes).toHaveLength(3);
		// All of them end in the same turn, as after a timeout of the database.
		for (const refuse of writes) refuse(new Error('timeout'));
		await vi.advanceTimersByTimeAsync(1100);
		expect(dropped).toHaveLength(1);
		expect(['a', 'b', 'c']).toContain(dropped[0]);
	});

	it.each([
		['at the usual pace', 30_000, undefined, 0],
		['when the store asks for a quick retry', 5000, 100, 0],
		['with a flush that runs again as soon as the last one ends', 30_000, undefined, 10_000],
		['with a flush every 30 s', 30_000, undefined, 30_000]
	])('holds the limit while documents are left one after the other and the store takes long to fail, %s', async (_, takes, retryAfterMs, every) => {
		store = async () => {
			await new Promise((resolve) => setTimeout(resolve, takes));
			throw Object.assign(new Error('timeout'), { retryAfterMs });
		};
		const authority = serve();
		const sizes = [];
		let flushing = every > 0;
		const flush = async () => {
			while (flushing) {
				const pause = new Promise((resolve) => setTimeout(resolve, every - 10_000));
				await authority.persistNow(); // gives up after 10 s
				await pause;
			}
		};
		void flush();
		for (let i = 0; i < 100; i++) {
			await leave(authority, 'page' + i, LIMIT / 8);
			await vi.advanceTimersByTimeAsync(6000);
			sizes.push(authority.size());
		}
		// Seven fit, ten are left in a minute, and seven in the 40 s of a write and the pause before it.
		expect(Math.max(...sizes)).toBeLessThanOrEqual(24);
		await vi.advanceTimersByTimeAsync(MINUTE + 2 * takes);
		await vi.advanceTimersByTimeAsync(20_000);
		flushing = false;
		expect(authority.size()).toBe(7);
		expect(dropped).toHaveLength(93);
	});

	it('finds the large ones between their writes at the shortest pace as well', async () => {
		let asked = 0;
		const authority = serve({ debounceMaxWait: 0 });
		for (const name of ['a', 'b', 'c']) await leave(authority, name, LARGE);
		store = async () => {
			asked++;
			await new Promise((resolve) => setTimeout(resolve, 100));
			return down();
		};
		await vi.advanceTimersByTimeAsync(5000);
		for (let i = 0; i < 8; i++) await leave(authority, 'note' + i, LARGE / 10);
		await vi.advanceTimersByTimeAsync(MINUTE + 5000);
		expect(dropped).toHaveLength(1);
		expect(['a', 'b', 'c']).toContain(dropped[0]);
		expect(asked).toBeLessThan(11 * 70);
	});

	it('counts what a small document takes on top of its content', async () => {
		const authority = serve();
		for (const name of ['a', 'b', 'c']) await leave(authority, name, LARGE);
		await leave(authority, 'd', LIMIT / 10); // 0.04 of the limit is left
		for (let i = 0; i < 200; i++) await leave(authority, 'note' + i); // less than 0.01 encoded
		await vi.advanceTimersByTimeAsync(MINUTE + 5000);
		expect(dropped).toHaveLength(1);
	});

	/**
	 * Documents that count, all being written when the look comes: the first one
	 * is chosen. The test settles the writes. The page is refused until wanted.
	 */
	const choose = async (authority, sizes, pageAfter = 0) => {
		for (const [name, bytes] of Object.entries(sizes)) await leave(authority, name, bytes);
		await vi.advanceTimersByTimeAsync(pageAfter);
		if (pageAfter) await leave(authority, 'page', 2 * LARGE);
		await vi.advanceTimersByTimeAsync(MINUTE + 100 - pageAfter);
		const writes = {};
		let page = false;
		writes.wantPage = () => { page = true; void authority.persistNow('page', { timeout: Infinity }); };
		store = (topic, _bytes, { signal }) => topic === 'page' && !page ? down() : new Promise((resolve, reject) => { writes[topic] = { signal, resolve, refuse: () => reject(new Error('timeout')) }; });
		for (const name of Object.keys(sizes)) void authority.persistNow(name, { timeout: Infinity });
		await vi.advanceTimersByTimeAsync(1000);
		expect(Object.keys(writes)).toEqual(['wantPage', ...Object.keys(sizes)]);
		return writes;
	};

	it('keeps a chosen one when there is room again before its write has failed', async () => {
		const authority = serve();
		// The limit is twice the largest one here, 2.2 of the usual one.
		const writes = await choose(authority, { huge: Math.ceil(LIMIT * 1.1), a: LARGE, b: LARGE, c: LARGE, d: LARGE });
		writes.d.resolve();
		await settle();
		writes.huge.refuse();
		await settle();
		expect(dropped).toEqual([]);
		expect(authority.has('huge')).toBe(true);
	});

	it('keeps a chosen one while an older write of it is under way', async () => {
		const authority = serve();
		const writes = await choose(authority, { a: LARGE, b: LARGE, c: LARGE, d: LARGE });
		edit(authority, 'a', 8, 'relayed');
		void authority.persistNow('a', { timeout: 1000 }); // gives up the write behind the first one
		writes.b.refuse(); // the next look is due
		await vi.advanceTimersByTimeAsync(1100);
		expect(dropped).toEqual([]);
		expect(writes.a.signal.aborted).toBe(false);
	});

	it('chooses anew at each look', async () => {
		const authority = serve();
		const writes = await choose(authority, { a: LARGE, b: LARGE, c: LARGE, d: LARGE }, 11_000);
		writes.d.resolve();
		await vi.advanceTimersByTimeAsync(9950); // the page counts at 71 s
		writes.wantPage();
		await vi.advanceTimersByTimeAsync(600);
		writes.a.refuse();
		await settle();
		expect(dropped).toEqual([]);
		writes.page.refuse();
		await settle();
		expect(dropped).toEqual(['page']);
	});

	it('chooses for the write that is under way and not for later ones', async () => {
		const authority = serve();
		const writes = await choose(authority, { a: LARGE, b: LARGE, c: LARGE, d: LARGE }, 11_000);
		writes.d.resolve();
		await settle();
		store = down;
		for (const name of ['a', 'b', 'c']) writes[name].refuse(); // at 61.1 s, with room for them
		await vi.advanceTimersByTimeAsync(9950); // the page counts at 71 s
		expect(dropped).toEqual([]);
		await vi.advanceTimersByTimeAsync(100); // a is refused at 71.1 s, before the look
		expect(dropped).toEqual([]);
		await vi.advanceTimersByTimeAsync(500);
		expect(dropped).toEqual(['page']); // the largest one now
	});

	it('looks once for all that are refused in half a second', async () => {
		const authority = serve();
		await leave(authority, 'note');
		await fill(authority);
		await vi.advanceTimersByTimeAsync(400);
		await leave(authority, 'late', LARGE);
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(dropped).toEqual([]);
		await authority.acquire('note'); // one that counts no more does not put the look off
		await vi.advanceTimersByTimeAsync(200);
		expect(dropped).toHaveLength(3); // not two and then one more
	});

	it('never drops one that somebody opens in the turn in which the last other leaves', async () => {
		const authority = serve();
		await authority.acquire('page');
		edit(authority, 'page', 2 * LARGE);
		const opening = authority.acquire('page');
		authority.release('page');
		await opening;
		await fill(authority);
		await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
		expect(dropped.length).toBeGreaterThan(0);
		expect(dropped).not.toContain('page');
		expect(authority.refs('page')).toBe(1);
	});

	it('never drops one that was counted and is open again', async () => {
		const authority = serve();
		await leave(authority, 'page', 2 * LARGE);
		await vi.advanceTimersByTimeAsync(5000);
		await fill(authority); // counted at 65 s
		await vi.advanceTimersByTimeAsync(57_000);
		await authority.acquire('page');
		await vi.advanceTimersByTimeAsync(7000);
		expect(dropped.length).toBeGreaterThan(0);
		expect(dropped).not.toContain('page');
	});

	it('never drops one that is opened while its write is refused, in whichever turn', async () => {
		for (let hops = 0; hops < 7; hops++) {
			dropped.length = 0;
			store = down;
			const authority = serve();
			await leave(authority, 'page', 2 * LARGE);
			await vi.advanceTimersByTimeAsync(6000);
			await fill(authority); // counted at 66 s
			await vi.advanceTimersByTimeAsync(53_000);
			const writes = holdPage();
			await vi.advanceTimersByTimeAsync(6000);
			writes[0].refuse();
			for (let i = 0; i < hops; i++) await null;
			await authority.acquire('page');
			edit(authority, 'page', 8, 'typed');
			await vi.advanceTimersByTimeAsync(2500);
			expect(dropped.length).toBeGreaterThan(0);
			expect(dropped, hops + ' turns').not.toContain('page');
			authority.destroy();
		}
	}, 60_000);

	it('counts the minute from the moment the last visitor left', async () => {
		const authority = serve({ debounceMaxWait: 5000 });
		await authority.acquire('page');
		edit(authority, 'page', 2 * LARGE);
		await vi.advanceTimersByTimeAsync(MINUTE * 2); // refused all the time, with a visitor
		await fill(authority);
		await vi.advanceTimersByTimeAsync(30_000);
		authority.release('page');
		await vi.advanceTimersByTimeAsync(50_000);
		expect(dropped.length).toBeGreaterThan(0);
		expect(dropped).not.toContain('page');
	});

	it('counts the minute again from a write that landed', async () => {
		const authority = serve();
		await leave(authority, 'page', 2 * LARGE); // counted at 60 s
		await vi.advanceTimersByTimeAsync(12_000);
		for (const name of ['a', 'b', 'c']) await leave(authority, name, LARGE); // counted at 72 s
		await vi.advanceTimersByTimeAsync(53_000);
		const writes = holdPage();
		await vi.advanceTimersByTimeAsync(9000);
		edit(authority, 'page', 8, 'relayed'); // by another server, while the write is under way
		store = down;
		writes[0].resolve();
		await vi.advanceTimersByTimeAsync(55_000);
		expect(dropped).toEqual([]);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(dropped).toEqual(['page']);
	});

	it('never drops an open document in whatever order things happen', async () => {
		let seed = 7;
		const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
		let kept = 0;
		for (let round = 0; round < 250; round++) {
			dropped.length = 0;
			store = down;
			const authority = serve({ debounceMaxWait: 5000 });
			for (const name of ['a', 'b', 'c']) await leave(authority, name, LARGE);
			await authority.acquire('page');
			edit(authority, 'page', 2 * LARGE);
			const writes = holdPage();
			const steps = [];
			let open = 1, held = 1, edits = 0;
			const run = [
				() => { open++; void authority.acquire('page').then(() => { held++; }); },
				() => { if (held > 0) { held--; open--; authority.release('page'); } },
				() => { edit(authority, 'page', 8, 'edit' + edits++); },
				() => { void authority.persistNow('page', { timeout: 500 }); },
				() => writes.shift()?.refuse(),
				() => writes.shift()?.resolve(),
				() => vi.advanceTimersByTimeAsync(300),
				() => vi.advanceTimersByTimeAsync(MINUTE + 5000),
				() => null
			];
			for (let i = 0; i < 14 && dropped.indexOf('page') < 0; i++) {
				const step = random(run.length);
				steps.push(step);
				await run[step]();
				if (open === 0) continue;
				kept++;
				expect(dropped, steps.join()).not.toContain('page');
				expect(authority.refs('page'), steps.join()).toBe(open);
			}
			await settle();
			expect(authority.has('page') || open === 0, steps.join()).toBe(true);
			authority.destroy();
		}
		expect(kept).toBeGreaterThan(1000);
	}, 60_000);

	it('does not count one failure as a minute when the next try is minutes away', async () => {
		const authority = serve({ debounceMaxWait: 5 * MINUTE });
		await fill(authority);
		await vi.advanceTimersByTimeAsync(2 * MINUTE);
		expect(dropped).toEqual([]);
	});

	it('leaves the others alone when onError tears their authority down', async () => {
		const seen = [];
		const authority = serve({ onError: (error, { topic }) => {
			if (!/dropped/.test(error.message)) return;
			seen.push(topic);
			authority.destroy();
		} });
		await fill(authority);
		await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
		expect(seen).toHaveLength(1);
		expect(authority.size()).toBe(0);
	});

	it.each([false, true])('writes a line when the application has no onError (dropped after a write: %s)', async (writing) => {
		const authority = serve({ onError: undefined });
		const names = await fill(authority);
		if (writing) {
			store = async () => { await new Promise((resolve) => setTimeout(resolve, 30_000)); return down(); };
			for (let i = 0; i < 9; i++) {
				authority.persistNow();
				await vi.advanceTimersByTimeAsync(10_000);
			}
		}
		await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ event: 'crdt.edits-dropped', severity: 'error' });
		expect(events.reduce((sum, event) => sum + event.attributes.documents, 0)).toBe(names.length - authority.size());
		expect(JSON.stringify(events)).not.toContain('attachment');
	});

	it('is not told ok by persistNow() about a document that was dropped meanwhile', async () => {
		const authority = serve();
		let finish;
		store = (topic) => topic === 'slow' ? new Promise((resolve) => { finish = resolve; }) : undefined;
		for (const topic of ['page', 'slow']) {
			await authority.acquire(topic);
			edit(authority, topic);
		}
		const flushed = authority.persistNow({ timeout: Infinity });
		await settle();
		store = down;
		edit(authority, 'page', 2 * LARGE, 'later');
		authority.release('page');
		await fill(authority);
		await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
		expect(dropped).toContain('page');
		finish();
		expect(await flushed).toMatchObject({ ok: false, durable: ['page', 'slow'], dirty: ['page'] });
	});

	it('does not write a document that was dropped while persistNow() waited for the next try', async () => {
		const authority = serve();
		const asked = [];
		store = async (topic) => {
			asked.push(topic);
			throw topic === 'page' ? Object.assign(new Error('lease held'), { retryAfterMs: 9000 }) : new Error('read-only database');
		};
		await leave(authority, 'page', 2 * LARGE);
		await fill(authority);
		await vi.advanceTimersByTimeAsync(55_000);
		const flushed = authority.persistNow('page', { timeout: Infinity });
		await vi.advanceTimersByTimeAsync(9500);
		expect(dropped).toContain('page');
		asked.length = 0;
		await vi.advanceTimersByTimeAsync(9000);
		expect(await flushed).toMatchObject({ ok: false, failed: ['page'], dirty: ['page'] });
		expect(asked).not.toContain('page');
	});

	it('no longer counts what a destroyed authority held', async () => {
		const first = serve(), second = serve();
		await fill(first, LARGE);
		await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
		dropped.length = 0;
		first.destroy();
		await leave(second, 'page', LARGE);
		await leave(second, 'page2', LARGE);
		await vi.advanceTimersByTimeAsync(MINUTE + 10_100);
		expect(dropped).toEqual([]);
		expect(vi.getTimerCount()).toBe(2); // the retries, no look below the limit
	});
});
