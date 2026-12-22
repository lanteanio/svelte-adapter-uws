import { describe, it, expect } from 'vitest';
import { runSim, runSimMany, replaySim, FIXED_EPOCH } from '../src/sim.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { subscribeToCohort } from '../src/runtime/utils/subscription-topics.js';

describe('runSim - smoke (zero config)', () => {
	it('delivers published events to subscribed clients with no invariant violations', async () => {
		const r = await runSim();
		expect(r.invariantViolations).toEqual([]);
		expect(r.fatals).toEqual([]);
		expect(r.schedulerUncaught).toEqual([]);
		expect(r.metrics.clients).toBe(2);
		expect(r.finalState.openConnections).toBe(2);
		expect(r.finalState.topicCounts).toEqual({ room: 2 });
	});

	it('each client receives welcome, subscribe ack, and every published event', async () => {
		const r = await runSim({ clients: 2, topics: ['room'] });
		for (const frames of r.clientFrames) {
			const types = frames.map((f) => f && f.type).filter(Boolean);
			expect(types).toContain('welcome');
			expect(types).toContain('subscribed');
			const ticks = frames.filter((f) => f && f.event === 'tick' && f.topic === 'room');
			expect(ticks.length).toBe(3);
			expect(ticks.map((t) => t.data.n)).toEqual([0, 1, 2]);
		}
	});
});

describe('runSim - determinism self-gate', () => {
	it('two runs with the same seed produce identical violations, state, and frame counts', async () => {
		const a = await runSim({ seed: 'gate-1' });
		const b = await runSim({ seed: 'gate-1' });
		expect(b.invariantViolations).toEqual(a.invariantViolations);
		expect(b.finalState).toEqual(a.finalState);
		expect(b.metrics).toEqual(a.metrics);
		expect(b.clientFrames).toEqual(a.clientFrames);
		expect(b.virtualTimeMs).toBe(a.virtualTimeMs);
	});

	it('different seeds can diverge in their delivery interleaving under faults', async () => {
		const a = await runSim({ seed: 'x', faults: { reorder: 0.8, maxJitterMs: 40 } });
		const b = await runSim({ seed: 'y', faults: { reorder: 0.8, maxJitterMs: 40 } });
		// The same seed must still reproduce exactly...
		const a2 = await runSim({ seed: 'x', faults: { reorder: 0.8, maxJitterMs: 40 } });
		expect(a2.clientFrames).toEqual(a.clientFrames);
		// ...and at least one seed pair differs somewhere observable (ordering/timing).
		const differ =
			JSON.stringify(a.clientFrames) !== JSON.stringify(b.clientFrames) ||
			a.virtualTimeMs !== b.virtualTimeMs;
		expect(differ).toBe(true);
	});

	it('stamps a deterministic opaque token into the subscribed ack epoch, not the real wall time', async () => {
		const r = await runSim({ seed: 'epoch', clients: 1, topics: ['room'] });
		const sub = r.clientFrames[0].find((f) => f && f.type === 'subscribed');
		expect(sub).toBeTruthy();
		// The epoch is the per-process generation token, latched from the seeded
		// RNG the sim installs. It is an opaque u32, NOT the wall clock: the old
		// wall-clock latch would have made it the fixed virtual baseline (and, in
		// production, leaked the process start time).
		expect(Number.isInteger(sub.epoch)).toBe(true);
		expect(sub.epoch).toBeGreaterThanOrEqual(0);
		expect(sub.epoch).toBeLessThanOrEqual(0xffffffff);
		expect(sub.epoch).not.toBe(FIXED_EPOCH);
		// And it is deterministic: the same seed reproduces the same token, which
		// is what lets a simulation replay a schedule bit-for-bit.
		const again = await runSim({ seed: 'epoch', clients: 1, topics: ['room'] });
		const sub2 = again.clientFrames[0].find((f) => f && f.type === 'subscribed');
		expect(sub2.epoch).toBe(sub.epoch);
	});

	it('replaySim reproduces a clean run', async () => {
		const original = await runSim({ seed: 'replay-1' });
		const replay = await replaySim(original);
		expect(replay.reproduced).toBe(true);
	});

	it('replaySim reproduces a faulted run (drops + duplicates + reorder)', async () => {
		const original = await runSim({ seed: 'replay-2', faults: { drop: 0.3, duplicate: 0.2, reorder: 0.5, maxJitterMs: 30 } });
		const replay = await replaySim(original);
		expect(replay.reproduced).toBe(true);
	});
});

describe('runSim - a replay buffer in the handler', () => {
	it.each([1, 2])('gives the same frames and state on every run of one process with %i worker(s)', async (workers) => {
		const run = async () => {
			const replay = createReplay();
			const result = await runSim({ seed: 'same', clients: 3, topics: ['room'], workers, handler: {
				subscribe(_ws, topic, { platform }) { queueMicrotask(() => replay.publish(platform, topic, 'row', 1)); }
			} });
			return JSON.stringify([result.clientFrames, result.finalState]);
		};
		const first = await run();
		expect(first).toContain('"row"');
		for (let i = 0; i < 3; i++) expect(await run()).toBe(first);
	});
});

describe('runSim - faults preserve server-side invariants', () => {
	it('dropping and reordering wire frames never corrupts subscription bookkeeping', async () => {
		const r = await runSim({ seed: 'faults', clients: 4, topics: ['a', 'b'], faults: { drop: 0.25, reorder: 0.6, duplicate: 0.2, maxJitterMs: 25 } });
		// Transport faults are below the dispatch; server bookkeeping must stay sound.
		expect(r.invariantViolations).toEqual([]);
		expect(r.schedulerUncaught).toEqual([]);
	});
});

describe('runSimMany', () => {
	it('runs a seed sweep and each result is internally reproducible', async () => {
		const results = await runSimMany({ seeds: ['s0', 's1', 's2', 's3'], base: { clients: 3, topics: ['t'] } });
		expect(results.length).toBe(4);
		for (const r of results) {
			expect(r.invariantViolations).toEqual([]);
			const replay = await replaySim(r);
			expect(replay.reproduced).toBe(true);
		}
	});
});

describe('runSim - custom scenario + handler', () => {
	it.each([1, 2])('uses the upgrade subscription default and public opt-out on %i workers', async workers => {
		for (const authorizeWireSubscribe of [undefined, false]) {
			const result = await runSim({
				workers, clients: 1, topics: ['news'],
				handler: { upgrade: () => ({}) }, authorizeWireSubscribe
			});
			expect(result.config.authorizeWireSubscribe).toBe(authorizeWireSubscribe);
			const ack = result.clientFrames[0].find(f => f?.topic === 'news' && f.type);
			expect(ack).toMatchObject(authorizeWireSubscribe === false
				? { type: 'subscribed' }
				: { type: 'subscribe-denied', reason: 'FORBIDDEN' });
		}
	});

	it('honors a user subscribe hook denial without breaking bookkeeping', async () => {
		const r = await runSim({
			seed: 'hook',
			handler: {
				subscribe(ws, topic) { return topic === 'denied' ? 'FORBIDDEN' : null; }
			},
			scenario: async (api) => {
				const c = api.connect();
				await api.advance();
				c.subscribe('allowed');
				c.subscribe('denied');
				await api.advance();
			}
		});
		expect(r.invariantViolations).toEqual([]);
		const frames = r.clientFrames[0];
		const denied = frames.find((f) => f && f.type === 'subscribe-denied' && f.topic === 'denied');
		const ok = frames.find((f) => f && f.type === 'subscribed' && f.topic === 'allowed');
		expect(ok).toBeTruthy();
		expect(denied).toBeTruthy();
		// only the allowed topic is actually subscribed
		expect(r.finalState.topicCounts).toEqual({ allowed: 1 });
	});

	it('synthesizes a conforming handshake, and a caller\'s own headers still reach the handshake rule', async () => {
		/** @type {Array<{ state: string, status: string | null }>} */
		const outcomes = [];
		await runSim({
			seed: 'handshake',
			clients: 0,
			scenario: async (api) => {
				const plain = api.connect();
				const badKey = api.connect({ headers: { 'sec-websocket-key': 'not-a-key' } });
				const oldVersion = api.connect({ headers: { 'Sec-WebSocket-Version': '8' } });
				await api.advance();
				for (const c of [plain, badKey, oldVersion]) {
					outcomes.push({ state: c.state, status: c.rejection ? String(c.rejection.status).slice(0, 3) : null });
				}
			}
		});
		expect(outcomes).toEqual([
			{ state: 'open', status: null },
			{ state: 'rejected', status: '400' },
			{ state: 'rejected', status: '426' }
		]);
	});
});

describe('runSim - the socket double closes as uWS does', () => {
	it('cancels the pending upgrade when a client closes before acceptance', async () => {
		await runSim({
			clients: 0,
			upgradeAdmission: { maxConnections: 1 },
			handler: { async upgrade() { return {}; } },
			scenario: async (api) => {
				const cancelled = api.connect();
				cancelled.close();
				await api.advance();
				expect(cancelled.state).toBe('closed');
				expect(cancelled.serverWs).toBeNull();
				const next = api.connect();
				await api.advance();
				expect(next.state).toBe('open');
			}
		});
	});

	it('keeps synchronous setup closes final and returns each worker and address permit once', async () => {
		let mode;
		const result = await runSim({
			clients: 0,
			upgradeAdmission: { maxConnections: 3, maxConnectionsPerIp: 2 },
			handler: {
				attribution(data) {
					if (mode === 'frozen-refusal' || mode === 'frozen-setup') Object.freeze(data);
					if (mode === 'refusal' || mode === 'frozen-refusal') throw new Error('refused');
					return null;
				},
				open(ws) { if (mode === 'open-close') ws.end(1000, 'done'); }
			},
			scenario: async (api) => {
				const holder = api.connect();
				await api.advance();
				for (const [failure, code, reason] of [
					['open-close', 1000, 'done'],
					['refusal', 1008, 'Attribution failed'],
					['frozen-refusal', 1008, 'Attribution failed'],
					['frozen-setup', 1011, 'Connection setup failed']
				]) {
					mode = failure;
					const failed = api.connect();
					await api.advance();
					expect(failed.state).toBe('closed');
					expect(failed.closeInfo).toEqual({ code, reason });
					expect(failed.send({ type: 'ping' })).toBe(false);
				}
				mode = undefined;
				const replacement = api.connect();
				const sameAddress = api.connect();
				const otherAddress = api.connect({ headers: { 'x-forwarded-for': '192.0.2.1' } });
				const full = api.connect({ headers: { 'x-forwarded-for': '192.0.2.2' } });
				await api.advance();
				expect(holder.state).toBe('open');
				expect(replacement.state).toBe('open');
				expect(sameAddress.rejection.status).toMatch(/^429/);
				expect(otherAddress.state).toBe('open');
				expect(full.rejection.status).toMatch(/^503/);
			}
		});
		expect(result.schedulerUncaught).toEqual([]);
		expect(result.finalState.openConnections).toBe(3);
	});

	it('reports a close with no code, a close() and an unsendable code the way uWS does', async () => {
		/** @type {number[]} */
		const serverCodes = [];
		let refused = null;
		let seen = null;
		await runSim({
			clients: 0,
			handler: { close(ws, ctx) { serverCodes.push(ctx.code); } },
			scenario: async (api) => {
				const quiet = api.connect({});
				await api.advance();
				quiet.serverWs.end();
				const dropped = api.connect({});
				await api.advance();
				dropped.serverWs.close();
				const kept = api.connect({});
				await api.advance();
				try { kept.serverWs.end(5000, 'x'); } catch (err) { refused = err; }
				seen = {
					quiet: quiet.closeInfo,
					dropped: dropped.closeInfo,
					kept: kept.closeInfo,
					serverCodes: [...serverCodes]
				};
			}
		});
		// uWS reports 0 to the server's own close handler for a close frame with
		// no code, and the peer reads 1005; close() sends no frame, so both read
		// 1006. An unsendable code is refused and the connection stays open.
		expect(seen.quiet).toEqual({ code: 1005, reason: '' });
		expect(seen.dropped).toEqual({ code: 1006, reason: '' });
		expect(seen.serverCodes).toEqual([0, 1006]);
		expect(refused).toBeInstanceOf(TypeError);
		expect(seen.kept).toBeNull();
	});
});

describe('runSim - server-named subscription topic guard', () => {
	it('refuses invalid own-method ws.subscribe topics without joining internal cohorts', async () => {
		let refusedInOpen = null;
		let refusedDirect = null;
		let joinedAfterBad = null;
		let cohortJoined = null;
		const r = await runSim({
			seed: 'sim-sub-guard',
			clients: 0,
			handler: {
				open(ws) {
					try { ws.subscribe('room\u0000json'); } catch (err) { refusedInOpen = err; }
				}
			},
			scenario: async (api) => {
				const c = api.connect({});
				await api.advance();
				try { c.serverWs.subscribe('room\u0000json'); } catch (err) { refusedDirect = err; }
				joinedAfterBad = c.serverWs.isSubscribed('room\u0000json') || c.serverWs._topics.has('room\u0000json');
				// Internal transport enrollment still reaches the preserved own method.
				subscribeToCohort(c.serverWs, 'room\u0000json');
				cohortJoined = c.serverWs._topics.has('room\u0000json');
				c.subscribe('room');
				await api.advance();
			}
		});
		expect(refusedInOpen).toBeInstanceOf(TypeError);
		expect(refusedDirect).toBeInstanceOf(TypeError);
		expect(joinedAfterBad).toBe(false);
		expect(cohortJoined).toBe(true);
		expect(r.invariantViolations).toEqual([]);
		expect(r.finalState.topicCounts).toEqual({ room: 1 });
	});
});
