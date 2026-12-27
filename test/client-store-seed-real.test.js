// The accumulating stores against a real server, where the client already
// holds the topic's last event because something else on the page reads it:
// starting data wins over that event, and no event is applied twice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';

describe.runIf(hasUWS)('stores that start while the topic is already read', () => {
	let client, server, connection, subscribeHook, stops;

	beforeEach(async () => {
		vi.resetModules();
		stops = []; subscribeHook = null;
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ handler: { subscribe: (ws, topic, context) => subscribeHook?.(ws, topic, context) } });
		client = await import('../src/client.js');
		connection = client.connect({ url: server.wsUrl, reconnectInterval: 20 });
		await client.ready();
	});
	afterEach(async () => {
		for (const stop of stops) stop();
		connection.close();
		await server.close();
	});

	function read(store) {
		const reader = { value: undefined, stop: () => {} };
		reader.stop = store.subscribe(value => { reader.value = value; });
		stops.push(() => reader.stop());
		return reader;
	}
	/** Something else on the page that reads the topic. */
	async function hold(topic) {
		const held = read(client.on(topic));
		await expect.poll(() => server.platform.subscribers(topic)).toBe(1);
		return async (event, data) => {
			server.platform.publish(topic, event, data);
			await expect.poll(() => [held.value?.event, held.value?.data]).toEqual([event, data]);
		};
	}
	const row = (id, text = 'row ' + id) => ({ id, text });

	it.each([[{}], [{ prepend: true }], [{ maxAge: 60000 }]])('crud() lists each row once with options %j', async options => {
		const publish = await hold('todos');
		const list = read(client.crud('todos', [row(1), row(2)], options));
		await publish('created', row(7));
		expect(list.value.map(item => item.id)).toEqual(options.prepend ? [7, 1, 2] : [1, 2, 7]);

		// The page data now holds the created row; two lists are built from it.
		const next = [row(1), row(7), row(2)];
		const lists = [0, 1].map(() => read(client.crud('todos', next, options)));
		for (const { value } of lists) expect(value).toEqual(next);
		await publish('created', row(7, 'again'));
		for (const { value } of lists) expect(value).toEqual([row(1), row(7, 'again'), row(2)]);
	});

	it.each([[{}], [{ prepend: true }], [{ maxAge: 60000 }]])('crud() keeps going behind an empty slot in its starting data with options %j', async options => {
		const publish = await hold('todos');
		const slots = new Array(3);
		slots[1] = row(1);
		const lists = [slots, [null, row(1), undefined]].map(start => read(client.crud('todos', start, options)));
		const rows = () => lists.map(({ value }) => value.filter(item => item != null));
		const ordered = (...items) => Array(2).fill(options.prepend ? items.reverse() : items);

		const before = lists.map(({ value }) => value.slice());
		await publish('updated', { text: 'no id' });
		expect(lists.map(({ value }) => value)).toStrictEqual(before);

		await publish('created', row(2));
		await publish('created', row(3));
		await publish('updated', { text: 'still no id' });
		expect(rows()).toEqual(options.prepend ? Array(2).fill([row(3), row(2), row(1)]) : Array(2).fill([row(1), row(2), row(3)]));
		await publish('updated', row(2, 'new'));
		await publish('created', row(1, 'again'));
		await publish('deleted', row(3));
		expect(rows()).toEqual(ordered(row(1, 'again'), row(2, 'new')));
	});

	it('crud() still appends rows without the key field', async () => {
		const publish = await hold('todos');
		const list = read(client.crud('todos', [{ text: 'a' }]));
		await publish('created', { text: 'b' });
		await publish('created', { id: null, text: 'c' });
		await publish('created', { id: null, text: 'd' });
		expect(list.value.map(item => item.text)).toEqual(['a', 'b', 'c', 'd']);
	});

	it.each([[{}], [{ maxAge: 60000 }]])('fresh page data wins over an older event in crud() and lookup() with options %j', async options => {
		const publish = await hold('todos');
		await publish('updated', row(1, 'older'));
		const list = read(client.crud('todos', [row(1, 'fresh')], options));
		const map = read(client.lookup('todos', [row(1, 'fresh')], options));
		expect(list.value).toEqual([row(1, 'fresh')]);
		expect(map.value).toEqual({ 1: row(1, 'fresh') });
		// Without starting data the event is all there is.
		expect(read(client.lookup('todos', [], options)).value).toEqual({ 1: row(1, 'older') });

		await publish('created', row(2));
		expect(list.value).toEqual([row(1, 'fresh'), row(2)]);
		expect(map.value).toEqual({ 1: row(1, 'fresh'), 2: row(2) });
		expect(read(client.crud('todos', [], options)).value).toEqual([row(2)]);
	});

	it('a list filled by the subscribe hook holds each row once after a reconnect', async () => {
		subscribeHook = (ws, topic, { platform }) => {
			for (const id of [1, 2, 3]) platform.send(ws, topic, 'created', row(id));
			platform.send(ws, topic, 'filled', null);
		};
		let fills = 0;
		const list = read(client.crud('todos'));
		stops.push(connection.events.subscribe(event => { if (event?.event === 'filled') fills++; }));
		await expect.poll(() => fills).toBe(1);
		for (const ws of server.wsConnections) ws.close();
		await expect.poll(() => fills).toBe(2);
		expect(list.value).toEqual([row(1), row(2), row(3)]);
	});

	it('count() takes a kept set and passes over a kept increment', async () => {
		const visit = await hold('visits');
		await visit('increment', 1);
		const visits = read(client.count('visits', 5));
		expect(visits.value).toBe(5);
		await visit('increment', 2);
		expect(visits.value).toBe(7);

		const online = await hold('online');
		await online('set', 12);
		expect(read(client.count('online')).value).toBe(12);
	});

	it('latest() starts from its initial events, or from the kept event without them', async () => {
		const publish = await hold('chat');
		await publish('said', 'one');
		const kept = read(client.on('chat')).value;
		const seeded = read(client.latest('chat', 50, [kept])), empty = read(client.latest('chat'));
		expect(seeded.value).toEqual([kept]);
		expect(empty.value).toEqual([kept]);
		await publish('said', 'two');
		for (const { value } of [seeded, empty]) expect(value.map(event => event.data)).toEqual(['one', 'two']);
	});

	it('a store that is released and read again does not apply the last event twice', async () => {
		const publish = await hold('chat');
		await publish('increment', 1);
		const stores = [
			client.count('chat'),
			client.latest('chat', 50, [{ data: 'initial' }]),
			client.on('chat').scan(0, (total, { data }) => total + data)
		];
		const show = () => stores.map(store => { const { value, stop } = read(store); stop(); return value; });
		const [count, latest, total] = show();
		expect([count, latest, total]).toEqual([0, [{ data: 'initial' }], 1]);
		expect(show()).toEqual([count, latest, total]);

		const live = stores.map(read);
		await publish('increment', 4);
		for (const reader of live) reader.stop();
		const [nextCount, nextLatest, nextTotal] = show();
		expect([nextCount, nextLatest.map(event => event.data), nextTotal]).toEqual([4, ['initial', 4], 5]);
	});

	it('crud() with maxAge shows the last event again after it starts over from its initial rows', async () => {
		const publish = await hold('todos');
		const list = client.crud('todos', [row(1)], { maxAge: 60000 });
		const first = read(list);
		await publish('created', row(2));
		first.stop();
		expect(read(list).value).toEqual([row(1), row(2)]);
	});
});
