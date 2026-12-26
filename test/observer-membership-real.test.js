import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import * as handler from './fixture/src/hooks.ws.observer-membership.js';
import * as client from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { presence } from '../src/plugins/presence/client.js';
import { afterServerGrant } from '../src/subscriptions.js';

const surfaces = [
	['built runtime', hasUWS, async () => {
		const server = await startRealRuntime({ variant: 'observermembership' });
		return { url: server.wsUrl, stop: () => server.stop() };
	}],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, stop: () => server.close() };
	}],
	['Vite', true, async () => {
		const { bootViteDev } = await import('./helpers/vite-dev.js');
		const server = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + server.port + '/ws', stop: () => server.close() };
	}]
];

for (const [name, enabled, start] of surfaces) {
	describe.runIf(enabled)('observer membership on ' + name, () => {
		let server;
		beforeAll(async () => { server = await start(); }, 120_000);
		afterAll(async () => { await server?.stop(); });

		it('keeps an unheld snapshot out of the roster and serves an admitted participant', async () => {
			const topic = 'observer-' + name.replaceAll(' ', '-');
			const member = await connectRealClient(server.url + '?id=member');
			const observer = await connectRealClient(server.url + '?id=observer');
			let ref = 0;
			const observe = async (type) => {
				const id = ++ref;
				observer.send({ type, topic, ref: id });
				const answer = await observer.waitFor(f => f?.event === 'observation' && f.data?.ref === id, 4000);
				return answer?.parsed.data;
			};
			const join = async (client) => {
				client.send({ type: 'subscribe', topic, ref: ++ref });
				expect(await client.waitFor(f => f?.type === 'subscribed' && f.topic === topic, 4000)).toBeTruthy();
			};
			try {
				await join(member);
				for (const type of ['presence-snapshot', 'cursor-snapshot']) {
					expect(await observe(type)).toMatchObject({
						checks: 0, roster: ['member'], held: false, presenceTap: false, cursorTap: false
					});
				}
				expect(member.frames.some(raw => {
					try { return Object.hasOwn(JSON.parse(raw).data?.joins ?? {}, 'observer'); }
					catch { return false; }
				})).toBe(false);
				await join(observer);
				expect(await observe('presence-snapshot')).toMatchObject({ roster: ['member', 'observer'], held: true, presenceTap: true });
				expect(await observe('cursor-snapshot')).toMatchObject({ roster: ['member', 'observer'], held: true, cursorTap: true });
			} finally {
				member.close();
				observer.close();
			}
		});

		// The order of a page of 0.5: the lists first, then the subscribe.
		const early = (client, topic, hello) => {
			if (hello) client.send(hello);
			client.send({ type: 'presence-snapshot', topic });
			client.send({ type: 'cursor-snapshot', topic });
			if (!hello) client.send({ type: 'hello', caps: ['batch'] });
		};
		const lists = (client, topic) => client.frames.map((raw) => JSON.parse(raw))
			.filter((f) => (f.topic === '__cursor:' + topic && f.event === 'catalog') || (f.topic === '__presence:' + topic && f.event === 'state'))
			.map((f) => f.topic).sort();
		const taps = async (client, topic) => {
			client.send({ type: 'read-presence-tap', topic, ref: topic });
			const presenceTap = (await client.waitFor((f) => f?.event === 'presence-tap' && f.data.ref === topic, 4000)).parsed.data.tap;
			client.send({ type: 'read-tap', topic });
			return [presenceTap, (await client.waitFor((f) => f?.event === 'cursor-tap', 4000)).parsed.data.held];
		};

		it.each([
			['answers lists asked for before the subscribe, once it has gone through', undefined, false, 1],
			['leaves a client that asks again itself to do so', { type: 'hello', wireRevision: 1, caps: ['batch', 'hello.ok:1'] }, false, 0],
			['drops the lists that the page has given back', undefined, true, 0]
		])('%s', async (label, hello, givesBack, answers) => {
			const topic = 'presence-reconnect-early-' + answers + givesBack;
			const client = await connectRealClient(server.url + '?id=early');
			try {
				early(client, topic, hello);
				if (givesBack) for (const prefix of ['__presence:', '__cursor:']) client.send({ type: 'unsubscribe', topic: prefix + topic });
				client.send({ type: 'subscribe-batch', topics: [topic], ref: 1 });
				expect(await client.waitFor((f) => f?.event === 'presence-base-pending' && f.data.topic === topic, 4000)).toBeTruthy();
				expect(lists(client, topic)).toEqual([]);
				client.send({ type: 'allow-presence-base' });
				expect(await client.waitFor((f) => f?.type === 'subscribed' && f.topic === topic, 4000)).toBeTruthy();
				expect(await taps(client, topic)).toEqual([answers === 1, answers === 1]);
				expect(lists(client, topic)).toEqual(answers ? ['__cursor:' + topic, '__presence:' + topic] : []);
				// Once: a second subscribe brings nothing.
				client.send({ type: 'subscribe', topic, ref: 2 });
				await expect.poll(() => client.frames.filter((raw) => raw.includes('"presence-base-pending"')).length, { timeout: 4000 }).toBe(2);
				client.send({ type: 'allow-presence-base' });
				expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 2, 4000)).toBeTruthy();
				await taps(client, topic);
				expect(lists(client, topic)).toHaveLength(answers * 2);
			} finally {
				client.close();
			}
		});

		it('sends no lists for a topic that the hook refuses or nobody subscribes to', async () => {
			const client = await connectRealClient(server.url + '?id=refused');
			try {
				for (const topic of ['refused-room', 'never-room']) early(client, topic);
				client.send({ type: 'subscribe', topic: 'refused-room', ref: 1 });
				expect(await client.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 1, 4000)).toBeTruthy();
				for (const topic of ['refused-room', 'never-room']) {
					expect(await taps(client, topic)).toEqual([false, false]);
					expect(lists(client, topic)).toEqual([]);
				}
			} finally {
				client.close();
			}
		});

		// The server has put the connection in the room, and the page asks for the lists afterwards.
		const ask = (client, topic) => {
			for (const type of ['presence-snapshot', 'cursor-snapshot']) client.send({ type, topic });
		};
		const enter = async (client, topic, type = 'enter') => {
			client.send({ type, topic });
			expect(await client.waitFor((f) => f?.event === 'entered' && f.data.topic === topic, 4000)).toBeTruthy();
		};
		const takeOut = async (client, topic) => {
			client.send({ type: 'take-out', topic });
			expect(await client.waitFor((f) => f?.event === 'taken-out' && f.data.topic === topic, 4000)).toBeTruthy();
		};
		const checked = (client, topic) => client.frames.filter((raw) => raw.includes('"late-check"') && raw.includes('"' + topic + '"')).length;

		it.each([0, 1000])('shows the people of a room to stores mounted %s ms after the server put the page in it', async (wait) => {
			const originalWindow = globalThis.window;
			globalThis.window = /** @type {any} */ ({ location: new URL(server.url.replace('ws:', 'http:')) });
			const topic = 'late-stores-' + wait;
			const other = await connectRealClient(server.url + '?id=other');
			await enter(other, topic);
			other.send({ type: 'cursor', topic, data: { x: 3, y: 4 } });
			const connection = client.connect({ url: server.url + '?id=page' });
			let open = false;
			let entered = false;
			let people;
			let cursors;
			const stops = [client.on('probe').subscribe((f) => { if (f?.event === 'entered' && f.data.topic === topic) entered = true; })];
			try {
				stops.push(connection.status.subscribe((value) => { open = value === 'open'; }));
				await expect.poll(() => open, { timeout: 4000 }).toBe(true);
				connection.send({ type: 'enter', topic });
				await expect.poll(() => entered, { timeout: 4000 }).toBe(true);
				await new Promise((resolve) => setTimeout(resolve, wait));
				stops.push(presence(topic).subscribe((value) => { people = value; }), cursor(topic).subscribe((value) => { cursors = value; }));
				await expect.poll(() => [people?.map((p) => p.id).sort(), [...cursors.values()].map((c) => c.data)], { timeout: 1000 })
					.toEqual([['other', 'page'], [{ x: 3, y: 4 }]]);
			} finally {
				for (const stop of stops) stop();
				connection.close();
				other.close();
				if (originalWindow === undefined) delete globalThis.window;
				else globalThis.window = originalWindow;
			}
		}, 15_000);

		it('answers a late request only for the channel of that very topic, and only while the hook allows it', async () => {
			const client = await connectRealClient(server.url + '?id=late');
			try {
				await enter(client, 'late-held');
				await enter(client, 'late-raw', 'enter-raw');
				await enter(client, 'late-refused-room');
				for (const [topic, first, checks, answered] of [
					['late-held', 2, 2, 2], ['late-other', 0, 0, 0], ['ate-held', 0, 0, 0], ['late-raw', 0, 0, 0], ['late-refused-room', 2, 2, 0]
				]) {
					expect(lists(client, topic), topic).toHaveLength(first);
					ask(client, topic);
					await expect.poll(() => checked(client, topic), { timeout: 4000 }).toBe(checks);
					await taps(client, topic);
					expect(lists(client, topic), topic).toHaveLength(first + answered);
				}
			} finally {
				client.close();
			}
		});

		it.each(['presence-snapshot', 'cursor-snapshot'])('sends no list when the channel goes while a %s waits for the hook', async (type) => {
			const topic = 'late-wait-' + type;
			const client = await connectRealClient(server.url + '?id=late');
			try {
				await enter(client, topic);
				client.send({ type, topic });
				await expect.poll(() => checked(client, topic), { timeout: 4000 }).toBe(1);
				await takeOut(client, topic);
				client.send({ type: 'allow-presence-base' });
				expect(await taps(client, topic)).toEqual([false, false]);
				expect(lists(client, topic)).toHaveLength(2);
			} finally {
				client.close();
			}
		});

		it('sends nothing more to a member that asked for the lists and was taken out of the room', async () => {
			const topic = 'late-out';
			const client = await connectRealClient(server.url + '?id=late');
			const other = await connectRealClient(server.url + '?id=other');
			try {
				await enter(client, topic);
				ask(client, topic);
				await expect.poll(() => lists(client, topic).length, { timeout: 4000 }).toBe(4);
				await takeOut(client, topic);
				expect(await taps(client, topic)).toEqual([false, false]);
				const before = client.frames.length;
				await enter(other, topic);
				expect(await other.waitFor((f) => f?.topic === '__presence:' + topic && f.event === 'diff', 4000)).toBeTruthy();
				await taps(client, topic);
				expect(client.frames.slice(before).filter((raw) => raw.includes('__presence:') || raw.includes('__cursor:'))).toEqual([]);
			} finally {
				client.close();
				other.close();
			}
		});

		it.each(['before open', 'after the base ACK'])('refreshes a presence tap mounted %s across an asynchronous base grant and reconnect', async (mount) => {
			const originalWindow = globalThis.window;
			globalThis.window = /** @type {any} */ ({ location: new URL(server.url.replace('ws:', 'http:')) });
			const topic = 'presence-reconnect-' + name.replaceAll(' ', '-');
			const connection = client.connect({ url: server.url + '?id=presence-client', reconnectInterval: 50 });
			let opens = 0;
			let pending = 0;
			let baseAck = 0;
			let observed;
			const stopStatus = connection.status.subscribe((value) => { if (value === 'open') opens++; });
			const stopProbe = client.on('probe').subscribe((frame) => {
				if (frame?.event === 'presence-base-pending' && frame.data.topic === topic) pending = opens;
				if (frame?.event === 'presence-tap') observed = frame.data;
			});
			const stopAck = connection._onSubscribeAck((frame) => {
				if (frame.type === 'subscribed' && frame.topic === topic) baseAck = opens;
			});
			const stopBase = client.on(topic).subscribe(() => {});
			let stopPresence;

			async function allowBase(generation) {
				await expect.poll(() => pending, { timeout: 5000 }).toBe(generation);
				expect(baseAck).toBe(generation - 1);
				await expectPresence('pending-' + generation, { base: false, tap: false, snapshots: 0 });
				connection.send({ type: 'allow-presence-base' });
				await expect.poll(() => baseAck, { timeout: 5000 }).toBe(generation);
			}
			async function expectPresence(ref, state) {
				await expect.poll(() => {
					connection.send({ type: 'read-presence-tap', topic, ref });
					return observed;
				}, { timeout: 5000 }).toEqual({ ref, rosterSize: 0, ...state });
			}

			try {
				if (mount === 'before open') stopPresence = presence(topic).subscribe(() => {});
				await allowBase(1);
				if (mount === 'after the base ACK') stopPresence = presence(topic).subscribe(() => {});
				await expectPresence(1, { base: true, tap: true, snapshots: 1 });
				connection.send({ type: 'restart-fixture' });
				await allowBase(2);
				await expectPresence(2, { base: true, tap: true, snapshots: 1 });
			} finally {
				stopPresence?.();
				stopBase();
				stopAck();
				stopProbe();
				stopStatus();
				connection.close();
				if (originalWindow === undefined) delete globalThis.window;
				else globalThis.window = originalWindow;
			}
		}, 20_000);

		it('refreshes the cursor tap after an asynchronous base grant on open and reconnect', async () => {
			const originalWindow = globalThis.window;
			globalThis.window = /** @type {any} */ ({ location: new URL(server.url.replace('ws:', 'http:')) });
			const topic = 'reconnect-' + name.replaceAll(' ', '-');
			const connection = client.connect({ url: server.url + '?id=cursor-client', reconnectInterval: 50 });
			let opens = 0;
			let tap = false;
			const stopStatus = connection.status.subscribe((value) => {
				if (value !== 'open') return;
				opens++;
				tap = false;
			});
			const stopProbe = client.on('probe').subscribe(frame => {
				if (frame?.event === 'cursor-tap') tap = frame.data.held;
			});
			const stopBase = client.on(topic).subscribe(() => {});
			const stopCursor = cursor(topic).subscribe(() => {});
			const waitForTap = (afterOpen) => expect.poll(() => {
				if (opens <= afterOpen) return false;
				connection.send({ type: 'read-tap', topic });
				return tap;
			}, { timeout: 5000 }).toBe(true);
			try {
				await waitForTap(0);
				const previous = opens;
				connection.send({ type: 'restart-fixture' });
				await waitForTap(previous);
			} finally {
				stopCursor();
				stopBase();
				stopProbe();
				stopStatus();
				connection.close();
				if (originalWindow === undefined) delete globalThis.window;
				else globalThis.window = originalWindow;
			}
		}, 15_000);
	});
}

it.runIf(hasUWS)('serves a request of a plugin of your own again when the subscribe goes through while it is being refused', async () => {
	const { createTestServer } = await import('../src/testing.js');
	let calls = 0;
	let answer;
	const server = await createTestServer({
		handler: {
			subscribe() {},
			message(ws, { data }) {
				const { type, topic } = JSON.parse(Buffer.from(data).toString());
				if (type === 'answer') answer('FORBIDDEN');
				if (type === 'list') afterServerGrant(ws, topic, () => {
					calls++;
					return calls > 1 || new Promise((resolve) => { answer = resolve; });
				}, '__own-list:' + topic);
			}
		}
	});
	const client = await connectRealClient(server.wsUrl);
	try {
		client.send({ type: 'list', topic: 'room' });
		client.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 1, 4000)).toBeTruthy();
		expect(calls).toBe(1);
		client.send({ type: 'answer' });
		await expect.poll(() => calls, { timeout: 4000 }).toBe(2);
		client.send({ type: 'subscribe', topic: 'room', ref: 2 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 2, 4000)).toBeTruthy();
		expect(calls).toBe(2);
	} finally {
		client.close();
		await server.close();
	}
});
