import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import * as handler from './fixture/src/hooks.ws.identity-revocation.js';

const surfaces = [
	['built runtime', hasUWS, async () => {
		const server = await startRealRuntime({ variant: 'identityrevocation' });
		return { url: server.wsUrl, stop: () => server.stop() };
	}],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { url: server.wsUrl, stop: () => server.close() };
	}],
	['Vite', true, async () => {
		const { bootViteDev } = await import('./helpers/vite-dev.js');
		const server = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*' } });
		return { url: 'ws://127.0.0.1:' + server.port + '/ws', stop: () => server.close() };
	}]
];

function closed(ws) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('close frame deadline')), 3500);
		ws.once('close', (code, reason) => {
			clearTimeout(timer);
			resolve([code, reason.toString()]);
		});
	});
}

for (const [name, enabled, start] of surfaces) {
	describe.runIf(enabled)('local identity revocation on ' + name, () => {
		let server;
		let nonce = 0;
		const clients = [];
		beforeAll(async () => { server = await start(); }, 120_000);
		afterAll(async () => {
			for (const client of clients) client.close();
			await server?.stop();
		});

		const url = (identity) => identity ? server.url + '?id=' + encodeURIComponent(identity) : server.url;
		async function open(identity) {
			const client = await connectRealClient(url(identity));
			clients.push(client);
			expect(await client.waitFor(f => f?.topic === 'rpc' && f.event === 'ready', 3000)).toBeTruthy();
			return client;
		}
		async function rpc(client, action, args = {}) {
			const id = ++nonce;
			client.send({ action, nonce: id, ...args });
			const frame = await client.waitFor(f => f?.topic === 'rpc' && f.data?.nonce === id, 3000);
			expect(frame).toBeTruthy();
			return frame.parsed.data.result;
		}

		it('keeps the responding socket, closes both matching siblings and refuses a late open', async () => {
			const identity = name + '-active';
			const keeper = await open(identity);
			const one = await open(identity);
			const two = await open(identity);
			const unrelated = await open(name + '-other');
			const departures = Promise.all([closed(one.ws), closed(two.ws)]);
			expect(await rpc(keeper, 'revoke', { identity, reason: 'user_banned' })).toBe(2);
			expect(await departures).toEqual([[4403, 'user_banned'], [4403, 'user_banned']]);
			const late = new WebSocket(url(identity));
			expect(await closed(late)).toEqual([4403, 'user_banned']);
			await rpc(unrelated, 'ping');
			await rpc(await open(), 'ping');
			const final = closed(keeper.ws);
			expect(await rpc(unrelated, 'revoke', { identity })).toBe(1);
			expect(await final).toEqual([4403, 'session_revoked']);
		});

		it('reports policy on the wire when an application selector returns an invalid identity', async () => {
			const peer = new WebSocket(server.url + '?selector-policy');
			clients.push(peer);
			expect(await closed(peer)).toEqual([4403, 'policy']);
			await rpc(await open(name + '-after-policy'), 'ping');
		});

		it('releases live presence on revocation and any recoverable hold created by the kept peer', async () => {
			const identity = name + '-live-presence';
			const observer = await open(name + '-presence-observer');
			const kept = await open(identity);
			const sibling = await open(identity);
			await rpc(kept, 'join');
			await rpc(sibling, 'join');
			expect(await rpc(observer, 'count')).toBe(1);
			const lost = closed(sibling.ws);
			expect(await rpc(kept, 'revoke', { identity })).toBe(1);
			expect(await lost).toEqual([4403, 'session_revoked']);
			expect(await rpc(observer, 'count')).toBe(1);
			const final = closed(kept.ws);
			kept.send({ action: 'leave-test' });
			expect(await final).toEqual([1000, 'reload']);
			await expect.poll(() => rpc(observer, 'count')).toBe(0);
			expect(await rpc(observer, 'count')).toBe(0);

			const secondIdentity = name + '-live-close';
			const member = await open(secondIdentity);
			await rpc(member, 'join');
			const departure = closed(member.ws);
			expect(await rpc(observer, 'revoke', { identity: secondIdentity })).toBe(1);
			expect(await departure).toEqual([4403, 'session_revoked']);
			await expect.poll(() => rpc(observer, 'count')).toBe(0);
		});

		it('one revoke removes actual held presence after its last socket already left', async () => {
			const identity = name + '-held';
			const observer = await open(name + '-observer');
			const member = await open(identity);
			await rpc(member, 'join');
			expect(await rpc(observer, 'count')).toBe(1);
			const gone = closed(member.ws);
			member.send({ action: 'leave-test' });
			expect(await gone).toEqual([1000, 'reload']);
			expect(await rpc(observer, 'count')).toBe(1);
			expect(await rpc(observer, 'revoke', { identity })).toBe(0);
			expect(await rpc(observer, 'count')).toBe(0);
		});
	});
}
