import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { deliverStatefulWireBatch, statefulEnvelopeLength, statefulWireData } from '../src/runtime/handler/wire-fanout.js';
import { completeSerializedEnvelope } from '../src/runtime/utils/epoch.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { WS_SUBSCRIPTIONS, WS_CAPS } from '../src/runtime/utils/ws-symbols.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

function makeMockWs(topic, caps = []) {
	const ud = {};
	ud[WS_SUBSCRIPTIONS] = new Set([topic]);
	ud[WS_CAPS] = new Set(caps);
	const sent = { text: [], binary: [] };
	return {
		ud,
		sent,
		envelopes() { return sent.text.map((t) => JSON.parse(t)); },
		getUserData() { return ud; },
		send(payload, isBinary) {
			if (isBinary) sent.binary.push(new Uint8Array(payload));
			else sent.text.push(String(payload));
			return 1;
		},
		close() {}
	};
}

it('charges the complete JSON length even when a stateful envelope stays lazy', () => {
	const prefix = '{"topic":"example","event":"data","data":';
	for (const data of [null, undefined, true, false, -0, 0.000000321, NaN, Infinity, '?', { value: 42 }]) {
		const json = statefulWireData(data);
		expect(json).toBe(JSON.stringify(data ?? null));
		for (const seq of [null, 1, 123, Number.MAX_SAFE_INTEGER]) {
			for (const epoch of [null, 0, 4294967295]) {
				expect(statefulEnvelopeLength(prefix, json, seq, epoch))
					.toBe(completeSerializedEnvelope(prefix + json, seq, null, epoch).length);
			}
		}
	}
});

describe('deliverStatefulWireBatch zero-clone exclusion pass', () => {
	const CAP = 'test.zero-clone:1';
	const TOPIC = 'zero-clone-unit';

	it('passes the shared datas array directly with zero cloning when no entry excludes this socket', () => {
		const seenRefs = [];
		const wire = {
			capability: CAP,
			schemaVersion: 2,
			encode(_event, data) {
				seenRefs.push(data.updates);
				return Uint8Array.of(data.updates.length);
			}
		};
		const datas = [{ id: 1 }, { id: 2 }, { id: 3 }];
		const seqs = [10, 11, 12];
		const ws1 = makeMockWs(TOPIC, [CAP]);
		const ws2 = makeMockWs(TOPIC, [CAP]);

		deliverStatefulWireBatch({
			wire,
			event: 'update',
			datas,
			seqs,
			excludes: null,
			includedCount: 3,
			state: { schemaVersion: 2 },
			ws: ws1,
			ud: ws1.ud,
			topic: TOPIC,
			ensureId: () => 5,
			poison: () => { throw new Error('unexpected poison'); },
			send: (target, val, bin) => target.send(val, bin)
		});
		deliverStatefulWireBatch({
			wire,
			event: 'update',
			datas,
			seqs,
			state: { schemaVersion: 2 },
			ws: ws2,
			ud: ws2.ud,
			topic: TOPIC,
			ensureId: () => 5,
			poison: () => { throw new Error('unexpected poison'); },
			send: (target, val, bin) => target.send(val, bin)
		});

		expect(seenRefs).toHaveLength(2);
		expect(seenRefs[0]).toBe(datas);
		expect(seenRefs[1]).toBe(datas);
		expect(parseBinaryFrame(ws1.sent.binary[0])?.seq).toBe(12);
		expect(parseBinaryFrame(ws2.sent.binary[0])?.seq).toBe(12);
	});

	it('filters excluded entries minimally and stamps the last included entry seq', () => {
		let receivedUpdates = null;
		const wire = {
			capability: CAP,
			schemaVersion: 2,
			encode(_event, data) {
				receivedUpdates = data.updates;
				return Uint8Array.of(data.updates.length, 9);
			}
		};
		const ws = makeMockWs(TOPIC, [CAP]);
		const other = makeMockWs(TOPIC, [CAP]);
		const datas = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
		const seqs = [101, 102, 103];
		// Exclude the last entry so the frame seq must fall back to 102, not 103.
		const excludes = [other, undefined, ws];

		deliverStatefulWireBatch({
			wire,
			event: 'update',
			datas,
			seqs,
			excludes,
			includedCount: 2,
			state: { schemaVersion: 2 },
			ws,
			ud: ws.ud,
			topic: TOPIC,
			ensureId: () => 7,
			poison: () => { throw new Error('unexpected poison'); },
			send: (target, val, bin) => target.send(val, bin)
		});

		expect(receivedUpdates).not.toBe(datas);
		expect(receivedUpdates).toEqual([{ id: 'a' }, { id: 'b' }]);
		const frame = parseBinaryFrame(ws.sent.binary[0]);
		expect(frame?.seq).toBe(102);
		expect(Array.from(frame?.payload ?? [])).toEqual([2, 9]);
	});

	it('skips encode and send completely when all entries exclude this socket', () => {
		let encodeCalls = 0;
		const wire = {
			capability: CAP,
			schemaVersion: 2,
			encode() {
				encodeCalls++;
				return Uint8Array.of(1);
			}
		};
		const ws = makeMockWs(TOPIC, [CAP]);
		const datas = [{ id: 1 }, { id: 2 }];
		const seqs = [1, 2];
		const excludes = [ws, ws];

		const res = deliverStatefulWireBatch({
			wire,
			event: 'update',
			datas,
			seqs,
			excludes,
			state: { schemaVersion: 2 },
			ws,
			ud: ws.ud,
			topic: TOPIC,
			ensureId: () => 1,
			poison: () => { throw new Error('unexpected poison'); },
			send: (target, val, bin) => target.send(val, bin)
		});

		expect(res).toBe(1);
		expect(encodeCalls).toBe(0);
		expect(ws.sent.binary).toHaveLength(0);
		expect(ws.sent.text).toHaveLength(0);
	});

	it('respects excludes with original indices during per-entry fallback, partial JSON decline, and poison fallback', () => {
		const encodedSingle = [];
		const requestedEnvs = [];
		const wire = {
			capability: CAP,
			schemaVersion: 2,
			encode(ev, data) {
				if (ev.endsWith('-batch')) return null;
				encodedSingle.push(data.id);
				if (data.decline) return null;
				return Uint8Array.of(data.code);
			}
		};
		const ws = makeMockWs(TOPIC, [CAP]);
		const datas = [
			{ id: 'skip0', code: 10 },
			{ id: 'decl1', code: 20, decline: true },
			{ id: 'bin2', code: 30 },
			{ id: 'skip3', code: 40 },
			{ id: 'afterDrop4', code: 50 }
		];
		const seqs = [11, 12, 13, 14, 15];
		const excludes = [ws, undefined, undefined, ws, undefined];
		let poisoned = 0;
		let binarySends = 0;

		deliverStatefulWireBatch({
			wire,
			event: 'update',
			datas,
			seqs,
			epoch: 99,
			excludes,
			includedCount: 3,
			getEnvelope: (i) => {
				requestedEnvs.push(i);
				return JSON.stringify({ idx: i, seq: seqs[i], epoch: 99 });
			},
			state: { schemaVersion: 2 },
			ws,
			ud: ws.ud,
			topic: TOPIC,
			ensureId: () => 4,
			poison: () => { poisoned++; },
			send: (target, val, bin) => {
				target.send(val, bin);
				if (bin) {
					binarySends++;
					// Drop the first binary send (idx 2) so idx 4 falls back to JSON while idx 3 stays skipped.
					return 2;
				}
				return 1;
			}
		});

		expect(encodedSingle).toEqual(['decl1', 'bin2']);
		expect(requestedEnvs).toEqual([1, 4]);
		expect(poisoned).toBe(1);
		expect(binarySends).toBe(1);
		expect(ws.sent.binary).toHaveLength(1);
		expect(parseBinaryFrame(ws.sent.binary[0])?.seq).toBe(13);
		expect(ws.envelopes()).toEqual([
			{ idx: 1, seq: 12, epoch: 99 },
			{ idx: 4, seq: 15, epoch: 99 }
		]);
	});

	it('respects excludes when batch-level wire-id allocation fails (ensureId === -1)', () => {
		const wire = {
			capability: CAP,
			schemaVersion: 2,
			encode: () => Uint8Array.of(1, 2)
		};
		const ws = makeMockWs(TOPIC, [CAP]);
		const datas = [{ id: 0 }, { id: 1 }, { id: 2 }];
		const seqs = [21, 22, 23];
		const excludes = [undefined, ws, undefined];
		let poisoned = 0;

		deliverStatefulWireBatch({
			wire,
			event: 'update',
			datas,
			seqs,
			excludes,
			includedCount: 2,
			getEnvelope: (i) => JSON.stringify({ id: datas[i].id, seq: seqs[i] }),
			state: { schemaVersion: 2 },
			ws,
			ud: ws.ud,
			topic: TOPIC,
			ensureId: () => -1,
			poison: () => { poisoned++; },
			send: (target, val, bin) => target.send(val, bin)
		});

		expect(poisoned).toBe(1);
		expect(ws.sent.binary).toHaveLength(0);
		expect(ws.envelopes()).toEqual([
			{ id: 0, seq: 21 },
			{ id: 2, seq: 23 }
		]);
	});
});

describeUWS('production publishWireBatch noEcho zero-clone fanout', () => {
	const CAP = 'probe.noecho-zeroclone:1';
	let server;
	let state;
	let platform;

	beforeAll(async () => {
		server = await startRealRuntime();
		state = await import('./fixture/build/handler/state.js');
		({ platform } = await import('./fixture/build/handler/platform.js'));
		state.capCounts.adjust(null, [CAP]);
	}, 400000);

	afterAll(async () => {
		state?.capCounts.adjust([CAP], null);
		await server?.stop();
	});

	function withSockets(topic, specs, run) {
		const sockets = specs.map((caps) => makeMockWs(topic, caps));
		for (const ws of sockets) state.wsConnections.add(ws);
		try {
			return run(sockets);
		} finally {
			for (const ws of sockets) state.wsConnections.delete(ws);
		}
	}

	it('shares one datas array reference across all non-excluded peers and isolates excluded peers', () => {
		const topic = 'noecho-zeroclone-shared';
		/** @type {Map<object, any[]>} */
		const retainedByState = new Map();
		const wire = {
			capability: CAP,
			schemaVersion: 1,
			state: { onAttach: () => ({ id: Symbol('peer') }) },
			encode(_event, data, st) {
				// Retain the exact updates array handed to this peer so we can
				// assert both reference sharing (non-excluded) and retention safety
				// (excluded peers must never alias or clobber each other).
				retainedByState.set(st, data.updates);
				return Uint8Array.of(data.updates.length);
			}
		};

		withSockets(topic, [[CAP], [CAP], [CAP], [CAP], []], ([p1, p2, p3, p4, jsonPeer]) => {
			// p1 owns entry 0, p2 owns entry 2; p3 and p4 are excluded from nothing;
			// jsonPeer is excluded from entry 1.
			const entries = [
				{ data: { key: 'e0' }, excludeWs: p1 },
				{ data: { key: 'e1' }, excludeWs: jsonPeer },
				{ data: { key: 'e2' }, excludeWs: p2 }
			];
			platform.publishWireBatch(topic, 'update', entries, wire, { seq: true });

			const refs = [...retainedByState.values()];
			expect(refs).toHaveLength(4);
			const [refP1, refP2, refP3, refP4] = refs;

			// Non-excluded peers p3 and p4 share the exact same array reference (zero clone).
			expect(refP3).toBe(refP4);
			expect(refP3).toEqual([{ key: 'e0' }, { key: 'e1' }, { key: 'e2' }]);

			// Excluded peers p1 and p2 each get their own isolated filtered array.
			expect(refP1).not.toBe(refP3);
			expect(refP2).not.toBe(refP3);
			expect(refP1).not.toBe(refP2);
			expect(refP1).toEqual([{ key: 'e1' }, { key: 'e2' }]);
			expect(refP2).toEqual([{ key: 'e0' }, { key: 'e1' }]);

			// p2 excluded entry 2 (the last entry), so p2's batch frame seq is one less than p1/p3/p4.
			const seqP1 = parseBinaryFrame(p1.sent.binary[0])?.seq;
			const seqP2 = parseBinaryFrame(p2.sent.binary[0])?.seq;
			const seqP3 = parseBinaryFrame(p3.sent.binary[0])?.seq;
			expect(seqP1).toBe(seqP3);
			expect(seqP2).toBe(seqP3 - 1);

			// JSON peer receives entries 0 and 2 only (entry 1 excluded).
			const jsonData = jsonPeer.envelopes().map((e) => e.data);
			expect(jsonData).toEqual([{ key: 'e0' }, { key: 'e2' }]);
		});
	});

	it('skips a socket completely when includedCount is zero (single-entry noEcho)', () => {
		const topic = 'noecho-zeroclone-skip-all';
		const encodedRefs = [];
		const wire = {
			capability: CAP,
			schemaVersion: 1,
			state: { onAttach: () => ({ id: Symbol('peer') }) },
			encode(_event, data) {
				encodedRefs.push(data.updates);
				return Uint8Array.of(data.updates.length);
			}
		};

		withSockets(topic, [[CAP], [CAP], [CAP]], ([owner, peerA, peerB]) => {
			platform.publishWireBatch(topic, 'update', [
				{ data: { key: 'self', x: 1 }, excludeWs: owner }
			], wire, { seq: false });

			expect(owner.sent.binary).toHaveLength(0);
			expect(owner.sent.text).toHaveLength(0);
			expect(peerA.sent.binary).toHaveLength(1);
			expect(peerB.sent.binary).toHaveLength(1);
			// Only peerA and peerB encoded, and they shared the exact same datas array.
			expect(encodedRefs).toHaveLength(2);
			expect(encodedRefs[0]).toBe(encodedRefs[1]);
			expect(encodedRefs[0]).toEqual([{ key: 'self', x: 1 }]);
		});
	});

	it('preserves call-level excludeWs and snapshot aliasing safety under mid-batch toJSON mutation', () => {
		const topic = 'noecho-zeroclone-aliasing';
		const encodedSnapshots = [];
		const wire = {
			capability: CAP,
			schemaVersion: 1,
			state: { onAttach: () => ({ id: Symbol('peer') }) },
			encode(_event, data) {
				encodedSnapshots.push(JSON.parse(JSON.stringify(data.updates)));
				return Uint8Array.of(data.updates.length);
			}
		};

		withSockets(topic, [[CAP], [CAP], []], ([excluded, kept, jsonPeer]) => {
			const entries = [
				{ data: { v: 'first' } },
				{ data: null }
			];
			entries[1].data = {
				toJSON() {
					entries[0].data = { v: 'mutated' };
					entries[0].excludeWs = kept;
					return { v: 'second' };
				}
			};

			// Call-level excludeWs excludes `excluded` from every entry -> includedCount === 0.
			platform.publishWireBatch(topic, 'update', entries, wire, { seq: false, excludeWs: excluded });

			expect(excluded.sent.binary).toHaveLength(0);
			expect(excluded.sent.text).toHaveLength(0);
			expect(encodedSnapshots).toEqual([[{ v: 'first' }, { v: 'second' }]]);
			expect(jsonPeer.envelopes().map((e) => e.data)).toEqual([{ v: 'first' }, { v: 'second' }]);
		});
	});
});
