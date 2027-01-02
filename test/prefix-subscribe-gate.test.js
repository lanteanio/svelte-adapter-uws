// Process-wide library-owned prefix subscribe gates running BEFORE
// the application's subscribe / subscribeBatch hook without app exports.
//
// Proves:
// 1. Public API (`svelte-adapter-uws/subscriptions`):
//    - registerPrefixSubscribeGate, hasPrefixSubscribeGate,
//      getPrefixSubscribeGates.
//    - Strict prefix validation (`@<ns>/` and `__<ns>:`), idempotency on
//      identical (prefix, guard), conflict/overlap refusal, introspection,
//      and bundler-duplicated module safety (separate copy of subscriptions.js).
// 2. Verdict normalization and fail-closed guarantees:
//    - true, { allow: true }, string rewrite, { allow: true, topic }, async
//      allow/rewrite/deny.
//    - Fail-closed on false, { allow: false, reason? }, sync throw, async
//      reject, null, undefined, '', invalid rewritten topic, unknown object,
//      and throwing Proxy getter - ALWAYS denying before the app hook runs.
// 3. Policy and composition guarantees:
//    - Unclaimed `@`-prefixed topics are NOT widened; claimed prefix does NOT
//      disarm authorizeWireSubscribe ('legacy' or 'strict').
//    - Observer (`deniesUngrantedObserve`) and standalone resume
//      (`authorizeResumeTopics`) never bypass prefix gates for unheld topics.
//    - Clean composition with registerPluginOwnedPrefix + markSideEffectHooks.
// 4. Parity across ALL 3 surfaces:
//    - Built production runtime (subscribe-hooks + platform.subscribe +
//      platform.checkSubscribe).
//    - createTestServer (src/testing.js).
//    - Vite dev (src/vite.js via in-memory Duplex WebSocket wire frames:
//      subscribe, subscribe-batch, recover-on-subscribe, standalone resume,
//      authorizeWireSubscribe).

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as subscriptions from 'svelte-adapter-uws/subscriptions';
import {
	registerPrefixSubscribeGate,
	hasPrefixSubscribeGate,
	getPrefixSubscribeGates,
	registerPluginOwnedPrefix,
	markSideEffectHooks
} from 'svelte-adapter-uws/subscriptions';
import {
	WS_PLATFORM,
	WS_SUBSCRIPTIONS,
	accountClosedLogicalSubscriptions,
	isSubscriptionSettled,
	pendingSubscribeTotal,
	runPrefixSubscribeGate
} from '../src/runtime/utils/ws-symbols.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { deniesUngrantedObserve } from '../src/runtime/utils/subscribe-policy.js';
import { authorizeResumeTopics } from '../src/runtime/utils/resume-authorization.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { createScheduler } from '../src/runtime/sim-core.js';
import { createInMemoryApp, createInMemoryUwsHelpers } from '../src/runtime/sim-inmemory.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { connectInMemoryViteClient } from './helpers/in-memory-vite-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const GATE_REGISTRY_SYMBOL = Symbol.for('adapter-uws.prefix-subscribe-gates');
const PLUGIN_PREFIX_SYMBOL = Symbol.for('adapter-uws.plugin-owned-prefixes');

const MODULE_GRAPH = [
	'subscriptions.js',
	'runtime/runtime.js',
	'runtime/utils/ws-symbols.js',
	'runtime/utils/caps.js',
	'runtime/utils/close-contract.js',
	'runtime/utils/close-frame.js',
	'runtime/utils/timing-wheel.js',
	'runtime/utils/revocation-reason.js',
	'runtime/utils/socket-receiver.js',
	'runtime/utils/socket-record.js',
	'runtime/utils/subscribe-policy.js',
	'runtime/utils/subscription-topics.js',
	'runtime/utils/topic.js'
];

async function loadDuplicatedSubscriptionsCopy() {
	const dir = mkdtempSync(path.join(tmpdir(), 'adapter-uws-gate-copy-'));
	for (const file of MODULE_GRAPH) {
		mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		copyFileSync(path.join(SRC_DIR, file), path.join(dir, file));
	}
	const copy = await import(pathToFileURL(path.join(dir, 'subscriptions.js')).href);
	return { copy, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

function clearTestGates() {
	/** @type {Map<string, Function> | undefined} */ (globalThis[GATE_REGISTRY_SYMBOL])?.clear();
}

function makeMockSocket(platformRef = null) {
	const subs = new Set();
	const ud = {
		[WS_SUBSCRIPTIONS]: subs,
		[WS_PLATFORM]: platformRef
	};
	const nativeSubs = new Set();
	return {
		ud,
		subs,
		nativeSubs,
		getUserData() { return ud; },
		subscribe(topic) { nativeSubs.add(topic); return true; },
		unsubscribe(topic) { nativeSubs.delete(topic); return true; },
		isSubscribed(topic) { return nativeSubs.has(topic); },
		getBufferedAmount() { return 0; },
		send() { return 1; },
		cork(fn) { fn(); },
		close() {}
	};
}

afterEach(() => {
	clearTestGates();
});

describe('prefix subscribe gate registration, validation, introspection, and duplication', () => {
	it('validates @<ns>/ and __<ns>: prefixes strictly and rejects malformed inputs', () => {
		const guard = () => true;
		for (const bad of [
			'', '@', '@/', '@t', '@1bad/', '@bad space/', '@a/b/', '@' + 'a'.repeat(63) + '/',
			'__', '__:', '__1:', '__a:b:', '__bad space:', 'room/', 'room:', 'plain'
		]) {
			expect(() => registerPrefixSubscribeGate(bad, guard), 'prefix: ' + bad).toThrow();
		}
		expect(() => registerPrefixSubscribeGate(/** @type {any} */ (42), guard)).toThrow(TypeError);
		expect(() => registerPrefixSubscribeGate('@t/', /** @type {any} */ (null))).toThrow(TypeError);
		expect(() => registerPrefixSubscribeGate('@t/', /** @type {any} */ ('fn'))).toThrow(TypeError);

		// Valid @<ns>/ and __<ns>: registrations succeed.
		registerPrefixSubscribeGate('@t/', guard);
		registerPrefixSubscribeGate('@rt-live_v1/', guard);
		registerPrefixSubscribeGate('__gateplug:', guard);
		expect(hasPrefixSubscribeGate('@t/')).toBe(true);
		expect(hasPrefixSubscribeGate('@t/', guard)).toBe(true);
		expect(hasPrefixSubscribeGate('@t/', () => true)).toBe(false);
		expect(hasPrefixSubscribeGate('@unclaimed/')).toBe(false);
		expect(hasPrefixSubscribeGate(/** @type {any} */ (123))).toBe(false);

		const list = getPrefixSubscribeGates();
		expect(Object.isFrozen(list)).toBe(true);
		expect(list).toEqual(['@rt-live_v1/', '@t/', '__gateplug:']);
	});

	it('is idempotent on identical (prefix, guard) and refuses conflicting registrations', () => {
		const guardA = () => true;
		const guardB = () => false;
		registerPrefixSubscribeGate('@t/', guardA);
		// Exact same (prefix, guard) is a safe idempotent no-op.
		expect(() => registerPrefixSubscribeGate('@t/', guardA)).not.toThrow();
		// Different guard on same prefix throws.
		expect(() => registerPrefixSubscribeGate('@t/', guardB)).toThrow(/already has a different subscribe gate/);
		expect(hasPrefixSubscribeGate('@t/', guardA)).toBe(true);
		expect(hasPrefixSubscribeGate('@t/', guardB)).toBe(false);
	});

	it('shares registrations across bundler-duplicated copies of svelte-adapter-uws/subscriptions', async () => {
		const { copy, dispose } = await loadDuplicatedSubscriptionsCopy();
		try {
			expect(copy.registerPrefixSubscribeGate).not.toBe(subscriptions.registerPrefixSubscribeGate);
			const guard = (_ws, topic) => topic.slice('@dup/'.length);
			copy.registerPrefixSubscribeGate('@dup/', guard);

			expect(hasPrefixSubscribeGate('@dup/')).toBe(true);
			expect(hasPrefixSubscribeGate('@dup/', guard)).toBe(true);
			expect(getPrefixSubscribeGates()).toContain('@dup/');

			const ws = makeMockSocket();
			const res = await runPrefixSubscribeGate(ws, '@dup/room-7', 'wire');
			expect(res).toEqual({ denial: null, topic: 'room-7' });
		} finally {
			dispose();
		}
	});
});

describe('prefix subscribe gate verdict normalization, fail-closed safety, and policy integration', () => {
	it('handles allow, logical-topic rewrite, async verdicts, and every fail-closed denial shape', async () => {
		const ws = makeMockSocket({ id: 'plat' });
		const errors = [];

		// 1. Allow unchanged (true and { allow: true })
		registerPrefixSubscribeGate('@ok/', (_ws, topic, ctx) => {
			expect(ctx.prefix).toBe('@ok/');
			expect(ctx.wireTopic).toBe(topic);
			expect(ctx.lane).toBe('wire');
			expect(ctx.platform).toEqual({ id: 'plat' });
			return topic.endsWith('obj') ? { allow: true } : true;
		});
		expect(await runPrefixSubscribeGate(ws, '@ok/a', 'wire')).toEqual({ denial: null, topic: '@ok/a' });
		expect(await runPrefixSubscribeGate(ws, '@ok/obj', 'wire')).toEqual({ denial: null, topic: '@ok/obj' });

		// 2. Async string & object rewrite
		registerPrefixSubscribeGate('@rw/', async (_ws, topic) => {
			await Promise.resolve();
			const rest = topic.slice('@rw/'.length);
			return rest.startsWith('obj:') ? { allow: true, topic: rest.slice(4) } : rest;
		});
		expect(await runPrefixSubscribeGate(ws, '@rw/orders:42', 'wire')).toEqual({ denial: null, topic: 'orders:42' });
		expect(await runPrefixSubscribeGate(ws, '@rw/obj:users:9', 'wire')).toEqual({ denial: null, topic: 'users:9' });

		// 3. Explicit denials (false, { allow: false }, { allow: false, reason })
		registerPrefixSubscribeGate('@deny/', (_ws, topic) => {
			if (topic === '@deny/bool') return false;
			if (topic === '@deny/obj') return { allow: false };
			return { allow: false, reason: 'UNAUTHENTICATED' };
		});
		expect(await runPrefixSubscribeGate(ws, '@deny/bool', 'wire')).toEqual({ denial: 'FORBIDDEN', topic: '@deny/bool' });
		expect(await runPrefixSubscribeGate(ws, '@deny/obj', 'wire')).toEqual({ denial: 'FORBIDDEN', topic: '@deny/obj' });
		expect(await runPrefixSubscribeGate(ws, '@deny/custom', 'wire')).toEqual({ denial: 'UNAUTHENTICATED', topic: '@deny/custom' });

		// 4. Fail-closed on throw, async reject, null, undefined, invalid topic, unknown object, throwing Proxy
		const badCases = [
			['sync-throw', () => { throw new Error('boom'); }, 'INTERNAL_ERROR'],
			['async-reject', async () => { throw new Error('async boom'); }, 'INTERNAL_ERROR'],
			['null', () => null, 'FORBIDDEN'],
			['undefined', () => undefined, 'FORBIDDEN'],
			['empty-string', () => '', 'FORBIDDEN'],
			['invalid-topic-newline', () => 'bad\ntopic', 'FORBIDDEN'],
			['number', () => 123, 'FORBIDDEN'],
			['missing-allow', () => ({ topic: 'logical' }), 'FORBIDDEN'],
			['invalid-obj-topic', () => ({ allow: true, topic: '' }), 'FORBIDDEN'],
			['throwing-proxy', () => new Proxy({}, { get() { throw new Error('proxy trap'); } }), 'INTERNAL_ERROR']
		];
		for (let i = 0; i < badCases.length; i++) {
			const [name, fn, expectedDenial] = badCases[i];
			const prefix = '@bad' + i + '/';
			registerPrefixSubscribeGate(prefix, /** @type {any} */ (fn));
			const res = await runPrefixSubscribeGate(ws, prefix + 'item', 'wire', (err) => errors.push(err));
			expect(res.denial, name).toBe(expectedDenial);
		}
		// Sync throw, async reject, and throwing Proxy reported to onError.
		expect(errors.length).toBeGreaterThanOrEqual(3);

		// 5. Unclaimed prefix does not match.
		expect(await runPrefixSubscribeGate(ws, '@unclaimed/secret', 'wire')).toEqual({
			denial: null, topic: '@unclaimed/secret'
		});
	});

	it('gates unheld prefix-gated topics in observer and standalone resume policies even on an open server', () => {
		registerPrefixSubscribeGate('@t/', (_ws, topic) => (topic === '@t/ok' ? 'ok' : false));
		const emptySubs = new Set();
		const heldSubs = new Set(['@t/ok']);

		// Observer lane: unheld prefix-gated topic requires confirmation/authorization even when wire authz is off.
		expect(deniesUngrantedObserve(false, false, emptySubs, 'plain')).toBe(false);
		expect(deniesUngrantedObserve(false, false, emptySubs, '@t/ok')).toBe(true);
		expect(deniesUngrantedObserve(false, false, heldSubs, '@t/ok')).toBe(false);

		// Standalone resume: unheld prefix-gated topic is NEVER served blindly on an open server
		// (authorizationInForce: false); it is deferred for subscribe-time gate verification!
		const ws = makeMockSocket();
		const out = authorizeResumeTopics({
			ud: ws.ud,
			seqs: { '@t/ok': 1, '@t/denied': 1, plain: 1 },
			epochs: undefined,
			allowNonAscii: true,
			allowSystem: false,
			authorizationInForce: false
		});
		expect(out.seqs).toEqual({ plain: 1 });
		expect(out.refused).toEqual([]);
	});

	it('fails closed when a rewritten topic targets __ namespaces, another prefix gate, same-prefix smuggling, or disallowed non-ASCII', async () => {
		const ws = makeMockSocket();
		registerPrefixSubscribeGate('@t/', (_ws, topic) => {
			if (topic === '@t/same') return '@t/same';
			if (topic === '@t/smuggle-same') return '@t/other';
			if (topic.startsWith('@t/acme/')) return topic.slice('@t/acme/'.length);
			if (topic === '@t/nonascii') return 'caf\u00e9';
			return { allow: true, topic: topic.slice('@t/'.length) };
		});
		registerPrefixSubscribeGate('@other/', () => true);

		// Rewriting back to the exact original wireTopic is unchanged and allowed.
		expect(await runPrefixSubscribeGate(ws, '@t/same', 'wire', undefined, false)).toEqual({
			denial: null, topic: '@t/same'
		});
		// Rewriting to a DIFFERENT topic under the same registered prefix MUST fail closed.
		expect(await runPrefixSubscribeGate(ws, '@t/smuggle-same', 'wire', undefined, false)).toEqual({
			denial: 'FORBIDDEN', topic: '@t/smuggle-same'
		});
		// Rewriting into __ system or plugin namespaces MUST fail closed (string and object forms).
		expect(await runPrefixSubscribeGate(ws, '@t/acme/__group:admins', 'wire', undefined, false)).toEqual({
			denial: 'FORBIDDEN', topic: '@t/acme/__group:admins'
		});
		expect(await runPrefixSubscribeGate(ws, '@t/acme/__sys', 'wire', undefined, false)).toEqual({
			denial: 'FORBIDDEN', topic: '@t/acme/__sys'
		});
		expect(await runPrefixSubscribeGate(ws, '@t/__group:admins', 'wire', undefined, false)).toEqual({
			denial: 'FORBIDDEN', topic: '@t/__group:admins'
		});
		// Rewriting into another registered prefix gate MUST fail closed.
		expect(await runPrefixSubscribeGate(ws, '@t/acme/@other/secret', 'wire', undefined, false)).toEqual({
			denial: 'FORBIDDEN', topic: '@t/acme/@other/secret'
		});
		// Non-ASCII rewrite fails closed when allowNonAscii is false, allowed when allowNonAscii is true.
		expect(await runPrefixSubscribeGate(ws, '@t/nonascii', 'wire', undefined, false)).toEqual({
			denial: 'FORBIDDEN', topic: '@t/nonascii'
		});
		expect(await runPrefixSubscribeGate(ws, '@t/nonascii', 'platform', undefined, true)).toEqual({
			denial: null, topic: 'caf\u00e9'
		});
	});
});

(hasUWS ? describe : describe.skip)('prefix subscribe gate production runtime parity (subscribe-hooks + platform.subscribe + platform.checkSubscribe)', () => {
	let built;
	beforeAll(async () => {
		if (!buildFixtureOnce('default')) throw new Error('production fixture failed to build');
		const builtDir = path.join(ROOT, 'test/fixture', variantOut('default'));
		const [configMod, platformMod, hooksMod] = await Promise.all([
			import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href),
			import(pathToFileURL(path.join(builtDir, 'handler/platform.js')).href),
			import(pathToFileURL(path.join(builtDir, 'handler/subscribe-hooks.js')).href)
		]);
		configMod.app.ws('/__gate-test', {});
		built = {
			platform: platformMod.platform,
			runUserSubscribeGate: hooksMod.runUserSubscribeGate
		};
	}, 120_000);

	it('runs guard BEFORE the built app subscribe hook, rewrites to logical topic, and keeps wire membership on original wire topic', async () => {
		// The default fixture's built hooks.ws.js subscribe(ws, topic) calls
		// ws.isSubscribed(topic), ws.getTopics(), ws.getBufferedAmount(),
		// ws.getRemoteAddressAsText() - so spying on ws.isSubscribed observes
		// the exact topic delivered to the real built production subscribe hook!
		const order = [];
		const hookSeenTopics = [];
		registerPrefixSubscribeGate('@t/', (_ws, topic, ctx) => {
			order.push('gate:' + ctx.lane + ':' + topic);
			if (topic === '@t/deny') return { allow: false, reason: 'UNAUTHENTICATED' };
			return topic.slice('@t/'.length);
		});

		const baseWs = makeMockSocket(built.platform);
		const ws = {
			...baseWs,
			isSubscribed(topic) {
				order.push('app:' + topic);
				hookSeenTopics.push(topic);
				return baseWs.nativeSubs.has(topic);
			},
			getTopics() { return [...baseWs.nativeSubs]; },
			getRemoteAddressAsText() { return new Uint8Array(0); }
		};

		// Guard allow + rewrite -> real built app subscribe hook receives 'orders:1',
		// while wire subscription & membership stay bound to '@t/orders:1'!
		expect(await built.platform.subscribe(ws, '@t/orders:1')).toBeNull();
		expect(baseWs.subs.has('@t/orders:1')).toBe(true);
		expect(baseWs.nativeSubs.has('@t/orders:1')).toBe(true);
		expect(baseWs.subs.has('orders:1')).toBe(false);

		// Guard deny -> real built app hook NEVER runs, wire subscription NOT installed!
		expect(await built.platform.subscribe(ws, '@t/deny')).toBe('UNAUTHENTICATED');
		expect(baseWs.subs.has('@t/deny')).toBe(false);

		// checkSubscribe (lane 'check' and observer lane 'observer')
		expect(await built.platform.checkSubscribe(ws, '@t/deny')).toBe('UNAUTHENTICATED');
		expect(await built.platform.checkSubscribe(ws, '@t/orders:1', { requireGrant: true })).toBeNull();

		// Direct runUserSubscribeGate on 'wire' lane
		expect(await built.runUserSubscribeGate(ws, '@t/wire-ok', 'wire')).toBeNull();
		expect(await built.runUserSubscribeGate(ws, '@t/deny', 'wire')).toBe('UNAUTHENTICATED');

		expect(hookSeenTopics).toEqual(['orders:1', 'orders:1', 'wire-ok']);
		expect(order).toEqual([
			'gate:platform:@t/orders:1',
			'app:orders:1',
			'gate:platform:@t/deny',
			'gate:check:@t/deny',
			'gate:observer:@t/orders:1',
			'app:orders:1',
			'gate:wire:@t/wire-ok',
			'app:wire-ok',
			'gate:wire:@t/deny'
		]);
	});

	it('blocks forbidden rewrites and skips app hooks cleanly when ws closes mid-await in production runUserSubscribeGate', async () => {
		const appCalls = [];
		const diagnostics = [];
		setOperationalEventSink((ev) => diagnostics.push(ev));
		try {
			let releaseGate;
			const gateEntered = new Promise((resolve) => {
				registerPrefixSubscribeGate('@t/', async (_ws, topic) => {
					if (topic === '@t/close-mid-await') {
						resolve();
						await new Promise((r) => { releaseGate = r; });
						return 'after-close';
					}
					if (topic === '@t/nonascii') return 'caf\u00e9';
					return topic.slice('@t/'.length);
				});
			});
			registerPrefixSubscribeGate('@other/', () => true);

			const baseWs = makeMockSocket(built.platform);
			let closed = false;
			const ws = {
				...baseWs,
				getUserData() {
					if (closed) throw new Error('Invalid access of closed uWS.WebSocket');
					return baseWs.ud;
				},
				getBufferedAmount() {
					if (closed) throw new Error('Invalid access of closed uWS.WebSocket');
					return 0;
				},
				isSubscribed(topic) {
					appCalls.push(topic);
					return baseWs.nativeSubs.has(topic);
				},
				getTopics() { return [...baseWs.nativeSubs]; },
				getRemoteAddressAsText() { return new Uint8Array(0); }
			};

			// Disallowed rewrites fail closed before app hook on production wire lane.
			expect(await built.runUserSubscribeGate(ws, '@t/__group:admins', 'wire')).toBe('FORBIDDEN');
			expect(await built.runUserSubscribeGate(ws, '@t/@other/secret', 'wire')).toBe('FORBIDDEN');
			expect(await built.runUserSubscribeGate(ws, '@t/nonascii', 'wire')).toBe('FORBIDDEN');
			expect(appCalls).toEqual([]);

			// Closing socket mid-await during async prefix gate skips app hook with zero INTERNAL_ERROR diagnostics.
			const pending = built.runUserSubscribeGate(ws, '@t/close-mid-await', 'wire');
			await gateEntered;
			closed = true;
			accountClosedLogicalSubscriptions(baseWs.subs);
			releaseGate();
			expect(await pending).toBe('FORBIDDEN');
			expect(appCalls).toEqual([]);
			expect(diagnostics.filter((d) => d.event === 'runtime.subscribe-hook.failed')).toEqual([]);
		} finally {
			setOperationalEventSink(null);
		}
	});
});

(hasUWS ? describe : describe.skip)('prefix subscribe gates on the built WebSocket endpoint', () => {
	it('uses the wire topic for acknowledgements and the logical topic for app hooks', async () => {
		const seen = [];
		registerPrefixSubscribeGate('@board/', (_ws, topic, { lane }) => {
			seen.push([lane, topic]);
			const name = topic.slice('@board/'.length);
			return name.startsWith('archived-') ? { allow: false, reason: 'GONE' } : 'board:' + name;
		});
		const runtime = await startRealRuntime({ variant: 'resumeauthz' });
		let client;
		try {
			client = await connectRealClient(runtime.wsUrl);
			client.send({ type: 'subscribe', topic: '@board/first', ref: 1 });
			client.send({ type: 'subscribe', topic: '@board/archived-first', ref: 2 });
			client.send({ type: 'subscribe-batch', topics: ['@board/second', '@board/archived-second'], ref: 3 });
			for (const [ref, topic, type] of [
				[1, '@board/first', 'subscribed'],
				[2, '@board/archived-first', 'subscribe-denied'],
				[3, '@board/second', 'subscribed'],
				[3, '@board/archived-second', 'subscribe-denied']
			]) {
				const reply = await client.waitFor((frame) => frame?.ref === ref && frame.topic === topic, 3000);
				expect(reply?.parsed.type).toBe(type);
				if (type === 'subscribe-denied') expect(reply?.parsed.reason).toBe('GONE');
			}
			client.send({ type: 'calls', nonce: 'board-subscriptions' });
			const calls = await client.waitFor((frame) => frame?.event === 'calls' && frame.data.nonce === 'board-subscriptions');
			expect(calls?.parsed.data.topics.sort()).toEqual(['board:first', 'board:second']);
			for (const name of ['first', 'second']) {
				const wire = '@board/' + name;
				client.send({ type: 'unsubscribe', topic: wire });
				const released = await client.waitFor((frame) => frame?.event === 'released-board' && frame.data.wire === wire);
				expect(released?.parsed.data).toEqual({ wire, logical: 'board:' + name });
			}
			expect(seen).toEqual([
				['wire', '@board/first'], ['wire', '@board/archived-first'],
				['wire-batch', '@board/second'], ['wire-batch', '@board/archived-second']
			]);
		} finally {
			client?.close();
			await runtime.stop();
		}
	}, 120_000);

	it.each(['subscribe', 'subscribe-batch'])('drops %s when a client disconnects during its guard', async (type) => {
		let unblock;
		const blocked = new Promise((resolve) => { unblock = resolve; });
		let entered;
		registerPrefixSubscribeGate('@room/', async (ws) => {
			entered = { ws, ud: ws.getUserData() };
			await blocked;
			return 'room:current';
		});
		const runtime = await startRealRuntime({ variant: 'resumeauthz' });
		let client;
		try {
			client = await connectRealClient(runtime.wsUrl);
			const topic = '@room/current';
			client.send(type === 'subscribe' ? { type, topic, ref: 1 } : { type, topics: [topic], ref: 1 });
			await expect.poll(() => entered && pendingSubscribeTotal(entered.ud)).toBe(1);
			client.close();
			await expect.poll(() => isSubscriptionSettled(entered.ws)).toBe(true);
			unblock();
			await new Promise(setImmediate);
			expect(pendingSubscribeTotal(entered.ud)).toBe(0);
			expect(entered.ud.__resumeAuthzCalls).toBeUndefined();
		} finally {
			unblock();
			client?.close();
			await runtime.stop();
		}
	}, 120_000);

	it('defers a gated resume topic until the client subscribes', async () => {
		registerPrefixSubscribeGate('@board/', () => true);
		const runtime = await startRealRuntime({ variant: 'resumeopen' });
		let client;
		try {
			client = await connectRealClient(runtime.wsUrl);
			client.send({ type: 'resume', sessionId: 'returning-board', lastSeenSeqs: { '@board/current': 2, bulletin: 4 } });
			const immediate = await client.waitFor((frame) => frame?.event === 'resume-topics');
			expect(immediate?.parsed.data.seqs).toEqual({ bulletin: 4 });
			client.send({ type: 'subscribe', topic: '@board/current', ref: 1 });
			const deferred = await client.waitFor((frame) => frame?.event === 'resume-topics' && frame.data.seqs['@board/current'] === 2);
			expect(deferred?.parsed.data.seqs).toEqual({ '@board/current': 2 });
			expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 1)).not.toBeNull();
		} finally {
			client?.close();
			await runtime.stop();
		}
	}, 120_000);
});

(hasUWS ? describe : describe.skip)('prefix subscribe gate parity on createTestServer (src/testing.js)', () => {
	it('pairs native batch setup and teardown with wire topics after filtering denials', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const subscriptions = new Map();
		const released = [];
		registerPrefixSubscribeGate('@board/', (_ws, topic) => topic === '@board/archive' ? false : topic.slice(7));
		const server = await createTestServer({
			handler: {
				subscribeBatch(_ws, topics, ctx) {
					for (const [i, topic] of topics.entries()) subscriptions.set(ctx.wireTopics?.[i] ?? topic, topic);
					return {};
				},
				unsubscribe(_ws, topic) {
					released.push([topic, subscriptions.get(topic)]);
					subscriptions.delete(topic);
				}
			}
		});
		let client;
		try {
			client = await connectRealClient(server.wsUrl);
			client.send({ type: 'subscribe-batch', topics: ['@board/live', '@board/archive', 'plain'], ref: 1 });
			for (const topic of ['@board/live', 'plain']) {
				const reply = await client.waitFor((frame) => frame?.ref === 1 && frame.topic === topic);
				expect(reply?.parsed.type).toBe('subscribed');
				client.send({ type: 'unsubscribe', topic });
			}
			const denied = await client.waitFor((frame) => frame?.ref === 1 && frame.topic === '@board/archive');
			expect(denied?.parsed.type).toBe('subscribe-denied');
			await expect.poll(() => released).toEqual([['@board/live', 'live'], ['plain', 'plain']]);
			expect(subscriptions.size).toBe(0);
		} finally {
			client?.close();
			await server.close();
		}
	});

	it('runs prefix gate before app hook, rewrites logical topic while preserving wire topic, and composes with plugin-owned prefixes', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const appSeen = [];
		const gateSeen = [];

		registerPrefixSubscribeGate('@t/', (_ws, topic, ctx) => {
			gateSeen.push({ topic, lane: ctx.lane });
			if (topic === '@t/secret') return { allow: false, reason: 'UNAUTHENTICATED' };
			return { allow: true, topic: topic.slice('@t/'.length) };
		});
		registerPluginOwnedPrefix('__gatedplug:');
		registerPrefixSubscribeGate('__gatedplug:', (_ws, topic) => topic !== '__gatedplug:blocked');

		const hooks = markSideEffectHooks({
			subscribe(_ws, topic) {
				appSeen.push(topic);
				return topic !== 'nope';
			}
		}, ['subscribe']);

		const server = await createTestServer({ handler: hooks });
		try {
			const ws = makeMockSocket(server.platform);

			expect(await server.platform.subscribe(ws, '@t/room-a')).toBeNull();
			expect(ws.subs.has('@t/room-a')).toBe(true);
			expect(ws.subs.has('room-a')).toBe(false);

			// Guard denies BEFORE app hook runs!
			expect(await server.platform.subscribe(ws, '@t/secret')).toBe('UNAUTHENTICATED');
			expect(await server.platform.checkSubscribe(ws, '@t/secret')).toBe('UNAUTHENTICATED');

			// Guard rewrites to 'nope', app hook denies 'nope'.
			expect(await server.platform.subscribe(ws, '@t/nope')).toBe('FORBIDDEN');

			// Composition with plugin-owned prefix: guard blocks before app hook.
			expect(await server.platform.subscribe(ws, '__gatedplug:blocked')).toBe('FORBIDDEN');
			expect(await server.platform.subscribe(ws, '__gatedplug:ok')).toBeNull();

			expect(appSeen).toEqual(['room-a', 'nope', '__gatedplug:ok']);
			expect(gateSeen.map((g) => g.lane)).toEqual(['platform', 'platform', 'check', 'platform']);
		} finally {
			await server.close();
			globalThis[PLUGIN_PREFIX_SYMBOL]?.delete('__gatedplug:');
		}
	});

	it('blocks forbidden rewrites and skips app hooks/resume when socket closes mid-await on createTestServer wire frames', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: { plan: (payload) => [{ delayMs: 0, payload }] } });
		const seenApp = [];
		const seenResume = [];
		const diagnostics = [];
		const server = await createTestServer({
			__app: app,
			__uws: createInMemoryUwsHelpers(app),
			handler: {
				subscribe(_ws, topic) { seenApp.push('sub:' + topic); return true; },
				subscribeBatch(_ws, topics) { seenApp.push('batch:' + topics.join(',')); return {}; },
				resume(_ws, { lastSeenSeqs }) { seenResume.push(lastSeenSeqs); }
			}
		});
		setOperationalEventSink((ev) => diagnostics.push(ev));
		try {
			registerPrefixSubscribeGate('@other/', () => true);
			registerPrefixSubscribeGate('@t/', (_ws, topic) => {
				if (topic === '@t/nonascii') return 'caf\u00e9';
				return topic.slice('@t/'.length);
			});

			const c1 = app.connect();
			c1.subscribe('@t/__group:admins', 1);
			c1.subscribe('@t/@other/secret', 2);
			c1.subscribe('@t/nonascii', 3);
			c1.send({ type: 'subscribe-batch', topics: ['@t/__group:admins', '@t/@other/secret', '@t/nonascii'], ref: 4 });
			await scheduler.run();
			await new Promise((r) => setTimeout(r, 15));
			await scheduler.run();
			const denials = c1.json().filter((f) => f?.type === 'subscribe-denied');
			expect(denials.length).toBe(6);
			expect(denials.every((d) => d.reason === 'FORBIDDEN')).toBe(true);
			expect(seenApp).toEqual([]);
			c1.close();

			// Mid-await close on single subscribe and subscribe-batch.
			let releaseSingle;
			let markSingle;
			const singleEntered = new Promise((r) => { markSingle = r; });
			registerPrefixSubscribeGate('@tc1/', async () => {
				markSingle();
				await new Promise((r) => { releaseSingle = r; });
				return 'ok';
			});
			const c2 = app.connect();
			const ud2 = c2.serverWs.getUserData();
			c2.subscribe('@tc1/a', 10);
			await scheduler.run();
			await singleEntered;
			c2.close();
			releaseSingle();
			await new Promise((r) => setTimeout(r, 15));
			expect(pendingSubscribeTotal(ud2)).toBe(0);

			const batchResolvers = [];
			let markBatch;
			const batchEntered = new Promise((r) => { markBatch = r; });
			registerPrefixSubscribeGate('@tc2/', async (_ws, topic) => {
				const p = new Promise((r) => { batchResolvers.push(r); });
				if (batchResolvers.length === 2) markBatch();
				await p;
				return topic.slice('@tc2/'.length);
			});
			const c3 = app.connect();
			const ud3 = c3.serverWs.getUserData();
			c3.send({ type: 'subscribe-batch', topics: ['@tc2/b1', '@tc2/b2'], ref: 11, recover: { '@tc2/b1': { offset: 0 } } });
			await scheduler.run();
			await batchEntered;
			c3.close();
			for (const r of batchResolvers) r();
			await new Promise((r) => setTimeout(r, 15));

			expect(pendingSubscribeTotal(ud3)).toBe(0);
			expect(seenApp).toEqual([]);
			expect(seenResume).toEqual([]);
			expect(diagnostics.filter((d) => d.event === 'runtime.subscribe-hook.failed' || d.event === 'runtime.subscribe-batch-hook.failed')).toEqual([]);
		} finally {
			setOperationalEventSink(null);
			await server.close();
		}
	});
});

describe('prefix subscribe gate parity on Vite dev (in-memory Duplex WebSocket wire frames)', () => {
	let dev;
	let capturedPlatform = null;
	const appSubscribeCalls = [];
	const appBatchCalls = [];
	const resumeCalls = [];

	beforeAll(async () => {
		dev = await bootViteDev({
			handler: {
				open(_ws, { platform }) { capturedPlatform = platform; },
				subscribe(_ws, topic) {
					appSubscribeCalls.push(topic);
					if (topic === 'app-denied') return 'FORBIDDEN';
					return true;
				},
				subscribeBatch(_ws, topics) {
					appBatchCalls.push([...topics]);
					const out = {};
					for (const t of topics) {
						if (t === 'app-denied') out[t] = 'FORBIDDEN';
					}
					return out;
				},
				resume(ws, { lastSeenSeqs }) {
					resumeCalls.push({ ...lastSeenSeqs });
					for (const t of Object.keys(lastSeenSeqs)) {
						capturedPlatform.send(ws, t, 'replayed', { from: 'resume' }, { seq: 1 });
					}
				}
			}
		});
	}, 60_000);

	afterAll(async () => { await dev?.close(); });

	afterEach(() => {
		appSubscribeCalls.length = 0;
		appBatchCalls.length = 0;
		resumeCalls.length = 0;
	});

	it('rewrites logical topics for app subscribe/subscribeBatch while binding wire acks, publishes, recover, and resume to wire topics', async () => {
		const gateLanes = [];
		registerPrefixSubscribeGate('@t/', async (_ws, topic, ctx) => {
			gateLanes.push({ topic, lane: ctx.lane });
			if (topic === '@t/denied') return { allow: false, reason: 'UNAUTHENTICATED' };
			return topic.slice('@t/'.length);
		});

		const client = await connectInMemoryViteClient(dev);
		try {
			// 1. Single wire subscribe: allow + rewrite (subscribeBatch is exported so single routes through it)
			client.send({ type: 'subscribe', topic: '@t/chat', ref: 1 });
			const subOk = await client.waitFor((f) => f?.type === 'subscribed' && f.topic === '@t/chat');
			expect(subOk).not.toBeNull();
			expect(appBatchCalls.at(-1)).toEqual(['chat']);

			// Publish to wire topic '@t/chat' reaches the subscribed client!
			expect(capturedPlatform.publish('@t/chat', 'msg', { hello: 1 })).toBe(true);
			const delivered = await client.waitFor((f) => f?.topic === '@t/chat' && f.event === 'msg');
			expect(delivered).not.toBeNull();
			expect(delivered.parsed.data).toEqual({ hello: 1 });

			// 2. Single wire subscribe: guard denies BEFORE app hook runs!
			const beforeAppCount = appBatchCalls.length + appSubscribeCalls.length;
			client.send({ type: 'subscribe', topic: '@t/denied', ref: 2 });
			const subDenied = await client.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/denied');
			expect(subDenied).not.toBeNull();
			expect(subDenied.parsed.reason).toBe('UNAUTHENTICATED');
			expect(appBatchCalls.length + appSubscribeCalls.length).toBe(beforeAppCount);

			// 3. Wire subscribe-batch: mix of guard-allowed+rewritten, guard-denied, app-denied, and plain topic
			client.send({
				type: 'subscribe-batch',
				topics: ['@t/ok-batch', '@t/denied', '@t/app-denied', 'plain-room'],
				ref: 3
			});
			const batchOk = await client.waitFor((f) => f?.type === 'subscribed' && f.topic === '@t/ok-batch');
			const batchPlain = await client.waitFor((f) => f?.type === 'subscribed' && f.topic === 'plain-room');
			const batchGuardDeny = await client.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/denied' && f.ref === 3);
			const batchAppDeny = await client.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/app-denied' && f.ref === 3);
			expect(batchOk).not.toBeNull();
			expect(batchPlain).not.toBeNull();
			expect(batchGuardDeny?.parsed.reason).toBe('UNAUTHENTICATED');
			expect(batchAppDeny?.parsed.reason).toBe('FORBIDDEN');

			// App subscribeBatch received rewritten logical topics ONLY for non-guard-denied entries!
			expect(appBatchCalls.at(-1)).toEqual(['ok-batch', 'app-denied', 'plain-room']);

			// 4. Recover-on-subscribe on wire topic '@t/rec' passes guard, rewrites to app hook, and replays on wire topic '@t/rec'!
			client.send({ type: 'subscribe', topic: '@t/rec', ref: 4, recover: { offset: 0, epoch: subOk.parsed.epoch } });
			const replayed = await client.waitFor((f) => f?.topic === '@t/rec' && f.event === 'replayed');
			const recSub = await client.waitFor((f) => f?.type === 'subscribed' && f.topic === '@t/rec');
			expect(replayed).not.toBeNull();
			expect(recSub).not.toBeNull();
			expect(resumeCalls.at(-1)).toEqual({ '@t/rec': 0 });

			// 5. Standalone resume on unheld denied topic '@t/denied' defers (never calls resume blindly);
			//    subsequent subscribe denies '@t/denied' BEFORE resume or app hook, while '@t/res2' replays!
			const beforeResumeCount = resumeCalls.length;
			client.send({ type: 'resume', sessionId: 'sess-1', lastSeenSeqs: { '@t/denied': 0, '@t/res2': 0 } });
			client.send({ type: 'subscribe', topic: '@t/denied', ref: 5 });
			const deniedResumeSub = await client.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/denied' && f.ref === 5);
			expect(deniedResumeSub?.parsed.reason).toBe('UNAUTHENTICATED');
			expect(resumeCalls.length).toBe(beforeResumeCount);

			client.send({ type: 'subscribe', topic: '@t/res2', ref: 6 });
			const res2 = await client.waitFor((f) => f?.topic === '@t/res2' && f.event === 'replayed');
			expect(res2).not.toBeNull();
			expect(resumeCalls.at(-1)).toEqual({ '@t/res2': 0 });

			expect(gateLanes.some((g) => g.lane === 'wire')).toBe(true);
			expect(gateLanes.some((g) => g.lane === 'wire-batch')).toBe(true);
		} finally {
			client.close();
		}
	});

	it.each(['subscribe', 'subscribeBatch'])('pairs rewritten topics with wire unsubscribes through %s', async (hook) => {
		const followed = new Map();
		const released = [];
		registerPrefixSubscribeGate('@board/', (_ws, topic) =>
			topic === '@board/archive' ? false : 'board:' + topic.slice('@board/'.length));
		const handler = {
			unsubscribe(_ws, topic) {
				released.push([topic, followed.get(topic)]);
				followed.delete(topic);
			}
		};
		if (hook === 'subscribe') {
			handler.subscribe = (_ws, topic, { wireTopic }) => {
				followed.set(wireTopic, topic);
				return true;
			};
		} else {
			handler.subscribeBatch = (_ws, topics, { wireTopics }) => {
				for (const [i, topic] of topics.entries()) followed.set(wireTopics?.[i] ?? topic, topic);
				return {};
			};
		}
		const pairDev = await bootViteDev({ handler });
		let client;
		try {
			client = await connectInMemoryViteClient(pairDev);
			client.send({ type: 'subscribe', topic: '@board/first', ref: 1 });
			const single = await client.waitFor((frame) => frame?.ref === 1 && frame.topic === '@board/first');
			expect(single?.parsed.type).toBe('subscribed');

			const batchTopics = ['@board/live', '@board/archive', '@board/next', 'plain-room'];
			client.send({ type: 'subscribe-batch', topics: batchTopics, ref: 2 });
			for (const topic of batchTopics) {
				const reply = await client.waitFor((frame) => frame?.ref === 2 && frame.topic === topic);
				expect(reply?.parsed.type).toBe(topic === '@board/archive' ? 'subscribe-denied' : 'subscribed');
			}

			const expected = [
				['@board/first', 'board:first'],
				['@board/live', 'board:live'],
				['@board/next', 'board:next'],
				['plain-room', 'plain-room']
			];
			expect([...followed]).toEqual(expected);
			for (const [topic] of expected) client.send({ type: 'unsubscribe', topic });
			await expect.poll(() => released).toEqual(expected);
			expect(followed.size).toBe(0);
		} finally {
			client?.close();
			await pairDev.close();
		}
	});


	it('does NOT widen unclaimed @-prefixed topics or disarm authorizeWireSubscribe', async () => {
		const authzDev = await bootViteDev({
			pluginOptions: { authorizeWireSubscribe: true },
			handler: {}
		});
		try {
			registerPrefixSubscribeGate('@t/', () => true);
			const client = await connectInMemoryViteClient(authzDev);
			try {
				// Unclaimed @other/secret is denied under authorizeWireSubscribe: true.
				client.send({ type: 'subscribe', topic: '@other/secret', ref: 1 });
				const otherDenied = await client.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@other/secret');
				expect(otherDenied?.parsed.reason).toBe('FORBIDDEN');

				// Claimed @t/ungranted ALSO stays denied under authorizeWireSubscribe: true (no server grant)!
				client.send({ type: 'subscribe', topic: '@t/ungranted', ref: 2 });
				const claimedDenied = await client.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/ungranted');
				expect(claimedDenied?.parsed.reason).toBe('FORBIDDEN');
			} finally {
				client.close();
			}
		} finally {
			await authzDev.close();
		}
	});

	it('blocks malicious rewrites and skips app hooks + resume cleanly when client closes mid-await on single subscribe and subscribe-batch', async () => {
		const diagnostics = [];
		const closedEvents = [];
		let capturedWrapped = null;
		const seenApp = [];
		const seenResume = [];
		const closeDev = await bootViteDev({
			handler: {
				open(ws) { capturedWrapped = ws; },
				subscribe(_ws, topic) { seenApp.push('sub:' + topic); return true; },
				subscribeBatch(_ws, topics) { seenApp.push('batch:' + topics.join(',')); return {}; },
				resume(_ws, { lastSeenSeqs }) { seenResume.push(lastSeenSeqs); },
				close() { closedEvents.push('closed'); }
			}
		});
		setOperationalEventSink((ev) => diagnostics.push(ev));
		try {
			registerPrefixSubscribeGate('@other/', () => true);

			// 1. Malicious rewrites over real wire frames (single + batch) fail closed before app hook!
			registerPrefixSubscribeGate('@t/', (_ws, topic) => {
				if (topic === '@t/nonascii') return 'caf\u00e9';
				return topic.slice('@t/'.length);
			});
			const c1 = await connectInMemoryViteClient(closeDev);
			try {
				c1.send({ type: 'subscribe', topic: '@t/__group:admins', ref: 1 });
				expect((await c1.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 1))?.parsed.reason).toBe('FORBIDDEN');
				c1.send({ type: 'subscribe', topic: '@t/@other/secret', ref: 2 });
				expect((await c1.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 2))?.parsed.reason).toBe('FORBIDDEN');
				c1.send({ type: 'subscribe', topic: '@t/nonascii', ref: 3 });
				expect((await c1.waitFor((f) => f?.type === 'subscribe-denied' && f.ref === 3))?.parsed.reason).toBe('FORBIDDEN');

				c1.send({
					type: 'subscribe-batch',
					topics: ['@t/__group:admins', '@t/@other/secret', '@t/nonascii'],
					ref: 4
				});
				expect((await c1.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/__group:admins' && f.ref === 4))?.parsed.reason).toBe('FORBIDDEN');
				expect((await c1.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/@other/secret' && f.ref === 4))?.parsed.reason).toBe('FORBIDDEN');
				expect((await c1.waitFor((f) => f?.type === 'subscribe-denied' && f.topic === '@t/nonascii' && f.ref === 4))?.parsed.reason).toBe('FORBIDDEN');
				expect(seenApp).toEqual([]);
			} finally {
				c1.close();
			}

			// 2. Socket closes mid-await during async prefix gate on single subscribe!
			let releaseSingle;
			let markSingleEntered;
			const singleEntered = new Promise((r) => { markSingleEntered = r; });
			registerPrefixSubscribeGate('@close1/', async () => {
				markSingleEntered();
				await new Promise((r) => { releaseSingle = r; });
				return 'room-after-close';
			});
			const c2 = await connectInMemoryViteClient(closeDev);
			const ud2 = capturedWrapped.getUserData();
			c2.send({ type: 'subscribe', topic: '@close1/a', ref: 10 });
			await singleEntered;
			c2.close();
			await new Promise((r) => setTimeout(r, 20));
			releaseSingle();
			await new Promise((r) => setTimeout(r, 20));
			expect(pendingSubscribeTotal(ud2)).toBe(0);

			// 3. Socket closes mid-await during async prefix gate on subscribe-batch (with recover)!
			const batchResolvers = [];
			let markBatchEntered;
			const batchEntered = new Promise((r) => { markBatchEntered = r; });
			registerPrefixSubscribeGate('@close2/', async (_ws, topic) => {
				const p = new Promise((r) => { batchResolvers.push(r); });
				if (batchResolvers.length === 2) markBatchEntered();
				await p;
				return topic.slice('@close2/'.length);
			});
			const c3 = await connectInMemoryViteClient(closeDev);
			const ud3 = capturedWrapped.getUserData();
			c3.send({
				type: 'subscribe-batch',
				topics: ['@close2/b1', '@close2/b2'],
				ref: 11,
				recover: { '@close2/b1': { offset: 0 } }
			});
			await batchEntered;
			c3.close();
			await new Promise((r) => setTimeout(r, 20));
			for (const r of batchResolvers) r();
			await new Promise((r) => setTimeout(r, 20));

			expect(pendingSubscribeTotal(ud3)).toBe(0);
			expect(seenApp).toEqual([]);
			expect(seenResume).toEqual([]);
			expect(closedEvents.length).toBeGreaterThanOrEqual(2);
			expect(diagnostics.filter((d) => d.event === 'runtime.subscribe-hook.failed' || d.event === 'runtime.subscribe-batch-hook.failed')).toEqual([]);
		} finally {
			setOperationalEventSink(null);
			await closeDev.close();
		}
	});
});
