// The bundled group() client against every server surface: it joins a group whose
// hook decides on the subscribe frame, and it leaves alone a group that server
// code joined.
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as handler from './fixture/src/hooks.ws.group-client.js';
import * as batchHandler from './fixture/src/hooks.ws.group-client-batch.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const own = globalThis.__groupClientFixture;
const surfaces = (variant, handler) => [
	...(hasUWS ? [
		['built production', async () => {
			const runtime = await startRealRuntime({ variant });
			return { wsUrl: runtime.wsUrl, state: globalThis.__groupClientFixture, stop: () => runtime.stop() };
		}],
		['createTestServer', async () => {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler });
			return { wsUrl: server.wsUrl, state: own, stop: () => server.close() };
		}]
	] : []),
	['Vite dev', async () => {
		const dev = await bootViteDev({ pluginOptions: { allowedOrigins: '*' }, handler: { ...handler } });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', state: own, stop: () => dev.close() };
	}]
];

let server, state, client, group, connection, denials, readers;
function serve(boot) {
	beforeAll(async () => { server = await boot(); state = server.state; }, 400000);
	afterAll(() => server?.stop());
	beforeEach(async () => {
		vi.resetModules();
		Object.assign(state, { admit: true, gate: null, waiting: 0, delegate: false, role: 'member', queue: null, left: 0, calls: [] });
		state.sockets.length = 0;
		client = await import('../src/client.js');
		({ group } = await import('../src/plugins/groups/client.js'));
		connection = client.connect({ url: server.wsUrl, reconnectInterval: 20 });
		readers = []; denials = [];
		client.denials.subscribe(denial => { if (denial) denials.push([denial.topic, denial.reason]); });
	});
	afterEach(async () => {
		for (const reader of readers) reader.stop();
		connection.close();
		await expect.poll(() => state.opened.count()).toBe(0);
	});
}
const read = store => {
	const reader = { value: undefined };
	reader.stop = store.subscribe(value => { reader.value = value; });
	readers.push(reader);
	return reader;
};
/** Mount one component that reads both stores of a group. */
const mount = name => {
	const messages = read(group(name)), members = read(group(name).members);
	return { messages, members, stop() { messages.stop(); members.stop(); } };
};
const delivers = async (name, page, text) => {
	state[name].publish(state.platform, 'chat', text);
	await expect.poll(() => page.messages.value?.data).toBe(text);
};
/** Resolve once the server handled every frame sent so far. */
const settled = async () => {
	const probe = 'probe:' + Math.random(), stop = client.on(probe).subscribe(() => {});
	await expect.poll(() => denials.some(([topic]) => topic === probe)).toBe(true);
	stop();
	denials = denials.filter(([topic]) => topic !== probe);
};

describe.each(surfaces('groupclient', handler))('group() on %s', (_name, boot) => {
	serve(boot);

	it('joins, delivers, leaves with the last reader and joins again', async () => {
		let page = mount('asked');
		await expect.poll(() => page.members.value).toEqual([{ role: 'member' }]);
		expect(state.asked.count()).toBe(1);
		await delivers('asked', page, 'one');
		page.messages.stop();
		await settled();
		expect(state.asked.count()).toBe(1);
		page.members.stop();
		await expect.poll(() => state.asked.count()).toBe(0);
		page = mount('asked');
		await expect.poll(() => page.members.value).toEqual([{ role: 'member' }]);
		await delivers('asked', page, 'two');
		expect(denials).toEqual([]);
	});

	it('hears of no refusal when the page leaves and comes back twice', async () => {
		let page = mount('asked');
		await expect.poll(() => page.members.value).toEqual([{ role: 'member' }]);
		for (let i = 0; i < 2; i++) {
			page.stop();
			await new Promise(resolve => setTimeout(resolve, 40));
			page = mount('asked');
			await new Promise(resolve => setTimeout(resolve, 40));
		}
		await expect.poll(() => page.members.value).toEqual([{ role: 'member' }]);
		await delivers('asked', page, 'back');
		expect(denials).toEqual([]);
	});

	it('is a member again after a dropped connection', async () => {
		const page = mount('asked');
		await expect.poll(() => state.asked.count()).toBe(1);
		const [first] = state.sockets;
		first.close();
		await expect.poll(() => state.asked.members().map(member => member.ws === first)).toEqual([false]);
		await delivers('asked', page, 'back');
	});

	it('sends a page that keeps subscribing one member list per cooldown', async () => {
		const { WebSocket } = await import('ws');
		const socket = new WebSocket(server.wsUrl), frames = [];
		socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
		await new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
		const send = (type, ref) => socket.send(JSON.stringify({ type, topic: '__group:asked', ref }));
		const lists = () => frames.filter((frame) => frame.topic === '__group:asked' && frame.event === 'members').length;
		const allowed = () => 2 + Math.ceil((performance.now() - started) / 250);
		const started = performance.now();
		try {
			send('subscribe', 0);
			await expect.poll(lists).toBe(1);
			for (let ref = 1; ref <= 300; ref++) send('subscribe', ref);
			await expect.poll(lists, { timeout: 3000 }).toBeGreaterThan(1);
			for (let ref = 301; ref <= 600; ref++) { send('unsubscribe'); send('subscribe', ref); }
			await expect.poll(() => frames.some((frame) => frame.type === 'subscribed' && frame.ref === 600), { timeout: 3000 }).toBe(true);
			expect(lists()).toBeLessThanOrEqual(allowed());
			expect(state.asked.count()).toBe(1);
		} finally {
			socket.close();
		}
		await expect.poll(() => state.asked.count()).toBe(0);
	});

	it('reports a refused join and stays empty', async () => {
		state.admit = false;
		const page = mount('asked');
		await expect.poll(() => denials).toEqual([['__group:asked', 'FORBIDDEN']]);
		state.asked.publish(state.platform, 'chat', 'private');
		await settled();
		expect([page.messages.value, page.members.value, state.asked.count()]).toEqual([null, [], 0]);
	});

	it.each([
		['opened', []],
		['room', ['before']],
		['room', ['after']]
	])('leaves the group %s to the server that joined it (ordinary topic read %j)', async (name, order) => {
		const ordinary = () => read(client.on('room'));
		if (order[0] === 'before') ordinary();
		let page = mount(name);
		if (order[0] === 'after') ordinary();
		await expect.poll(() => state[name].count()).toBe(1);
		await settled();
		await delivers(name, page, 'one');
		page.stop();
		await settled();
		expect(state[name].count()).toBe(1);
		page = mount(name);
		await settled();
		await delivers(name, page, 'two');
		expect(denials).toEqual([]);
	});

	it('judges a join without a platform by whether the page is asking', async () => {
		let page = mount('held');
		await settled();
		await delivers('held', page, 'one');
		page.stop();
		await settled();
		page = mount('held');
		await settled();
		await delivers('held', page, 'two');
		expect(denials).toEqual([]);

		state.admit = false; state.queue = job => job();
		page = mount('bare');
		await expect.poll(() => denials).toEqual([['__group:bare', 'FORBIDDEN']]);
		state.bare.publish(state.platform, 'chat', 'private');
		await settled();
		expect([page.messages.value, state.platform.subscribers('__group:bare')]).toEqual([null, 0]);
	});

	it('leaves a group joined in open alone when a component goes away before its subscribe is answered', async () => {
		const gate = Promise.withResolvers();
		state.gate = gate.promise;
		const page = mount('opened');
		await expect.poll(() => state.waiting).toBe(1);
		page.stop();
		await settled();
		gate.resolve();
		await settled();
		expect([state.opened.count(), state.platform.subscribers('__group:opened')]).toEqual([1, 1]);
		await delivers('opened', mount('opened'), 'later');
		expect(denials).toEqual([]);
	});

	it('does not list a visitor who left while the hook waited', async () => {
		const page = mount('asked');
		await expect.poll(() => page.members.value).toEqual([{ role: 'member' }]);
		const gate = Promise.withResolvers();
		state.gate = gate.promise;
		state.waiting = 0;
		const visitor = new WebSocket(server.wsUrl);
		await once(visitor, 'open');
		visitor.send(JSON.stringify({ type: 'subscribe', topic: '__group:asked', ref: 1 }));
		await expect.poll(() => state.waiting).toBe(1);
		visitor.terminate();
		await expect.poll(() => state.opened.count()).toBe(1);
		gate.resolve();
		await settled();
		await delivers('asked', page, 'after');
		expect(page.members.value).toEqual([{ role: 'member' }]);
	});

	it('keeps a join server code makes while the hook still refuses the page', async () => {
		const gate = Promise.withResolvers();
		state.gate = gate.promise;
		const page = mount('room');
		await expect.poll(() => state.waiting).toBe(1);
		state.room.join(state.sockets[0], state.platform);
		gate.resolve();
		await settled();
		expect(state.room.count()).toBe(1);
		await delivers('room', page, 'joined');
		expect(denials).toEqual([]);
	});

	it.each(['page', 'server'])('gives the server its role and the membership when the %s joined first', async first => {
		state.delegate = true; state.role = 'admin';
		if (first === 'server') read(client.on('room'));
		const page = mount('room');
		if (first === 'page') {
			await expect.poll(() => page.members.value).toEqual([{ role: 'member' }]);
			read(client.on('room'));
		}
		await expect.poll(() => page.members.value).toEqual([{ role: 'admin' }]);
		state.room.publish(state.platform, 'chat', 'secret', 'admin');
		await expect.poll(() => page.messages.value?.data).toBe('secret');
		page.stop();
		await settled();
		expect(state.room.members().map(member => member.role)).toEqual(['admin']);
		await expect.poll(() => mount('room').members.value).toEqual([{ role: 'admin' }]);
		expect(denials).toEqual([]);
	});

	it.each([false, true])('judges a join that another worker loop makes for the hook (admitted: %s)', async admitted => {
		const jobs = [];
		const loop = setInterval(() => { for (const job of jobs.splice(0)) job(); }, 5);
		readers.push({ stop: () => clearInterval(loop) });
		state.admit = admitted;
		state.queue = job => new Promise(resolve => jobs.push(() => resolve(job())));
		const page = mount('room');
		if (admitted) await expect.poll(() => state.room.count()).toBe(1);
		else await expect.poll(() => denials).toEqual([['__group:room', 'FORBIDDEN']]);
		if (admitted) await delivers('room', page, 'one');
		else state.room.publish(state.platform, 'chat', 'private');
		page.stop();
		await settled();
		expect([state.room.count(), state.platform.subscribers('__group:room')]).toEqual([0, 0]);
		if (!admitted) expect(page.messages.value).toBeNull();
	});

	it('keeps the role when server code joins without one, and the membership after the page is gone', async () => {
		state.role = 'admin';
		state.queue = job => job();
		const page = mount('asked');
		await expect.poll(() => page.members.value).toEqual([{ role: 'admin' }]);
		const seen = page.messages.value;
		expect(state.asked.join(state.sockets[0], state.platform)).toBe(true);
		await settled();
		expect([page.members.value, page.messages.value]).toEqual([[{ role: 'admin' }], seen]);
		page.stop();
		await settled();
		expect(state.asked.members().map(member => member.role)).toEqual(['admin']);
	});

	it('changes the role of a member of a full group in place', async () => {
		state.delegate = true;
		const page = mount('single');
		await expect.poll(() => page.members.value).toEqual([{ role: 'member' }]);
		const [ws] = state.sockets;
		state.admit = false;
		expect(state.single.join(ws, state.platform, 'admin')).toBe(false);
		expect(state.single.members()).toEqual([{ ws, role: 'member' }]);
		state.admit = true;
		expect(state.single.join(ws, state.platform, 'admin')).toBe(true);
		await expect.poll(() => page.members.value).toEqual([{ role: 'admin' }]);
		expect([state.single.count(), state.left]).toEqual([1, 0]);
	});

	it('sends no subscribe frame for other reserved topics', async () => {
		readers.push({ stop: client.on('__presence:room').subscribe(() => {}) }, { stop: client.on('__realtime').subscribe(() => {}) });
		await settled();
		expect(denials).toEqual([]);
	});
});

describe.each(surfaces('groupclientbatch', batchHandler))('group() behind subscribeBatch on %s', (_name, boot) => {
	serve(boot);

	it.each([
		[true, [], 'UNAUTHENTICATED'],
		[true, ['room'], 'UNAUTHENTICATED'],
		[false, ['room'], 'INTERNAL_ERROR']
	])('a refusal after a join wins (answers %j, also reads %j)', async (answers, also, reason) => {
		state.admit = answers;
		for (const topic of also) read(client.on(topic));
		const page = mount('asked');
		await expect.poll(() => denials.find(([topic]) => topic === '__group:asked')).toEqual(['__group:asked', reason]);
		state.asked.publish(state.platform, 'chat', 'private');
		await settled();
		expect([page.messages.value, state.asked.count(), state.platform.subscribers('__group:asked')]).toEqual([null, 0, 0]);
	});

	it('keeps a join for an ordinary topic of the same frame', async () => {
		const page = mount('room');
		read(client.on('room'));
		await settled();
		expect(state.room.count()).toBe(1);
		await delivers('room', page, 'one');
		page.stop();
		await settled();
		expect(state.room.count()).toBe(1);
		expect(denials).toEqual([]);
	});

	it('is asked about groups in frames of their own, and once about a frame that mixes them', async () => {
		mount('asked');
		read(client.on('room'));
		await expect.poll(() => state.calls).toEqual([['room'], ['__group:asked']]);
		connection.send({ type: 'subscribe-batch', topics: ['mixed', '__group:asked'], ref: 'own' });
		await expect.poll(() => state.calls.at(-1)).toEqual(['mixed', '__group:asked']);
		await settled();
		expect([state.calls.length, state.asked.count()]).toEqual([4, 0]);
	});
});
