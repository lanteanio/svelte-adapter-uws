// RT-2587: Independent bounded reference model, 10-invariant checks, portable
// versioned traces, and seeded delta-minimizing exploration for one recipient
// delivery-authorization queue inside `svelte-adapter-uws/sim`.
//
// Experiment Card (RT-2587):
// - Question: Does `src/runtime/utils/delivery-authorization.js` satisfy all 10
//   recipient-queue safety, ordering, deadline-equality, ref-release, and
//   diagnostic-redaction invariants and match an independent bounded reference
//   model across all 7 initial traces and bounded seeded action histories?
// - Pins: `svelte-adapter-uws@0.6.0-next.98`, `DELIVERY_CONFORMANCE_SCHEMA_VERSION = 1`,
//   `test-vectors/delivery-authorization-traces.json`, `createScheduler` virtual clock.
// - Contract: Frozen linearization points L1-L5 (inline fast-path, admission bound
//   `buffered + pending <= maxPendingBytes`, revocation re-decision when transport
//   fills, exact boundary `now === deadline`, FIFO reentrancy & replacement isolation).
// - Oracle provenance: `createDeliveryQueueModel` implemented independently from
//   the frozen spec (zero code shared with `delivery-authorization.js`).
// - Workloads: 7 portable versioned initial traces + 120 bounded seeded histories
//   (up to 18 actions each over mixed sizes 0/normal/limit-adjacent, sync/async/
//   throw/reject/invalid policies, reentrant enqueue/close, block/drain, close/replace).
// - Held-out cases: Explicit zero-byte binary/control frames, exact deadline-1 vs
//   deadline equality, deferred reentrant send after socket close, and planted-bug
//   mutant SUT proving delta-minimization catches and shrinks discrepancies.
// - Budget: Deterministic virtual-clock execution, < 2s total runtime, zero I/O.
// - Acceptance: 7/7 initial traces pass all 10 invariants with 0 model/SUT mismatches;
//   120/120 bounded seeded histories report `"no discrepancy within the declared scope"`;
//   planted mutant SUT is caught, minimized, and preserves original alongside minimized.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	DELIVERY_CONFORMANCE_SCHEMA_VERSION,
	createDeliveryQueueModel,
	runDeliveryConformanceTrace,
	exploreDeliveryConformance
} from '../src/sim.js';

const traceBundle = JSON.parse(
	readFileSync(new URL('../test-vectors/delivery-authorization-traces.json', import.meta.url), 'utf8')
);

describe('RT-2587: portable delivery-authorization conformance traces', () => {
	it('ships a schema-versioned portable bundle containing all 7 initial traces with synthetic payloads only', () => {
		expect(traceBundle.schemaVersion).toBe(DELIVERY_CONFORMANCE_SCHEMA_VERSION);
		expect(traceBundle.invariants).toHaveLength(10);
		expect(traceBundle.traces).toHaveLength(7);
		const ids = traceBundle.traces.map((t) => t.id);
		expect(ids).toEqual([
			'trace-1-async-close-allow-late-drain',
			'trace-2-blocked-transport-fifo-drain',
			'trace-3-policy-change-delayed-result',
			'trace-4-limit-boundary-cleanup',
			'trace-5-reject-throw-timeout',
			'trace-6-reentrant-enqueue-close',
			'trace-7-replace-recipient-old-callback'
		]);
		// Portable trace artifacts carry synthetic payloads only (no secrets/credentials).
		const text = JSON.stringify(traceBundle);
		expect(text).not.toMatch(/bearer |password|cookie|authorization:/i);
	});

	for (const trace of traceBundle.traces) {
		it(`replays ${trace.id}: ${trace.title}`, async () => {
			const result = await runDeliveryConformanceTrace(trace);
			expect(result.firstMismatch, result.firstMismatch?.detail).toBeNull();
			expect(result.ok).toBe(true);
			expect(result.schemaVersion).toBe(DELIVERY_CONFORMANCE_SCHEMA_VERSION);
		});
	}
});

describe('RT-2587: held-out edge cases and boundary invariants', () => {
	it('handles zero-size binary application and zero-size control frames cleanly alongside normal frames', async () => {
		const trace = {
			schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
			id: 'heldout-zero-size-frames',
			seed: 'rt2587-heldout-zero',
			config: { maxPendingBytes: 512, timeoutMs: 30, closeOnOverflow: false },
			actions: [
				{ type: 'policyChange', mode: 'async', deniedTopics: [] },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'BIN0', binary: true, sizeClass: 'zero', topic: 'room' },
				{ type: 'enqueue', frameClass: 'control', payloadId: 'CTRL0', sizeClass: 'zero' },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'TXT0', sizeClass: 'zero', topic: 'room' },
				{ type: 'policyChange', mode: 'allow-sync', deniedTopics: [] },
				{ type: 'resolve', authId: 1, outcome: 'allow' }
			],
			expected: {
				deliveredPayloadIds: ['BIN0', 'CTRL0', 'TXT0'],
				lifecycle: 'open',
				closeCode: null,
				diagnosticReasons: []
			}
		};
		const result = await runDeliveryConformanceTrace(trace);
		expect(result.firstMismatch, result.firstMismatch?.detail).toBeNull();
		expect(result.ok).toBe(true);
		// Every acquired payload ref released exactly once.
		for (const ref of result.finalSut.payloadRefs) {
			expect(ref.acquires).toBe(1);
			expect(ref.releases).toBe(1);
			expect(ref.live).toBe(false);
		}
	});

	it('enforces exact deadline boundary: open at deadline-1 and closed with timeout at exact now === deadline', async () => {
		const trace = {
			schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
			id: 'heldout-deadline-equality',
			seed: 'rt2587-heldout-deadline',
			config: { maxPendingBytes: 512, timeoutMs: 25, closeOnOverflow: false },
			actions: [
				{ type: 'policyChange', mode: 'async', deniedTopics: [] },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'D1', topic: 'room', sizeClass: 'normal' },
				{ type: 'advance', deltaMs: 24 },
				{ type: 'advance', deltaMs: 1 },
				{ type: 'resolve', authId: 1, outcome: 'deny' },
				{ type: 'lateDrain', targetConnectionId: 'conn-1' }
			],
			expected: {
				deliveredPayloadIds: [],
				lifecycle: 'closed',
				closeCode: 1011,
				diagnosticReasons: ['timeout']
			}
		};
		const result = await runDeliveryConformanceTrace(trace);
		expect(result.firstMismatch, result.firstMismatch?.detail).toBeNull();
		expect(result.ok).toBe(true);
	});

	it('never attempts ws.send on a closed recipient when a policy closes inline or defers a reentrant send', async () => {
		const trace = {
			schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
			id: 'heldout-reentrant-enqueue-and-close-no-send',
			seed: 'rt2587-heldout-reentrant-close',
			config: { maxPendingBytes: 512, timeoutMs: 50, closeOnOverflow: false },
			actions: [
				{
					type: 'policyChange',
					mode: 'allow-sync',
					deniedTopics: [],
					reentrantAction: { type: 'enqueue', frameClass: 'application', payloadId: 'NESTED', topic: 'room' }
				},
				{ type: 'enqueue', frameClass: 'application', payloadId: 'OUTER', topic: 'room', sizeClass: 'normal' },
				{ type: 'replace', connectionId: 'conn-2' },
				{
					type: 'policyChange',
					mode: 'deny-sync',
					deniedTopics: [],
					reentrantAction: { type: 'close', mode: 'direct', code: 4401 }
				},
				{ type: 'enqueue', frameClass: 'application', payloadId: 'DENIED-AFTER-CLOSE', topic: 'room', sizeClass: 'normal' },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'TOP-LEVEL-CLOSED', topic: 'room', sizeClass: 'normal' }
			],
			expected: {
				deliveredPayloadIds: ['OUTER', 'NESTED'],
				lifecycle: 'closed',
				closeCode: 4401,
				diagnosticReasons: ['denied']
			}
		};
		const result = await runDeliveryConformanceTrace(trace);
		expect(result.firstMismatch, result.firstMismatch?.detail).toBeNull();
		expect(result.ok).toBe(true);
		expect(result.finalSut.forbiddenSendAttempts).toBe(0);
	});

	it('cross-connection late denial on replaced conn-1 never poisons refused tracking for live NEW-1 on conn-2', async () => {
		const trace = {
			schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
			id: 'heldout-cross-connection-late-denial',
			seed: 'rt2587-heldout-cross-conn-late-deny',
			config: { maxPendingBytes: 512, timeoutMs: 50, closeOnOverflow: false },
			actions: [
				{ type: 'policyChange', mode: 'async', deniedTopics: [] },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'OLD-1', topic: 'room', sizeClass: 'normal' },
				{ type: 'replace', connectionId: 'conn-2' },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'NEW-1', topic: 'room', sizeClass: 'normal' },
				{ type: 'resolve', authId: 1, outcome: 'deny' },
				{ type: 'resolve', authId: 2, outcome: 'allow' }
			],
			expected: {
				deliveredPayloadIds: ['NEW-1'],
				lifecycle: 'open',
				closeCode: null,
				diagnosticReasons: ['denied']
			}
		};
		const result = await runDeliveryConformanceTrace(trace);
		expect(result.firstMismatch, result.firstMismatch?.detail).toBeNull();
		expect(result.ok).toBe(true);
		expect(result.finalSut.sent).toEqual([
			{ connectionId: 'conn-2', payloadId: 'NEW-1', frameClass: 'application' }
		]);
	});

	it('targets the active connection when resolve omits authId and tracks reentrant held payload refs and drain-time denials', async () => {
		const trace = {
			schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
			id: 'heldout-omitted-authid-and-reentrant-held-refs',
			seed: 'rt2587-heldout-reentrant-refs',
			config: { maxPendingBytes: 512, timeoutMs: 50, closeOnOverflow: false },
			actions: [
				{
					type: 'policyChange',
					mode: 'async',
					deniedTopics: [],
					reentrantAction: { type: 'enqueue', frameClass: 'application', payloadId: 'NESTED-HELD', topic: 'room' }
				},
				{ type: 'enqueue', frameClass: 'application', payloadId: 'OUTER-HELD', topic: 'room', sizeClass: 'normal' },
				{ type: 'policyChange', mode: 'allow-sync', deniedTopics: [] },
				{ type: 'resolve', outcome: 'allow' },
				{ type: 'replace', connectionId: 'conn-2' },
				{ type: 'policyChange', mode: 'async', deniedTopics: [] },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'C2-OLD', topic: 'room', sizeClass: 'normal' },
				{ type: 'replace', connectionId: 'conn-3' },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'C3-ACTIVE', topic: 'room', sizeClass: 'normal' },
				// Omitted authId must resolve C3-ACTIVE on active conn-3, not stale C2-OLD on closed conn-2.
				{ type: 'resolve', outcome: 'allow' },
				// Drain-time denial: blocked transport holds frame, policy turns deny-sync, drain refuses it.
				{ type: 'transport', state: 'blocked', bufferedBytes: 32 },
				{ type: 'enqueue', frameClass: 'application', payloadId: 'DRAIN-DENY', topic: 'room', sizeClass: 'normal' },
				{ type: 'policyChange', mode: 'deny-sync', deniedTopics: [] },
				{ type: 'transport', state: 'ready' }
			],
			expected: {
				deliveredPayloadIds: ['OUTER-HELD', 'NESTED-HELD', 'C3-ACTIVE'],
				lifecycle: 'closed',
				closeCode: 1013,
				diagnosticReasons: ['denied']
			}
		};
		const result = await runDeliveryConformanceTrace(trace);
		expect(result.firstMismatch, result.firstMismatch?.detail).toBeNull();
		expect(result.ok).toBe(true);
		const nestedRef = result.finalSut.payloadRefs.find((r) => r.payloadId === 'NESTED-HELD');
		expect(nestedRef).toEqual({ payloadId: 'NESTED-HELD', acquires: 1, releases: 1, live: false });
		const drainRef = result.finalSut.payloadRefs.find((r) => r.payloadId === 'DRAIN-DENY');
		expect(drainRef).toEqual({ payloadId: 'DRAIN-DENY', acquires: 1, releases: 1, live: false });
	});

	it('reference model is purely deterministic and self-consistent across identical replays', () => {
		const runOnce = () => {
			const model = createDeliveryQueueModel({ maxPendingBytes: 512, timeoutMs: 50 });
			for (const action of traceBundle.traces[1].actions) model.step(action);
			return model.snapshot();
		};
		expect(runOnce()).toEqual(runOnce());
	});
});

describe('RT-2587: bounded seeded history exploration and delta-minimization', () => {
	it('reports no discrepancy within the declared scope across 120 bounded seeded histories', async () => {
		const report = await exploreDeliveryConformance({ count: 120, startSeed: 1, maxSteps: 18 });
		expect(report.firstMismatch, JSON.stringify(report.firstMismatch, null, 2)).toBeNull();
		expect(report.ok).toBe(true);
		expect(report.status).toBe('no discrepancy within the declared scope');
		expect(report.historiesChecked).toBe(120);
		expect(report.totalStepsChecked).toBeGreaterThan(500);
	});

	it('detects a discrepancy on a planted mutant SUT and delta-minimizes while keeping the original failing history', async () => {
		// Mutant SUT that ignores closed state and sends anyway (violating no-send-closed + state equivalence).
		const mutantFactory = (cfg) => {
			const inner = createDeliveryQueueModel(cfg);
			let sentToClosed = 0;
			return {
				async step(action) {
					if (action.type === 'resolve' && inner.snapshot().lifecycle === 'closed') {
						sentToClosed++;
					}
					return inner.step(action);
				},
				snapshot() {
					const s = inner.snapshot();
					return {
						...s,
						forbiddenSendAttempts: s.forbiddenSendAttempts + sentToClosed,
						controlPolicyCalls: 0,
						doubleSettlements: 0,
						rawDiagnostics: []
					};
				},
				cleanup() {}
			};
		};

		const report = await exploreDeliveryConformance({
			count: 40,
			startSeed: 1,
			maxSteps: 18,
			sutFactory: mutantFactory
		});
		expect(report.ok).toBe(false);
		expect(report.status).toBe('discrepancy');
		expect(report.firstMismatch).not.toBeNull();
		// Preserves original failing history alongside the shrunk minimized reproducer.
		expect(report.firstMismatch.original.actions.length).toBeGreaterThanOrEqual(report.firstMismatch.minimized.actions.length);
		expect(report.firstMismatch.minimized.actions.length).toBeLessThanOrEqual(5);
		expect(report.firstMismatch.mismatch.invariant).toBe('no-send-closed');
		// Replaying the minimized trace reproduces the exact failure.
		const replay = await runDeliveryConformanceTrace(report.firstMismatch.minimized, { sutFactory: mutantFactory });
		expect(replay.ok).toBe(false);
	});
});
