import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestServer } from '../src/testing.js';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { createEnvelopeNameProbe } from './fixture/src/hooks.ws.envelope-names.js';

const cases = ['publish', 'send', 'coalesced'].flatMap(method =>
	['topic', 'event'].flatMap(field =>
		['number', 'boolean', 'null', 'undefined', 'bigint', 'symbol', 'array', 'boxed', 'object', 'proxy', 'quote'].map(kind => ({ method, field, kind, reentrant: false }))));
cases.push(...['topic', 'event'].map(field => ({ method: 'publish', field, kind: 'number', reentrant: true })));
let nonce = 0;
for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS ? describe : describe.skip)('primitive envelope names on ' + surface, () => {
		let server;
		beforeAll(async () => {
			if (surface === 'built') server = await startRealRuntime({ variant: 'envelopenames' });
			else if (surface === 'testing') {
				const test = await createTestServer({ handler: createEnvelopeNameProbe() });
				server = { wsUrl: test.wsUrl, stop: test.close };
			} else {
				const dev = await bootViteDev({ handler: createEnvelopeNameProbe(), pluginOptions: { allowedOrigins: '*', upgradeRateLimit: 1000 } });
				server = { wsUrl: `ws://127.0.0.1:${dev.port}/ws`, stop: dev.close };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });
		const surfaceCases = surface === 'vite'
			? [...cases, ...['topic', 'event'].flatMap(field => ['backslash', 'control'].map(kind => ({ method: 'coalesced', field, kind, reentrant: false })))]
			: cases;
		it.each(surfaceCases)('$method refuses $kind $field before delivery or replacement, deciding=$reentrant', async values => {
			const client = await connectRealClient(server.wsUrl);
			const id = ++nonce;
			try {
				client.send({ ...values, nonce: id });
				const reply = await client.waitFor(frame => frame?.event === 'name-report' && frame.data?.nonce === id, 3000);
				expect(reply, 'the ordered report must arrive after retained work').not.toBeNull();
				const invalidString = ['quote', 'backslash', 'control'].includes(values.kind);
				expect(reply.parsed.data).toEqual({ nonce: id, typeError: !invalidString, errorName: invalidString ? 'Error' : 'TypeError', coercions: 0 });
				const valuesSeen = client.frames.map(frame => JSON.parse(frame)).filter(frame => frame.data?.nonce === id && frame.data?.value).map(frame => frame.data.value);
				expect(valuesSeen).toEqual(values.method === 'coalesced' ? ['warm', 'original'] : ['warm']);
			} finally { client.close(); }
		});
	});
}
