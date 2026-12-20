// End-to-end tests for `connect({ resolveUrl })` against real WebSocket servers
// enforcing single-use URL credentials at upgrade time:
//   - each connect and reconnect mints a fresh single-use ticket
//   - failed HTTP upgrades (401 on spent/expired ticket -> generic 1006) back off
//     and re-invoke resolveUrl instead of misclassifying as terminal
//   - grant expiry (1013 by default; 4401 with refreshOnUnauthorized: true)
//     triggers a fresh single-use URL and preserves subscriptions
//   - 4403 revocation remains strictly terminal and never re-invokes resolveUrl
//   - terminal provider outcome stops cleanly without opening a socket

import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { hasUWS } from './helpers/real-runtime.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('waitFor deadline exceeded');
		await pause(10);
	}
}

describe('resolveUrl against a real single-use-ticket WebSocket server (ws)', () => {
	let httpServer;
	let wss;
	let port;
	let validTickets;
	let spentTickets;
	let rejectedUpgrades;
	let rejectionStatus;
	let connectedSockets;
	let client;
	let connection;

	function mintTicket(label = 'tok') {
		const id = `${label}-${validTickets.size + spentTickets.size + 1}-${Math.random().toString(36).slice(2, 8)}`;
		validTickets.add(id);
		return id;
	}

	beforeEach(async () => {
		vi.resetModules();
		client = await import('../src/client.js');
		validTickets = new Set();
		spentTickets = new Set();
		rejectedUpgrades = [];
		rejectionStatus = '401 Unauthorized';
		connectedSockets = [];

		httpServer = http.createServer();
		wss = new WebSocketServer({ noServer: true });
		httpServer.on('upgrade', (req, socket, head) => {
			const parsed = new URL(req.url, 'http://127.0.0.1');
			const ticket = parsed.searchParams.get('ticket');
			if (!ticket || !validTickets.has(ticket)) {
				rejectedUpgrades.push({ ticket, key: req.headers['sec-websocket-key'] });
				socket.end('HTTP/1.1 ' + rejectionStatus + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
				return;
			}
			// Single-use: consume the ticket immediately on admission.
			validTickets.delete(ticket);
			spentTickets.add(ticket);
			wss.handleUpgrade(req, socket, head, (ws) => {
				ws._ticket = ticket;
				connectedSockets.push(ws);
				ws.send(JSON.stringify({ type: 'welcome', wireRevision: 1, sessionId: 'sess-' + connectedSockets.length }));
				ws.on('message', (raw) => {
					const msg = JSON.parse(raw.toString());
					if (msg.type === 'subscribe' && msg.ref !== undefined) {
						ws.send(JSON.stringify({ type: 'subscribed', topic: msg.topic, ref: msg.ref, epoch: 1 }));
					} else if (msg.type === 'subscribe-batch' && Array.isArray(msg.topics) && msg.ref !== undefined) {
						for (const topic of msg.topics) {
							ws.send(JSON.stringify({ type: 'subscribed', topic, ref: msg.ref, epoch: 1 }));
						}
					}
				});
			});
		});

		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		port = httpServer.address().port;
	});

	afterEach(async () => {
		connection?.close();
		connection = undefined;
		for (const ws of wss.clients) ws.terminate();
		await new Promise((resolve) => wss.close(resolve));
		const closed = new Promise((resolve) => httpServer.close(resolve));
		httpServer.closeAllConnections?.();
		await closed;
	});

	it.each(['401 Unauthorized', '403 Forbidden'])('reconnects after %s with a fresh ticket and preserves subscriptions', async (status) => {
		rejectionStatus = status;
		const attempts = [];
		let spentCopy = null;
		let callCount = 0;

		connection = client.connect({
			reconnectInterval: 50,
			maxReconnectInterval: 200,
			resolveUrl: async (ctx) => {
				callCount++;
				attempts.push({ attempt: ctx.attempt, lastCloseCode: ctx.lastCloseCode, lastCloseReason: ctx.lastCloseReason });
				if (callCount === 1) {
					const first = mintTicket('first');
					spentCopy = first;
					return `ws://127.0.0.1:${port}/ws?ticket=${first}`;
				}
				if (callCount === 2) {
					// Return the already-spent ticket to provoke an HTTP upgrade rejection.
					return { status: 'ok', url: `ws://127.0.0.1:${port}/ws?ticket=${spentCopy}` };
				}
				const fresh = mintTicket('fresh');
				return { status: 'ok', url: `ws://127.0.0.1:${port}/ws?ticket=${fresh}` };
			}
		});

		const received = [];
		const unsub = connection.on('feed').subscribe((ev) => { if (ev) received.push(ev.data); });
		await client.ready();
		await waitFor(() => connectedSockets.length === 1);
		connectedSockets[0].send(JSON.stringify({ topic: 'feed', event: 'item', data: 'one', seq: 1, epoch: 1 }));
		await waitFor(() => received.includes('one'));

		// Drop socket #1 -> attempt 2 presents spent ticket -> rejected upgrade -> generic 1006 -> attempt 3 mints fresh ticket!
		connectedSockets[0].close(1012, 'restart');
		await waitFor(() => connectedSockets.length === 2);
		expect(rejectedUpgrades.length).toBeGreaterThanOrEqual(1);
		expect(rejectedUpgrades.length).toBeLessThanOrEqual(2);
		const { key } = rejectedUpgrades[0];
		expect(key).toEqual(expect.any(String));
		// Node may retry a 401 within one handshake using the same key.
		// A new dial of the spent URL would generate a different key.
		for (const rejection of rejectedUpgrades) {
			expect(rejection).toEqual({ ticket: spentCopy, key });
		}
		expect(attempts).toHaveLength(3);
		expect(attempts[1].lastCloseCode).toBe(1012);
		expect(attempts[2].lastCloseCode).toBe(1006);

		connectedSockets[1].send(JSON.stringify({ topic: 'feed', event: 'item', data: 'two', seq: 2, epoch: 1 }));
		await waitFor(() => received.includes('two'));
		expect(received).toEqual(['one', 'two']);
		expect(spentTickets.size).toBe(2);
		unsub();
	}, 15_000);

	it('refreshes on 1013 grant expiry and on 4401 when refreshOnUnauthorized is true, while keeping 4403 revocation terminal', async () => {
		const seen = [];
		const resolveUrl = vi.fn(async (ctx) => {
			seen.push({ code: ctx.lastCloseCode, reason: ctx.lastCloseReason });
			return `ws://127.0.0.1:${port}/ws?ticket=${mintTicket('grant')}`;
		});

		connection = client.connect({
			reconnectInterval: 40,
			maxReconnectInterval: 200,
			refreshOnUnauthorized: true,
			resolveUrl
		});

		let latestRevoked = null;
		let latestStatus = '';
		const u1 = connection.revoked.subscribe((v) => { latestRevoked = v; });
		const u2 = connection.status.subscribe((v) => { latestStatus = v; });

		await client.ready();
		await waitFor(() => connectedSockets.length === 1);

		// 1. Grant expiry via 1013 -> refreshes with new single-use URL.
		connectedSockets[0].close(1013, 'grant_expired');
		await waitFor(() => connectedSockets.length === 2);
		expect(seen[1]).toEqual({ code: 1013, reason: 'grant_expired' });

		// 2. Grant expiry via 4401 (with refreshOnUnauthorized: true) -> refreshes with new single-use URL.
		connectedSockets[1].close(4401, 'grant_expired');
		await waitFor(() => connectedSockets.length === 3);
		expect(seen[2]).toEqual({ code: 4401, reason: 'grant_expired' });

		// 3. Revocation via 4403 -> strictly terminal, populates revoked store, never re-invokes resolveUrl.
		connectedSockets[2].close(4403, 'session_revoked');
		await waitFor(() => latestStatus === 'failed');
		await pause(250);
		expect(latestRevoked).toEqual({ code: 4403, reason: 'session_revoked' });
		expect(resolveUrl).toHaveBeenCalledTimes(3);
		expect(connectedSockets).toHaveLength(3);

		u1();
		u2();
	}, 15_000);

	it('stops immediately on terminal provider outcome without dialing the server', async () => {
		const resolveUrl = vi.fn(async () => ({ status: 'terminal', reason: 'logged_out' }));
		connection = client.connect({ reconnectInterval: 40, resolveUrl });
		await expect(client.ready()).rejects.toThrow(/permanently closed/);
		await pause(150);
		expect(resolveUrl).toHaveBeenCalledTimes(1);
		expect(connectedSockets).toHaveLength(0);
		expect(rejectedUpgrades).toEqual([]);
	}, 10_000);
});

(hasUWS ? describe : describe.skip)('resolveUrl against createTestServer (uWS)', () => {
	let server;
	let client;
	let connection;

	afterEach(async () => {
		connection?.close();
		connection = undefined;
		await server?.close();
		server = undefined;
	});

	it('admits fresh single-use tickets in hooks.ws upgrade() and recovers after server-side close', async () => {
		vi.resetModules();
		client = await import('../src/client.js');
		const { createTestServer } = await import('../src/testing.js');

		const issued = new Set();
		const admitted = [];
		const openSockets = [];
		let n = 0;
		const mint = () => {
			const t = `uws-single-${++n}`;
			issued.add(t);
			return t;
		};

		server = await createTestServer({
			authorizeWireSubscribe: false,
			handler: {
				upgrade({ url }) {
					const parsed = new URL(url, 'http://localhost');
					const ticket = parsed.searchParams.get('ticket');
					if (!ticket || !issued.has(ticket)) return false;
					issued.delete(ticket);
					return { ticket };
				},
				open(ws) {
					admitted.push(ws.getUserData().ticket);
					openSockets.push(ws);
				}
			}
		});

		const resolveUrl = vi.fn(async () => `${server.wsUrl}?ticket=${mint()}`);
		connection = client.connect({ reconnectInterval: 50, maxReconnectInterval: 200, resolveUrl });
		const events = [];
		const unsub = connection.on('alerts').subscribe((ev) => { if (ev) events.push(ev.data); });

		await client.ready();
		await waitFor(() => admitted.length === 1 && server.platform.subscribers('alerts') === 1);
		server.platform.publish('alerts', 'ping', 'first');
		await waitFor(() => events.includes('first'));

		// Close with 1013 grant expiry -> client mints uws-single-2 and resubscribes automatically.
		openSockets[0].end(1013, 'grant_expired');
		await waitFor(() => admitted.length === 2 && server.platform.subscribers('alerts') === 1);
		server.platform.publish('alerts', 'ping', 'second');
		await waitFor(() => events.includes('second'));

		expect(admitted).toEqual(['uws-single-1', 'uws-single-2']);
		expect(events).toEqual(['first', 'second']);

		// Revoke with 4403 -> terminal, never mints uws-single-3.
		openSockets[1].end(4403, 'session_revoked');
		let revoked = null;
		const uRev = connection.revoked.subscribe((v) => { revoked = v; });
		await waitFor(() => revoked !== null);
		await pause(250);
		expect(revoked).toEqual({ code: 4403, reason: 'session_revoked' });
		expect(resolveUrl).toHaveBeenCalledTimes(2);
		uRev();
		unsub();
	}, 20_000);
});
