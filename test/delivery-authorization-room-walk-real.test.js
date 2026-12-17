// An authorized publish on the production runtime walks the topic's room, not
// every open socket, and the policy still decides each recipient: a refused
// member and a refused raw native subscriber receive nothing.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';

const suite = hasUWS ? describe : describe.skip;

suite('authorized publish walks the room on the production runtime', () => {
	let server;
	let platform;
	let connections;
	let deliveryAuthorization;
	let serial = 0;
	const clients = [];

	beforeAll(async () => {
		server = await startRealRuntime();
		const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
		({ platform } = await import(pathToFileURL(path.join(built, 'platform.js')).href));
		({ wsConnections: connections } = await import(pathToFileURL(path.join(built, 'state.js')).href));
		({ deliveryAuthorization } = await import(pathToFileURL(path.join(built, 'delivery-authorization.js')).href));
	}, 400000);

	afterAll(async () => {
		deliveryAuthorization?.reset();
		for (const client of clients) client.close();
		await server?.stop();
	});

	async function connect(topics) {
		const token = 'room-walk-' + ++serial;
		const client = await connectRealClient(server.wsUrl, { headers: { cookie: 'token=' + token, 'x-token': token } });
		clients.push(client);
		expect(await client.waitFor((f) => f?.type === 'welcome', 2000)).not.toBeNull();
		const socket = [...connections].find((ws) => ws.getUserData().token === token);
		expect(socket).toBeDefined();
		for (const [i, topic] of topics.entries()) {
			client.send({ type: 'subscribe', topic, ref: i + 1 });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === i + 1, 2000)).not.toBeNull();
		}
		return { client, socket };
	}

	function countChecks(socket, topic) {
		const native = socket.isSubscribed;
		const counter = { calls: 0, restore() { delete socket.isSubscribed; } };
		socket.isSubscribed = function (t) {
			if (t === topic) counter.calls++;
			return native.call(this, t);
		};
		return counter;
	}

	it('checks only room members and lets the policy refuse each recipient', async () => {
		const topic = 'room-walk-topic-' + ++serial;
		const member = await connect([topic]);
		const refused = await connect([topic]);
		const bystanders = [];
		for (let i = 0; i < 4; i++) bystanders.push(await connect(['elsewhere-' + i]));
		const checks = bystanders.map((b) => countChecks(b.socket, topic));
		const decided = [];
		platform.authorizeDelivery((ws, delivery) => {
			if (delivery.topic === topic) decided.push(ws);
			return ws !== refused.socket;
		});
		try {
			platform.publish(topic, 'tick', { n: 1 });
			expect(await member.client.waitFor((f) => f?.topic === topic && f.event === 'tick', 2000)).not.toBeNull();
			expect(checks.map((c) => c.calls)).toEqual([0, 0, 0, 0]);
			expect(decided).toHaveLength(2);
			expect(decided).toContain(refused.socket);
			await new Promise((r) => setTimeout(r, 100));
			expect(refused.client.frames.some((raw) => raw.includes('"tick"'))).toBe(false);

			// A raw native subscriber is outside the room index: the walk falls back
			// to it, and the policy still refuses it.
			bystanders[0].socket.subscribe(topic);
			bystanders[1].socket.subscribe(topic);
			const rawRefused = bystanders[1].socket;
			deliveryAuthorization.reset();
			platform.authorizeDelivery((ws) => ws !== refused.socket && ws !== rawRefused);
			platform.publish(topic, 'tock', { n: 2 });
			expect(await member.client.waitFor((f) => f?.topic === topic && f.event === 'tock', 2000)).not.toBeNull();
			expect(await bystanders[0].client.waitFor((f) => f?.topic === topic && f.event === 'tock', 2000)).not.toBeNull();
			await new Promise((r) => setTimeout(r, 100));
			expect(bystanders[1].client.frames.some((raw) => raw.includes('"tock"'))).toBe(false);
			expect(refused.client.frames.some((raw) => raw.includes('"tock"'))).toBe(false);
		} finally {
			for (const c of checks) c.restore();
			deliveryAuthorization.reset();
		}
	}, 30000);
});
