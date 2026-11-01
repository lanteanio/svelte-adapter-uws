import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';

const suite = hasUWS ? describe : describe.skip;
suite('request failure details in the production runtime', () => {
	let server;
	let platform;
	let connections;
	const clients = [];
	beforeAll(async () => {
		server = await startRealRuntime();
		const built = fileURLToPath(new URL('./fixture/build/handler/', import.meta.url));
		({ platform } = await import(pathToFileURL(path.join(built, 'platform.js')).href));
		({ wsConnections: connections } = await import(pathToFileURL(path.join(built, 'state.js')).href));
	}, 400000);
	afterAll(async () => { for (const client of clients) client.close(); await server?.stop(); });

	async function connect(token) {
		const client = await connectRealClient(server.wsUrl, { headers: { cookie: 'token=' + token } });
		clients.push(client);
		expect(await client.waitFor(f => f?.type === 'welcome', 2000)).not.toBeNull();
		const ws = [...connections].find(ws => ws.getUserData().token === token);
		expect(ws).toBeDefined();
		return { client, ws };
	}

	it('distinguishes an inaccessible closed transport from a failed send on an open transport', async () => {
		const operator = await connect('request-operator');
		for (const policy of [false, true]) {
			if (policy) platform.authorizeDelivery(() => true);
			const { client, ws } = await connect('request-target-' + policy);
			const send = ws.send;
			ws.send = () => { throw new Error('send failed'); };
			try {
				await expect(platform.request(ws, 'open-failure', null)).rejects.toThrow('the request frame could not be sent');
			} finally { ws.send = send; }
			const closed = new Promise(resolve => client.ws.once('close', resolve));
			ws.end(1000);
			const aborts = platform.closedWsAborts;
			let message;
			try { await platform.request(ws, 'closed-failure', null); }
			catch (error) { message = error.message; }
			expect(platform.closedWsAborts).toBe(aborts + 1);
			platform.send(operator.ws, 'control', 'request-outcome-' + policy, message);
			const answer = await operator.client.waitFor(f => f?.event === 'request-outcome-' + policy, 2000);
			expect(answer?.parsed.data).toContain('connection closed; the request frame was never sent [ADAPTER-ERR-REQUEST-CLOSED]');
			await closed;
			expect(client.frames.some(raw => JSON.parse(raw)?.type === 'request')).toBe(false);
		}
	});
});
