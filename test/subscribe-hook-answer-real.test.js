// What a subscribe frame gets for each answer an application's subscription
// hook can give, one topic at a time and in a batch, on every server surface.

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import * as handler from './fixture/src/hooks.ws.changing-subscribe-hooks.js';

const outcomes = { true: 'ok', null: 'ok', undefined: 'ok', false: 'FORBIDDEN', reason: 'NOT_YOURS' };
const unreadable = Object.keys(handler.answers).filter((name) => !(name in outcomes));

const boot = {
	async built() {
		const runtime = await startRealRuntime({ variant: 'changingsubhooks' });
		return { url: runtime.wsUrl, close: () => runtime.stop() };
	},
	async 'test server'() {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, close: () => server.close() };
	},
	async 'vite dev'() {
		const vite = await bootViteDev({ handler, preserveHandler: true, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + vite.port + '/ws', close: vite.close };
	}
};

let ref = 0;
describe.each(Object.keys(boot))('a subscription hook answer on %s', (surface) => {
	describe.skipIf(surface !== 'vite dev' && !hasUWS)('is read so that', () => {
		let server;
		let client;
		/** @type {any[]} */
		let events = [];
		let dispose;

		beforeAll(async () => {
			dispose = setOperationalEventSink((record) => { events.push(record); });
			server = await boot[surface]();
			client = await connectRealClient(server.url);
		}, 400000);
		afterAll(async () => { client?.close(); await server?.close(); dispose?.(); });
		afterEach(() => { events = []; client.frames.length = 0; });

		/** Export the hook under test. @param {string} [batch] */
		async function use(batch) {
			client.frames.length = 0;
			client.send({ answers: true, batch });
			expect(await client.waitFor((f) => f?.event === 'ready', 5000)).not.toBeNull();
		}

		/** Ask for fresh topics named after their answers, in one frame each or in one batch. */
		async function ask(names, together) {
			const id = ++ref;
			const topics = names.map((name) => name + '#' + id);
			if (together) client.send({ type: 'subscribe-batch', topics, ref: id });
			else for (const topic of topics) client.send({ type: 'subscribe', topic, ref: id });
			const result = {};
			for (const [i, topic] of topics.entries()) {
				const answer = await client.waitFor((f) => f?.ref === id && f.topic === topic, 5000);
				result[names[i]] = answer?.parsed.type === 'subscribed' ? 'ok' : answer?.parsed.reason;
			}
			return { result, topics };
		}

		const all = (names, outcome) => Object.fromEntries(names.map((name) => [name, outcome]));

		it.each([['subscribe'], ['subscribeBatch', 'by topic']])('%s allows true, null and undefined, refuses false and strings, and refuses the rest as a fault', async (_hook, batch) => {
			await use(batch);
			const names = [...Object.keys(outcomes), ...unreadable];
			// `subscribe` may return a promise for its answer, a value in the batch may not.
			const expected = { ...outcomes, ...all(unreadable, 'INTERNAL_ERROR'), ...(batch ? {} : { promise: 'FORBIDDEN' }) };
			for (const together of [false, true]) {
				const { result, topics } = await ask(names, together);
				expect(result).toEqual(expected);

				// The first topic is allowed and published last, so its event ends the wait.
				client.send({ publish: [...topics].reverse() });
				expect(await client.waitFor((f) => f?.topic === topics[0] && f.event === 'event', 5000)).not.toBeNull();
				const received = client.frames.map((f) => JSON.parse(f)).filter((f) => f.event === 'event' && topics.includes(f.topic));
				expect(received.map((f) => f.topic).sort()).toEqual(topics.filter((_, i) => expected[names[i]] === 'ok').sort());
			}
		});

		it.each(['false', 'true', 'string', 'number', 'error', 'array', 'Map', 'emptied array'])('subscribeBatch grants nothing when it answers with %s', async (batch) => {
			await use(batch);
			for (const together of [false, true]) {
				expect((await ask(['a', 'b'], together)).result).toEqual(all(['a', 'b'], 'INTERNAL_ERROR'));
			}
		});

		it.each(['undefined', 'null', '{}', 'Object.create(null)'])('subscribeBatch grants the batch when it answers with %s', async (batch) => {
			await use(batch);
			for (const together of [false, true]) {
				expect((await ask(['a', 'b'], together)).result).toEqual(all(['a', 'b'], 'ok'));
			}
			expect(events).toEqual([]);
		});

		it('names the type of an unreadable answer once per hook, without its content or the topic', async () => {
			for (const [batch, name, errorId, event, type] of [
				[undefined, '403', 'ADAPTER-ERR-SUBSCRIBE-HOOK', 'subscribe.hook-failed', 'a number'],
				[undefined, 'error', 'ADAPTER-ERR-SUBSCRIBE-HOOK', 'subscribe.hook-failed', 'an object'],
				['by topic', 'symbol', 'ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT', 'subscribe.batch-result-read-failed', 'a symbol'],
				['array', 'private', 'ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT', 'subscribe.batch-result-read-failed', 'an array']
			]) {
				events = [];
				await use(batch);
				await ask([name], false);
				await ask([name], true);
				expect(events).toEqual([expect.objectContaining({ event, attributes: { errorId } })]);
				expect(events[0].message).toContain(type);
				expect(events[0].message).toMatch(batch === 'array' ? /Return a plain object/ : /Return false or a reason string to refuse, and true, null or undefined to allow\.$/);
				expect(events[0].message).not.toMatch(/secret|NOT_YOURS|private|403|#/);
			}
		});
	});
});
