// An upload that is too large for one update goes up in parts. A real client on
// a real socket, a real server and the document authority that decides what it
// takes.

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { hasUWS } from './helpers/real-runtime.js';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { CRDT_TOPIC_PREFIX } from '../src/plugins/crdt/server.js';
import { cut, pack } from '../src/plugins/crdt/parts.js';

const cleanups = [];
/** What a handler of the server has thrown. The server only closes the connection for it, and the client comes back. */
const faults = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	expect(faults.splice(0)).toEqual([]);
});

/** What a document holds, read from a replica of its own. Nothing in it waits for an edit, unless `waits` says that it may. */
function read(bytes, waits = false) {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, bytes);
	const { pendingStructs, pendingDs } = doc.store;
	const view = { cards: doc.getMap('cards').toJSON(), order: doc.getArray('order').toArray(), text: doc.getText('text').toString() };
	doc.destroy();
	if (!waits) expect(pendingStructs ?? pendingDs).toBeNull();
	return view;
}

/**
 * A server with one document, and a client that has it open.
 * `waits`: the document may hold edits that wait for another. `omits`: the answer to a sync leaves out an empty diff.
 * @param {{ limits?: { maxUpdateBytes?: number, maxFrameBytes?: number, maxDocumentBytes?: number }, maxPayloadLength?: number, stored?: Uint8Array, waits?: boolean, omits?: boolean }} [options]
 */
async function open({ limits = {}, maxPayloadLength, stored, waits, omits } = {}) {
	const { createTestServer } = await import('../src/testing.js');
	const create = async (bytes) => {
		const authority = createCrdtAuthority({
			maxUpdateBytes: limits.maxUpdateBytes, maxDocumentBytes: limits.maxDocumentBytes ?? 2 ** 23,
			persist: { load: () => bytes }
		});
		await authority.acquire('doc');
		return authority;
	};
	const test = {
		authority: await create(stored),
		/** What arrived, in order: 'sync', or the size of an update. */
		arrived: [],
		/** The document after each update the server took. */
		states: [],
		refused: [],
		/** Decides whether an update that arrived is looked at. */
		take: (_bytes) => true,
		onSync: () => {},
		get view() { return read(test.authority.diff('doc'), waits); },
		get updates() { return test.arrived.filter((entry) => entry !== 'sync'); },
		async restart(bytes = null) { test.authority.destroy(); test.authority = await create(bytes); },
		drop() { for (const ws of sockets) ws.close(); },
		/** Close the connection and edit while it is gone. */
		async offline(edit) {
			const gone = new Promise((resolve) => { test.channel.onState(({ synced }) => { if (!synced) resolve(undefined); }); });
			test.drop();
			await gone;
			edit();
		}
	};
	const sockets = new Set();
	const receive = (ws, { data, platform }) => {
		const { call, id, sv, bytes } = JSON.parse(Buffer.from(data).toString());
		if (call === 'update') {
			test.arrived.push(bytes.length);
			if (!test.take(bytes)) return;
			const result = test.authority.admitUpdate('doc', bytes);
			if (result.applied) test.states.push(JSON.stringify(test.view));
			else if (!result.ok) test.refused.push(result.code);
		} else if (call === 'sync') {
			test.arrived.push('sync');
			test.onSync(ws);
			const diff = test.authority.diff('doc', sv);
			platform.send(ws, 'answer', 'reply', {
				id, topic: 'doc', access: { read: true, write: true }, ...limits,
				diff: omits && diff.every((byte) => byte === 0) ? undefined : [...diff], sv: [...test.authority.stateVector('doc')]
			});
		}
	};
	const server = await createTestServer({
		maxPayloadLength: maxPayloadLength ?? 2 ** 23,
		handler: {
			open(ws) { sockets.add(ws); },
			close(ws) { sockets.delete(ws); },
			message(ws, message) {
				try { receive(ws, message); } catch (error) { faults.push(error); }
			}
		}
	});
	cleanups.push(async () => { await server.close(); test.authority.destroy(); });

	vi.resetModules();
	const client = await import('../src/client.js');
	const { createCrdtChannel } = await import('../src/plugins/crdt/channel.js');
	client.setTopicManaged(CRDT_TOPIC_PREFIX + 'doc');
	const connection = client.connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 40 });
	/** @type {Map<number, PromiseWithResolvers<any>>} */
	const waiting = new Map();
	connection.events.subscribe((event) => {
		if (event?.topic === 'answer') waiting.get(event.data.id)?.resolve(event.data);
	});
	client.status.subscribe((status) => {
		if (status !== 'open') for (const { reject } of waiting.values()) reject(new Error('connection lost'));
	});
	let requests = 0;
	test.sent = [];
	test.channel = createCrdtChannel({
		reconcileIntervalMs: 0,
		transport: {
			sendUpdate(bytes) {
				test.sent.push(bytes);
				connection.send({ call: 'update', bytes });
			},
			sync(sv) {
				const reply = Promise.withResolvers();
				waiting.set(++requests, reply);
				connection.send({ call: 'sync', id: requests, sv });
				return reply.promise;
			}
		}
	});
	cleanups.push(() => { test.channel.destroy(); connection.close(); });
	const cards = test.channel.map('cards'), order = test.channel.array('order'), text = test.channel.text('text');
	Object.assign(test, { cards, order, text });
	test.mine = () => ({ cards: cards.toJSON(), order: order.toArray(), text: text.toString() });
	test.done = async (timeout = 4000) => {
		await vi.waitFor(() => {
			expect(test.channel.synced && !test.channel.degraded).toBe(true);
			expect(test.view).toEqual(test.mine());
		}, timeout);
	};
	return test;
}

/** A board edited at random. Its order names exactly the cards it has, and every card has a title. */
function editBoard({ channel, cards, order, text, mine }, steps, seed = 7) {
	const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
	const states = [];
	for (let i = 0; i < steps; i++) {
		const at = random(order.length + 1), id = order.at(at);
		if (id === undefined || random(3) === 0) channel.transact(() => { cards.set('c' + i, { title: 'card ' + i, note: 'n'.repeat(random(200)) }); order.insert(at, 'c' + i); });
		else switch (random(4)) {
			case 0: channel.transact(() => { cards.delete(id); order.delete(at); }); break;
			case 1: channel.transact(() => { order.delete(at); order.insert(random(order.length + 1), id); }); break;
			case 2: text.insert(random(text.length + 1), 'typed ' + i); break;
			default: cards.set(id, { title: 'changed ' + i, note: 'm'.repeat(random(300)) });
		}
		states.push(JSON.stringify(mine()));
	}
	return states;
}

(hasUWS ? describe : describe.skip)('an upload that is too large for one update', () => {
	it('goes up in parts that each leave the document as the user had it', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4096 } });
		const states = editBoard(test, 600);
		await test.done();
		expect(test.refused).toEqual([]);
		expect(test.updates.length).toBeGreaterThan(10);
		expect(Math.max(...test.updates)).toBeLessThanOrEqual(4096);
		// Each part must leave its own complete state, in edit order.
		expect(test.states).toHaveLength(test.updates.length);
		expect(test.states.at(-1)).toBe(states.at(-1));
		const found = test.states.map((state) => states.indexOf(state));
		expect(found).not.toContain(-1);
		expect(found).toEqual([...found].sort((a, b) => a - b));
	}, 15_000);

	it('has one part on the way at a time, and edits made meanwhile go along in order', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4096 } });
		for (let i = 0; i < 40; i++) test.text.insert(test.text.length, String(i % 10).repeat(1000));
		let typed = 0;
		test.onSync = () => { if (typed < 5) test.text.insert(test.text.length, ' more ' + typed++); };
		await test.done();
		expect(typed).toBe(5);
		expect(test.refused).toEqual([]);
		expect(test.arrived.length).toBeGreaterThan(15);
		expect(test.arrived.map((entry) => entry === 'sync')).toEqual(test.arrived.map((_, i) => i % 2 === 0));
		test.states.reduce((before, state) => {
			expect(JSON.parse(state).text.startsWith(JSON.parse(before).text)).toBe(true);
			return state;
		});
		// Then every edit goes up by itself again.
		const { length } = test.arrived;
		test.text.insert(0, 'a');
		test.text.insert(0, 'b');
		await test.done();
		expect(test.arrived.slice(length).every((entry) => entry < 100)).toBe(true);
		expect(test.arrived).toHaveLength(length + 2);
	});

	it('stays one update while the server takes it, and without a limit', async () => {
		for (const limits of [{ maxUpdateBytes: 20_000 }, {}]) {
			const test = await open({ limits });
			for (let i = 0; i < 10; i++) test.text.insert(test.text.length, String(i).repeat(1000));
			await test.done();
			expect(test.arrived).toEqual(['sync', expect.any(Number)]);
		}
	});

	it('is cut inside a long text and a long row of values, never inside a character', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000 } });
		await test.done();
		const paste = 'a' + '\u{1f600}'.repeat(5000) + '\u{e4}\u{20ac}'.repeat(2000);
		test.text.insert(0, paste);
		expect(test.channel.synced).toBe(true);
		expect(test.channel.degraded).toBe(true);
		test.order.push(...Array.from({ length: 3000 }, (_, i) => 'value ' + i));
		test.text.insert(3, 'later');
		await test.done();
		expect(test.refused).toEqual([]);
		expect(Math.max(...test.updates)).toBeLessThanOrEqual(4000);
		expect(test.view.text).toBe('a\u{1f600}later' + paste.slice(3));
		for (const state of test.states) expect(state).not.toContain('\ufffd');
	});

	it('is cut between the values of one large transaction', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000 } });
		test.channel.transact(() => { for (let i = 0; i < 500; i++) test.cards.set('c' + i, { title: 'card ' + i }); });
		await test.done();
		expect(test.refused).toEqual([]);
		expect(Object.keys(test.view.cards)).toHaveLength(500);
	});

	it('hands a value that cannot be cut to the transport, after all edits before it', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000 } });
		for (let i = 0; i < 20; i++) test.cards.set('c' + i, 'n'.repeat(1000));
		test.cards.set('large', 'x'.repeat(5000));
		await vi.waitFor(() => expect(test.refused).toEqual(['UPDATE_TOO_LARGE']), 4000);
		expect(Object.keys(test.view.cards)).toHaveLength(20);
		expect(test.sent.at(-1).length).toBeLessThan(5100);
	});

	it('leaves out all of a transaction in which one value cannot be cut', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000 } });
		test.cards.set('first', {});
		test.channel.transact(() => {
			for (let i = 0; i < 10; i++) { test.order.push('c' + i); test.cards.set('c' + i, 'n'.repeat(i === 9 ? 5000 : 1000)); }
		});
		await vi.waitFor(() => expect(test.refused).toEqual(['UPDATE_TOO_LARGE']), 4000);
		expect(test.view).toEqual({ cards: { first: {} }, order: [], text: '' });
	});

	it('leaves out an edit that the document has no room for, and keeps those before it', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000, maxDocumentBytes: 30_000 } });
		for (let i = 0; i < 10; i++) test.cards.set('c' + i, 'n'.repeat(1000));
		test.text.insert(0, 'x'.repeat(25_000));
		await vi.waitFor(() => expect(test.refused).toEqual(['UPDATE_TOO_LARGE']), 4000);
		expect(Object.keys(test.view.cards)).toHaveLength(10);
		expect(test.view.text).toBe('');
	});

	it('goes on when the connection breaks between two parts', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4096 } });
		const states = editBoard(test, 400);
		let updates = 0;
		test.take = () => {
			// The first time after a part arrived, the second time before.
			if (++updates === 3 || updates === 6) test.drop();
			return updates !== 6;
		};
		await test.done();
		expect(test.refused).toEqual([]);
		expect(updates).toBeGreaterThan(8);
		expect(test.states.map((state) => states.indexOf(state))).not.toContain(-1);
	});

	it('sends the rest at once when the channel closes', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4096 } });
		await test.done();
		for (let i = 0; i < 10; i++) test.cards.set('c' + i, 'n'.repeat(1000));
		test.text.insert(0, 'x'.repeat(10_000));
		test.text.insert(0, 'last ');
		const mine = test.mine();
		test.onSync = () => { if (test.updates.length === 12) test.channel.destroy(); };
		await vi.waitFor(() => expect(test.view).toEqual(mine), 4000);
		expect(test.refused).toEqual([]);
		// The first ten went up by themselves. No sync is between the last parts.
		expect(test.arrived.filter((entry) => entry === 'sync').length).toBeLessThan(5);
	});

	it('asks again after a second when the server did not take a part', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4096 } });
		const states = editBoard(test, 200);
		const times = [];
		test.take = () => times.push(performance.now()) !== 2;
		await test.done();
		expect(times[1] - times[0]).toBeLessThan(500);
		expect(times[2] - times[1]).toBeGreaterThan(900);
		expect(test.refused).toEqual([]);
		expect(test.arrived.slice(0, 7)).toEqual(['sync', expect.any(Number), 'sync', expect.any(Number), 'sync', 'sync', expect.any(Number)]);
		expect(test.states.map((state) => states.indexOf(state))).not.toContain(-1);
	});

	it('waits longer each time for a part that the server never takes, but not after a reconnect', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4096 } });
		const times = [], states = [];
		test.take = () => { times.push(performance.now()); return false; };
		for (let i = 0; i < 10; i++) test.text.insert(0, 'x'.repeat(1000));
		test.channel.onState(({ synced, degraded }) => states.push(synced && !degraded));
		await vi.waitFor(() => expect(times).toHaveLength(3), 6000);
		expect(times[1] - times[0]).toBeLessThan(1700);
		expect(times[2] - times[1]).toBeGreaterThan(1900);
		const dropped = performance.now();
		test.drop();
		await vi.waitFor(() => expect(times).toHaveLength(5), 6000);
		expect(times[3] - dropped).toBeLessThan(900);
		expect(times[4] - times[3]).toBeLessThan(1700);
		// The page can tell all the while.
		expect(states).not.toContain(true);
		test.take = () => true;
		await test.done(8000);
	}, 20_000);

	it('keeps what one large transaction replaces until the new content is there', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000 } });
		const old = 'old '.repeat(500);
		test.channel.transact(() => { test.text.insert(0, old); for (let i = 0; i < 100; i++) test.cards.set('c' + i, i); });
		await test.done();
		test.states.length = 0;
		test.channel.transact(() => {
			test.text.delete(0, old.length);
			test.text.insert(0, 'new '.repeat(2000));
			for (let i = 0; i < 100; i++) test.cards.set('c' + i, 'n'.repeat(50));
		});
		await test.done();
		expect(test.refused).toEqual([]);
		const states = test.states.map((state) => JSON.parse(state));
		expect(states.length).toBeGreaterThan(3);
		for (const { cards } of states) expect(Object.keys(cards)).toHaveLength(100);
		// Others see both texts until the last part.
		for (const { text } of states.slice(0, -1)) expect(text).toContain(old);
		expect(states.slice(0, -1).some(({ text }) => text.includes('new '))).toBe(true);
		expect(states.at(-1).text).toBe('new '.repeat(2000));
	});

	it.each([
		['takes a paste that fits below the bytes left to other instances', 29_700, []],
		['sends no part of one that would end in them', 29_930, ['UPDATE_TOO_LARGE']]
	])('%s', async (_name, length, refused) => {
		const test = await open({ limits: { maxUpdateBytes: 4000, maxDocumentBytes: 30_000 } });
		test.channel.transact(() => test.text.insert(0, 'p'.repeat(length)));
		if (refused.length > 0) await vi.waitFor(() => expect(test.refused).toEqual(refused), 4000);
		else await test.done();
		expect(test.refused).toEqual(refused);
		expect(test.view.text).toHaveLength(refused.length > 0 ? 0 : length);
	});

	it('leaves out a transaction when old and new content do not fit beside each other', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000, maxDocumentBytes: 30_000 } });
		for (let i = 0; i < 6; i++) test.text.insert(0, 'o'.repeat(3000));
		await test.done();
		test.channel.transact(() => { test.text.delete(0, 18_000); test.text.insert(0, 'n'.repeat(18_000)); });
		await vi.waitFor(() => expect(test.refused).toEqual(['UPDATE_TOO_LARGE']), 4000);
		expect(test.view.text).toBe('o'.repeat(18_000));
	});

	it.each([
		['a Japanese text', ({ text }) => text.insert(0, '\u65e5'.repeat(6000)), ({ text }) => { text.delete(0, 6000); text.insert(0, '\u672c'.repeat(6000)); }],
		['a list', ({ order }) => order.insert(0, ...Array(18).fill('o'.repeat(1000))), ({ order }) => { order.delete(0, 18); order.insert(0, ...Array(18).fill('n'.repeat(1000))); }],
		['a nested text', ({ cards }) => cards.set('page', new Y.Text('\u65e5'.repeat(6000))), ({ cards, text }) => { cards.delete('page'); text.insert(0, 'n'.repeat(18_000)); }]
	])('counts the bytes of what a transaction replaces: %s', async (_name, fill, replace) => {
		const test = await open({ limits: { maxUpdateBytes: 4000, maxDocumentBytes: 30_000 } });
		fill(test);
		await test.done();
		const old = JSON.stringify(test.view);
		test.channel.transact(() => replace(test));
		await vi.waitFor(() => expect(test.refused).toEqual(['UPDATE_TOO_LARGE']), 4000);
		expect(JSON.stringify(test.view)).toBe(old);
	});

	it.each([
		['replaces the new text', ({ text }) => text.insert(0, 'n'.repeat(14_000)), ({ text }) => { text.delete(0, 14_000); text.insert(0, 'z'.repeat(6000)); }],
		['deletes the new text', ({ text }) => text.insert(0, 'n'.repeat(14_000)), ({ text }) => text.delete(0, 14_000)],
		['replaces the new value of a key', ({ cards }) => cards.set('page', new Y.Text('n'.repeat(14_000))), ({ cards }) => cards.set('page', 1)]
	])('counts what the document held in between when a later edit %s', async (_name, first, second) => {
		const test = await open({ limits: { maxUpdateBytes: 4000, maxDocumentBytes: 30_000 } });
		for (let i = 0; i < 6; i++) test.text.insert(0, 'o'.repeat(3000));
		await test.done();
		// The first edit does not fit beside the 18,000 characters it deletes,
		// although the document is small again after the second. The third does
		// not fit beside them either.
		await test.offline(() => {
			test.channel.transact(() => { test.text.delete(0, 18_000); first(test); });
			test.channel.transact(() => second(test));
			test.channel.transact(() => test.order.insert(0, ...Array(12).fill('e'.repeat(1000))));
		});
		await vi.waitFor(() => expect(test.refused.length).toBeGreaterThan(0), 4000);
		expect(test.refused).toEqual(['UPDATE_TOO_LARGE']);
		expect(test.view).toEqual({ cards: {}, order: [], text: 'o'.repeat(18_000) });
	});

	it('replaces a text of short pieces, and one after the other, when there is room', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000, maxDocumentBytes: 30_000 } });
		for (let i = 0; i < 200; i++) test.text.insert(0, 'o'.repeat(60));
		await test.done();
		for (const value of 'ab') test.channel.transact(() => { test.text.delete(0, test.text.length); test.text.insert(0, value.repeat(12_000)); });
		await test.done();
		expect(test.refused).toEqual([]);
	});

	it('leaves the deletes out that the server has', async () => {
		const old = new Y.Doc();
		old.getText('text').insert(0, 'ab'.repeat(3000));
		old.transact(() => { for (let i = 3000; i > 0; i--) old.getText('text').delete(i * 2 - 1, 1); });
		const test = await open({ limits: { maxUpdateBytes: 4096 }, stored: Y.encodeStateAsUpdate(old) });
		await test.done();
		await test.offline(() => {
			test.text.insert(0, 'offline');
			test.text.delete(100, 1);
		});
		await test.done();
		expect(test.refused).toEqual([]);
		expect(test.updates).toHaveLength(1);
		expect(test.updates[0]).toBeLessThan(100);
	});

	it('gives a document back to a server that has lost it', async () => {
		const old = new Y.Doc();
		for (let i = 0; i < 300; i++) {
			// Three writers, each beside what the others wrote.
			old.clientID = 1 + i % 3;
			old.getText('text').insert(i * 7 % (old.getText('text').length + 1), 'words of writer ' + i % 3 + ' ');
			old.getMap('cards').set('c' + i % 40, { title: 'x'.repeat(i) });
			if (i % 5 === 0) old.getText('text').delete(i, 3);
		}
		const test = await open({ limits: { maxUpdateBytes: 4096 }, stored: Y.encodeStateAsUpdate(old) });
		await test.done();
		await test.restart();
		await test.offline(() => test.text.insert(0, 'offline'));
		await test.done();
		expect(test.refused).toEqual([]);
		expect(Math.max(...test.updates)).toBeLessThanOrEqual(4096);
		expect(test.view.text.startsWith('offline')).toBe(true);
	});

	/** An editor whose first edit gets lost: the updates of what he types, each at the end of the text. */
	function typist(...typed) {
		const doc = new Y.Doc(), updates = [];
		doc.on('update', (update) => updates.push(update));
		for (const words of typed) doc.getText('text').insert(doc.getText('text').length, words);
		return updates;
	}

	it.each([['before the upload', 0], ['between two parts', 3]])('goes on when an edit waits for one that got lost %s', async (_name, at) => {
		const [lost, ...rest] = typist('[lost ', 'and ', 'found]');
		const test = await open({ limits: { maxUpdateBytes: 4096 }, waits: true });
		let syncs = 0;
		const arrive = () => { for (const update of rest) test.authority.admitUpdate('doc', update); };
		test.onSync = () => { if (syncs++ === at) arrive(); };
		for (let i = 0; i < 20; i++) test.cards.set('c' + i, String(i % 10).repeat(1500));
		await vi.waitFor(() => expect(test.view.cards).toEqual(test.cards.toJSON()), 4000);
		await vi.waitFor(() => expect(test.channel.synced && !test.channel.degraded).toBe(true));
		expect(test.refused).toEqual([]);
		// None of the parts went up twice, and typing goes on.
		expect(new Set(test.sent.map(String)).size).toBe(test.sent.length);
		test.text.insert(0, 'typed later');
		await vi.waitFor(() => expect(test.view.text).toBe('typed later'));
		test.authority.admitUpdate('doc', lost);
		// Nothing waits any more.
		expect(read(test.authority.diff('doc')).text).toContain('[lost and found]');
	});

	it('gives a server that has lost it also what waits here for an edit', async () => {
		const [lost, ...rest] = typist('[', ...'abc'.split('').map((letter) => letter.repeat(3000)), ']');
		const test = await open({ limits: { maxUpdateBytes: 4096 }, waits: true });
		for (const update of rest) test.authority.admitUpdate('doc', update);
		await vi.waitFor(() => expect(test.channel.synced).toBe(true));
		await test.restart();
		await test.offline(() => { for (let i = 0; i < 10; i++) test.cards.set('c' + i, String(i).repeat(1500)); });
		await vi.waitFor(() => expect(test.channel.synced).toBe(true), 4000);
		expect(test.refused).toEqual([]);
		expect(Math.max(...test.updates)).toBeLessThanOrEqual(4096);
		test.authority.admitUpdate('doc', lost);
		await vi.waitFor(() => expect(test.view.text).toBe('[' + 'a'.repeat(3000) + 'b'.repeat(3000) + 'c'.repeat(3000) + ']'));
		expect(read(test.authority.diff('doc')).cards).toEqual(test.cards.toJSON());
	});

	it('gives a value back that is larger than a part, when one frame can carry it', async () => {
		// A frame has room for 5,000 of these bytes, but a part may hold bytes that take four characters.
		const test = await open({ limits: { maxUpdateBytes: 8000, maxFrameBytes: 16_384 }, maxPayloadLength: 16_384 });
		const fill = () => {
			for (let i = 0; i < 6; i++) test.text.insert(test.text.length, String(i).repeat(3000));
			test.order.push(1, '2'.repeat(4900), '3'.repeat(4900), 4);
			test.cards.set('picture', '2'.repeat(5000));
			for (let i = 0; i < 6; i++) test.text.insert(test.text.length, String(i).repeat(3000));
		};
		fill();
		await test.done();
		await test.restart();
		await test.offline(() => test.text.insert(0, 'offline'));
		await test.done(8000);
		expect(test.refused).toEqual([]);
	}, 15_000);

	it('keeps back only what needs a value that no update can carry, and says so until it is gone', async () => {
		const old = new Y.Doc();
		old.clientID = 1;
		old.getText('text').insert(0, 'first '.repeat(1000));
		old.clientID = 2;
		old.getMap('cards').set('before', 1);
		old.getMap('cards').set('picture', 'p'.repeat(5000));
		old.getMap('cards').set('after', 1);
		old.clientID = 3;
		old.getArray('order').push(Array.from({ length: 1000 }, (_, i) => 'value ' + i));
		const test = await open({ limits: { maxUpdateBytes: 4000 }, stored: Y.encodeStateAsUpdate(old) });
		await vi.waitFor(() => expect(test.channel.synced).toBe(true), 4000);
		await test.restart();
		await test.offline(() => test.text.insert(0, 'offline '));
		await vi.waitFor(() => expect(test.refused).toEqual(['UPDATE_TOO_LARGE']), 4000);
		expect(test.view).toEqual({ ...test.mine(), cards: { before: 1 } });
		expect(test.channel).toMatchObject({ synced: false, degraded: true });
		test.text.insert(0, 'typed later ');
		test.cards.delete('picture');
		await test.done(8000);
		expect(test.refused).toEqual(['UPDATE_TOO_LARGE']);
	}, 15_000);

	it('goes on when what could not go up is taken back', async () => {
		const test = await open({ limits: { maxUpdateBytes: 4000, maxDocumentBytes: 30_000 } });
		test.text.insert(0, 'x'.repeat(10_000));
		test.text.insert(0, 'p'.repeat(25_000));
		await vi.waitFor(() => expect(test.refused).toEqual(['UPDATE_TOO_LARGE']), 4000);
		expect(test.channel).toMatchObject({ synced: false, degraded: true });
		expect(test.view.text).toBe('x'.repeat(10_000));
		test.text.delete(0, 24_000);
		await test.done(8000);
		expect(test.refused).toEqual(['UPDATE_TOO_LARGE']);
	}, 15_000);

	it('brings back a delete and an edit of somebody else that the server has lost', async () => {
		const test = await open({ limits: { maxUpdateBytes: 1000 } });
		test.text.insert(0, 'secret '.repeat(20));
		await test.done();
		const save = test.authority.diff('doc');
		test.text.delete(0, 140);
		await test.done();
		test.channel.resync();
		await vi.waitFor(() => expect(test.arrived.at(-1)).toBe('sync'));
		await test.restart(save);
		// The last part has no room for the delete.
		await test.offline(() => { for (let i = 0; i < 6; i++) test.text.insert(test.text.length, String(i).repeat(975)); });
		await vi.waitFor(() => expect(test.channel.synced && !test.channel.degraded).toBe(true), 4000);
		expect(test.view).toEqual(test.mine());

		// While the page gives a lost document back, somebody goes on in it, and it gets lost once more.
		const other = new Y.Doc();
		Y.applyUpdate(other, test.authority.diff('doc'));
		await test.restart();
		let syncs = 0;
		test.onSync = () => {
			if (++syncs !== 3) return;
			other.getText('text').insert(other.getText('text').length, '[theirs]');
			test.authority.admitUpdate('doc', Y.encodeStateAsUpdate(other), { source: 'cluster' });
		};
		await test.offline(() => {});
		await vi.waitFor(() => expect(test.text.toString()).toContain('[theirs]'), 4000);
		await test.restart();
		test.drop();
		await test.done(8000);
		expect(test.view.text).toContain('[theirs]');
	}, 20_000);

	it.each([
		['', false],
		[', also with a transport that leaves out an empty diff', true]
	])('says that it is not in sync when the server never takes the last update%s', async (_name, omits) => {
		const test = await open({ limits: { maxUpdateBytes: 4096 }, omits });
		await test.done();
		test.take = () => false;
		test.text.insert(0, 'typed');
		await vi.waitFor(() => expect(test.updates).toHaveLength(1));
		// It was sent before this question, so the answer shows that it is missing.
		test.channel.resync();
		await vi.waitFor(() => expect(test.channel.degraded).toBe(true));
		await vi.waitFor(() => expect(test.updates.length).toBeGreaterThan(2), 4000);
		expect(test.channel.degraded).toBe(true);
		test.take = () => true;
		await test.done(8000);
	}, 15_000);

	it.each([
		['deletes', 0],
		['deletes with a text after them', 2000]
	])('goes up over a transport that leaves out an empty diff: %s', async (_name, typed) => {
		const test = await open({ limits: { maxUpdateBytes: 500 }, omits: true });
		test.text.insert(0, 'ab'.repeat(400));
		await test.done();
		await test.offline(() => {
			for (let i = 400; i > 0; i--) test.text.delete(i * 2 - 1, 1);
			if (typed > 0) test.text.insert(test.text.length, 'c'.repeat(typed));
		});
		await test.done();
		expect(test.view.text).toBe('a'.repeat(400) + 'c'.repeat(typed));
		expect(test.refused).toEqual([]);
		// The next exchange is no reason for doubt either.
		const states = [], { length } = test.arrived;
		test.channel.onState(({ synced, degraded }) => states.push(synced && !degraded));
		test.channel.resync();
		await vi.waitFor(() => expect(test.arrived.length).toBeGreaterThan(length + 1));
		await test.done();
		expect(states).not.toContain(false);
		expect(test.arrived.slice(length).filter((entry) => entry === 'sync')).toHaveLength(1);
	});

	it('arrives when it is more than the channel keeps of its edits', async () => {
		const test = await open({ limits: { maxUpdateBytes: 2 ** 20, maxDocumentBytes: 2 ** 24 }, maxPayloadLength: 2 ** 23 });
		for (let i = 0; i < 100; i++) test.text.insert(test.text.length, String(i % 10).repeat(100_000));
		test.cards.set('last', {});
		await test.done(15_000);
		expect(test.refused).toEqual([]);
		expect(Math.max(...test.updates)).toBeLessThanOrEqual(2 ** 20);
	}, 20_000);

	it('fits into the frames of the server as JSON', async () => {
		// The server closes the connection for a larger frame.
		const test = await open({ limits: { maxFrameBytes: 16_384 }, maxPayloadLength: 16_384 });
		test.text.insert(0, 'z'.repeat(20_000));
		for (let i = 0; i < 30; i++) test.text.insert(0, 'y'.repeat(3000));
		await test.done();
		expect(test.refused).toEqual([]);
		expect(test.updates.length).toBeGreaterThan(20);
		// It uses the room there is: four characters for each of these bytes.
		expect(Math.max(...test.updates)).toBeGreaterThan(3500);
	});
});

describe('cutting an update', () => {
	/** A document of random edits by several clients. */
	function randomDocument(seed, steps) {
		const random = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
		const doc = new Y.Doc(), text = doc.getText('text'), map = doc.getMap('cards'), list = doc.getArray('order'), page = doc.getXmlFragment('page');
		for (let i = 0; i < steps; i++) {
			doc.clientID = 1 + random(4) * 1_000_000_007;
			// Yjs replaces a character that an edit cuts in the middle, and only where the edit is made.
			const whole = (n) => (/[\ud800-\udbff]$/.test(text.toString().slice(0, n)) ? n + 1 : n);
			const at = whole(random(text.length + 1)), span = whole(Math.min(at + 1 + random(9), text.length)) - at;
			switch (random(9)) {
				case 0: case 1: text.insert(at, ['x', '\u{1f600}', 'word '.repeat(random(40))][random(3)] || 'y'); break;
				case 2: if (span > 0) text.delete(at, span); break;
				case 3: if (span > 0) text.format(at, span, { b: random(2) ? true : null }); break;
				case 4: map.set('k' + random(5), random(2) ? new Y.Map([['n', 'n'.repeat(random(30))]]) : 'v'.repeat(random(60))); break;
				case 5: map.set('d' + random(5), new Y.Doc({ guid: 'sub' + i })); break;
				case 6: list.insert(random(list.length + 1), Array.from({ length: 1 + random(30) }, () => random(1000))); break;
				case 7: if (list.length) list.delete(random(list.length), 1); break;
				default: { const node = new Y.XmlElement('p'); node.insert(0, [new Y.XmlText('text')]); page.insert(random(page.length + 1), [node]); }
			}
		}
		return doc;
	}

	it('gives any document in parts that fit, wait for nothing and add up to it', () => {
		let count = 0, whole = 0;
		for (let seed = 1; seed <= 300; seed++) {
			const source = randomDocument(seed, 80), copy = new Y.Doc();
			// Half of the copies hold the beginning of the document already.
			if (seed % 2) Y.applyUpdate(copy, Y.encodeStateAsUpdate(randomDocument(seed, 30)));
			const limit = 60 + seed * 3;
			const missing = Y.encodeStateAsUpdate(source, Y.encodeStateVector(copy));
			const { parts, left } = cut(missing, limit, Y.createDeleteSetFromStructStore(copy.store).clients);
			for (const part of parts) {
				expect(part.length).toBeLessThanOrEqual(limit);
				Y.applyUpdate(copy, part);
				expect(copy.store.pendingStructs ?? copy.store.pendingDs).toBeNull();
			}
			count += parts.length;
			if (left !== null) {
				// A struct that is not a text or a row of values stays whole. The others went.
				expect(limit).toBeLessThan(200);
				whole++;
				continue;
			}
			// Which neighbours Yjs has merged into one item is the only difference.
			const [mine, theirs] = [copy, source].map((doc) => {
				const fresh = new Y.Doc();
				Y.applyUpdate(fresh, Y.encodeStateAsUpdate(doc));
				return Buffer.from(Y.encodeStateAsUpdate(fresh)).toString('hex');
			});
			expect(mine, 'seed ' + seed).toBe(theirs);
		}
		expect(count).toBeGreaterThan(1000);
		expect(whole).toBeGreaterThan(0);
	});

	it('merges neighbours up to a size and keeps their order', () => {
		const doc = new Y.Doc(), updates = [];
		doc.on('update', (update) => updates.push(update));
		for (let i = 0; i < 1000; i++) doc.getText('text').insert(doc.getText('text').length, String(i % 10).repeat(1 + i % 90));
		const packed = pack(updates, 2000);
		expect(packed.length).toBeLessThan(60);
		expect(Math.max(...packed.map(({ length }) => length))).toBeLessThanOrEqual(2000);
		const copy = new Y.Doc();
		for (const update of packed) {
			Y.applyUpdate(copy, update);
			expect(doc.getText('text').toString().startsWith(copy.getText('text').toString())).toBe(true);
		}
		expect(copy.getText('text').toString()).toBe(doc.getText('text').toString());
	});
});
