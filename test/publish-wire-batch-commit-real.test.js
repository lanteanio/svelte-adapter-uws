// publishWireBatch's onCommit reports exactly the entries the call delivered,
// so a wrapper relaying a batch to other instances keeps the source call's
// validation, admission, return and exceptions and relays what was delivered.
// Driven on the built runtime, the in-process test server and Vite dev through
// the platform-contract fixture, and across two real test servers wired the way
// a cross-instance bus wraps the source platform.
//
// Every assertion compares what was reported with what the socket received.
// A batch a codec or a value refuses delivers nothing; the one way a lane
// delivers part of a batch is a codec object that throws between entries.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { platformContractHooks } from './fixture/src/platform-contract-hooks.js';
import { settleBatchCommits } from '../src/runtime/utils/epoch.js';

const CAPS = ['fixture.commit:1', 'fixture.commitstate:1'];
// Matches the batchcommit variant: a fresh topic admits three messages per window.
const EGRESS = { windowMs: 60000, topic: { messages: 3 } };

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('publishWireBatch onCommit on ' + surface, () => {
		let server;
		let nextRef = 0;
		beforeAll(async () => {
			const { PLATFORM_CONTRACT, TEST_PLATFORM_CONTRACT } = await import('../src/platform-contract.js');
			if (surface === 'built') server = await startRealRuntime({ variant: 'batchcommit' });
			else if (surface === 'testing') {
				const { createTestServer } = await import('../src/testing.js');
				const test = await createTestServer({ egress: EGRESS, handler: platformContractHooks(TEST_PLATFORM_CONTRACT) });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
			} else {
				const dev = await bootViteDev({ handler: platformContractHooks(PLATFORM_CONTRACT), pluginOptions: { egress: EGRESS } });
				const origin = 'http://127.0.0.1:' + dev.port;
				server = { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });

		// Vite dev routes every entry as JSON and runs no codec, so no codec
		// exception can occur there.
		const codecRuns = surface !== 'vite';

		async function run(type, items, extra = {}, reportEvent = 'commit-report') {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			try {
				client.send({ type: 'hello', caps: CAPS });
				const ref = surface + ':' + ++nextRef;
				const topic = 'commit-' + ref.replace(':', '-');
				client.send({ type, ref, topic, items, ...extra });
				const report = await client.waitFor(frame => frame?.event === reportEvent && frame.data.ref === ref, 3000);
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
		const batch = (items, extra) => run('commit-batch', items, extra);
		const reportedNs = (out) => out.committed.map(entry => entry.n);

		it('reports every entry of a delivered batch with its resolved entry seq', async () => {
			const out = await batch([{ n: 1 }, { n: 2, seq: 7 }, { n: 3, seq: false }]);
			expect(out.error).toBeNull();
			expect(out.result).toBe(true);
			expect(out.delivered).toEqual([1, 2, 3]);
			expect(out.committed).toEqual([{ index: 0, n: 1, seq: null }, { index: 1, n: 2, seq: 7 }, { index: 2, n: 3, seq: false }]);
		});

		// A stateless codec runs before anything is sent. A stateful one runs per
		// connection, which then gets the batch as JSON.
		it('reports nothing when a stateless codec refuses the batch, and everything when a stateful one fails', async () => {
			for (const stateful of [false, true]) {
				const refused = codecRuns && !stateful;
				const out = await batch([{ n: 1 }, { n: 2 }, { n: 3, boom: true }], { stateful });
				expect(out.error ?? null, 'stateful: ' + stateful).toBe(refused ? 'codec boom' : null);
				expect(out.delivered, 'stateful: ' + stateful).toEqual(refused ? [] : [1, 2, 3]);
				expect(reportedNs(out), 'stateful: ' + stateful).toEqual(out.delivered);
			}
		});

		it('throws a refused value\'s own error, never the hook\'s', async () => {
			const out = await batch([{ n: 1 }, { n: 2, jsonBoom: true }], { hookThrows: true });
			expect(out.delivered).toEqual([]);
			expect(out.thrown).toEqual({ name: 'Error', messages: ['json boom'] });
		});

		// Vite dev runs no codec, so nothing can throw between its entries.
		(codecRuns ? it : it.skip)('reports the delivered entry when a later one throws, and joins a hook error to it', async () => {
			const out = await batch([{ n: 1 }, { n: 2 }], { trapState: true });
			expect(out.delivered).toEqual([1]);
			expect(out.thrown).toEqual({ name: 'Error', messages: ['state boom'] });
			expect(reportedNs(out)).toEqual([1]);
			const both = await batch([{ n: 1 }, { n: 2 }], { trapState: true, hookThrows: true });
			expect(both.delivered).toEqual([1]);
			expect(both.thrown, 'the delivery error comes first').toEqual({ name: 'AggregateError', messages: ['state boom', 'hook boom'] });
		});

		it('reports nothing for a batch refused before it starts', async () => {
			const invalid = await batch([{ n: 1 }, { n: 2, seq: -1 }]);
			expect(invalid.error).toMatch(/batch entry 1/);
			expect(invalid.committed).toEqual([]);
			expect(invalid.delivered).toEqual([]);
			const notAFunction = await batch([{ n: 1 }], { badHook: true });
			expect(notAFunction.thrown).toEqual({ name: 'TypeError', messages: ['publishWireBatch options.onCommit must be a function'] });
			expect(notAFunction.delivered).toEqual([]);
			// Four messages on a fresh topic cross its three-message window: the
			// whole batch is refused by egress admission.
			const refused = await batch([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
			expect(refused).toMatchObject({ error: null, result: false, committed: [], delivered: [] });
		});

		it('reports inside the delivery scope, before work a deciding policy deferred', async () => {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			try {
				const ref = surface + ':' + ++nextRef;
				client.send({ type: 'commit-batch', ref, topic: 'order-' + nextRef, items: [{ n: 1 }], orderProbe: true });
				expect(await client.waitFor(frame => frame?.event === 'commit-report' && frame.data.ref === ref, 3000)).not.toBeNull();
				const order = client.frames.map(raw => { try { return JSON.parse(raw).event; } catch { return null; } })
					.filter(event => event === 'hook-side' || event === 'policy-side');
				expect(order).toEqual(['hook-side', 'policy-side']);
			} finally {
				client.close();
			}
		});

		it('reports a call deferred by a deciding delivery policy when it runs', async () => {
			const out = await run('deferred-batch', [{ n: 1 }, { n: 2 }], {}, 'deferred-report');
			expect(out.duringDecision, 'nothing is reported while the policy decides').toBe(0);
			expect(out.committed).toEqual([1, 2]);
			expect(out.delivered).toEqual([1, 2]);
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

	it('delivers the same entries locally and on the remote instance', async () => {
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
				relayed.push(entry.data.n);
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
		let fence = 0;
		const items = async (client) => {
			expect(await client.waitFor(frame => frame?.topic === 'room' && frame.event === 'fence' && frame.data === fence, 3000)).not.toBeNull();
			return client.frames.map(raw => JSON.parse(raw)).filter(frame => frame.topic === 'room' && frame.event === 'item').map(frame => frame.data.n);
		};
		for (const entries of [
			[{ data: { n: 1 } }, { data: { n: 2 } }],
			[{ data: { n: 3 } }, { data: { n: 4, boom: true } }, { data: { n: 5 } }]
		]) {
			try { relayBatch('room', 'item', entries, codec); } catch (error) { expect(error.message).toBe('codec boom'); }
			// A fence on each socket: a later publish arrives after the batch frames.
			fence++;
			source.platform.publish('room', 'fence', fence);
			remote.platform.publish('room', 'fence', fence);
			const here = await items(local);
			expect(await items(far)).toEqual(here);
			expect(relayed).toEqual(here);
		}
		expect(relayed.slice(0, 2)).toEqual([1, 2]);
	});
});

it('rethrows the delivery failure and keeps a hook failure beside it', () => {
	const failure = new Error('delivery');
	const seen = [];
	expect(() => settleBatchCommits((entry) => seen.push(entry.index), 2, ['a', 'b'], null, true, failure)).toThrow(failure);
	expect(seen).toEqual([0, 1]);
	let both;
	try { settleBatchCommits(() => { throw new Error('hook'); }, 1, ['a'], null, true, failure); } catch (error) { both = error; }
	expect(both).toBeInstanceOf(AggregateError);
	expect(both.errors.map((error) => error.message)).toEqual(['delivery', 'hook']);
	// Without a delivery failure the hook's own error propagates as it is.
	expect(() => settleBatchCommits(() => { throw new Error('hook'); }, 1, ['a'], null, false)).toThrow('hook');
	// A thrown non-Error value is rethrown unchanged.
	expect(() => settleBatchCommits(undefined, 0, [], null, true, 'plain')).toThrow('plain');
});
