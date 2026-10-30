// publishWireBatch's onCommit reports exactly the entries the call committed,
// so a wrapper relaying a batch to other instances keeps the source call's
// validation, admission, return and exceptions and relays what was delivered.
// Driven on the built runtime, the in-process test server and Vite dev through
// the platform-contract fixture, and across two real test servers wired the way
// a cross-instance bus wraps the source platform.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.platform-contract.js';
import { platformContractHooks } from './fixture/src/platform-contract-hooks.js';

const CAPS = ['fixture.commit:1', 'fixture.commitstate:1'];

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('publishWireBatch onCommit on ' + surface, () => {
		let server;
		let nextRef = 0;
		beforeAll(async () => {
			if (surface === 'built') server = await startRealRuntime({ variant: 'platformcontract' });
			else if (surface === 'testing') {
				const { createTestServer } = await import('../src/testing.js');
				const { TEST_PLATFORM_CONTRACT } = await import('../src/platform-contract.js');
				const test = await createTestServer({ handler: platformContractHooks(TEST_PLATFORM_CONTRACT) });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
			} else {
				const dev = await bootViteDev({ handler });
				const origin = 'http://127.0.0.1:' + dev.port;
				server = { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });

		// Vite dev routes every entry as JSON and runs no codec, so no codec
		// exception can occur there.
		const codecRuns = surface !== 'vite';

		async function batch(items, stateful = false) {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			try {
				client.send({ type: 'hello', caps: CAPS });
				const ref = surface + ':' + ++nextRef;
				const topic = 'commit-' + ref.replace(':', '-');
				client.send({ type: 'commit-batch', ref, topic, items, stateful });
				const report = await client.waitFor(frame => frame?.event === 'commit-report' && frame.data.ref === ref, 3000);
				expect(report, 'the batch answered').not.toBeNull();
				// The report follows the batch on the same socket, so every frame the
				// batch delivered to it has arrived.
				const delivered = client.frames.map(raw => { try { return JSON.parse(raw); } catch { return null; } })
					.filter(frame => frame?.topic === topic && frame.event === 'item').map(frame => frame.data.n);
				return { ...report.parsed.data, delivered };
			} finally {
				client.close();
			}
		}

		it('reports the delivered prefix when a stateless codec throws on a later entry', async () => {
			const out = await batch([{ n: 1 }, { n: 2 }, { n: 3, boom: true }, { n: 4 }]);
			if (codecRuns) {
				expect(out.error).toBe('codec boom');
				expect(out.delivered).toEqual([1, 2]);
				expect(out.committed.map(entry => entry.n)).toEqual([1, 2]);
				expect(out.committed.map(entry => entry.index)).toEqual([0, 1]);
			} else {
				expect(out.error).toBeNull();
				expect(out.delivered).toEqual([1, 2, 3, 4]);
				expect(out.committed.map(entry => entry.n)).toEqual([1, 2, 3, 4]);
			}
		});

		it('reports every entry of a committed batch with its resolved entry seq', async () => {
			const out = await batch([{ n: 1 }, { n: 2, seq: 7 }, { n: 3, seq: false }]);
			expect(out.error).toBeNull();
			expect(out.result).toBe(true);
			expect(out.delivered).toEqual([1, 2, 3]);
			expect(out.committed).toEqual([{ index: 0, n: 1, seq: null }, { index: 1, n: 2, seq: 7 }, { index: 2, n: 3, seq: false }]);
		});

		it('reports a stateful batch after its walk, and nothing when the walk throws', async () => {
			const ok = await batch([{ n: 1 }, { n: 2 }], true);
			expect(ok.error).toBeNull();
			expect(ok.committed.map(entry => entry.n)).toEqual([1, 2]);
			const failed = await batch([{ n: 1 }, { n: 2, boom: true }], true);
			if (codecRuns) {
				expect(failed.error).toBe('codec boom');
				expect(failed.committed).toEqual([]);
				expect(failed.delivered).toEqual([]);
			} else {
				expect(failed.committed.map(entry => entry.n)).toEqual([1, 2]);
			}
		});

		it('reports nothing for a batch refused before it starts', async () => {
			const out = await batch([{ n: 1 }, { n: 2, seq: -1 }]);
			expect(out.error).toMatch(/batch entry 1/);
			expect(out.committed).toEqual([]);
			expect(out.delivered).toEqual([]);
		});
	});
}

(hasUWS ? describe : describe.skip)('a cross-instance relay through onCommit', () => {
	const servers = [];
	const clients = [];
	afterEach(async () => {
		for (const client of clients.splice(0)) client.close();
		for (const server of servers.splice(0)) await server.close();
	});

	it('delivers the same successful entries locally and on the remote instance', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const source = await createTestServer({});
		const remote = await createTestServer({});
		servers.push(source, remote);
		const codec = {
			capability: 'fixture.relay:1',
			schemaVersion: 1,
			encode(_event, data) {
				if (data.boom) throw new Error('codec boom');
				return null;
			}
		};
		// The bus shape: call the SOURCE platform's batch with its own receiver
		// and relay each reported entry to the other instance.
		const relayed = [];
		const relayBatch = (topic, event, entries, wire, options) => source.platform.publishWireBatch(topic, event, entries, wire, {
			...options,
			onCommit(entry) {
				relayed.push(entry.index);
				remote.platform.publishWire(topic, event, entry.data, wire, { relay: false });
			}
		});
		const local = await connectRealClient(source.wsUrl);
		const far = await connectRealClient(remote.wsUrl);
		clients.push(local, far);
		for (const client of [local, far]) {
			client.send({ type: 'hello', caps: ['fixture.relay:1'] });
			client.send({ type: 'subscribe', topic: 'room', ref: 1 });
			expect(await client.waitFor(frame => frame?.type === 'subscribed', 3000)).not.toBeNull();
		}

		expect(() => relayBatch('room', 'item', [{ data: { n: 1 } }, { data: { n: 2 } }, { data: { n: 3, boom: true } }, { data: { n: 4 } }], codec)).toThrow('codec boom');
		expect(relayed).toEqual([0, 1]);
		// A fence on each socket: a later publish arrives after the batch frames.
		source.platform.publish('room', 'fence', null);
		remote.platform.publish('room', 'fence', null);
		const items = async (client) => {
			expect(await client.waitFor(frame => frame?.topic === 'room' && frame.event === 'fence', 3000)).not.toBeNull();
			return client.frames.map(raw => JSON.parse(raw)).filter(frame => frame.topic === 'room' && frame.event === 'item').map(frame => frame.data.n);
		};
		expect(await items(local)).toEqual([1, 2]);
		expect(await items(far)).toEqual([1, 2]);
	});
});
