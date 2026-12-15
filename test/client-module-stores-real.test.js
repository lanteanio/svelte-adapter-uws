import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { writable } from 'svelte/store';
import { parseBinaryFrame } from '../src/runtime/wire.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
	const deadline = Date.now() + 5000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('module store deadline');
		await pause(5);
	}
}

describe('module stores across explicit connection replacement', () => {
	let client, server, connection, peers, frames, stops, warnings;
	beforeEach(async () => {
		vi.resetModules();
		client = await import('../src/client.js');
		peers = []; frames = []; stops = [];
		warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise(resolve => server.once('listening', resolve));
		vi.stubGlobal('window', { location: { protocol: 'http:', host: '127.0.0.1:' + server.address().port } });
		server.on('connection', socket => {
			peers.push(socket);
			socket.on('message', (bytes, binary) => frames.push({ socket, binary, value: binary ? bytes : JSON.parse(bytes.toString()) }));
		});
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
		await client.ready();
	});
	afterEach(async () => {
		for (const stop of stops) stop();
		connection?.close(); client.connect().close();
		for (const peer of server.clients) peer.terminate();
		await new Promise(resolve => server.close(resolve));
		warnings.mockRestore(); vi.unstubAllGlobals();
	});
	function observe(store) {
		const values = [];
		stops.push(store.subscribe(value => values.push(value)));
		return values;
	}
	function send(frame) { peers.at(-1).send(JSON.stringify(frame)); }
	async function replace() {
		connection.close();
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
		await client.ready();
		await waitFor(() => peers.length === 2);
	}
	it('releases each subscription once, even after the store starts another listening cycle', async () => {
		const { presence } = await import('../src/plugins/presence/client.js');
		const { cursor } = await import('../src/plugins/cursor/store.js');
		const { group } = await import('../src/plugins/groups/client.js');
		const { onReplay } = await import('../src/plugins/replay/client.js');
		const stores = {
			topic: connection.on('whole'),
			event: connection._onEvent('specific', 'change'),
			scan: client.on('counts').scan(0, n => n + 1),
			items: client.crud('items', [], { maxAge: 60000 }),
			lookup: client.lookup('lookup', [], { maxAge: 60000 }),
			users: presence('lobby'),
			pointers: cursor('board'),
			messages: group('chat'),
			members: group('team').members,
			replay: onReplay('feed', { since: 0 })
		};
		const previous = [];
		for (const cycle of [1, 2]) {
			const seen = {};
			const current = [], drops = [];
			for (const [name, store] of Object.entries(stores)) {
				const drop = store.subscribe(() => {});
				const keep = store.subscribe(value => { seen[name] = value; });
				stops.push(drop, keep);
				current.push(keep);
				drops.push(drop);
			}
			await waitFor(() => frames.filter(entry => entry.value.type === 'replay').length === cycle);
			for (const drop of drops) { drop(); drop(); }
			for (const stop of previous) stop();
			const barrier = client.once('barrier', { timeout: 2000 });
			send({ topic: 'whole', event: 'change', data: cycle });
			send({ topic: 'specific', event: 'change', data: cycle });
			send({ topic: 'counts', event: 'count', data: cycle });
			for (const topic of ['items', 'lookup']) send({ topic, event: 'created', data: { id: cycle } });
			send({ topic: '__presence:lobby', event: 'state', data: { user: { id: cycle } } });
			send({ topic: '__cursor:board', event: 'join', data: { key: 'p', user: {} } });
			send({ topic: '__cursor:board', event: 'update', data: { key: 'p', data: { x: cycle } } });
			send({ topic: '__group:chat', event: 'message', data: cycle });
			send({ topic: '__group:team', event: 'members', data: [{ role: 'member' }] });
			send({ topic: '__replay:feed', event: 'end', data: null });
			send({ topic: 'feed', event: 'post', data: cycle });
			send({ topic: 'barrier', event: 'arrived', data: cycle });
			await barrier;
			expect(seen).toMatchObject({
				topic: { data: cycle }, event: { data: cycle }, scan: cycle,
				items: [{ id: cycle }], lookup: { [cycle]: { id: cycle } },
				users: [{ id: cycle }], messages: { data: cycle },
				members: [{ role: 'member' }], replay: { data: cycle }
			});
			expect(seen.pointers.get('p')?.data).toEqual({ x: cycle });
			for (const stop of current) stop();
			previous.push(...current);
		}
	});

	it('drops object keys and continues processing after an application reducer throws', async () => {
		const items = observe(client.crud('catalog', [], { maxAge: 10000 }));
		const lookup = observe(client.lookup('catalog'));
		const aged = observe(client.lookup('catalog', [], { maxAge: 10000 }));
		const statuses = observe(client.status);
		const independent = writable(0);
		const visits = observe(independent);
		const counts = observe(client.on('catalog').scan(0, (total, message) => {
			if (message.event === 'ignored') throw Error('subscriber fixture');
			return total + 1;
		}));
		send({ topic: 'catalog', event: 'created', data: { id: { category: 'book' } } });
		send({ topic: 'catalog', event: 'ignored', data: {} });
		send({ topic: 'catalog', event: 'created', data: { id: 8 } });
		await waitFor(() => counts.at(-1) === 2);
		expect(items.at(-1)).toEqual([{ id: 8 }]);
		expect(lookup.at(-1)).toEqual({ 8: { id: 8 } });
		expect(aged.at(-1)).toEqual(lookup.at(-1));
		expect(warnings.mock.calls.some(([line]) => String(line).includes('client.store.subscriber.failed'))).toBe(true);
		independent.set(1);
		expect(visits).toEqual([0, 1]);
		await replace();
		expect(statuses.at(-1)).toBe('open');
	});

	it('keeps derived subscribers and the source store live through callback failures', async () => {
		const topic = writable('first');
		const messages = client.onDerived(name => {
			if (name === 'pause') throw Error('topic selection fixture');
			return name;
		}, topic);
		const invalidations = [];
		stops.push(messages.subscribe(() => { throw Error('display fixture'); }, (...args) => {
			invalidations.push(args);
			throw Error('invalidate fixture');
		}));
		const values = observe(messages);
		send({ topic: 'first', event: 'update', data: 1 });
		await waitFor(() => values.at(-1)?.data === 1);
		topic.set('pause');
		expect(values.at(-1)).toBeNull();
		topic.set('next');
		send({ topic: 'next', event: 'update', data: 2 });
		await waitFor(() => values.at(-1)?.data === 2);
		expect(invalidations.length).toBeGreaterThan(0);
		expect(invalidations.every(args => args.length === 0)).toBe(true);
	});

	it('moves active global diagnostics, topic stores and accumulated helpers to the new socket', async () => {
		const statuses = observe(client.status), failures = observe(client.failure);
		const denials = observe(client.denials), overloads = observe(client.overloads);
		const events = observe(client.on('room')), payloads = observe(client.on('room', 'created'));
		const derived = observe(client.onDerived(value => value, writable('room')));
		const arrays = observe(client.crud('room')), agedArrays = observe(client.crud('room', [], { maxAge: 60000 }));
		const maps = observe(client.lookup('room')), agedMaps = observe(client.lookup('room', [], { maxAge: 60000 }));
		const latest = observe(client.latest('room')), counts = observe(client.count('counter'));
		const bound = observe(connection.on('room'));
		send({ topic: 'room', event: 'created', data: { id: 'first' } });
		await waitFor(() => arrays.at(-1).length === 1);
		await replace();
		send({ topic: 'room', event: 'created', data: { id: 'second' } });
		send({ topic: 'counter', event: 'increment', data: 3 });
		send({ type: 'subscribe-denied', topic: 'private', reason: 'FORBIDDEN', ref: 71 });
		send({ type: 'message-overloaded', reason: 'RATE_LIMITED', scope: 'connection' });
		await waitFor(() => events.some(event => event?.data?.id === 'second') && counts.at(-1) === 3 && overloads.at(-1)?.scope === 'connection');
		expect(statuses.slice(-3)).toEqual(['failed', 'connecting', 'open']);
		expect(payloads.at(-1)).toEqual({ data: { id: 'second' } });
		expect(derived.at(-1)?.data).toEqual({ id: 'second' });
		for (const values of [arrays, agedArrays]) expect(values.at(-1)).toEqual([{ id: 'first' }, { id: 'second' }]);
		for (const values of [maps, agedMaps]) expect(values.at(-1)).toEqual({ first: { id: 'first' }, second: { id: 'second' } });
		expect(latest.at(-1).map(event => event.data)).toEqual([{ id: 'first' }, { id: 'second' }]);
		expect(counts.at(-1)).toBe(3);
		expect(denials.at(-1)).toEqual({ topic: 'private', reason: 'FORBIDDEN', ref: 71 });
		expect(overloads.at(-1)).toEqual({ reason: 'RATE_LIMITED', scope: 'connection' });
		expect(bound.some(event => event?.data?.id === 'second')).toBe(false);
		peers.at(-1).close(4403, 'denied');
		await waitFor(() => failures.at(-1)?.class === 'TERMINAL');
	});
	it('keeps late accessors and plugin construction inert after close until an explicit connect', async () => {
		connection.close();
		const statuses = observe(client.status);
		observe(client.on('late')); observe(client.failure); observe(client.denials); observe(client.overloads);
		const binding = client.bindIngress('test:1', { topic: 'late' });
		stops.push(() => binding.dispose());
		const { createSmoothChannel } = await import('../src/plugins/smooth/client.js');
		const { createCrdtChannel } = await import('../src/plugins/crdt/channel.js');
		const smooth = createSmoothChannel({ apply: state => state, initial: { x: 0 }, transport: { ingress: { topic: 'late' }, sendCommand() {}, async sync() { return null; } } });
		const crdt = createCrdtChannel({ transport: { sendUpdate() {}, async sync() { return null; } }, reconcileIntervalMs: 0 });
		stops.push(() => smooth.destroy(), () => crdt.destroy());
		await pause(40);
		expect(peers).toHaveLength(1);
		expect(statuses).toEqual(['failed']);
		expect(binding.live()).toBe(false);
		await expect(client.ready()).rejects.toThrow();
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port });
		await client.ready();
		await waitFor(() => peers.length === 2);
		expect(statuses.at(-1)).toBe('open');
	});
	it('keeps presence and cursor sends and worker mounts offline until explicit replacement', async () => {
		const presence = await import('../src/plugins/presence/client.js');
		const cursors = await import('../src/plugins/cursor/client.js');
		let viewport = { x: 0, y: 0, w: 100, h: 100, zoom: 1 };
		stops.push(cursors.cursor('room', { viewport: () => viewport }).subscribe(() => {}));
		await waitFor(() => frames.some(entry => entry.value.type === 'cursor-viewport'));
		connection.close();
		viewport = { ...viewport, x: 1 };
		presence.presenceUpdate('room', { typing: true });
		cursors.move('room', { x: 4, y: 5 });
		cursors.reportViewport('room', viewport);
		const workerMessages = [];
		vi.stubGlobal('Worker', class {
			postMessage(message) { workerMessages.push(message); }
			terminate() {}
		});
		vi.stubGlobal('OffscreenCanvas', class {});
		const handle = cursors.cursor('worker-room', {
			canvas: { transferControlToOffscreen: () => ({}), getBoundingClientRect: () => ({ width: 100, height: 100 }) },
			rendering: 'worker'
		});
		stops.push(handle.mount(), () => handle.destroy());
		await pause(80);
		expect(peers).toHaveLength(1);
		expect(workerMessages).toEqual([]);
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port });
		await client.ready();
		presence.presenceUpdate('room', { typing: false });
		cursors.move('room', { x: 8, y: 9 });
		cursors.reportViewport('room', { ...viewport, x: 2 });
		await waitFor(() => frames.some(entry => entry.socket === peers.at(-1) && entry.value.type === 'cursor-viewport' && entry.value.rect.x === 2));
		expect(peers).toHaveLength(2);
		expect(frames.filter(entry => entry.socket === peers.at(-1)).map(entry => entry.value)).toEqual(expect.arrayContaining([
			{ type: 'presence-update', topic: 'room', fields: { typing: false } },
			{ type: 'cursor', topic: 'room', data: { x: 8, y: 9 } }
		]));
		expect(workerMessages.find(message => message.type === 'init')?.url).toBe('ws://127.0.0.1:' + server.address().port);
	});

	it('keeps delayed request results and errors off a replacement socket that reuses the same refs', async () => {
		const pending = [];
		stops.push(connection.onRequest((event, data) => {
			if (event === 'slow') return new Promise((resolve, reject) => pending.push({ resolve, reject }));
			if (event === 'reject') throw Error('current failure');
			return data;
		}));
		for (const ref of [1, 2]) send({ type: 'request', event: 'slow', ref });
		await waitFor(() => pending.length === 2);
		connection.simulateOffline();
		connection.resumeOnline();
		await client.ready();
		pending[0].resolve('stale');
		pending[1].reject(Error('stale'));
		send({ type: 'request', event: 'echo', ref: 1, data: 'current' });
		send({ type: 'request', event: 'reject', ref: 2 });
		const replies = () => frames.filter(entry => entry.value.type === 'reply').map(entry => entry.value);
		await waitFor(() => replies().some(reply => reply.error === 'current failure'));
		expect(replies()).toEqual([
			{ type: 'reply', ref: 1, data: 'current' },
			{ type: 'reply', ref: 2, error: 'current failure' }
		]);
	});

	it('follows module request handlers and pending once listeners across explicit replacement', async () => {
		const staleHandler = vi.fn();
		const stopStale = client.onRequest(staleHandler);
		const handler = vi.fn((event, data) => ({ event, data }));
		stops.push(client.onRequest(handler));
		stopStale();
		const pendingEvent = client.once('room', 'put', { timeout: 2000 });
		const pendingTopic = client.once('room', { timeout: 2000 });
		await replace();
		send({ type: 'request', ref: 12, event: 'query', data: 'value' });
		send({ topic: 'room', event: 'put', data: 'replacement' });
		await expect(Promise.all([pendingEvent, pendingTopic])).resolves.toEqual([
			{ data: 'replacement' }, { topic: 'room', event: 'put', data: 'replacement' }
		]);
		await waitFor(() => frames.some(entry => entry.value.type === 'reply' && entry.value.ref === 12));
		expect(staleHandler).not.toHaveBeenCalled();
		expect(handler).toHaveBeenCalledExactlyOnceWith('query', 'value');
		const stopCurrent = stops.pop(); stopCurrent();
		send({ type: 'request', ref: 13, event: 'ignored', data: null });
		send({ topic: 'barrier', event: 'arrived', data: true });
		await client.once('barrier', { timeout: 2000 });
		expect(handler).toHaveBeenCalledTimes(1);
	});
	it('does not reinstall a request handler disposed by an earlier connection follower', async () => {
		let stopHandler;
		stops.push(client.status.subscribe(value => {
			if (value === 'connecting') stopHandler?.();
		}));
		const handler = vi.fn();
		stopHandler = client.onRequest(handler);
		stops.push(stopHandler);
		await replace();
		const barrier = client.once('barrier', { timeout: 2000 });
		send({ type: 'request', ref: 31, event: 'ignored', data: null });
		send({ topic: 'barrier', event: 'arrived', data: true });
		await barrier;
		expect(handler).not.toHaveBeenCalled();
	});
	it('preserves replacement ownership when an old failed subscriber reconnects synchronously', async () => {
		const old = connection;
		let armed = false, replacement;
		stops.push(client.status.subscribe(value => {
			if (armed && value === 'failed' && !replacement) replacement = client.connect({ url: 'ws://127.0.0.1:' + server.address().port });
		}));
		const values = observe(client.on('room'));
		armed = true; old.close();
		connection = replacement;
		await client.ready();
		await waitFor(() => peers.length === 2);
		old.close();
		expect(client.connect()).toBe(replacement);
		send({ topic: 'room', event: 'created', data: { id: 'fresh' } });
		await waitFor(() => values.at(-1)?.data?.id === 'fresh');
		expect(peers).toHaveLength(2);
	});
	it('announces the first ingress binding after the socket has negotiated ingress', async () => {
		const barrier = client.once('barrier', { timeout: 2000 });
		send({ type: 'ingress-ok' });
		send({ topic: 'barrier', event: 'arrived', data: true });
		await barrier;
		expect(frames.some((frame) => frame.value.type === 'ingress-bind')).toBe(false);
		const binding = client.bindIngress('probe:1', { topic: 'late' });
		stops.push(() => binding.dispose());
		await waitFor(() => frames.some((frame) => frame.value.type === 'ingress-bind'));
		const announce = frames.find((frame) => frame.value.type === 'ingress-bind').value;
		expect(announce).toMatchObject({ kind: 'probe:1', target: { topic: 'late' } });
		send({ type: 'ingress-bound', id: announce.id });
		await waitFor(() => binding.live());
	});
	it('rebinds binary ingress, preserves reannounce and disposes the current handle', async () => {
		const binding = client.bindIngress('probe:1', { topic: 'room' });
		stops.push(() => binding.dispose());
		for (let round = 0; round < 2; round++) {
			if (round) await replace();
			const peer = peers.at(-1);
			send({ type: 'ingress-ok' });
			await waitFor(() => frames.some(value => value.socket === peer && value.value.type === 'ingress-bind'));
			const announce = frames.find(value => value.socket === peer && value.value.type === 'ingress-bind').value;
			expect(announce).toMatchObject({ kind: 'probe:1', target: { topic: 'room' } });
			binding.reannounce();
			await waitFor(() => frames.filter(value => value.socket === peer && value.value.type === 'ingress-bind').length === 2);
			send({ type: 'ingress-bound', id: announce.id });
			await waitFor(() => binding.live());
			expect(binding.send(1, new Uint8Array([4, 5, round]))).toBe(true);
			await waitFor(() => frames.some(value => value.socket === peer && value.binary));
			const parsed = parseBinaryFrame(frames.find(value => value.socket === peer && value.binary).value);
			expect(parsed.topicId).toBe(announce.id);
			expect(Array.from(parsed.payload)).toEqual([4, 5, round]);
		}
		binding.dispose();
		expect(binding.live()).toBe(false);
		expect(binding.send(1, new Uint8Array([1]))).toBe(false);
	});
	it('preserves managed-topic ownership and releases inactive followers before reconnect', async () => {
		client.setTopicManaged('managed');
		const managed = observe(client.on('managed'));
		const stopInactive = client.on('inactive').subscribe(() => {});
		stopInactive();
		const late = client.on('late');
		await replace();
		const lateValues = observe(late);
		send({ topic: 'managed', event: 'put', data: 'managed value' });
		send({ topic: 'late', event: 'put', data: 'late value' });
		await waitFor(() => managed.at(-1)?.data === 'managed value' && lateValues.at(-1)?.data === 'late value');
		await waitFor(() => frames.some(value => value.socket === peers.at(-1) && (value.value.topic === 'late' || value.value.topics?.includes('late'))));
		const subscriptions = frames.filter(value => value.socket === peers.at(-1) && ['subscribe', 'subscribe-batch'].includes(value.value.type));
		const topics = subscriptions.flatMap(value => value.value.topics ?? [value.value.topic]);
		expect(topics).not.toContain('managed');
		expect(topics).not.toContain('inactive');
		expect(topics).toContain('late');
	});

	it('ignores a replaced connection releasing a server-managed topic still followed globally', async () => {
		client.setTopicManaged('managed');
		const releaseOld = connection.on('managed').subscribe(() => {});
		let stopOld = () => { releaseOld(); stopOld = () => {}; };
		stops.push(() => stopOld());
		const values = observe(client.on('managed'));
		await replace();
		stopOld();
		connection.close();
		connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port });
		await client.ready();
		await waitFor(() => peers.length === 3);
		send({ topic: 'managed', event: 'put', data: 'third connection' });
		await waitFor(() => values.at(-1)?.data === 'third connection');
		const subscriptions = frames.filter(value => value.socket === peers.at(-1) && ['subscribe', 'subscribe-batch'].includes(value.value.type));
		expect(subscriptions.flatMap(value => value.value.topics ?? [value.value.topic])).not.toContain('managed');
	});

});
