// The standalone `resume` frame's topic decision, driven over real sockets on
// every surface: the built runtime, createTestServer and the Vite dev plugin.
//
// The frame is client-named and installs no membership, and the app's resume
// hook answers each key with that topic's replay history. With any
// authorization in force only topics the connection already holds are served,
// and the app's subscribe hook is never consulted for the others; with open
// access any valid topic is. In every posture the topic name rules apply and a
// plugin channel needs membership. The fixtures' resume hooks echo what they
// were handed; every assertion reads that echo or the frames the client got.
//
// Shared by one test file per fixture variant (a built variant is evaluated
// once per worker, see helpers/real-runtime.js), each of which boots its own
// variant and hands the boot in here.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, connectRealClient } from './real-runtime.js';
import { bootViteDev } from './vite-dev.js';

/**
 * @param {{
 *   posture: 'hook' | 'open',
 *   handler: Record<string, Function>,
 *   startBuilt: () => Promise<{ wsUrl: string, stop: () => Promise<void> }>
 * }} options
 */
export function resumeAuthorizationSuites({ posture, handler, startBuilt }) {
	for (const surface of ['built', 'testing', 'vite']) {
		(hasUWS || surface === 'vite' ? describe : describe.skip)(`standalone resume authorization, ${posture} posture, on ${surface}`, () => {
			/** @type {{ wsUrl: string, headers?: Record<string, string>, stop: () => Promise<void> } | null} */
			let server = null;
			/** @type {Awaited<ReturnType<typeof connectRealClient>>[]} */
			const clients = [];
			let nonce = 0;

			beforeAll(async () => {
				if (surface === 'built') {
					const built = await startBuilt();
					server = { wsUrl: built.wsUrl, stop: () => built.stop() };
				} else if (surface === 'vite') {
					const dev = await bootViteDev({ handler });
					// The dev server takes a browser's same-origin upgrade.
					server = {
						wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws',
						headers: { origin: 'http://127.0.0.1:' + dev.port },
						stop: () => dev.close()
					};
				} else {
					const { createTestServer } = await import('../../src/testing.js');
					const test = await createTestServer({ handler });
					server = { wsUrl: test.wsUrl, stop: () => test.close() };
				}
			}, 400000);

			afterAll(async () => {
				for (const c of clients) c.close();
				await server?.stop();
			});

			async function client() {
				const c = await connectRealClient(server.wsUrl, { headers: server.headers });
				clients.push(c);
				expect(await c.waitFor((f) => f?.type === 'welcome', 2000), 'the connection must open').not.toBeNull();
				return c;
			}

			/** @type {WeakMap<object, number>} */
			const resumesSent = new WeakMap();

			/** Send a resume, wait for its ack, and read back what the hook was handed. */
			async function resume(c, lastSeenSeqs, lastSeenEpochs) {
				const sent = (resumesSent.get(c) ?? 0) + 1;
				resumesSent.set(c, sent);
				const sessionId = 'session-' + (++nonce);
				c.send(lastSeenEpochs === undefined
					? { type: 'resume', sessionId, lastSeenSeqs }
					: { type: 'resume', sessionId, lastSeenSeqs, lastSeenEpochs });
				const echo = await c.waitFor((f) => f?.event === 'resume-topics' && f.data?.sessionId === sessionId, 3000);
				expect(echo, 'the resume hook must run').not.toBeNull();
				const acks = () => c.frames.filter((raw) => { try { return JSON.parse(raw)?.type === 'resumed'; } catch { return false; } }).length;
				const deadline = Date.now() + 3000;
				while (acks() < sent && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
				expect(acks(), 'every recognized resume is answered').toBe(sent);
				return echo.parsed.data;
			}

			function deniedMarkers(c) {
				const out = Object.create(null);
				for (const raw of c.frames) {
					let f = null;
					try { f = JSON.parse(raw); } catch { continue; }
					if (f?.event === 'denied' && typeof f.topic === 'string' && f.topic.startsWith('__replay:')) {
						out[f.topic.slice('__replay:'.length)] = f.data?.code;
					}
				}
				return { ...out };
			}

			if (posture === 'hook') {
				async function calls(c) {
					const n = ++nonce;
					c.send({ type: 'calls', nonce: n });
					const reply = await c.waitFor((f) => f?.event === 'calls' && f.data?.nonce === n, 2000);
					expect(reply, 'the calls probe must answer').not.toBeNull();
					return reply.parsed.data.topics;
				}

				async function join(c, topic) {
					c.send({ type: 'join', topic });
					const joined = await c.waitFor((f) => f?.event === 'joined' && f.data?.topic === topic, 2000);
					expect(joined?.parsed.data.denial, 'the server-side join must install the membership').toBeNull();
					await calls(c);
				}

				it('never hands over a topic the connection does not hold, and never asks the app hook about it', async () => {
					const c = await client();
					const echo = await resume(c,
						{ 'private:room-42': 0, 'open:lobby': 5 },
						{ 'private:room-42': 1, 'open:lobby': 2 });
					// `open:lobby` is one the hook would allow: nothing is subscribed on
					// this path, so the hook is not the authority here, membership is.
					expect(echo.seqs).toEqual({});
					expect(echo.epochs).toEqual({});
					expect(deniedMarkers(c)).toEqual({ 'private:room-42': 'FORBIDDEN', 'open:lobby': 'FORBIDDEN' });
					expect(await calls(c), 'a resume frame must not run the app subscribe hook').toEqual([]);
					// Every refusal precedes the ack, which tells the client every
					// recovery it asked for has been answered.
					const order = c.frames.map((raw) => JSON.parse(raw));
					const lastDenied = order.map((f) => f?.event === 'denied').lastIndexOf(true);
					expect(lastDenied).toBeGreaterThanOrEqual(0);
					expect(lastDenied).toBeLessThan(order.findIndex((f) => f?.type === 'resumed'));
				});

				it('serves a topic the connection holds with its seq and epoch, though the hook now refuses it', async () => {
					const c = await client();
					await join(c, 'private:room-7');
					const echo = await resume(c,
						{ 'private:room-7': 3, 'private:room-8': 4 },
						{ 'private:room-7': 9, 'private:room-8': 9 });
					expect(echo.seqs).toEqual({ 'private:room-7': 3 });
					expect(echo.epochs).toEqual({ 'private:room-7': 9 });
					expect(echo.sessionId, 'the presented session id still reaches the hook').toMatch(/^session-/);
					expect(deniedMarkers(c)).toEqual({ 'private:room-8': 'FORBIDDEN' });
					expect(await calls(c)).toEqual([]);
				});

				it('drops system-topic and malformed names, and epochs without a seq, even for a held connection', async () => {
					const c = await client();
					await join(c, 'open:a');
					const echo = await resume(c,
						{ '__presence:room': 1, 'bad"name': 1, 'open:a': 1 },
						{ '__presence:room': 1, 'bad"name': 1, 'open:a': 6, 'open:epoch-only': 4 });
					expect(echo.seqs).toEqual({ 'open:a': 1 });
					expect(echo.epochs).toEqual({ 'open:a': 6 });
					expect(deniedMarkers(c)).toEqual({ '__presence:room': 'INVALID_TOPIC', 'bad"name': 'INVALID_TOPIC' });
				});
			} else {
				it('serves any valid topic, held or not, when no authorization is in force', async () => {
					const c = await client();
					const echo = await resume(c, { room: 2, 'room:b': 0 }, { room: 7 });
					expect(echo.seqs).toEqual({ room: 2, 'room:b': 0 });
					expect(echo.epochs).toEqual({ room: 7 });
					expect(deniedMarkers(c)).toEqual({});
				});

				it('serves a plugin channel only to a connection in it', async () => {
					const c = await client();
					const before = await resume(c, { '__group:lobby': 4 });
					expect(before.seqs).toEqual({});
					expect(deniedMarkers(c)).toEqual({ '__group:lobby': 'FORBIDDEN' });
					c.send({ type: 'group-join' });
					const joined = await c.waitFor((f) => f?.event === 'group-joined', 2000);
					expect(joined?.parsed.data.ok, 'the group join must succeed').toBe(true);
					const after = await resume(c, { '__group:lobby': 4 });
					expect(after.seqs).toEqual({ '__group:lobby': 4 });
				});

				it('drops system-topic and malformed names', async () => {
					const c = await client();
					const echo = await resume(c, { '__x': 1, 'bad"n': 1, ok: 1 });
					expect(echo.seqs).toEqual({ ok: 1 });
					expect(deniedMarkers(c)).toEqual({ __x: 'INVALID_TOPIC', 'bad"n': 'INVALID_TOPIC' });
				});
			}
		});
	}
}
