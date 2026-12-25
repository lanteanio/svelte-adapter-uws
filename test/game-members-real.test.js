// A game publish reaches whoever is on the topic when it goes out: a member who
// joins while the publish waits for the delivery policy, and a socket that joined
// with ws.subscribe(), also when most other connections take compact frames.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGroup } from '../src/plugins/groups/server.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

describe.each(serverSurfaces)('game members on %s', (surface, boot) => {
	const clients = [];
	let sockets = new Set();
	let server, platform, ref = 0;

	beforeAll(async () => {
		server = await boot({ subscribe() {}, open(ws) { sockets.add(ws); }, close(ws) { sockets.delete(ws); } }, 'subhook');
		platform = server.platform;
		if (surface === 'built production') {
			sockets = (await import(new URL('./fixture/' + variantOut('subhook') + '/handler/state.js', import.meta.url).href)).wsConnections;
		}
		for (let i = 0; i < 5; i++) {
			const before = new Set(sockets);
			const client = await connectRealClient(server.wsUrl);
			clients.push(client);
			await vi.waitUntil(() => (client.socket = [...sockets].find((ws) => !before.has(ws))), 5000);
			if (i < 2) continue;
			client.send({ type: 'hello', caps: ['game.fanout:1'] });
			client.send({ type: 'subscribe', topic: 'elsewhere', ref: ++ref });
			expect(await client.waitFor((frame) => frame?.type === 'subscribed', 5000)).not.toBeNull();
		}
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => {
		for (const client of clients) client.close();
		await server?.stop();
	});

	/** The game events a client got. What was sent before the marker has arrived with it. */
	async function moves(client) {
		const id = ++ref;
		platform.send(client.socket, 'control', 'end', id);
		expect(await client.waitFor((frame) => frame?.event === 'end' && frame.data === id, 5000)).not.toBeNull();
		return client.frames.splice(0).map((frame) => JSON.parse(frame)).filter((frame) => frame.event === 'move')
			.map(({ topic, seq, data }) => ({ topic, seq, data }));
	}

	it('follows ws.subscribe and ws.unsubscribe', async () => {
		const [current, departed] = clients;
		current.socket.subscribe('arena');
		expect(await platform.subscribe(departed.socket, 'arena')).toBeNull();
		departed.socket.unsubscribe('arena');
		expect(platform.publishGame(null, 'arena', 'move', 3)).toEqual({ seq: 1, delivered: 1 });
		expect(await moves(current)).toEqual([{ topic: 'arena', seq: 1, data: 3 }]);
		expect(await moves(departed)).toEqual([]);
	});

	it('includes a member who joins while the publish waits for the policy', async () => {
		const [first, joiner] = clients;
		const group = createGroup('deferred-' + surface.replaceAll(' ', '-'));
		const topic = '__group:' + group.name;
		try {
			expect(group.join(first.socket, platform)).toBe(true);
			let published, joined;
			platform.authorizeDelivery((socket, frame) => {
				if (socket === first.socket && frame.event === 'authorize') {
					published = platform.publishGame(null, topic, 'move', 4);
					joined = group.join(joiner.socket, platform);
				}
				return true;
			});
			platform.send(first.socket, 'control', 'authorize', null);
			expect([published, joined]).toEqual([{ seq: null, delivered: 0 }, true]);
			for (const client of [first, joiner]) expect(await moves(client)).toEqual([{ topic, seq: 1, data: 4 }]);
		} finally {
			group.close(platform);
		}
	});
});
