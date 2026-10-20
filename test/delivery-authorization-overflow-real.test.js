import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';

// The production boundary under websocket.closeOnBackpressureLimit: true and a
// 500 kB maxBackpressure. One variant per test file, as the helper requires.
const suite = hasUWS ? describe : describe.skip;

suite('delivery authorization bounded by the configured transport limits', () => {
	let server;
	const clients = [];
	beforeAll(async () => { server = await startRealRuntime({ variant: 'deliveryclose' }); }, 400000);
	afterAll(async () => { for (const client of clients) client.close(); await server?.stop(); });

	async function connect(id) {
		const client = await connectRealClient(server.wsUrl, { headers: { cookie: 'token=' + id } });
		clients.push(client);
		client.closeCode = null;
		client.ws.on('close', (code) => { client.closeCode = code; });
		client.send({ type: 'subscribe', topic: 'scan', ref: id });
		expect(await client.waitFor(f => f?.type === 'subscribed' && f.ref === id, 2000)).not.toBeNull();
		return client;
	}
	async function hold(operator, id) {
		operator.send({ type: 'hold', id });
		expect(await operator.waitFor(f => f?.event === 'held' && f.data === id)).not.toBeNull();
	}

	it('closes a socket whose held frames overflow the bound, as the transport would', async () => {
		const operator = await connect('close-operator');
		const victim = await connect('close-held');
		await hold(operator, 'close-held');
		operator.send({ type: 'big', target: 'close-held', size: 300000 });
		operator.send({ type: 'big', target: 'close-held', size: 300000 });
		// An abrupt close, like the transport's own shutdown past maxBackpressure.
		await expect.poll(() => victim.closeCode, { timeout: 3000 }).toBe(1006);
		expect(victim.frames.some(raw => raw.includes('"big"'))).toBe(false);
		expect(operator.closeCode).toBeNull();
	});

	// Last: it shuts the runtime down.
	it('stops waiting for held frames when the shutdown budget is spent', async () => {
		const operator = await connect('budget-operator');
		await connect('budget-held');
		await hold(operator, 'budget-held');
		operator.send({ type: 'publish', nonce: 'budget-frame' });
		expect(await operator.waitFor(f => JSON.stringify(f ?? '').includes('budget-frame'), 2000)).not.toBeNull();
		const started = Date.now();
		await server.handler.shutdown({ signal: AbortSignal.abort() });
		// The policy end bound (its 60 s timeoutMs) never decides this: the spent budget does.
		expect(Date.now() - started).toBeLessThan(2000);
	});
});
