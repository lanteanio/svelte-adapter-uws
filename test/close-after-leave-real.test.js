// A hook or a timer that closes a connection cannot know whether the client has
// left already. `ws.end()` and `ws.close()` have nothing to do then, and an
// exception from a timer would end the process for everybody.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

describe.each(serverSurfaces)('closing a connection that has closed on %s', (surface, boot) => {
	const built = surface === 'built production';
	const clients = [];
	let server, sockets = new Set(), inCloseHook = null;

	beforeAll(async () => {
		server = await boot({
			open(ws) { sockets.add(ws); },
			close(ws) { inCloseHook?.(ws); sockets.delete(ws); }
		});
		if (built) sockets = (await import(new URL('./fixture/' + variantOut('default') + '/handler/state.js', import.meta.url).href)).wsConnections;
	}, REAL_BOOT_BUDGET_MS);
	afterEach(() => { for (const client of clients.splice(0)) client.close(); });
	afterAll(() => server?.stop());

	async function connect() {
		const before = new Set(sockets);
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		const opened = () => [...sockets].find((ws) => !before.has(ws));
		await expect.poll(opened).toBeDefined();
		client.socket = opened();
		client.closed = new Promise((resolve) => client.ws.on('close', resolve));
		client.gone = () => expect.poll(() => sockets.has(client.socket)).toBe(false);
		return client;
	}

	function closeAgain(ws) {
		ws.end(4401, 'session over');
		ws.end();
		ws.close();
		for (const wrong of [() => ws.end(99), () => ws.end(undefined, 'reason')]) expect(wrong).toThrow(TypeError);
	}

	function closeBehindFullBuffer({ ws, socket }) {
		ws.pause();
		for (const size of [65536, 1024, 64]) {
			for (let i = 0; i < 1000 && server.platform.send(socket, 'room', 'fill', 'x'.repeat(size)) !== 2; i++);
		}
		socket.end(4001, 'r'.repeat(120));
	}

	it('returns after the client has left, and only what loses something throws', async () => {
		const [leaving, staying] = [await connect(), await connect()];
		leaving.close();
		await leaving.gone();
		closeAgain(leaving.socket);
		expect(() => leaving.socket.subscribe('room')).toThrow();
		if (surface !== 'Vite dev') expect(() => leaving.socket.send('late')).toThrow();
		expect(server.platform.send(leaving.socket, 'room', 'late', 1)).toBe(2);
		server.platform.send(staying.socket, 'room', 'still here', 1);
		expect(await staying.waitFor((frame) => frame?.event === 'still here', 3000)).not.toBeNull();
	});

	it('returns after a first end, also inside cork', async () => {
		for (const run of [(_ws, close) => close(), (ws, close) => ws.cork(close)]) {
			const client = await connect();
			run(client.socket, () => { client.socket.end(4001, 'first'); closeAgain(client.socket); });
			expect(await client.closed).toBe(4001);
		}
	});

	it('returns inside the close hook', async () => {
		const client = await connect();
		const { publish } = server.platform;
		let ran = 0;
		inCloseHook = (ws) => { if (ws === client.socket) { closeAgain(ws); ran++; } };
		// The built server runs the hook of its fixture, which publishes.
		if (built) server.platform.publish = (...call) => { inCloseHook(client.socket); return publish(...call); };
		try {
			client.close();
			await client.gone();
			expect(ran).toBe(1);
		} finally {
			inCloseHook = null;
			server.platform.publish = publish;
		}
	});

	it('binds no room to a connection that has closed or is closing', async () => {
		const [leaving, closing] = [await connect(), await connect()];
		expect(server.platform.grantPublish(closing.socket, 'room')).toBe(true);
		leaving.close();
		await leaving.gone();
		closeBehindFullBuffer(closing);
		const before = server.platform.closedWsAborts;
		for (const { socket } of [leaving, closing]) expect(server.platform.grantPublish(socket, 'other')).toBe(false);
		expect(server.platform.closedWsAborts).toBe(before + 2);
		expect(server.platform.publishGrant(leaving.socket)).toBe(null);
		expect(server.platform.publishGrant(closing.socket)).not.toBe('other');
	});

	it('returns after a close that waited for a full buffer', async () => {
		const client = await connect();
		const { socket } = client;
		closeBehindFullBuffer(client);
		if (surface !== 'Vite dev') expect(sockets.has(socket)).toBe(true);
		client.ws.terminate();
		await client.gone();
		closeAgain(socket);
	});
});
