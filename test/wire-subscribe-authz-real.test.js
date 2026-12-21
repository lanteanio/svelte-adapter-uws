// Wire-subscribe authorization, driven against the REAL built runtime.
//
// Why a second suite for this: the existing wire-subscribe-authz suite boots
// src/testing.js, a separate hand-written mirror of the runtime, so deleting
// the production gate in src/runtime/handler.js leaves that suite fully green.
// This one boots the built handler with the flag baked in by the adapter at
// build time, so it is the only place the whole path - user config, option
// serialization, build-time placeholder, runtime arming, and the actual denial
// branch - is exercised end to end, and the only one that fails if any hop of
// it breaks.
//
// The built variants export upgrade with plugin side-effect hooks, exercising
// the implicit grant requirement alongside the explicit option and mixed shapes.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { markSideEffectHooks } from '../src/subscriptions.js';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS.each([{ variant: 'grant' }, { variant: 'upgradegrant' }, { variant: 'mixedsubhooks' }])('wire-subscribe authorization (built runtime, $variant)', ({ variant }) => {
	/** @type {Awaited<ReturnType<typeof startRealRuntime>> | null} */
	let server = null;
	/** @type {Awaited<ReturnType<typeof connectRealClient>>[]} */
	const clients = [];

	beforeAll(async () => {
		server = await startRealRuntime({
			variant,
			env: { ORIGIN: undefined, TRUSTED_PROXIES: undefined, CLUSTER_WORKERS: undefined }
		});
	}, 400000);

	afterAll(async () => {
		for (const c of clients) c.close();
		await server?.stop();
	});

	async function client() {
		const c = await connectRealClient(server.wsUrl);
		clients.push(c);
		return c;
	}

	it('denies a wire subscribe to a topic the server never granted', async () => {
		const bob = await client();
		bob.send({ type: 'subscribe', topic: 'room-42', ref: 1 });

		const denied = await bob.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === 'room-42');
		expect(denied, 'an ungranted wire subscribe must be denied').not.toBeNull();
		expect(denied.parsed).toMatchObject({
			type: 'subscribe-denied',
			topic: 'room-42',
			ref: 1,
			reason: 'FORBIDDEN'
		});
		// ... and no ack for the same topic arrived alongside the denial.
		expect(await bob.waitFor((f) => f?.type === 'subscribed' && f.topic === 'room-42', 100)).toBeNull();
	});

	it('admits a wire subscribe to a topic the server granted on that connection', async () => {
		const alice = await client();
		alice.send({ type: 'grant', topic: 'room-42' });
		const granted = await alice.waitFor((f) => f?.event === 'granted');
		expect(granted, 'server-side platform.subscribe should have reported back').not.toBeNull();

		alice.send({ type: 'subscribe', topic: 'room-42', ref: 7 });
		const ack = await alice.waitFor((f) => f?.type === 'subscribed' && f.topic === 'room-42');
		expect(ack, 'a granted topic must still be subscribable on the wire').not.toBeNull();
		expect(ack.parsed).toMatchObject({ type: 'subscribed', topic: 'room-42', ref: 7 });
	});

	it('applies the built option to every topic in subscribe-batch', async () => {
		const dave = await client();
		dave.send({ type: 'grant', topic: 'allowed:batch' });
		expect(await dave.waitFor((f) => f?.event === 'granted' && f?.data?.topic === 'allowed:batch')).not.toBeNull();

		const allowed = dave.waitFor(
			(f) => f?.type === 'subscribed' && f.topic === 'allowed:batch' && f.ref === 11
		);
		const denied = dave.waitFor(
			(f) => f?.type === 'subscribe-denied' && f.topic === 'denied:batch' && f.ref === 11
		);
		dave.send({
			type: 'subscribe-batch',
			topics: ['allowed:batch', 'denied:batch'],
			ref: 11
		});

		const [allowedFrame, deniedFrame] = await Promise.all([allowed, denied]);
		expect(allowedFrame?.parsed).toMatchObject({
			type: 'subscribed',
			topic: 'allowed:batch',
			ref: 11
		});
		expect(deniedFrame?.parsed).toMatchObject({
			type: 'subscribe-denied',
			topic: 'denied:batch',
			ref: 11,
			reason: 'FORBIDDEN'
		});
	});

	it('scopes the grant to one connection - another connection is still denied', async () => {
		// Guards against a gate that arms globally rather than per connection:
		// alice was granted room-42 by the test above, and that must not admit
		// carol.
		const carol = await client();
		carol.send({ type: 'subscribe', topic: 'room-42', ref: 3 });

		const denied = await carol.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === 'room-42');
		expect(denied, "another connection's grant must not admit this one").not.toBeNull();
		expect(denied.parsed.reason).toBe('FORBIDDEN');
	});
});

describeUWS('strict hybrid wire-subscribe authorization (built runtime)', () => {
	/** @type {Awaited<ReturnType<typeof startRealRuntime>> | null} */
	let server = null;
	/** @type {Awaited<ReturnType<typeof connectRealClient>> | null} */
	let client = null;

	beforeAll(async () => {
		server = await startRealRuntime({
			variant: 'strictgrant',
			env: { ORIGIN: undefined, TRUSTED_PROXIES: undefined, CLUSTER_WORKERS: undefined }
		});
		client = await connectRealClient(server.wsUrl);
	}, 400000);

	afterAll(async () => {
		client?.close();
		await server?.stop();
	});

	it('does not let a permissive application hook replace the tenant grant', async () => {
		client.send({ type: 'subscribe', topic: '@t/victim/secret', ref: 41 });
		const denied = await client.waitFor(
			(f) => f?.type === 'subscribe-denied' && f.topic === '@t/victim/secret'
		);
		expect(denied?.parsed).toMatchObject({
			type: 'subscribe-denied',
			topic: '@t/victim/secret',
			ref: 41,
			reason: 'FORBIDDEN'
		});

		client.send({ type: 'grant', topic: '@t/own/secret' });
		expect(await client.waitFor(
			(f) => f?.event === 'granted' && f?.data?.topic === '@t/own/secret'
		)).not.toBeNull();
		client.send({ type: 'subscribe', topic: '@t/own/secret', ref: 42 });
		expect((await client.waitFor(
			(f) => f?.type === 'subscribed' && f.topic === '@t/own/secret'
		))?.parsed).toMatchObject({ type: 'subscribed', ref: 42 });
	});
});

describe('mixed application/plugin subscribe hooks (Vite dev)', () => {
	it('refuses ungranted single and batch subscribes when a marked plugin subscribeBatch masks an app subscribe hook', async () => {
		let appSubscribeCalls = 0;
		const pluginHooks = markSideEffectHooks({ subscribeBatch() { return {}; } }, ['subscribeBatch']);
		const server = await bootViteDev({
			pluginOptions: { allowedOrigins: '*' },
			handler: {
				upgrade: () => ({ id: 1 }),
				async open(ws, { platform }) {
					await platform.subscribe(ws, 'granted:vite');
				},
				subscribe() {
					appSubscribeCalls++;
					return 'FORBIDDEN';
				},
				subscribeBatch: pluginHooks.subscribeBatch
			}
		});
		const client = await connectRealClient('ws://127.0.0.1:' + server.port + '/ws');
		try {
			client.send({ type: 'subscribe', topic: 'private:single', ref: 1 });
			const singleDenied = await client.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 1);
			expect(singleDenied?.parsed).toMatchObject({
				type: 'subscribe-denied',
				topic: 'private:single',
				ref: 1,
				reason: 'FORBIDDEN'
			});

			const batchAllowed = client.waitFor((f) => f?.type === 'subscribed' && f.topic === 'granted:vite' && f.ref === 2);
			const batchDenied = client.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === 'private:batch' && f.ref === 2);
			client.send({ type: 'subscribe-batch', topics: ['granted:vite', 'private:batch'], ref: 2 });
			const [allowedFrame, deniedFrame] = await Promise.all([batchAllowed, batchDenied]);
			expect(allowedFrame?.parsed).toMatchObject({ type: 'subscribed', topic: 'granted:vite', ref: 2 });
			expect(deniedFrame?.parsed).toMatchObject({
				type: 'subscribe-denied',
				topic: 'private:batch',
				ref: 2,
				reason: 'FORBIDDEN'
			});
			expect(appSubscribeCalls).toBe(0);
		} finally {
			client.close();
			await server.close();
		}
	});
});
