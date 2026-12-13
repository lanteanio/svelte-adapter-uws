// Unit tests for the in-process webhook delivery controls (plugins/webhooks/
// controls.js): the first-attempt admission gate, the retry budget and the
// endpoint-ejection breaker. Time is driven through a fake monotonic clock
// installed via the runtime seam, so refill and reset are exercised
// deterministically with no real waiting.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { runInNewContext } from 'node:vm';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/runtime/runtime.js';
import {
	createWebhookAdmission,
	createRetryBudget,
	createWebhookBreaker,
	WebhookCircuitOpenError,
	WebhookAdmissionDeniedError
} from '../src/plugins/webhooks/server.js';

let clock;
beforeEach(() => {
	clock = 0;
	setRuntimeEnv({ clock: { monotonic: () => clock } });
});
afterEach(() => {
	resetRuntimeEnv();
});

describe('WebhookCircuitOpenError', () => {
	it('matches across independently loaded modules without changing the public fields', async () => {
		const { WebhookCircuitOpenError: Other } = await import('../src/plugins/webhooks/controls.js?second');
		expect(Other).not.toBe(WebhookCircuitOpenError);
		const local = new WebhookCircuitOpenError();
		expect(local).toBeInstanceOf(Other);
		expect(new Other()).toBeInstanceOf(WebhookCircuitOpenError);
		expect({ ...local }).toEqual({ name: 'WebhookCircuitOpenError', code: 'WEBHOOK_CIRCUIT_OPEN' });
	});

	it('matches another realm by brand and keeps subclass checks local', () => {
		const brand = Symbol.for('lantean.error.webhook-circuit-open.v1');
		const foreign = runInNewContext('const e = new Error(); e[brand] = true; e', { brand });
		expect(foreign).toBeInstanceOf(WebhookCircuitOpenError);
		expect(new WebhookCircuitOpenError()[brand]).toBe(true);
		expect(Object.assign(new Error(), { code: 'WEBHOOK_CIRCUIT_OPEN' })).not.toBeInstanceOf(WebhookCircuitOpenError);
		expect({ [brand]: true }).not.toBeInstanceOf(WebhookCircuitOpenError);
		expect(new WebhookAdmissionDeniedError('queue')).not.toBeInstanceOf(WebhookCircuitOpenError);
		class SpecificError extends WebhookCircuitOpenError {}
		expect(new SpecificError()).toBeInstanceOf(WebhookCircuitOpenError);
		expect(new SpecificError()).toBeInstanceOf(SpecificError);
		expect(new WebhookCircuitOpenError()).not.toBeInstanceOf(SpecificError);
	});
});

describe('createRetryBudget', () => {
	it('validates its options', () => {
		expect(() => createRetryBudget({ capacity: 0 })).toThrow(/capacity/);
		expect(() => createRetryBudget({ refillPerSec: -1 })).toThrow(/refillPerSec/);
		expect(() => createRetryBudget({ maxKeys: 0 })).toThrow(/maxKeys/);
	});

	it('drains one token per take and denies when empty', () => {
		const b = createRetryBudget({ capacity: 2, refillPerSec: 0 });
		expect(b.take('k')).toBe(true);
		expect(b.take('k')).toBe(true);
		expect(b.take('k')).toBe(false);
		expect(b.tokensFor('k')).toBe(0);
	});

	it('refills continuously up to capacity over time', () => {
		const b = createRetryBudget({ capacity: 5, refillPerSec: 10 });
		for (let i = 0; i < 5; i++) expect(b.take('k')).toBe(true);
		expect(b.take('k')).toBe(false);
		clock += 300; // 0.3s * 10/s = 3 tokens
		expect(b.take('k')).toBe(true);
		expect(b.take('k')).toBe(true);
		expect(b.take('k')).toBe(true);
		expect(b.take('k')).toBe(false);
		clock += 100000; // long idle never exceeds capacity
		expect(b.tokensFor('k')).toBe(5);
	});

	it('keeps keys isolated', () => {
		const b = createRetryBudget({ capacity: 1, refillPerSec: 0 });
		expect(b.take('a')).toBe(true);
		expect(b.take('a')).toBe(false);
		expect(b.take('b')).toBe(true); // b's bucket is untouched by a
	});

	it('resets a key to full, or every key with no argument', () => {
		const b = createRetryBudget({ capacity: 1, refillPerSec: 0 });
		b.take('a'); b.take('b');
		b.reset('a');
		expect(b.take('a')).toBe(true);
		expect(b.take('b')).toBe(false);
		b.reset();
		expect(b.take('b')).toBe(true);
	});
});

describe('createWebhookAdmission', () => {
	it('validates its options', () => {
		expect(() => createWebhookAdmission({ capacity: 0 })).toThrow(/capacity/);
		expect(() => createWebhookAdmission({ refillPerSec: -1 })).toThrow(/refillPerSec/);
		expect(() => createWebhookAdmission({ maxKeys: 0 })).toThrow(/maxKeys/);
	});

	it('drains one token per take and denies when the origin is over its allowance', () => {
		const a = createWebhookAdmission({ capacity: 2, refillPerSec: 0 });
		expect(a.take('https://a.example')).toBe(true);
		expect(a.take('https://a.example')).toBe(true);
		expect(a.take('https://a.example')).toBe(false);
		expect(a.tokensFor('https://a.example')).toBe(0);
	});

	it('refills continuously up to capacity over time', () => {
		const a = createWebhookAdmission({ capacity: 5, refillPerSec: 10 });
		for (let i = 0; i < 5; i++) expect(a.take('o')).toBe(true);
		expect(a.take('o')).toBe(false);
		clock += 300; // 0.3s * 10/s = 3 tokens
		expect(a.take('o')).toBe(true);
		expect(a.take('o')).toBe(true);
		expect(a.take('o')).toBe(true);
		expect(a.take('o')).toBe(false);
		clock += 100000; // long idle never exceeds capacity
		expect(a.tokensFor('o')).toBe(5);
	});

	it('keeps origins isolated', () => {
		const a = createWebhookAdmission({ capacity: 1, refillPerSec: 0 });
		expect(a.take('https://a.example')).toBe(true);
		expect(a.take('https://a.example')).toBe(false);
		expect(a.take('https://b.example')).toBe(true);
	});

	it('resets a destination to full, or every destination with no argument', () => {
		const a = createWebhookAdmission({ capacity: 1, refillPerSec: 0 });
		a.take('a'); a.take('b');
		a.reset('a');
		expect(a.take('a')).toBe(true);
		expect(a.take('b')).toBe(false);
		a.reset();
		expect(a.take('b')).toBe(true);
	});

	it('does not hand a drained destination its allowance back when new keys arrive', () => {
		// The bypass this closes: a control that reclaims slots in insertion
		// order pushes the drained destination out of the map, and the next take
		// recreates it full. Naming throwaway destinations then costs nothing and
		// buys a fresh allowance.
		const a = createWebhookAdmission({ capacity: 1, refillPerSec: 0, maxKeys: 2 });
		expect(a.take('victim')).toBe(true);
		expect(a.take('victim')).toBe(false);
		expect(a.take('filler')).toBe(true);
		for (let i = 0; i < 50; i++) a.take('junk-' + i);
		expect(a.take('victim')).toBe(false);
		expect(a.tokensFor('victim')).toBe(0);
	});

	it('refuses a destination it has no slot to account for, rather than admitting it untracked', () => {
		const a = createWebhookAdmission({ capacity: 1, refillPerSec: 0, maxKeys: 2 });
		expect(a.take('a')).toBe(true);
		expect(a.take('b')).toBe(true);
		expect(a.take('c')).toBe(false); // both slots are mid-spend
		expect(a.take('d')).toBe(false);
	});

	it('reclaims a slot once its bucket has refilled to full, which changes nothing for that key', () => {
		const a = createWebhookAdmission({ capacity: 2, refillPerSec: 1, maxKeys: 2 });
		a.take('a'); a.take('a'); // a drained
		a.take('b'); a.take('b'); // b drained
		expect(a.take('c')).toBe(false);
		clock += 5000; // both refill to full, so dropping them is state-neutral
		expect(a.take('c')).toBe(true);
		expect(a.tokensFor('c')).toBe(1);
		// a was reclaimed while full, so it starts full again - the same tokens it
		// would have had, not an allowance handed back.
		expect(a.tokensFor('a')).toBe(2);
	});

	it('does not create or reclaim a slot just because tokensFor asked', () => {
		// Reading a destination's allowance is observability, so it must not be
		// able to take the last slot, evict the drained destination occupying it,
		// or report a number that only became true by asking.
		const a = createWebhookAdmission({ capacity: 1, refillPerSec: 0, maxKeys: 1 });
		expect(a.take('a')).toBe(true); // the one slot, now drained
		expect(a.tokensFor('unknown')).toBe(1); // spent nothing, holds no slot
		expect(a.tokensFor('a')).toBe(0);
		expect(a.take('a')).toBe(false);
	});

	it('carries a distinguishable code so a caller can requeue rather than dead-letter', () => {
		const err = new WebhookAdmissionDeniedError('https://a.example');
		expect(err).toBeInstanceOf(Error);
		expect(err.code).toBe('WEBHOOK_ADMISSION_DENIED');
		expect(err.message).toContain('https://a.example');
	});
});

describe('createWebhookBreaker', () => {
	it('validates its options', () => {
		expect(() => createWebhookBreaker({ failureThreshold: 0 })).toThrow(/failureThreshold/);
		expect(() => createWebhookBreaker({ resetMs: -1 })).toThrow(/resetMs/);
		expect(() => createWebhookBreaker({ maxKeys: 1.5 })).toThrow(/maxKeys/);
	});

	it('opens after the failure threshold and guard then throws', () => {
		const br = createWebhookBreaker({ failureThreshold: 3, resetMs: 1000 });
		expect(br.stateOf('fixture-endpoint-key')).toBe('healthy');
		br.failure(new Error('x'), 'fixture-endpoint-key');
		br.failure(new Error('x'), 'fixture-endpoint-key');
		expect(() => br.guard('fixture-endpoint-key')).not.toThrow(); // still healthy at 2 < 3
		br.failure(new Error('x'), 'fixture-endpoint-key');
		expect(br.stateOf('fixture-endpoint-key')).toBe('broken');
		const guard = () => br.guard('fixture-endpoint-key');
		expect(guard).toThrow(WebhookCircuitOpenError);
		expect(guard).toThrow(/^outbound webhook: endpoint circuit open$/);
	});

	it('a success resets the failure count before it opens', () => {
		const br = createWebhookBreaker({ failureThreshold: 2, resetMs: 1000 });
		br.failure(new Error('x'), 'k');
		br.success('k');
		br.failure(new Error('x'), 'k');
		expect(br.stateOf('k')).toBe('healthy'); // the success cleared the run
	});

	it('allows a single half-open probe after resetMs and closes on success', () => {
		const br = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		br.failure(new Error('x'), 'k');
		expect(br.stateOf('k')).toBe('broken');
		clock += 500;
		expect(() => br.guard('k')).toThrow(WebhookCircuitOpenError); // window not elapsed
		clock += 500; // now at resetMs
		expect(() => br.guard('k')).not.toThrow(); // one probe allowed
		expect(br.stateOf('k')).toBe('probing');
		expect(() => br.guard('k')).toThrow(WebhookCircuitOpenError); // only one
		br.success('k');
		expect(br.stateOf('k')).toBe('healthy');
	});

	it('re-opens when the half-open probe fails, restarting the window', () => {
		const br = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		br.failure(new Error('x'), 'k');
		clock += 1000;
		br.guard('k'); // probe allowed -> probing
		br.failure(new Error('x'), 'k'); // probe failed
		expect(br.stateOf('k')).toBe('broken');
		expect(() => br.guard('k')).toThrow(WebhookCircuitOpenError); // window restarted
		clock += 1000;
		expect(() => br.guard('k')).not.toThrow();
	});

	it('keeps keys isolated', () => {
		const br = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		br.failure(new Error('x'), 'a');
		expect(br.stateOf('a')).toBe('broken');
		expect(br.stateOf('b')).toBe('healthy');
		expect(() => br.guard('b')).not.toThrow();
	});

	it('resets a key to healthy, or every key with no argument', () => {
		const br = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		br.failure(new Error('x'), 'a');
		br.failure(new Error('x'), 'b');
		br.reset('a');
		expect(br.stateOf('a')).toBe('healthy');
		expect(br.stateOf('b')).toBe('broken');
		br.reset();
		expect(br.stateOf('b')).toBe('healthy');
	});

	it('does not let an ejected key back in when new keys arrive', () => {
		// Same bypass as the token buckets: reclaiming slots in insertion order
		// forgets the ejection record, so an endpoint the breaker threw out is
		// readmitted by naming keys nobody cares about.
		const br = createWebhookBreaker({ failureThreshold: 1, resetMs: 60000, maxKeys: 2 });
		br.failure(new Error('x'), 'ejected');
		br.failure(new Error('x'), 'other');
		for (let i = 0; i < 50; i++) br.guard('junk-' + i); // untracked, never ejected
		expect(br.stateOf('ejected')).toBe('broken');
		expect(() => br.guard('ejected')).toThrow(WebhookCircuitOpenError);
	});

	it('reports an untracked key as healthy without taking a slot for it', () => {
		// The twin of the tokensFor rule: reading a key's state is observability,
		// so polling it over keys the breaker has never seen must leave the tracked
		// ejections and the free slots exactly as they were.
		const br = createWebhookBreaker({ failureThreshold: 1, resetMs: 60000, maxKeys: 2 });
		br.failure(new Error('x'), 'ejected');
		for (let i = 0; i < 50; i++) expect(br.stateOf('unknown-' + i)).toBe('healthy');
		expect(br.stateOf('ejected')).toBe('broken');
		// The second slot was never spent on an observability call, so a real key
		// that starts failing is still tracked and still ejected.
		br.failure(new Error('x'), 'late');
		expect(br.stateOf('late')).toBe('broken');
	});

	it('reclaims the slot of a key that carries no failure record', () => {
		const br = createWebhookBreaker({ failureThreshold: 2, resetMs: 60000, maxKeys: 2 });
		br.guard('idle'); // healthy, nothing recorded
		br.failure(new Error('x'), 'shaky'); // one failure short of ejection
		br.failure(new Error('x'), 'fresh'); // takes idle's slot, not shaky's
		br.failure(new Error('x'), 'fresh');
		expect(br.stateOf('fresh')).toBe('broken');
		br.failure(new Error('x'), 'shaky');
		expect(br.stateOf('shaky')).toBe('broken'); // its first failure was kept
	});

	it('returns the same shared no-op release function while healthy', () => {
		const br = createWebhookBreaker({ failureThreshold: 2, resetMs: 1000 });
		const r1 = br.guard('a');
		const r2 = br.guard('b');
		const r3 = br.guard();
		expect(typeof r1).toBe('function');
		expect(r1).toBe(r2);
		expect(r1).toBe(r3);
		br.failure(new Error('x'), 'a'); // still healthy at 1 < 2
		const r4 = br.guard('a');
		expect(r4).toBe(r1);
		expect(() => r4()).not.toThrow();
		expect(br.stateOf('a')).toBe('healthy');
	});

	it('releases a half-open probe back to broken without restarting resetMs and tolerates repeated calls', () => {
		const br = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		br.failure(new Error('x'), 'k');
		clock += 1000;
		const release1 = br.guard('k');
		expect(typeof release1).toBe('function');
		expect(br.stateOf('k')).toBe('probing');
		expect(() => br.guard('k')).toThrow(WebhookCircuitOpenError);

		release1();
		expect(br.stateOf('k')).toBe('broken');

		// Cooldown was already elapsed and was NOT restarted, so the next guard probes immediately.
		const release2 = br.guard('k');
		expect(br.stateOf('k')).toBe('probing');
		// Calling release1 a second time is idempotent and does not disturb the new probe.
		expect(() => release1()).not.toThrow();
		expect(br.stateOf('k')).toBe('probing');

		release2();
		expect(br.stateOf('k')).toBe('broken');
		expect(() => release2()).not.toThrow();

		// Default (global '') key also releases cleanly.
		br.failure(new Error('x'));
		clock += 1000;
		const releaseDefault = br.guard();
		expect(br.stateOf()).toBe('probing');
		releaseDefault();
		expect(br.stateOf()).toBe('broken');
		expect(() => br.guard()).not.toThrow();
		expect(br.stateOf()).toBe('probing');
	});

	it('ignores stale probe release calls after success, failure, reset(key), reset(), or eviction', () => {
		// After success() and across a subsequent probing generation.
		const brSuccess = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		brSuccess.failure(new Error('x'), 'k');
		clock += 1000;
		const staleAfterSuccess = brSuccess.guard('k');
		brSuccess.success('k');
		expect(brSuccess.stateOf('k')).toBe('healthy');
		brSuccess.failure(new Error('x'), 'k');
		clock += 1000;
		const activeAfterSuccess = brSuccess.guard('k');
		expect(brSuccess.stateOf('k')).toBe('probing');
		expect(() => staleAfterSuccess()).not.toThrow();
		expect(brSuccess.stateOf('k')).toBe('probing');
		activeAfterSuccess();
		expect(brSuccess.stateOf('k')).toBe('broken');

		// After failure() and across a subsequent probing generation.
		const brFailure = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		brFailure.failure(new Error('x'), 'k');
		clock += 1000;
		const staleAfterFailure = brFailure.guard('k');
		brFailure.failure(new Error('probe failed'), 'k');
		expect(brFailure.stateOf('k')).toBe('broken');
		clock += 1000;
		brFailure.guard('k');
		expect(brFailure.stateOf('k')).toBe('probing');
		expect(() => staleAfterFailure()).not.toThrow();
		expect(brFailure.stateOf('k')).toBe('probing');

		// After reset(key) and across a subsequent probing generation.
		const brResetKey = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		brResetKey.failure(new Error('x'), 'k');
		clock += 1000;
		const staleAfterResetKey = brResetKey.guard('k');
		brResetKey.reset('k');
		expect(brResetKey.stateOf('k')).toBe('healthy');
		brResetKey.failure(new Error('x'), 'k');
		clock += 1000;
		brResetKey.guard('k');
		expect(brResetKey.stateOf('k')).toBe('probing');
		expect(() => staleAfterResetKey()).not.toThrow();
		expect(brResetKey.stateOf('k')).toBe('probing');

		// After reset() clears the map and recreates the key at probeGen 1.
		const brResetAll = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		brResetAll.failure(new Error('x'), 'k');
		clock += 1000;
		const staleAfterResetAll = brResetAll.guard('k');
		brResetAll.reset();
		expect(brResetAll.stateOf('k')).toBe('healthy');
		brResetAll.failure(new Error('x'), 'k');
		clock += 1000;
		brResetAll.guard('k');
		expect(brResetAll.stateOf('k')).toBe('probing');
		expect(() => staleAfterResetAll()).not.toThrow();
		expect(brResetAll.stateOf('k')).toBe('probing');

		// After slot reclamation/eviction and recreation of the key at probeGen 1.
		const brEvict = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000, maxKeys: 1 });
		brEvict.failure(new Error('x'), 'k');
		clock += 1000;
		const staleAfterEvict = brEvict.guard('k');
		brEvict.success('k');
		brEvict.failure(new Error('x'), 'other'); // reclaims 'k'
		brEvict.reset('other');
		brEvict.failure(new Error('x'), 'k'); // fresh entry at probeGen 0
		clock += 1000;
		brEvict.guard('k'); // fresh entry at probeGen 1
		expect(brEvict.stateOf('k')).toBe('probing');
		expect(() => staleAfterEvict()).not.toThrow();
		expect(brEvict.stateOf('k')).toBe('probing');
	});

	it('handles resetMs: 0 and explicit default-key reset("") across probe releases', () => {
		const brZero = createWebhookBreaker({ failureThreshold: 1, resetMs: 0 });
		brZero.failure(new Error('x'), 'k');
		expect(brZero.stateOf('k')).toBe('broken');
		const releaseZero = brZero.guard('k');
		expect(brZero.stateOf('k')).toBe('probing');
		expect(() => brZero.guard('k')).toThrow(WebhookCircuitOpenError);
		releaseZero();
		expect(brZero.stateOf('k')).toBe('broken');
		const secondZero = brZero.guard('k');
		expect(brZero.stateOf('k')).toBe('probing');
		brZero.success('k');
		expect(brZero.stateOf('k')).toBe('healthy');
		secondZero();
		expect(brZero.stateOf('k')).toBe('healthy');

		const brDefault = createWebhookBreaker({ failureThreshold: 1, resetMs: 1000 });
		brDefault.failure(new Error('x'));
		brDefault.failure(new Error('x'), 'other');
		clock += 1000;
		const staleDefault = brDefault.guard('');
		expect(brDefault.stateOf('')).toBe('probing');
		brDefault.reset('');
		expect(brDefault.stateOf('')).toBe('healthy');
		expect(brDefault.stateOf('other')).toBe('broken');
		brDefault.failure(new Error('x'), '');
		clock += 1000;
		brDefault.guard('');
		expect(brDefault.stateOf('')).toBe('probing');
		staleDefault();
		expect(brDefault.stateOf('')).toBe('probing');
	});
});
