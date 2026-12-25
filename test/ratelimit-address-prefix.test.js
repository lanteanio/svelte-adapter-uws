// keyBy 'ip' counts a client, not an address: every address of one IPv6
// network is the same client, as in the built-in upgrade and preflight limits.

import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';
import { hasUWS } from './helpers/real-runtime.js';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { clientBucketKey } from '../src/runtime/utils/rate-limiter.js';
import { declareConnectionSlots, WS_ADDRESS_KEY } from '../src/runtime/utils/ws-symbols.js';
import { mockWs, installFakeRuntimeClock, releaseRuntimeClock } from './_helpers.js';

const LOGIN = { points: 5, interval: 900000 };
const from = (remoteAddress) => mockWs({ remoteAddress });
const admitted = (limiter, addresses) => addresses.filter((address) => limiter.consume(from(address)).allowed).length;
const oneNetwork = Array.from({ length: 200 }, (_, i) => '2001:db8:1:2:' + (i + 1).toString(16) + '::' + (i + 9).toString(16));

describe("ratelimit plugin, keyBy 'ip' and IPv6", () => {
	beforeEach(() => { installFakeRuntimeClock(); });
	afterEach(() => { releaseRuntimeClock(); });

	it('200 addresses of one /64 share a budget of 5', () => {
		expect(admitted(createRateLimit(LOGIN), oneNetwork)).toBe(5);
	});

	it('IPv4, mapped IPv4 and NAT64 addresses keep a budget each', () => {
		const sets = [
			Array.from({ length: 200 }, (_, i) => '198.51.100.' + (i + 1)),
			Array.from({ length: 200 }, (_, i) => '::ffff:203.0.113.' + (i + 1)),
			Array.from({ length: 200 }, (_, i) => '64:ff9b::c633:' + (i + 1).toString(16))
		];
		for (const set of sets) expect(admitted(createRateLimit(LOGIN), set)).toBe(200);
	});

	it('one connection is charged to the same bucket on every message, and a tenant resolver changes nothing', () => {
		for (const options of [LOGIN, { ...LOGIN, tenant: () => 'acme' }]) {
			const limiter = createRateLimit(options);
			const first = from('2001:db8:7:7::1');
			const second = from('2001:db8:7:7:ffff::2');
			expect(limiter.consume(first).remaining).toBe(4);
			expect(limiter.consume(first).remaining).toBe(3);
			expect(limiter.consume(second).remaining).toBe(2);
			expect(limiter.consume(first).remaining).toBe(1);
		}
	});

	it('reset, ban and unban with a full address act on its network', () => {
		const limiter = createRateLimit(LOGIN);
		limiter.ban('2001:db8:1:2::1', 60000);
		expect(limiter.consume(from('2001:db8:1:2:aaaa::9')).allowed).toBe(false);
		expect(limiter.consume(from('2001:db8:1:3::1')).allowed).toBe(true);
		limiter.unban('[2001:db8:1:2::77]:443');
		expect(limiter.consume(from('2001:db8:1:2:aaaa::9')).remaining).toBe(4);
		limiter.reset('2001:db8:1:2:ffff::1');
		expect(limiter.consume(from('2001:db8:1:2::5')).remaining).toBe(4);
	});

	it('leaves the keys of a keyBy function, and the explicit keys of such a limiter, as they are', () => {
		const limiter = createRateLimit({ ...LOGIN, keyBy: (ws) => ws.getUserData().remoteAddress });
		expect(admitted(limiter, oneNetwork)).toBe(200);
		limiter.ban('2001:db8:1:2::1', 60000);
		expect(limiter.consume(from('2001:db8:1:2::2')).allowed).toBe(true);
		expect(limiter.consume(from('2001:db8:1:2::1')).allowed).toBe(false);
	});

	it('keeps a value that is not an address whole, whatever its length', () => {
		const limiter = createRateLimit(LOGIN);
		const long = 'k'.repeat(300);
		expect(limiter.consume(from(long + 'a')).remaining).toBe(4);
		expect(limiter.consume(from(long + 'b')).remaining).toBe(4);
	});

	it('follows an address that the application changes on an open connection', () => {
		const limiter = createRateLimit(LOGIN);
		const userData = { remoteAddress: '2001:db8:1:2::1' };
		declareConnectionSlots(userData);
		const ws = mockWs(userData);
		expect(limiter.consume(ws).remaining).toBe(4);
		expect(limiter.consume(ws).remaining).toBe(3);
		userData.remoteAddress = '2001:db8:1:3::1';
		expect(limiter.consume(ws).remaining).toBe(4);
		userData.remoteAddress = '2001:db8:1:2::9';
		expect(limiter.consume(ws).remaining).toBe(2);
	});

	it('adds nothing to userData that does not belong to an adapter connection', () => {
		const userData = Object.freeze({ remoteAddress: '2001:db8:1:2::1' });
		const limiter = createRateLimit(LOGIN);
		expect(limiter.consume(mockWs(userData)).remaining).toBe(4);
		expect(limiter.consume(mockWs(userData)).remaining).toBe(3);
		expect(Object.getOwnPropertySymbols(userData)).toEqual([]);
	});

	it('names every address of the shared list', () => {
		const list = JSON.parse(readFileSync(new URL('./fixtures/client-bucket-keys.json', import.meta.url), 'utf8'));
		expect(list.length).toBeGreaterThan(20);
		for (const [address, key] of list) expect([address, clientBucketKey(address)]).toEqual([address, key]);
	});
});

describe.skipIf(!hasUWS)("ratelimit plugin, keyBy 'ip' on connections of createTestServer", () => {
	let server;
	const clients = [];
	afterEach(async () => {
		for (const client of clients.splice(0)) client.terminate();
		await server?.close();
		server = undefined;
	});

	it('charges two connections from one /64 to one budget, and one from another /64 to its own', async () => {
		const limiter = createRateLimit(LOGIN);
		const addresses = ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::9', '2001:db8:1:3::1'];
		const connections = [];
		server = await createTestServer({ handler: {
			upgrade: () => ({ remoteAddress: addresses[connections.length] }),
			open(ws) { connections.push(ws); },
			message(ws, { platform }) { platform.send(ws, 'limit', 'left', limiter.consume(ws).remaining); }
		} });
		const left = [];
		for (let i = 0; i < addresses.length; i++) {
			const client = new WebSocket(server.wsUrl);
			clients.push(client);
			client.on('message', (raw) => {
				const frame = JSON.parse(raw.toString());
				if (frame.event === 'left') left.push(frame.data);
			});
			await once(client, 'open');
		}
		for (const [turn, i] of [0, 1, 0, 2].entries()) {
			clients[i].send('{}');
			await vi.waitFor(() => expect(left.length).toBe(turn + 1));
		}
		expect(left).toEqual([4, 3, 2, 4]);
		expect(connections[0].getUserData()[WS_ADDRESS_KEY]).toEqual({ address: '2001:db8:1:2::1', key: '2001:db8:1:2::' });
	});
});
