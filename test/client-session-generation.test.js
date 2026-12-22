import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

let server, url, client, peers;
beforeEach(async () => {
	vi.resetModules();
	peers = [];
	server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
	server.on('connection', socket => peers.push(socket));
	await new Promise(resolve => server.once('listening', resolve));
	url = 'ws://127.0.0.1:' + server.address().port;
	client = await import('../src/client.js');
});
afterEach(async () => {
	client.connect({ url }).close();
	for (const socket of server.clients) socket.terminate();
	await new Promise(resolve => server.close(resolve));
	vi.restoreAllMocks();
});

it('is readable before a connection and leaves later options in effect', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const core = await import('../src/client-core.js');
	expect([client.sessionGeneration(), core.sessionGeneration()]).toEqual([0, 0]);
	client.connect({ url });
	await client.ready();
	expect(peers).toHaveLength(1);
	expect(warn).not.toHaveBeenCalled();
	expect(client.sessionGeneration()).toBe(0);
});

it('advances once per close(), before status reports it, and not with the next connect()', async () => {
	const hydrated = client.sessionGeneration();
	const ann = client.connect({ url });
	await client.ready();
	const seen = [];
	const stop = client.status.subscribe(status => seen.push([status, client.sessionGeneration()]));
	ann.close({ leave: true });
	stop();
	expect(seen).toEqual([['open', 0], ['failed', 1]]);
	ann.close();
	const afterClose = client.sessionGeneration();
	client.connect({ url });
	await client.ready();
	ann.close();
	// Data from before the close is told apart with no listener attached, data
	// hydrated after it belongs to the new session.
	expect([hydrated, afterClose, client.sessionGeneration()]).toEqual([0, 1, 1]);
});

it('ignores reconnects and connections the server ends, until close() follows', async () => {
	const connection = client.connect({ url, reconnectInterval: 10 });
	await client.ready();
	peers[0].terminate();
	await expect.poll(() => peers.length, { timeout: 5000 }).toBe(2);
	await client.ready();
	expect(client.sessionGeneration()).toBe(0);
	let status;
	client.status.subscribe(value => { status = value; });
	peers[1].close(1008, 'denied');
	await expect.poll(() => status).toBe('failed');
	expect(client.sessionGeneration()).toBe(0);
	connection.close();
	expect(client.sessionGeneration()).toBe(1);
});

it('ignores exhausted retries', async () => {
	const connection = client.connect({ url, reconnectInterval: 10, maxReconnectAttempts: 0 });
	await client.ready();
	let status;
	client.status.subscribe(value => { status = value; });
	peers[0].terminate();
	await expect.poll(() => status).toBe('failed');
	expect(client.sessionGeneration()).toBe(0);
	connection.close();
	expect(client.sessionGeneration()).toBe(1);
});
