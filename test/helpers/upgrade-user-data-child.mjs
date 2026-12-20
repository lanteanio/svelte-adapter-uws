import assert from 'node:assert/strict';
import { once } from 'node:events';
import { startRealRuntime, connectRealClient } from './real-runtime.js';
import { createReuseHandler } from '../fixture/src/reuse-data-handler.js';
const [surface, mode] = process.argv.slice(2);
let server;
if (surface === 'production') server = await startRealRuntime({ variant: 'reusedata' });
else if (surface === 'testing') {
	const { createTestServer } = await import('../../src/testing.js');
	const harness = await createTestServer({ authorizeWireSubscribe: false, handler: createReuseHandler() });
	server = { wsUrl: harness.wsUrl, stop: () => harness.close() };
} else {
	const { bootViteDev } = await import('./vite-dev.js');
	const dev = await bootViteDev({ pluginOptions: { authorizeWireSubscribe: false }, handler: createReuseHandler() });
	server = { wsUrl: `ws://127.0.0.1:${dev.port}/ws`, stop: () => dev.close() };
}
let first, second, third;
try {
	first = await connectRealClient(server.wsUrl);
	const initial = await first.waitFor(frame => frame?.topic === 'probe');
	assert.ok(initial, 'first connection answered');
	assert.equal(initial.parsed.data.first, true);
	second = await connectRealClient(server.wsUrl, { headers: { 'x-reuse-data': mode } });
	const answer = await second.waitFor(frame => frame?.topic === 'probe');
	assert.ok(answer, 'reused-data connection answered');
	if (mode === 'application-fields') {
		assert.ok(second.responseHeaders, 'opening handshake recorded');
		assert.equal(second.responseHeaders['x-application-metadata'], undefined);
	}
	if (mode === 'proto-object' || mode === 'proto-null' || mode === 'native-methods') {
		const expectedUserId = mode === 'proto-object' ? 'u' : mode === 'proto-null' ? 'u2' : 'u3';
		assert.deepEqual(answer.parsed.data, {
			userId: expectedUserId,
			ownProto: false,
			hasX: false,
			ownUnsubscribe: false,
			ownSend: false,
			ownGetUserData: false,
			endEnumerable: false,
			protoSend: surface === 'vite' ? 'undefined' : 'function',
			protoGetUserData: surface === 'vite' ? 'undefined' : 'function',
			wsSend: 'function',
			wsEnd: 'function',
			wsUnsubscribe: 'function',
			wsGetUserData: 'function'
		});
		if (mode === 'native-methods') {
			second.send({ type: 'subscribe', topic: 'a', ref: 'r1' });
			const subAck = await second.waitFor(frame => frame?.type === 'subscribed' && frame?.topic === 'a' && frame?.ref === 'r1', 2000);
			assert.ok(subAck, 'subscribed ack arrived');
			second.send({ type: 'unsubscribe', topic: 'a' });
			const unsubAck = await second.waitFor(frame => frame?.topic === 'probe' && frame?.event === 'unsubscribed' && frame?.data?.topic === 'a', 2000);
			assert.ok(unsubAck, 'unsubscribe completed without throwing');
			const closed = once(second.ws, 'close');
			second.send({ type: 'close-me' });
			const [code, reason] = await closed;
			assert.equal(code, 1000, 'ws.end closed socket cleanly');
			assert.equal(Buffer.from(reason).toString('utf8'), 'ended-cleanly');
		}
		third = await connectRealClient(server.wsUrl);
		const followup = await third.waitFor(frame => frame?.topic === 'probe', 2000);
		assert.ok(followup, 'server survived for subsequent connection');
		assert.equal(followup.parsed.data.application, 'kept');
	} else {
		assert.deepEqual(answer.parsed.data, {
			first: false, application: 'kept', symbol: 'symbol-kept',
			...(mode === 'spread' ? { additional: 'kept' } : {}),
			...(mode === 'reserved' ? { ownReserved: false, nested: 'ordinary nested value', send: 'function' } : {}),
			...(mode === 'application-fields' ? {
				metadata: true, resume: 'saved', nestedData: { label: 'nested' },
				storedHeaders: { 'x-application-metadata': 'stored' }
			} : {}),
			freshPlatform: true, freshSession: true, staleMembership: false, staleCaps: false, originalMembership: true
		});
	}
	console.log('USER_DATA_COPY_OK');
} finally { first?.close(); second?.close(); third?.close(); await server.stop(); }
