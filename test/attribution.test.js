// The trusted attribution contract, at its own seam: resolve-once validation,
// the fail-closed refusals, the frozen result, and the public accessor.
// The three surface suites drive the same module through real connections;
// this one pins the CONTRACT - which inputs resolve, which refuse, and that
// the stored object cannot be altered after the fact.

import { describe, expect, it } from 'vitest';
import {
	ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS,
	attribution,
	createAttributionFailureReporter,
	installAttribution,
	resolveAttribution
} from '../src/runtime/utils/attribution.js';
import { WS_ATTRIBUTION } from '../src/runtime/utils/ws-symbols.js';
import { attribution as connectionAttribution } from '../src/connection.js';
import { mockWs } from './_helpers.js';

describe('resolveAttribution', () => {
	it('resolves a full result, freezes it, and keeps only the contract fields', () => {
		const resolved = resolveAttribution(
			() => ({ tenantId: 'acme', principalId: 'user_1', entitlement: 'pro' }),
			{}
		);
		expect(resolved).toEqual({ tenantId: 'acme', principalId: 'user_1', entitlement: 'pro' });
		expect(Object.isFrozen(resolved)).toBe(true);
		expect(() => { /** @type {any} */ (resolved).tenantId = 'other'; }).toThrow();
	});

	it('hands the resolver the userData object itself, not a wrapper', () => {
		const user = { orgId: 'acme' };
		let seen = null;
		resolveAttribution((u) => { seen = u; return null; }, user);
		expect(seen).toBe(user);
	});

	it('treats absent resolver, null result, and all-absent fields as unattributed', () => {
		expect(resolveAttribution(undefined, {})).toBeNull();
		expect(resolveAttribution(null, {})).toBeNull();
		expect(resolveAttribution(() => null, {})).toBeNull();
		expect(resolveAttribution(() => undefined, {})).toBeNull();
		expect(resolveAttribution(() => ({}), {})).toBeNull();
		expect(resolveAttribution(() => ({ tenantId: null, principalId: undefined }), {})).toBeNull();
	});

	it('refuses a DEFINED non-function export instead of reading it as "no resolver"', () => {
		// `export const attribution = { tenantId: 'acme' }` - the object where
		// the resolver belongs - must not leave every connection silently
		// unattributed with every tenant-scoped limit stood down.
		for (const bad of [{ tenantId: 'acme' }, 'acme', 42, true, []]) {
			expect(() => resolveAttribution(/** @type {any} */ (bad), {}))
				.toThrow(/attribution export must be a function/);
		}
	});

	it('accepts exactly the realtime id rule and refuses everything outside it', () => {
		expect(resolveAttribution(() => ({ tenantId: 'a' }), {})).toEqual({ tenantId: 'a' });
		expect(resolveAttribution(() => ({ tenantId: 'A-Z_09' }), {})).toEqual({ tenantId: 'A-Z_09' });
		expect(resolveAttribution(() => ({ tenantId: 'x'.repeat(64) }), {}))
			.toEqual({ tenantId: 'x'.repeat(64) });
		for (const bad of ['', 'x'.repeat(65), 'has space', 'a\0b', 'a/b', 'a:b', 'ümlaut', 42, {}, true]) {
			expect(() => resolveAttribution(() => ({ tenantId: /** @type {any} */ (bad) }), {}))
				.toThrow(/attribution\.tenantId/);
		}
		expect(() => resolveAttribution(() => ({ principalId: 'no way' }), {}))
			.toThrow(/attribution\.principalId/);
		expect(() => resolveAttribution(() => ({ entitlement: 'no way' }), {}))
			.toThrow(/attribution\.entitlement/);
	});

	it('refuses a misshaped result: non-object, array, unknown field, thenable', () => {
		expect(() => resolveAttribution(() => 'acme', {})).toThrow(
			/^attribution must return .* or null; got a string of 4 UTF-16 code units$/
		);
		expect(() => resolveAttribution(() => ['acme'], {})).toThrow(/must return/);
		expect(() => resolveAttribution(() => ({ tenantid: 'acme' }), {}))
			.toThrow(/unknown field \(a string of 8 UTF-16 code units\)/);
		expect(() => resolveAttribution(() => Promise.resolve({ tenantId: 'acme' }), {}))
			.toThrow(/synchronous/);
	});

	it('propagates a throwing resolver instead of absorbing it', () => {
		expect(() => resolveAttribution(() => { throw new Error('boom'); }, {})).toThrow('boom');
	});

	it('does not flood the refusal message with an oversized value', () => {
		let message = '';
		try {
			resolveAttribution(() => ({ tenantId: 'z'.repeat(10_000) }), {});
		} catch (err) {
			message = /** @type {Error} */ (err).message;
		}
		expect(message).toContain('10000 UTF-16 code units');
		expect(message).not.toContain('zz');
		expect(message.length).toBeLessThan(300);
	});
});

describe('installAttribution and the public accessor', () => {
	it('stamps the frozen result on the slot and the accessor reads it back', () => {
		const userData = { token: 't' };
		const installed = installAttribution(() => ({ tenantId: 'acme' }), userData);
		expect(userData[WS_ATTRIBUTION]).toBe(installed);
		const ws = mockWs(userData);
		expect(attribution(ws)).toBe(installed);
		expect(Object.isFrozen(attribution(ws))).toBe(true);
	});

	it('leaves the slot absent for an unattributed connection', () => {
		const userData = {};
		expect(installAttribution(() => null, userData)).toBeNull();
		expect(Object.getOwnPropertySymbols(userData)).not.toContain(WS_ATTRIBUTION);
		expect(attribution(mockWs(userData))).toBeNull();
	});

	it('answers null for a handle whose native side already closed', () => {
		expect(attribution({ getUserData() { throw new Error('Invalid access'); } })).toBeNull();
	});

	it('the svelte-adapter-uws/connection accessor reads the exact object the runtime installed', () => {
		// The connection subpath deliberately loads no runtime module beyond the
		// import-free close contract, so its accessor is a second implementation
		// over the same `Symbol.for` slot.
		// Identity of the READ object is the contract that must hold: what the
		// runtime installed is what the production subpath returns.
		const userData = {};
		const installed = installAttribution(() => ({ tenantId: 'acme', entitlement: 'pro' }), userData);
		const ws = mockWs(userData);
		expect(connectionAttribution(ws)).toBe(installed);
		expect(connectionAttribution(mockWs({}))).toBeNull();
		expect(connectionAttribution({ getUserData() { throw new Error('closed'); } })).toBeNull();
	});
});

describe('createAttributionFailureReporter', () => {
	function capture(fn) {
		try { fn(); }
		catch (err) { return err; }
		throw new Error('expected throw');
	}

	it('throttles per finite failure kind over a 60 s monotonic window and reports suppressed repeats', () => {
		let mono = 0;
		const seen = [];
		const report = createAttributionFailureReporter({
			monotonicNow: () => mono,
			emit: (record) => seen.push(record)
		});

		const invalidTenant = capture(() => resolveAttribution(() => ({ tenantId: 'bad tenant' }), {}));
		const invalidPrincipal = capture(() => resolveAttribution(() => ({ principalId: 'bad principal' }), {}));
		const resolverCrash = new Error('upstream resolver crash');

		// First failure of each distinct kind emits immediately with dataClass 'application'.
		expect(report('req-1', invalidTenant)).toBe(true);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			component: 'runtime.websocket-attribution',
			event: 'runtime.websocket-attribution.failed',
			severity: 'error',
			dataClass: 'application',
			attributes: { requestId: 'req-1' }
		});
		expect(seen[0].attributes.suppressed).toBeUndefined();

		// Repeat of the same kind within 60 s is suppressed.
		mono = ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS - 1;
		expect(report('req-2', invalidTenant)).toBe(false);
		expect(report('req-3', invalidTenant)).toBe(false);
		expect(seen).toHaveLength(1);

		// Different failure kinds in the finite enum still emit independently.
		expect(report('req-4', invalidPrincipal)).toBe(true);
		expect(report('req-5', resolverCrash)).toBe(true);
		expect(seen).toHaveLength(3);

		// Once 60 s elapses on the monotonic clock, the throttled kind re-emits with its suppressed count.
		mono = ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS;
		expect(report('req-6', invalidTenant)).toBe(true);
		expect(seen).toHaveLength(4);
		expect(seen[3].attributes.suppressed).toBe(2);
	});

	it('classifies hostile Proxy throws safely without invoking traps and bounds failure kinds', () => {
		let mono = 1000;
		const seen = [];
		const report = createAttributionFailureReporter({
			monotonicNow: () => mono,
			emit: (record) => seen.push(record)
		});

		const { proxy: revokedProxy, revoke } = Proxy.revocable({}, {});
		revoke();
		let trapCalls = 0;
		const throwingTrapProxy = new Proxy({}, {
			get(_target, prop) {
				// WeakMap lookup must never invoke get traps; only diagnosticError inspects name/code/message.
				if (typeof prop === 'symbol') trapCalls++;
				throw new Error('hostile getter');
			}
		});

		// First hostile throw emits under resolver-threw with dataClass 'application'.
		expect(report('req-revoked', revokedProxy)).toBe(true);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			event: 'runtime.websocket-attribution.failed',
			dataClass: 'application',
			attributes: {
				requestId: 'req-revoked',
				error: { name: 'Error', code: null, message: 'Uninspectable thrown value' }
			}
		});

		// Second hostile throw within 60 s shares the same resolver-threw bucket and is suppressed.
		expect(report('req-trap', throwingTrapProxy)).toBe(false);
		expect(trapCalls).toBe(0);
		expect(seen).toHaveLength(1);

		// After 60 s, the throwing-trap proxy emits with suppressed: 1 and never accesses symbol keys.
		mono += ATTRIBUTION_FAILURE_REPORT_INTERVAL_MS;
		expect(report('req-trap-2', throwingTrapProxy)).toBe(true);
		expect(trapCalls).toBe(0);
		expect(seen).toHaveLength(2);
		expect(seen[1].attributes.suppressed).toBe(1);
		expect(seen[1].attributes.error.message).toBe('Uninspectable thrown value');
	});

	it('contains clock and emit throws inside createAttributionFailureReporter', () => {
		const brokenClock = createAttributionFailureReporter({
			monotonicNow: () => { throw new Error('clock boom'); },
			emit: () => {}
		});
		expect(brokenClock('req-clock', new Error('boom'))).toBe(false);

		const brokenEmit = createAttributionFailureReporter({
			monotonicNow: () => 500,
			emit: () => { throw new Error('emit boom'); }
		});
		expect(brokenEmit('req-emit', new Error('boom'))).toBe(false);
	});
});
