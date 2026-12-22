// platform.checkSubscribe with requireGrant on a socket that has closed. A
// closed socket still answers getUserData(), so the check has to ask whether it
// is closed.

import { expect, it, vi } from 'vitest';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const topic = 'observed';
const observe = { requireGrant: true };

/** Subscribe one client and return its server-side socket. */
async function subscribed(server) {
	const client = await connectRealClient(server.wsUrl);
	client.send({ type: 'subscribe', topic, ref: 1 });
	expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 1, 2000)).not.toBeNull();
	let socket;
	server.platform.forEachSubscriber(topic, (ws) => { socket = ws; });
	return { client, socket };
}

it.each(serverSurfaces)('refuses and counts an observer check on a closed socket on %s', async (_surface, boot) => {
	const subscribe = vi.fn();
	const server = await boot({ subscribe });
	try {
		const { platform } = server;
		const { client, socket } = await subscribed(server);
		expect(await platform.checkSubscribe(socket, topic, observe)).toBeNull();
		client.close();
		await vi.waitFor(() => expect(platform.connections).toBe(0), 4000);
		subscribe.mockClear();
		const aborts = platform.closedWsAborts;
		expect(await platform.checkSubscribe(socket, topic, observe)).toBe('FORBIDDEN');
		expect(platform.closedWsAborts).toBe(aborts + 1);
		expect(subscribe).not.toHaveBeenCalled();
	} finally {
		await server.stop();
	}
}, REAL_BOOT_BUDGET_MS + 10_000);

it.each(serverSurfaces.filter(([surface]) => surface !== 'built production'))('refuses when the socket closes while the hook decides on %s', async (_surface, boot) => {
	let decide = null;
	const server = await boot({ subscribe: () => decide?.promise });
	try {
		const { platform } = server;
		const { client, socket } = await subscribed(server);
		decide = Promise.withResolvers();
		const checking = platform.checkSubscribe(socket, topic, observe);
		client.close();
		await vi.waitFor(() => expect(platform.connections).toBe(0), 4000);
		const aborts = platform.closedWsAborts;
		decide.resolve();
		expect(await checking).toBe('FORBIDDEN');
		expect(platform.closedWsAborts).toBe(aborts + 1);
	} finally {
		await server.stop();
	}
}, 30_000);
