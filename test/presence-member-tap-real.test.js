// A member of a room keeps the presence channel for as long as it is a member,
// whatever happens to subscribes that wait for a hook in the meantime.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.plugin-taps.js';

const options = { authorizeWireSubscribe: false, allowSystemTopicSubscribe: true };
const boot = {
	async 'built server'() {
		const runtime = await startRealRuntime({ variant: 'plugintaps' });
		return { url: runtime.wsUrl, close: () => runtime.stop() };
	},
	async createTestServer() {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ ...options, handler });
		return { url: server.wsUrl, close: () => server.close() };
	},
	async 'vite dev'() {
		const vite = await bootViteDev({ handler, pluginOptions: { ...options, allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + vite.port + '/ws', close: vite.close };
	}
};
let run = 0;

describe.skipIf(!hasUWS).each(Object.keys(boot))('the presence channel of a member on %s', (surface) => {
	const open = [];
	let page, room, tap;
	beforeEach(async () => {
		const server = await boot[surface]();
		open.push(server);
		page = await connect(server.url);
		page.server = server;
	}, 400000);
	afterEach(async () => { for (const one of open.splice(0).reverse()) await one.close(); });

	async function connect(url) {
		const client = await connectRealClient(url);
		open.push(client);
		let nonce = 0;
		client.answer = async (ref) => (await client.waitFor((f) => f?.type?.startsWith('subscribe') && f.ref === ref, 5000))?.parsed.type;
		client.subscribe = async (topic, ref) => { client.send({ type: 'subscribe', topic, ref }); return client.answer(ref); };
		client.roster = async () => {
			const id = ++nonce;
			client.send({ type: 'read-roster', topic: room, nonce: id });
			const { members, held, tap } = (await client.waitFor((f) => f?.event === 'roster' && f.data.nonce === id, 5000)).parsed.data;
			return { members, held, tap };
		};
		return client;
	}
	/** Send a subscribe whose hook waits until `release`. */
	async function wait(topic, ref) {
		page.send({ type: 'hold', topic });
		await page.roster();
		page.send({ type: 'subscribe', topic, ref });
		expect(await page.waitFor((f) => f?.event === 'waiting' && f.data.topic === topic, 5000)).not.toBeNull();
	}
	async function seesOthers() {
		const other = await connect(page.server.url);
		page.frames.length = 0;
		other.send({ type: 'presence-join', topic: room, nonce: 1 });
		expect(await page.waitFor((f) => f?.topic === tap && f.event === 'diff', 5000)).not.toBeNull();
	}
	const use = (name) => { room = name + ++run; tap = '__presence:' + room; };

	it('stays when the subscribe of the page for that channel is refused', async () => {
		use('plain-');
		expect(await page.subscribe(room, 1)).toBe('subscribed');
		await wait(tap, 2);
		page.send({ type: 'presence-join', topic: room });
		page.send({ type: 'release', topic: tap, answer: false });
		expect(await page.answer(2)).toBe('subscribe-denied');
		expect(await page.roster()).toEqual({ members: 1, held: true, tap: true });
		await seesOthers();
	}, 400000);

	it('is left to a subscribe of the page that is let in after the member has gone', async () => {
		use('plain-');
		expect(await page.subscribe(room, 1)).toBe('subscribed');
		page.send({ type: 'presence-join', topic: room });
		await wait(tap, 2);
		page.send({ type: 'presence-leave', topic: room });
		page.send({ type: 'release', topic: tap, answer: true });
		expect(await page.answer(2)).toBe('subscribed');
		expect(await page.roster()).toEqual({ members: 0, held: true, tap: true });
		await seesOthers();
	}, 400000);

	it.each(['room', 'channel'])('is refused when the page unsubscribes from the %s meanwhile', async (what) => {
		use('plain-');
		expect(await page.subscribe(room, 1)).toBe('subscribed');
		await wait(tap, 2);
		page.send({ type: 'unsubscribe', topic: what === 'room' ? room : tap });
		page.send({ type: 'release', topic: tap, answer: true });
		expect(await page.answer(2)).toBe('subscribe-denied');
		expect(await page.roster()).toEqual({ members: 0, held: what === 'channel', tap: false });
	}, 400000);

	it('comes back with the next subscribe after the server took it', async () => {
		use('room-');
		await wait(room, 1);
		page.send({ type: 'presence-join', topic: room });
		page.send({ type: 'server-unsubscribe', topic: room });
		expect(await page.roster()).toEqual({ members: 1, held: false, tap: false });
		expect(await page.subscribe(room, 2)).toBe('subscribed');
		page.send({ type: 'release', topic: room, answer: true });
		await page.answer(1);
		expect(await page.roster()).toEqual({ members: 1, held: true, tap: true });
		await seesOthers();
	}, 400000);
});
