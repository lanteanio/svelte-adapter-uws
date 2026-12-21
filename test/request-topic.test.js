import { describe, it, expect, afterEach } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { variantOut } from './fixture/variants.js';

// platform.requestTopic: broadcast a request to every subscriber of a topic and
// aggregate per-subscriber replies, with partial success (a non-replying
// subscriber times out into an error entry). Exercised over a real uWS server.
const describeUWS = hasUWS ? describe : describe.skip;

let server;

/** Connect a ws client, subscribe it to `topic`, and (optionally) auto-reply to requests. */
async function connectSubscribed(url, topic, autoReply) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
	ws.on('message', (raw) => {
		let msg;
		try { msg = JSON.parse(raw.toString()); } catch { return; }
		if (msg.type === 'request' && autoReply) {
			const out = autoReply(msg);
			if (out !== undefined) ws.send(JSON.stringify({ type: 'reply', ref: msg.ref, data: out }));
			// returning undefined = never reply -> the server-side request times out
		}
	});
	ws.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
	await new Promise((resolve) => {
		const h = (raw) => {
			let m;
			try { m = JSON.parse(raw.toString()); } catch { return; }
			if (m.type === 'subscribed' && m.topic === topic) { ws.off('message', h); resolve(); }
		};
		ws.on('message', h);
	});
	return ws;
}

describeUWS('platform.requestTopic', () => {
	afterEach(async () => {
		await server?.close();
		server = null;
	});

	it('fans out to every subscriber and aggregates replies (partial success)', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer();
		const a = await connectSubscribed(server.wsUrl, 'room', (m) => ({ from: 'a', echo: m.data }));
		const b = await connectSubscribed(server.wsUrl, 'room', () => undefined); // never replies -> timeout

		const results = await server.platform.requestTopic('room', 'ping', { n: 1 }, { timeoutMs: 200 });
		expect(results).toHaveLength(2);
		const ok = results.filter((r) => r.ok);
		const bad = results.filter((r) => !r.ok);
		expect(ok).toHaveLength(1);
		expect(ok[0].reply).toEqual({ from: 'a', echo: { n: 1 } });
		expect(bad).toHaveLength(1);
		expect(bad[0].error).toMatch(/timed out/i);

		a.close();
		b.close();
	});

	it('returns an empty array when no socket subscribes the topic', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer();
		expect(await server.platform.requestTopic('nobody', 'ping', {})).toEqual([]);
	});
});

async function bootBuiltRequestSurface() {
	const runtime = await startRealRuntime();
	const path = (file) => new URL('./fixture/' + variantOut('default') + '/handler/' + file, import.meta.url).href;
	try {
		const { platform } = await import(path('platform.js'));
		const { deliveryAuthorization } = await import(path('delivery-authorization.js'));
		return {
			platform,
			wsUrl: runtime.wsUrl,
			async stop() {
				deliveryAuthorization.reset();
				await runtime.stop();
			}
		};
	} catch (error) {
		await runtime.stop();
		throw error;
	}
}

const requestPolicySurfaces = [
	...(hasUWS ? [
		['built production', bootBuiltRequestSurface],
		['createTestServer', async () => {
			const { createTestServer } = await import('../src/testing.js');
			const instance = await createTestServer();
			return { platform: instance.platform, wsUrl: instance.wsUrl, stop: () => instance.close() };
		}]
	] : []),
	['Vite dev', async () => {
		let platform;
		const dev = await bootViteDev({
			pluginOptions: { allowedOrigins: '*' },
			handler: { init(context) { platform = context.platform; } }
		});
		return {
			get platform() { return platform; },
			wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws',
			stop: () => dev.close()
		};
	}]
];

it.each(requestPolicySurfaces)('keeps request delivery addresses on %s', async (_surface, boot) => {
	const instance = await boot();
	let peer;
	let release;
	const held = new Promise((resolve) => { release = resolve; });
	let deferred;
	const topic = 'room:request-review';
	const data = { document: 'meeting notes' };
	const seen = [];
	try {
		peer = await connectRealClient(instance.wsUrl);
		peer.send({ type: 'subscribe', topic, ref: 1 });
		expect(await peer.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 1, 2000)).not.toBeNull();

		const { platform } = instance;
		let socket;
		platform.forEachSubscriber(topic, (ws) => { socket = ws; });
		expect(socket).toBeDefined();
		platform.authorizeDelivery((ws, delivery) => {
			if (delivery.kind === 'request') seen.push(delivery);
			if (delivery.event === 'prepare-review' && deferred === undefined) {
				deferred = Promise.all([
					platform.requestTopic(topic, 'topic-held', data),
					platform.request(ws, 'direct-held', data)
				]).catch((error) => error);
				return held;
			}
			return true;
		});

		async function reply(event) {
			const frame = await peer.waitFor((frame) => frame?.type === 'request' && frame.event === event, 2000);
			expect(frame?.parsed).toEqual({ type: 'request', ref: expect.any(Number), event, data });
			peer.send({ type: 'reply', ref: frame.parsed.ref, data: event });
		}

		const immediate = Promise.all([
			platform.requestTopic(topic, 'topic-now', data),
			platform.request(socket, 'direct-now', data)
		]).catch((error) => error);
		await reply('topic-now');
		await reply('direct-now');
		expect(await immediate).toEqual([[{ ok: true, reply: 'topic-now' }], 'direct-now']);

		platform.send(socket, topic, 'prepare-review', data);
		expect(deferred).toBeDefined();
		expect(seen.map(({ event }) => event)).toEqual(['topic-now', 'direct-now']);
		release(true);
		await reply('topic-held');
		await reply('direct-held');
		expect(await deferred).toEqual([[{ ok: true, reply: 'topic-held' }], 'direct-held']);
		expect(seen).toEqual([
			{ topic, event: 'topic-now', data, binary: false, kind: 'request' },
			{ topic: null, event: 'direct-now', data, binary: false, kind: 'request' },
			{ topic, event: 'topic-held', data, binary: false, kind: 'request' },
			{ topic: null, event: 'direct-held', data, binary: false, kind: 'request' }
		]);
		const events = peer.frames.map((raw) => JSON.parse(raw).event);
		expect(events.filter((event) => ['prepare-review', 'topic-held', 'direct-held'].includes(event)))
			.toEqual(['prepare-review', 'topic-held', 'direct-held']);
	} finally {
		release(true);
		peer?.close();
		await instance.stop();
	}
}, REAL_BOOT_BUDGET_MS + 10_000);

it.each(requestPolicySurfaces)('returns the replies at the deadline although one subscriber is silent on %s', async (_surface, boot) => {
	const instance = await boot();
	const topic = 'room:silent';
	const peers = [];
	try {
		peers.push(await connectSubscribed(instance.wsUrl, topic, () => 'here'));
		peers.push(await connectSubscribed(instance.wsUrl, topic, () => undefined));
		const sockets = [];
		instance.platform.forEachSubscriber(topic, (ws) => { sockets.push(ws); });

		// Plain requests started first share the 250 ms tick these deadlines round to.
		const order = [];
		const plain = Promise.allSettled(sockets.map((ws) => instance.platform.request(ws, 'plain', null, { timeoutMs: 740 })))
			.then(() => { order.push('plain'); });
		const results = await instance.platform.requestTopic(topic, 'ask', null, { timeoutMs: 510 });
		order.push('topic');
		const returned = results.splice(0);
		await plain;
		expect(results, 'late answers stay out of the returned array').toEqual([]);
		expect(returned.map((result) => result.ok ? result.reply : result.error).sort()).toEqual(['here', expect.stringMatching(/^request timed out/)]);
		expect(order).toEqual(['topic', 'plain']);
	} finally {
		for (const peer of peers) peer.close();
		await instance.stop();
	}
}, REAL_BOOT_BUDGET_MS + 10_000);
