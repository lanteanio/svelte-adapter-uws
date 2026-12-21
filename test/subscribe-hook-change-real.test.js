// What a subscribe frame does when the application's subscription hooks change
// before it is answered, on a connection that needs server grants.

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as changing from './fixture/src/hooks.ws.changing-subscribe-hooks.js';

const REFUSED = 'FORBIDDEN';

async function boot(surface, handler, options) {
	if (surface === 'built') {
		const runtime = await startRealRuntime({ variant: 'changingsubhooks', env: { ORIGIN: undefined, TRUSTED_PROXIES: undefined, CLUSTER_WORKERS: undefined } });
		return { url: runtime.wsUrl, close: () => runtime.stop() };
	}
	if (surface === 'vite dev') {
		const vite = await bootViteDev({ handler, preserveHandler: true, pluginOptions: { allowedOrigins: '*', ...options } });
		return { url: 'ws://127.0.0.1:' + vite.port + '/ws', close: vite.close };
	}
	const { createTestServer } = await import('../src/testing.js');
	const test = await createTestServer({ handler, ...options });
	return { url: test.wsUrl, close: () => test.close() };
}

let ref = 0;
/** Subscribe with a recovery offset; answers per topic: 'ok' or the refusal reason. */
async function ask(client, topics) {
	const id = ++ref;
	const recover = Object.fromEntries(topics.map((topic) => [topic, { offset: 0 }]));
	client.send(topics.length === 1
		? { type: 'subscribe', topic: topics[0], ref: id, recover: recover[topics[0]] }
		: { type: 'subscribe-batch', topics, ref: id, recover });
	return Promise.all(topics.map(async (topic) => {
		const answer = await client.waitFor((f) => f?.ref === id && f.topic === topic, 5000);
		return answer?.parsed.type === 'subscribed' ? 'ok' : answer?.parsed.reason;
	}));
}

const recovered = (client) => client.frames.map((f) => { try { return JSON.parse(f); } catch { return null; } })
	.filter((f) => f?.event === 'recovered').flatMap((f) => f.data);

const changes = [
	['subscribe is removed while it decides', { hook: 'subscribe', stage: 'hook', next: 'none' }, REFUSED],
	['subscribeBatch is removed while it decides', { hook: 'subscribeBatch', stage: 'hook', next: 'none' }, REFUSED],
	['a plugin subscribeBatch masks it while it decides', { hook: 'subscribe', stage: 'hook', next: 'plugin batch' }, REFUSED],
	['it is removed before a prefix gate lets it decide', { hook: 'subscribe', stage: 'gate', next: 'none' }, REFUSED],
	['it is removed during the recovery', { hook: 'subscribe', stage: 'resume', next: 'none' }, REFUSED, true],
	['another application hook replaces it while it decides', { hook: 'subscribe', stage: 'hook', next: 'other' }, 'ok', true],
	['another application hook replaces it before a prefix gate lets it decide', { hook: 'subscribe', stage: 'gate', next: 'other' }, 'ok', true],
	['nothing changes', { hook: 'subscribeBatch' }, 'ok', true]
];

for (const surface of ['built', 'test server', 'vite dev']) {
	describe.skipIf(surface !== 'vite dev' && !hasUWS)('a changing subscription hook on ' + surface, () => {
		let server = null;
		let client = null;

		beforeAll(async () => {
			server = await boot(surface, changing);
			client = await connectRealClient(server.url);
		}, 400000);
		afterAll(async () => { client?.close(); await server?.close(); });

		it.each(changes)('answers single and batch alike when %s', async (_name, plan, outcome, history = false) => {
			const gate = '@' + surface.replace(' ', '-') + '/';
			const topic = (plan.stage === 'gate' ? gate : 'private:') + ref;
			for (const topics of [[topic + ':single'], ['granted', topic + ':batch']]) {
				client.frames.length = 0;
				client.send({ ...plan, gate });
				expect(await client.waitFor((f) => f?.event === 'ready')).not.toBeNull();
				expect(await ask(client, topics)).toEqual(topics.map((name) => name === 'granted' ? 'ok' : outcome));
				// History goes out only for a topic that was allowed when it was read.
				expect(recovered(client).sort()).toEqual(topics.filter((name) => name === 'granted' || history).sort());
			}
		});
	});
}

for (const surface of ['test server', 'vite dev']) {
	describe.skipIf(surface !== 'vite dev' && !hasUWS)('a handler object on ' + surface, () => {
		let server = null;
		let client = null;

		async function start(handler, options) {
			server = await boot(surface, handler, options);
			client = await connectRealClient(server.url);
		}
		afterEach(async () => { client?.close(); await server?.close(); server = client = null; });

		it.each(['subscribe', 'subscribeBatch'])('asks the %s hook it read even if the getter answers differently next time', async (name) => {
			let reads = 0;
			const deny = name === 'subscribe' ? () => 'NOT_YOURS' : (_ws, topics) => Object.fromEntries(topics.map((topic) => [topic, 'NOT_YOURS']));
			await start({ upgrade: () => ({}), get [name]() { return reads++ % 2 === 0 ? deny : undefined; } });
			for (const topics of [['a'], ['b', 'c']]) {
				reads = 0;
				expect(await ask(client, topics)).toEqual(topics.map(() => 'NOT_YOURS'));
			}
		});

		it('keeps accepting a getter that returns a new function every time', async () => {
			await start({ upgrade: () => ({}), resume() {}, allowed: 'mine:', get subscribe() { return (_ws, topic) => topic.startsWith(this.allowed) || 'NOT_YOURS'; } });
			expect(await ask(client, ['mine:a'])).toEqual(['ok']);
			expect(await ask(client, ['mine:b', 'theirs'])).toEqual(['ok', 'NOT_YOURS']);
		});

		it('calls a hook as a method of its handler', async () => {
			await start({ upgrade: () => ({}), allowed: 'mine:', subscribe(_ws, topic) { return topic.startsWith(this.allowed) || 'NOT_YOURS'; } });
			expect(await ask(client, ['mine:a'])).toEqual(['ok']);
			expect(await ask(client, ['mine:b', 'theirs'])).toEqual(['ok', 'NOT_YOURS']);
		});

		it('needs no grant for a removed hook when every topic is public', async () => {
			const handler = { upgrade: () => ({}) };
			await start(handler, { authorizeWireSubscribe: false });
			for (const topics of [['a'], ['b', 'c']]) {
				handler.subscribe = async () => { delete handler.subscribe; };
				expect(await ask(client, topics)).toEqual(topics.map(() => 'ok'));
			}
		});
	});
}
