// The worker pressure fold's per-connection input, driven over real sockets.
//
// counters.leaseSaturationPeak is the per-connection half of the pressure
// scalar: the worst send-gate reading since the last 1 Hz sample, folded
// worst-of into platform.pressure.value and halved after each sample. The
// server never consumes a permit from its mirror of the gate, so the only
// truthful producer is the client's own report - the optional `queued` field
// on `request-n`. These tests drive the REAL built runtime over a real ws
// client and read the fold input off the same module instance the server
// samples, pinning all three claims: an old client (no field) leaves the peak
// untouched, a reported backlog raises it by the reported fraction of the
// reference queue bound, and a hostile or malformed claim is clamped without
// disturbing the grant path.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describeUWS('request-n reported backlog over the real runtime', () => {
	let server = null;
	let state = null;
	let client = null;

	beforeAll(async () => {
		state = await import('./fixture/build/handler/state.js');
		server = await startRealRuntime();
		client = await connectRealClient(server.wsUrl);
		client.send({ type: 'hello', caps: ['lease'] });
		const ok = await client.waitFor((p) => p?.type === 'lease-ok', 5000);
		expect(ok, 'the server never honoured the lease cap').not.toBe(null);
		const grant = await client.waitFor((p) => p?.type === 'lease', 5000);
		expect(grant, 'the hello grant never arrived').not.toBe(null);
	}, 400000);

	afterAll(async () => {
		client?.close();
		await server?.stop();
	});

	// Grant frames received so far. Counted, not waited-for by predicate: every
	// grant frame is identical, so a predicate wait would read an earlier grant
	// back (the waitFor helper scans the whole frame history by design).
	function grantCount() {
		let n = 0;
		for (const raw of client.frames) {
			try { if (JSON.parse(raw).type === 'lease') n++; } catch { /* not json */ }
		}
		return n;
	}

	// Send one replenish and wait for the fresh grant it must be answered with.
	async function replenish(frame) {
		const before = grantCount();
		client.send(frame);
		const deadline = Date.now() + 5000;
		while (grantCount() <= before) {
			if (Date.now() >= deadline) throw new Error('re-grant never arrived for ' + JSON.stringify(frame));
			await sleep(5);
		}
	}

	// Wait for the next 1 Hz pressure sample tick and snapshot state synchronously
	// inside the metrics hook so later ticks cannot decay peak before we read it.
	function waitForNextTick() {
		return new Promise((resolve, reject) => {
			const previousHook = state.counters.metricsSampleHook;
			const timer = setTimeout(() => {
				state.counters.metricsSampleHook = previousHook;
				reject(new Error('the pressure sampler did not tick'));
			}, 5000);
			state.counters.metricsSampleHook = (sample) => {
				clearTimeout(timer);
				state.counters.metricsSampleHook = previousHook;
				const snapshot = {
					tick: state.counters.leaseSaturationTick,
					value: state.pressureSnapshot.value,
					peak: state.counters.leaseSaturationPeak
				};
				previousHook?.(sample);
				resolve(snapshot);
			};
		});
	}

	// Send a replenish right after a tick boundary and return the snapshot from
	// the 1 Hz tick that folds its report, even if a tick fires while the grant
	// round-trip is in flight.
	async function replenishAndSample(frame) {
		const baseline = await waitForNextTick();
		const previousHook = state.counters.metricsSampleHook;
		const captured = [];
		let pendingResolve = null;
		state.counters.metricsSampleHook = (sample) => {
			const snapshot = {
				tick: state.counters.leaseSaturationTick,
				value: state.pressureSnapshot.value,
				peak: state.counters.leaseSaturationPeak
			};
			previousHook?.(sample);
			if (pendingResolve !== null) {
				const resolve = pendingResolve;
				pendingResolve = null;
				resolve(snapshot);
			} else {
				captured.push(snapshot);
			}
		};
		try {
			await replenish(frame);
			if (state.counters.leaseSaturationWindowSum === 0 && captured.length > 0) {
				return captured.find((entry) => entry.peak > baseline.peak) ?? captured[captured.length - 1];
			}
			return await new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					pendingResolve = null;
					reject(new Error('the pressure sampler did not fold the report'));
				}, 5000);
				pendingResolve = (snapshot) => {
					clearTimeout(timer);
					resolve(snapshot);
				};
			});
		} finally {
			state.counters.metricsSampleHook = previousHook;
		}
	}

	it('leaves the peak at zero for a replenish with no reported backlog', async () => {
		expect(state.counters.leaseSaturationPeak).toBe(0);
		await replenish({ type: 'request-n', n: 256 });
		expect(state.counters.leaseSaturationWindowSum).toBe(0);
		expect(state.counters.leaseSaturationPeak).toBe(0);
	}, REAL_BOOT_BUDGET_MS);

	it('folds a reported backlog into the worker peak by its fraction of the bound', async () => {
		const sample = await replenishAndSample({ type: 'request-n', n: 256, queued: 128 });
		// peak is halved immediately after the sample folds 0.5; value is worst-of
		// lease saturation and any host pressure signal on the test runner.
		expect(sample.peak).toBe(0.25);
		expect(sample.value).toBeGreaterThanOrEqual(0.5);
	}, REAL_BOOT_BUDGET_MS);

	it('caps a hostile claim at 1 and still answers the grant', async () => {
		const sample = await replenishAndSample({ type: 'request-n', n: 256, queued: 999999999 });
		expect(sample.peak).toBe(0.5);
		expect(sample.value).toBe(1);
	}, REAL_BOOT_BUDGET_MS);

	it('collapses a malformed claim to zero and still answers the grant', async () => {
		// Let the previous case's peak decay away first, so a stale nonzero
		// cannot be misread as this frame's contribution. The sampler halves
		// once a second; the wait budget covers the five halvings needed.
		const decayDeadline = Date.now() + 15000;
		while (state.counters.leaseSaturationPeak > 0.05 && Date.now() < decayDeadline) await sleep(50);
		const floor = state.counters.leaseSaturationPeak;
		expect(floor, 'the peak never decayed - is the sampler running?').toBeLessThanOrEqual(0.05);
		await replenish({ type: 'request-n', n: 256, queued: 'abc' });
		expect(state.counters.leaseSaturationWindowSum).toBe(0);
		const sample = await waitForNextTick();
		// A malformed claim contributes nothing: only decay may have moved it.
		expect(sample.peak).toBeLessThanOrEqual(floor);
	}, REAL_BOOT_BUDGET_MS);
});
