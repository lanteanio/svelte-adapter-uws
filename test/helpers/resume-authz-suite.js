// The standalone `resume` frame's topic decision, driven over real sockets on
// every surface: the built runtime, createTestServer and the Vite dev plugin.
//
// The frame is client-named and installs no membership, and the app's resume
// hook answers each key with that topic's replay history. With any
// authorization in force only topics the connection already holds are served
// at once, the others are kept for their next subscribe, and the app's subscribe
// hook is never consulted for the frame; with open access any valid topic is
// served. The next subscribe or subscribe-batch frame naming a kept topic takes
// its offset, and recovers from it only when that frame carries a ref and no
// recover field; a RATE_LIMITED or BATCH_OVERFLOW refusal leaves it kept for
// the retry, and any other outcome uses it up. A held topic skips the name rules; any other key must pass them, and a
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

				/** A name outside the client alphabet, which server code may still subscribe. */
				const CAFE = 'private:caf' + String.fromCharCode(0xe9);

				async function join(c, topic) {
					c.send({ type: 'join', topic });
					const joined = await c.waitFor((f) => f?.event === 'joined' && f.data?.topic === topic, 2000);
					expect(joined?.parsed.data.denial, 'the server-side join must install the membership').toBeNull();
					await calls(c);
				}

				/** Let the app hook allow a `gate:*` topic for this connection from now on. */
				async function allow(c, topic) {
					c.send({ type: 'allow', topic });
					expect(await c.waitFor((f) => f?.event === 'allowed' && f.data?.topic === topic, 2000), 'the allow probe must answer').not.toBeNull();
				}

				/**
				 * Wait until the connection holds `topic`. For a subscribe without a ref,
				 * which is never acked: anything the server sent while handling it was
				 * sent before the membership landed, so it has arrived once this returns.
				 */
				async function landed(c, topic) {
					const deadline = Date.now() + 3000;
					for (;;) {
						const n = ++nonce;
						c.send({ type: 'count', topic, nonce: n });
						const reply = await c.waitFor((f) => f?.event === 'count' && f.data?.nonce === n, 2000);
						expect(reply, 'the count probe must answer').not.toBeNull();
						if (reply.parsed.data.count === 1) return;
						expect(Date.now(), 'the subscribe without a ref must land').toBeLessThan(deadline);
						await new Promise((r) => setTimeout(r, 20));
					}
				}

				/** Every offset the resume hook was handed for `topic`, in order. */
				function recoveredFor(c, topic) {
					const out = [];
					for (const raw of c.frames) {
						let f = null;
						try { f = JSON.parse(raw); } catch { continue; }
						if (f?.event === 'resume-topics' && f.data?.seqs && Object.hasOwn(f.data.seqs, topic)) out.push(f.data.seqs[topic]);
					}
					return out;
				}

				function acked(c, ref) {
					return c.waitFor((f) => (f?.type === 'subscribed' || f?.type === 'subscribe-denied') && f.ref === ref, 3000);
				}

				// Each test resumes once, so each kept map holds exactly the topics it
				// names, and every later subscribe is checked after its own ack: a
				// gap-fill goes out before the ack of the subscribe it belongs to.

				it('lets a refused subscribe take the kept offset, so the next allowed one recovers nothing', async () => {
					const c = await client();
					const single = 'gate:single-' + (++nonce);
					const batch = 'gate:batch-' + nonce;
					await resume(c, { [single]: 4, [batch]: 5 });
					c.send({ type: 'subscribe', topic: single, ref: 1 });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 2 });
					expect((await acked(c, 1))?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
					expect((await acked(c, 2))?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
					await allow(c, single);
					await allow(c, batch);
					c.send({ type: 'subscribe', topic: single, ref: 3 });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 4 });
					expect((await acked(c, 3))?.parsed.type).toBe('subscribed');
					expect((await acked(c, 4))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, single), 'the single subscribe the hook refused took the offset').toEqual([]);
					expect(recoveredFor(c, batch), 'the batch the hook refused took the offset').toEqual([]);
				});

				it('lets a subscribe with its own recover take the kept offset and recover from its own', async () => {
					const c = await client();
					const single = 'open:own-single-' + (++nonce);
					const batch = 'open:own-batch-' + nonce;
					await resume(c, { [single]: 0, [batch]: 0 });
					c.send({ type: 'subscribe', topic: single, ref: 1, recover: { offset: 7 } });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 2, recover: { [batch]: { offset: 8 } } });
					expect((await acked(c, 1))?.parsed.type).toBe('subscribed');
					expect((await acked(c, 2))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, single)).toEqual([7]);
					expect(recoveredFor(c, batch)).toEqual([8]);
					// The kept offsets went with those frames: resubscribing recovers nothing more.
					c.send({ type: 'unsubscribe', topic: single });
					c.send({ type: 'unsubscribe', topic: batch });
					c.send({ type: 'subscribe', topic: single, ref: 3 });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 4 });
					expect((await acked(c, 3))?.parsed.type).toBe('subscribed');
					expect((await acked(c, 4))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, single)).toEqual([7]);
					expect(recoveredFor(c, batch)).toEqual([8]);
				});

				it('hands the kept offset to the retry after a RATE_LIMITED from the hook or a BATCH_OVERFLOW', async () => {
					const c = await client();
					const n = ++nonce;
					// One kept key per resume frame, so each take empties the kept set:
					// the offset must come back to it all the same.
					const single = 'slow:single-' + n;
					await resume(c, { [single]: 4 });
					c.send({ type: 'subscribe', topic: single, ref: 1 });
					expect((await acked(c, 1))?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'RATE_LIMITED' });
					await allow(c, single);
					c.send({ type: 'subscribe', topic: single, ref: 2 });
					expect((await acked(c, 2))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, single), 'the single retry recovers from the kept offset').toEqual([4]);

					const batch = 'slow:batch-' + n;
					await resume(c, { [batch]: 5 });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 3 });
					expect((await acked(c, 3))?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'RATE_LIMITED' });
					await allow(c, batch);
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 4 });
					expect((await acked(c, 4))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, batch), 'the subscribe-batch retry recovers from the kept offset').toEqual([5]);

					const over = 'open:over-' + n;
					await resume(c, { [over]: 6 });
					const filler = [];
					for (let i = 0; i < 256; i++) filler.push('open:fill-' + n + '-' + i);
					c.send({ type: 'subscribe-batch', topics: [...filler, over], ref: 5 });
					const overflow = await c.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 5 && f.topic === over, 3000);
					expect(overflow?.parsed.reason).toBe('BATCH_OVERFLOW');
					c.send({ type: 'subscribe', topic: over, ref: 6 });
					expect((await acked(c, 6))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, over), 'the topic past the cap recovers on its retry').toEqual([6]);
				});

				it('hands the kept offset to the retry after the in-flight budget refuses its subscribe', async () => {
					const c = await client();
					const n = ++nonce;
					const single = 'open:budget-single-' + n;
					const batch = 'open:budget-batch-' + n;
					await resume(c, { [single]: 2, [batch]: 3 });
					// Subscribes parked in the hook fill the connection's in-flight budget.
					for (let b = 0; b < 16; b++) {
						const topics = [];
						for (let i = 0; i < 256; i++) topics.push('park:' + n + '-' + (b * 256 + i));
						c.send({ type: 'subscribe-batch', topics });
					}
					const deadline = Date.now() + 10000;
					for (;;) {
						const p = ++nonce;
						c.send({ type: 'parked', nonce: p });
						const reply = await c.waitFor((f) => f?.event === 'parked' && f.data?.nonce === p, 3000);
						expect(reply, 'the parked probe must answer').not.toBeNull();
						if (reply.parsed.data.count === 4096) break;
						expect(Date.now(), 'every parked subscribe must reach the hook').toBeLessThan(deadline);
						await new Promise((r) => setTimeout(r, 20));
					}
					c.send({ type: 'subscribe', topic: single, ref: 1 });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 2 });
					expect((await acked(c, 1))?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'RATE_LIMITED' });
					expect((await acked(c, 2))?.parsed).toMatchObject({ type: 'subscribe-denied', reason: 'RATE_LIMITED' });
					const r = ++nonce;
					c.send({ type: 'release', nonce: r });
					expect(await c.waitFor((f) => f?.event === 'released' && f.data?.nonce === r, 3000), 'the release probe must answer').not.toBeNull();
					await landed(c, 'park:' + n + '-4095');
					c.send({ type: 'subscribe', topic: single, ref: 3 });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 4 });
					expect((await acked(c, 3))?.parsed.type).toBe('subscribed');
					expect((await acked(c, 4))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, single)).toEqual([2]);
					expect(recoveredFor(c, batch)).toEqual([3]);
				}, 60000);

				it('hands a BATCH_OVERFLOW offset back at once, while the rest of its frame still waits', async () => {
					const c = await client();
					const n = ++nonce;
					const late = 'open:late-' + n;
					await resume(c, { [late]: 8 });
					// Entry 0 waits in the hook, so the frame is still open when the
					// client retries the topic it was told to send again.
					const topics = ['park:late-' + n];
					for (let i = 1; i < 256; i++) topics.push('open:lf-' + n + '-' + i);
					topics.push(late);
					c.send({ type: 'subscribe-batch', topics, ref: 1 });
					const overflow = await c.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 1 && f.topic === late, 3000);
					expect(overflow?.parsed.reason).toBe('BATCH_OVERFLOW');
					c.send({ type: 'subscribe', topic: late, ref: 2 });
					expect((await acked(c, 2))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, late), 'the retry recovers before the frame it came from is done').toEqual([8]);
					expect(c.frames.some((raw) => raw.includes('"subscribed"') && raw.includes('park:late-' + n)), 'entry 0 is still waiting in the hook').toBe(false);
					const r = ++nonce;
					c.send({ type: 'release', nonce: r });
					expect(await c.waitFor((f) => f?.event === 'released' && f.data?.nonce === r, 3000)).not.toBeNull();
				});

				it('hands nothing back for a topic the same subscribe-batch frame recovered through its other entry', async () => {
					const c = await client();
					const n = ++nonce;
					const dup = 'open:dup-' + n;
					await resume(c, { [dup]: 7 });
					const filler = [];
					for (let i = 0; i < 255; i++) filler.push('open:dup-fill-' + n + '-' + i);
					// Entry 0 recovers and lands; the copy past the 256-topic cap is
					// refused BATCH_OVERFLOW.
					c.send({ type: 'subscribe-batch', topics: [dup, ...filler, dup], ref: 1 });
					const overflow = await c.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 1 && f.topic === dup, 3000);
					expect(overflow?.parsed.reason).toBe('BATCH_OVERFLOW');
					expect(await c.waitFor((f) => f?.type === 'subscribed' && f.ref === 1 && f.topic === dup, 3000)).not.toBeNull();
					expect(recoveredFor(c, dup)).toEqual([7]);
					// The retry of the refused copy finds the topic live and nothing kept.
					c.send({ type: 'subscribe', topic: dup, ref: 2 });
					expect((await acked(c, 2))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, dup), 'the history is not replayed a second time').toEqual([7]);
				});

				it('lets a frame with a recover field that names nothing usable use the kept offset up', async () => {
					const c = await client();
					const n = ++nonce;
					const malformed = 'open:malformed-' + n;
					const nulled = 'open:nulled-' + n;
					const elsewhere = 'open:elsewhere-' + n;
					await resume(c, { [malformed]: 2, [nulled]: 3, [elsewhere]: 4 });
					c.send({ type: 'subscribe', topic: malformed, ref: 1, recover: 5 });
					c.send({ type: 'subscribe-batch', topics: [nulled], ref: 2, recover: null });
					// The map carries a recover field, but none for this topic.
					c.send({ type: 'subscribe-batch', topics: [elsewhere], ref: 3, recover: { 'open:other': { offset: 1 } } });
					for (const ref of [1, 2, 3]) expect((await acked(c, ref))?.parsed.type).toBe('subscribed');
					for (const topic of [malformed, nulled, elsewhere]) c.send({ type: 'unsubscribe', topic });
					c.send({ type: 'subscribe', topic: malformed, ref: 4 });
					c.send({ type: 'subscribe', topic: nulled, ref: 5 });
					c.send({ type: 'subscribe', topic: elsewhere, ref: 6 });
					for (const ref of [4, 5, 6]) expect((await acked(c, ref))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, malformed)).toEqual([]);
					expect(recoveredFor(c, nulled)).toEqual([]);
					expect(recoveredFor(c, elsewhere)).toEqual([]);
				});

				it('lets a subscribe without a ref take the kept offset without recovering it', async () => {
					const c = await client();
					const single = 'open:refless-single-' + (++nonce);
					const batch = 'open:refless-batch-' + nonce;
					await resume(c, { [single]: 3, [batch]: 3 });
					c.send({ type: 'subscribe', topic: single });
					c.send({ type: 'subscribe-batch', topics: [batch] });
					await landed(c, single);
					await landed(c, batch);
					expect(recoveredFor(c, single), 'nobody could hear the outcome of that gap-fill').toEqual([]);
					expect(recoveredFor(c, batch)).toEqual([]);
					c.send({ type: 'unsubscribe', topic: single });
					c.send({ type: 'unsubscribe', topic: batch });
					c.send({ type: 'subscribe', topic: single, ref: 5 });
					c.send({ type: 'subscribe-batch', topics: [batch], ref: 6 });
					expect((await acked(c, 5))?.parsed.type).toBe('subscribed');
					expect((await acked(c, 6))?.parsed.type).toBe('subscribed');
					expect(recoveredFor(c, single), 'the subscribe without a ref took the offset').toEqual([]);
					expect(recoveredFor(c, batch)).toEqual([]);
				});

				it('defers a topic the connection does not hold to its subscribe, which authorizes and recovers it', async () => {
					const c = await client();
					const echo = await resume(c,
						{ 'private:room-42': 0, 'open:lobby': 5, 'open:single': 6 },
						{ 'private:room-42': 1, 'open:lobby': 2 });
					// Nothing is served or refused yet, and the app hook is not asked:
					// nothing is subscribed on this path.
					expect(echo.seqs).toEqual({});
					expect(echo.epochs).toEqual({});
					expect(deniedMarkers(c)).toEqual({});
					expect(await calls(c), 'a resume frame must not run the app subscribe hook').toEqual([]);
					// The older bundled client's order: the resubscribe follows, with no
					// `recover` of its own. Its authorization decides each topic.
					c.send({ type: 'subscribe-batch', topics: ['private:room-42', 'open:lobby'], ref: 7 });
					const recovered = await c.waitFor((f) => f?.event === 'resume-topics' && f.data?.seqs?.['open:lobby'] !== undefined, 3000);
					expect(recovered, 'the allowed topic is recovered by its subscribe').not.toBeNull();
					expect(recovered.parsed.data.seqs).toEqual({ 'open:lobby': 5 });
					expect(recovered.parsed.data.epochs).toEqual({ 'open:lobby': 2 });
					expect(await c.waitFor((f) => f?.type === 'subscribed' && f.topic === 'open:lobby' && f.ref === 7, 3000)).not.toBeNull();
					expect((await c.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === 'private:room-42', 3000))?.parsed.reason).toBe('FORBIDDEN');
					const order = c.frames.map((raw) => JSON.parse(raw));
					const gapFillAt = order.findIndex((f) => f?.event === 'resume-topics' && f.data?.seqs?.['open:lobby'] !== undefined);
					const ackAt = order.findIndex((f) => f?.type === 'subscribed' && f.topic === 'open:lobby');
					expect(gapFillAt, 'the gap-fill precedes the subscribe ack').toBeLessThan(ackAt);
					expect(order.some((f) => f?.event === 'resume-topics' && f.data?.seqs?.['private:room-42'] !== undefined), 'the refused topic is never recovered').toBe(false);
					// A single subscribe recovers its deferred topic the same way.
					c.send({ type: 'subscribe', topic: 'open:single', ref: 8 });
					const single = await c.waitFor((f) => f?.event === 'resume-topics' && f.data?.seqs?.['open:single'] !== undefined, 3000);
					expect(single?.parsed.data.seqs).toEqual({ 'open:single': 6 });
					expect(await c.waitFor((f) => f?.type === 'subscribed' && f.ref === 8, 3000)).not.toBeNull();
				});

				it('serves a topic the connection holds with its seq and epoch, a name outside the client alphabet included', async () => {
					const c = await client();
					await join(c, 'private:room-7');
					await join(c, CAFE);
					const echo = await resume(c,
						{ 'private:room-7': 3, [CAFE]: 2, 'private:room-8': 4 },
						{ 'private:room-7': 9, 'private:room-8': 9 });
					expect(echo.seqs).toEqual({ 'private:room-7': 3, [CAFE]: 2 });
					expect(echo.epochs).toEqual({ 'private:room-7': 9 });
					expect(echo.sessionId, 'the presented session id still reaches the hook').toMatch(/^session-/);
					expect(deniedMarkers(c)).toEqual({});
					expect(await calls(c)).toEqual([]);
				});

				it('refuses system-topic and malformed names it does not hold, and drops epochs without a seq', async () => {
					const c = await client();
					await join(c, 'open:a');
					const echo = await resume(c,
						{ '__presence:room': 1, 'bad"name': 1, 'open:a': 1 },
						{ '__presence:room': 1, 'bad"name': 1, 'open:a': 6, 'open:epoch-only': 4 });
					expect(echo.seqs).toEqual({ 'open:a': 1 });
					expect(echo.epochs).toEqual({ 'open:a': 6 });
					expect(deniedMarkers(c)).toEqual({ '__presence:room': 'INVALID_TOPIC', 'bad"name': 'INVALID_TOPIC' });
					const order = c.frames.map((raw) => JSON.parse(raw));
					const lastDenied = order.map((f) => f?.event === 'denied').lastIndexOf(true);
					expect(lastDenied).toBeLessThan(order.findIndex((f) => f?.type === 'resumed'));
				});

				it('stops answering a frame whose refusals cut the connection, without calling the hook for it', async () => {
					const c = await client();
					// The in-process surfaces share one fixture module, so the prefix names the surface.
					const prefix = 'cut-' + surface + '-' + String(++nonce).padStart(4, '0') + '-';
					const seqs = {};
					// System-topic keys only: every key refused, in a frame under the 8 KiB
					// control ceiling. Fixed-width session ids keep every frame the same size.
					for (let i = 0; i < 600; i++) seqs['__c' + i] = 0;
					let sent = 0;
					let closedCode = null;
					let ackCount = 0;
					c.ws.on('close', (code) => { closedCode = code; });
					c.ws.on('message', (raw) => { if (raw.toString() === '{"type":"resumed"}') ackCount++; });
					const acks = () => ackCount;
					while (closedCode === null && sent < 200) {
						c.send({ type: 'resume', sessionId: prefix + String(sent).padStart(3, '0'), lastSeenSeqs: seqs });
						sent++;
						const deadline = Date.now() + 3000;
						while (acks() < sent && closedCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
					}
					expect(closedCode, 'the control budget must cut the connection').not.toBeNull();
					const probe = await client();
					probe.send({ type: 'resume-count', prefix });
					const counted = await probe.waitFor((f) => f?.event === 'resume-count' && f.data?.prefix === prefix, 3000);
					// Every frame the client saw answered ran the hook once; the frame
					// that tripped the cut did not run it.
					expect(counted?.parsed.data.count).toBe(acks());
					expect(acks()).toBeLessThan(sent);
				}, 60000);
			} else {
				it('serves any valid topic, held or not, when no authorization is in force', async () => {
					const c = await client();
					const echo = await resume(c, { room: 2, 'room:b': 0 }, { room: 7 });
					expect(echo.seqs).toEqual({ room: 2, 'room:b': 0 });
					expect(echo.epochs).toEqual({ room: 7 });
					expect(deniedMarkers(c)).toEqual({});
				});

				it('serves a plugin channel only to a connection in it, deferring it otherwise', async () => {
					const c = await client();
					const before = await resume(c, { '__group:lobby': 4 });
					expect(before.seqs).toEqual({});
					// Kept for its subscribe, whose landing requires the membership: a
					// subscribe without it is refused and recovers nothing.
					expect(deniedMarkers(c)).toEqual({});
					c.send({ type: 'subscribe', topic: '__group:lobby', ref: 3 });
					expect((await c.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 3, 3000))?.parsed.reason).toBe('FORBIDDEN');
					expect(c.frames.some((raw) => raw.includes('resume-topics') && raw.includes('__group:lobby')), 'no history for a channel it is not in').toBe(false);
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
