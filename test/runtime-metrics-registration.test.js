// Runtime metrics registration via `platform.setMetrics(registry)`.
//
// Leaving `websocket.metrics` unset and calling `platform.setMetrics(registry)`
// in `init({ platform })` keeps the app's metrics module strictly inside the
// app's single server graph (zero duplicate bundling, module-level boot side
// effects run exactly once) while binding every adapter instrument - including
// pre-hook upgrade refusals (403 bad_origin, 429 ip_rate_limit, 503
// connection_capacity / over_capacity / deferred_overflow) - onto the app's
// single shared registry.

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateMetricsRegistry, createMetricRegistry, createPreAttachCounter, readMetricMirror, resetMetricMirror, pluginMetricRegistry } from '../src/runtime/utils/metrics.js';
import { createTestServer } from '../src/testing.js';
import { createInMemoryApp, createInMemoryUwsHelpers, createScheduler, createFaultEngine, createSeededRng } from '../src/sim.js';
import uws from '../src/vite.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS } from './helpers/real-runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const describeUWS = hasUWS ? describe : describe.skip;

function expectReplacedRegistry(held) {
	for (const method of ['counter', 'gauge', 'histogram']) {
		expect(() => held[method]('late_' + method)).toThrow(/read platform\.metrics again/i);
	}
}

function expectReentrantBindRefused(platform, duringBind) {
	const target = createMetricRegistry();
	const registry = {
		...target,
		counter(...args) {
			duringBind();
			return target.counter(...args);
		}
	};
	expect(() => platform.setMetrics(registry)).toThrow(/read platform\.metrics again/i);
}

function makeLabelRegistry() {
	const series = new Map();
	const keyOf = (name, labels) => {
		if (!labels || typeof labels !== 'object') return name;
		const entries = Object.entries(labels).filter(([, v]) => v !== undefined);
		if (entries.length === 0) return name;
		entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `${name}{${entries.map(([k, v]) => `${k}="${String(v)}"`).join(',')}}`;
	};
	return {
		series,
		counter(name) {
			return {
				inc(labelsOrValue, maybeValue) {
					const labels = typeof labelsOrValue === 'object' ? labelsOrValue : undefined;
					const delta = typeof labelsOrValue === 'number'
						? labelsOrValue
						: (typeof maybeValue === 'number' ? maybeValue : 1);
					const k = keyOf(name, labels);
					series.set(k, (series.get(k) || 0) + delta);
				}
			};
		},
		gauge(name) {
			return {
				set(value) { series.set(name, value); },
				remove() { series.delete(name); }
			};
		},
		histogram(name) {
			return {
				observe(labels) {
					const k = keyOf(name + '_count', labels);
					series.set(k, (series.get(k) || 0) + 1);
				}
			};
		},
		get(name, labels) { return series.get(keyOf(name, labels)) ?? 0; }
	};
}

function makeFakeUpgradeReqRes(opts = {}) {
	const headers = Object.fromEntries(
		Object.entries({
			host: 'allowed.test',
			upgrade: 'websocket',
			connection: 'Upgrade',
			'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
			'sec-websocket-version': '13',
			origin: opts.origin ?? 'http://allowed.test',
			...(opts.headers ?? {})
		}).map(([k, v]) => [k.toLowerCase(), v])
	);
	const ipBytes = Buffer.from(opts.ip ?? '198.51.100.10');
	const state = {
		status: null,
		body: '',
		upgraded: false,
		userData: null,
		aborted: false,
		abortFn: null
	};
	const req = {
		getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
		forEach: (fn) => { for (const [k, v] of Object.entries(headers)) fn(k, v); },
		getUrl: () => opts.path ?? '/ws',
		getQuery: () => opts.query ?? '',
		getMethod: () => 'get'
	};
	const res = {
		cork(fn) { fn(); return this; },
		writeStatus(s) { state.status = s; return this; },
		writeHeader() { return this; },
		end(body = '') { state.body = String(body); return this; },
		endWithoutBody() { return this; },
		close() { return this; },
		onAborted(fn) { state.abortFn = fn; return this; },
		getRemoteAddressAsText() { return ipBytes.buffer.slice(ipBytes.byteOffset, ipBytes.byteOffset + ipBytes.byteLength); },
		getProxiedRemoteAddressAsText() { return new ArrayBuffer(0); },
		upgrade(userData) { state.upgraded = true; state.userData = userData; opts.onUpgrade?.(userData); }
	};
	return { req, res, state };
}

describe('metrics registration helpers', () => {
	it('validates plain and callable registries and rejects invalid values', () => {
		const plain = makeLabelRegistry();
		const callable = Object.assign(() => {}, { counter: plain.counter, gauge: plain.gauge });
		expect(() => validateMetricsRegistry(plain)).not.toThrow();
		expect(() => validateMetricsRegistry(callable)).not.toThrow();

		for (const bad of [null, undefined, 42, 'metrics', {}, { counter: () => {} }, { gauge: () => {} }]) {
			expect(() => validateMetricsRegistry(bad), String(bad)).toThrow(TypeError);
		}
	});

	it('aggregates pre-attach counts by label set, caps cardinality, and flushes once', () => {
		const buf = createPreAttachCounter();
		buf.inc({ reason: 'bad_origin' });
		buf.inc({ reason: 'bad_origin' }, 2);
		buf.inc({ reason: 'ip_rate_limit' });
		buf.inc(undefined, 3);
		buf.inc({}, 2);

		const recorded = [];
		buf.flush({
			inc(labels, value) {
				// Mirror strict prom-client registries that reject undefined label objects on bulk inc.
				if (labels === undefined) throw new TypeError('labels must be an object');
				recorded.push({ labels, value });
			}
		});
		expect(recorded).toEqual([
			{ labels: { reason: 'bad_origin' }, value: 3 },
			{ labels: { reason: 'ip_rate_limit' }, value: 1 },
			{ labels: {}, value: 5 }
		]);

		// Second flush is a no-op (already cleared).
		recorded.length = 0;
		buf.flush({ inc(labels, value) { recorded.push({ labels, value }); } });
		expect(recorded).toEqual([]);

		// Cardinality cap prevents unbounded pre-attach growth.
		for (let i = 0; i < 100; i++) buf.inc({ k: String(i) });
		buf.flush({ inc(labels, value) { recorded.push({ labels, value }); } });
		expect(recorded).toHaveLength(64);
	});
});

describe('createTestServer platform.setMetrics(registry)', () => {
	let server = null;
	afterEach(async () => {
		await server?.close();
		server = null;
	});

	it('attaches a runtime registry in init(), replays pre-attach refusals, and enforces conflict rules', async () => {
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: createFaultEngine({ rng: createSeededRng(1) }) });
		const registry = makeLabelRegistry();
		const other = makeLabelRegistry();

		server = await createTestServer({
			__app: app,
			__uws: createInMemoryUwsHelpers(app),
			protection: 'siege',
			upgradeAdmission: { maxConnections: 1 }
		});
		// Reading platform.metrics or metricsSnapshot() lazily activates the built-in registry,
		// and an untouched built-in registry can still be replaced by setMetrics().
		const held = server.platform.metrics;
		expect(typeof await server.platform.metricsSnapshot()).toBe('string');

		// Trigger a refusal before setMetrics() attaches the custom registry.
		const preRefused = app.connect({ headers: {} });
		expect(preRefused.state).toBe('rejected');
		expect(preRefused.rejection?.status).toContain('503');

		// Attach at runtime: replaces the untouched built-in registry and replays the count.
		expectReentrantBindRefused(server.platform, () => held.counter('during_bind_total').inc());
		expect(server.platform.metrics).toBe(held);
		server.platform.setMetrics(registry);
		expect(server.platform.metrics).toBe(registry);
		expectReplacedRegistry(held);
		expect(registry.get('upgrade_rejected_total', { reason: 'siege' })).toBe(1);

		// Idempotent for the exact same registry reference (no double-replay).
		server.platform.setMetrics(registry);
		expect(registry.get('upgrade_rejected_total', { reason: 'siege' })).toBe(1);

		// Subsequent refusals increment directly on the attached registry.
		const postRefused = app.connect({ headers: {} });
		expect(postRefused.state).toBe('rejected');
		expect(postRefused.rejection?.status).toContain('503');
		expect(registry.get('upgrade_rejected_total', { reason: 'siege' })).toBe(2);

		const snap = await server.platform.metricsSnapshot();
		expect(snap).toContain('upgrade_rejected_total{reason="siege"} 2');

		// Validation and conflict guards.
		expect(() => server.platform.setMetrics(/** @type {any} */ ({}))).toThrow(TypeError);
		expect(() => server.platform.setMetrics(other)).toThrow(/already configured/);
	});

	it('accepts callable registries and rejects overriding an options.metrics registry', async () => {
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: createFaultEngine({ rng: createSeededRng(2) }) });
		const base = makeLabelRegistry();
		const callable = Object.assign(() => {}, { counter: base.counter, gauge: base.gauge });

		server = await createTestServer({
			__app: app,
			__uws: createInMemoryUwsHelpers(app),
			handler: {
				init({ platform }) {
					platform.setMetrics(callable);
				}
			}
		});
		expect(server.platform.metrics).toBe(callable);
		await server.close();

		const app2 = createInMemoryApp({ scheduler: createScheduler(), faultEngine: createFaultEngine({ rng: createSeededRng(3) }) });
		server = await createTestServer({ __app: app2, __uws: createInMemoryUwsHelpers(app2), metrics: base });
		expect(() => server.platform.setMetrics(base)).not.toThrow();
		expect(() => server.platform.setMetrics(makeLabelRegistry())).toThrow(/already configured/);
	});

	it('isolates overlapping servers and detaches the closed server plugin mirror', async () => {
		const createSim = (seed) => {
			const app = createInMemoryApp({ scheduler: createScheduler(), faultEngine: createFaultEngine({ rng: createSeededRng(seed) }) });
			return { app, options: { __app: app, __uws: createInMemoryUwsHelpers(app) } };
		};
		const first = createSim(1);
		const second = createSim(2);
		const firstRegistry = makeLabelRegistry();
		const secondRegistry = makeLabelRegistry();
		const pluginMetric = 'smooth_commands_evicted_total';
		const firstCounter = pluginMetricRegistry(firstRegistry).counter(pluginMetric, 'Plugin commands evicted', ['queue']);
		const secondCounter = pluginMetricRegistry(secondRegistry).counter(pluginMetric, 'Plugin commands evicted', ['queue']);

		server = await createTestServer({ ...first.options, metrics: firstRegistry });
		const other = await createTestServer(second.options);
		try {
			other.platform.setMetrics(secondRegistry);
			expect(first.app.connect().state).toBe('open');
			expect(second.app.connect().state).toBe('open');
			firstCounter.inc({ queue: 'client' }, 1);
			secondCounter.inc({ queue: 'server' }, 1);

			const firstSnapshot = await server.platform.metricsSnapshot();
			const secondSnapshot = await other.platform.metricsSnapshot();
			expect(firstSnapshot).toMatch(/^upgrade_admitted_total 1$/m);
			expect(secondSnapshot).toMatch(/^upgrade_admitted_total 1$/m);
			expect(firstSnapshot).toContain(pluginMetric + '{queue="client"} 1');
			expect(firstSnapshot).not.toContain(pluginMetric + '{queue="server"}');
			expect(secondSnapshot).toContain(pluginMetric + '{queue="server"} 1');
			expect(secondSnapshot).not.toContain(pluginMetric + '{queue="client"}');

			await server.close();
			const closed = server;
			server = null;
			firstCounter.inc({ queue: 'client' }, 1);
			expect(firstRegistry.get(pluginMetric, { queue: 'client' })).toBe(2);
			expect(await closed.platform.metricsSnapshot()).toContain(pluginMetric + '{queue="client"} 1');
			expect(await other.platform.metricsSnapshot()).not.toContain(pluginMetric + '{queue="client"}');
		} finally {
			await other.close();
		}
	});

	it('joins a pending shutdown and keeps a closed server closed on repeated close', async () => {
		const app = createInMemoryApp({ scheduler: createScheduler(), faultEngine: createFaultEngine({ rng: createSeededRng(5) }) });
		const gate = Promise.withResolvers();
		let calls = 0;
		const booted = await createTestServer({
			__app: app, __uws: createInMemoryUwsHelpers(app),
			handler: { shutdown() { calls++; return gate.promise; } }
		});
		const first = booted.close();
		const concurrent = booted.close();
		gate.resolve();
		await Promise.all([first, concurrent]);
		const repeated = booted.close();
		expect(() => booted.platform.setMetrics(makeLabelRegistry())).toThrow('Test server is closed');
		await repeated;
		expect(calls).toBe(1);
		expect(concurrent).toBe(first);
		expect(repeated).toBe(first);
	});

	it.each([false, true])('cannot attach metrics through a retained platform after close (failed init: %s)', async (failedInit) => {
		const app = createInMemoryApp({ scheduler: createScheduler(), faultEngine: createFaultEngine({ rng: createSeededRng(5) }) });
		const options = { __app: app, __uws: createInMemoryUwsHelpers(app) };
		let retained;
		if (failedInit) {
			await expect(createTestServer({
				...options,
				handler: {
					init({ platform }) {
						retained = platform;
						throw new Error('init failed');
					}
				}
			})).rejects.toThrow('init failed');
		} else {
			const booted = await createTestServer(options);
			retained = booted.platform;
			await booted.close();
		}
		expect(() => retained.setMetrics(makeLabelRegistry())).toThrow('Test server is closed');
		for (const draining of [false, true]) {
			retained.__setDraining(draining);
			expect(() => retained.setMetrics(makeLabelRegistry())).toThrow('Test server is closed');
		}
		expect(typeof await retained.metricsSnapshot()).toBe('string');
	});

	it('rolls back atomically when a registry throws mid-registration, keeping pre-attach counts retryable', async () => {
		resetMetricMirror();
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: createFaultEngine({ rng: createSeededRng(4) }) });
		server = await createTestServer({
			__app: app,
			__uws: createInMemoryUwsHelpers(app),
			protection: 'siege',
			upgradeAdmission: { maxConnections: 1 }
		});

		// Record a pre-attach refusal before any registry attaches.
		const preRefused = app.connect({ headers: {} });
		expect(preRefused.state).toBe('rejected');

		// Registry that throws on its 3rd counter registration.
		let calls = 0;
		const broken = {
			counter(name) {
				calls++;
				if (calls === 3) throw new Error(`boom on ${name}`);
				return { inc() {} };
			},
			gauge() { return { set() {}, remove() {} }; }
		};

		expect(() => server.platform.setMetrics(broken)).toThrow(/boom on/);
		expect(readMetricMirror()).toEqual([]);

		// A second pre-attach refusal still lands in the intact pre-attach buffer!
		const preRefused2 = app.connect({ headers: {} });
		expect(preRefused2.state).toBe('rejected');

		// Retrying with a healthy registry succeeds and replays BOTH pre-attach refusals.
		const healthy = makeLabelRegistry();
		server.platform.setMetrics(healthy);
		expect(server.platform.metrics).toBe(healthy);
		expect(healthy.get('upgrade_rejected_total', { reason: 'siege' })).toBe(2);
	});
});

describe('Vite dev platform.setMetrics(registry)', () => {
	it('attaches a live registry on the dev platform and enforces idempotency and conflicts', () => {
		uws();
		const dev = globalThis.__uws_dev_platform;
		const registry = makeLabelRegistry();
		const other = makeLabelRegistry();

		const held = dev.metrics;
		dev.setMetrics(registry);
		expect(dev.metrics).toBe(registry);
		expectReplacedRegistry(held);
		expect(() => dev.setMetrics(registry)).not.toThrow();
		expect(() => dev.setMetrics(other)).toThrow(/already configured/);
		expect(() => dev.setMetrics(/** @type {any} */ (null))).toThrow(TypeError);
	});
});

describeUWS('built production handler runtime setMetrics (in-process, zero duplicate bundle)', () => {
	it('evaluates app metrics module ONCE and records 403/429/503 pre-hook refusals on the shared registry', async () => {
		delete /** @type {any} */ (globalThis).__runtimeMetricsModuleEvalCount;
		expect(buildFixtureOnce('runtimemetrics')).toBe(true);

		const builtDir = path.join(ROOT, 'test/fixture', variantOut('runtimemetrics'));
		// Without `websocket.metrics`, no standalone metrics bundle exists.
		expect(existsSync(path.join(builtDir, 'metrics.js'))).toBe(false);

		const configMod = await import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href);
		let capturedWsBehavior = null;
		const origWs = configMod.app.ws.bind(configMod.app);
		configMod.app.ws = (pattern, behavior) => {
			capturedWsBehavior = behavior;
			return origWs(pattern, behavior);
		};

		await import(pathToFileURL(path.join(builtDir, 'handler.js')).href);
		const { platform } = await import(pathToFileURL(path.join(builtDir, 'handler/platform.js')).href);
		const { wsModule } = await import(pathToFileURL(path.join(builtDir, 'ws-handler-bridge.js')).href);
		const { server: kitServer } = await import(pathToFileURL(path.join(builtDir, '_init.js')).href);

		expect(capturedWsBehavior).not.toBeNull();
		const metricsUtil = await import(pathToFileURL(path.join(builtDir, 'utils/metrics.js')).href);
		// Before init() or any metrics read, activation is lazy so the mirror stays empty.
		expect(metricsUtil.readMetricMirror()).toEqual([]);
		expectReentrantBindRefused(platform, () => platform.metrics.counter('first_bind_total').inc());
		expectReentrantBindRefused(platform, () => platform.setMetrics(createMetricRegistry()));
		expect(metricsUtil.readMetricMirror()).toEqual([]);

		// 1. Pre-attach boot-window 403 bad_origin refusal: buffered and replayed on setMetrics().
		const preOrigin = makeFakeUpgradeReqRes({ origin: 'http://pre-attach.evil', ip: '198.51.100.1' });
		capturedWsBehavior.upgrade(preOrigin.res, preOrigin.req, {});
		expect(preOrigin.state.status).toBe('403 Forbidden');

		// 1b. Atomic rollback: a registry that throws during instrument registration
		//     (including the final assertion counter) rolls back mirror registrations
		//     and preserves the buffered pre-attach count!
		let brokenCounterCalls = 0;
		const brokenRegistry = {
			counter(name) {
				brokenCounterCalls++;
				if (name === 'framework_assertion_violations_total') throw new Error('boom on final counter');
				return { inc() {} };
			},
			gauge() { return { set() {}, remove() {} }; },
			histogram() { return { observe() {} }; }
		};
		expect(() => platform.setMetrics(brokenRegistry)).toThrow(/boom on final counter/);
		expect(brokenCounterCalls).toBeGreaterThan(5);
		expect(metricsUtil.readMetricMirror()).toEqual([]);

		// 2. Run handler init({ platform }) (mirroring production boot).
		const heldRegistry = platform.metrics;
		expectReentrantBindRefused(platform, () => heldRegistry.counter('during_bind_total').inc());
		expect(platform.metrics).toBe(heldRegistry);
		await wsModule.init({ platform, workerData: null });
		expectReplacedRegistry(heldRegistry);

		// Verify setOsPressureSources is exported and safely updates the OS sampler on runtime attach.
		const pressureMetricsMod = await import(pathToFileURL(path.join(builtDir, 'handler/pressure-metrics.js')).href);
		expect(typeof pressureMetricsMod.setOsPressureSources).toBe('function');
		expect(() => pressureMetricsMod.setOsPressureSources({
			psi: true,
			cpuThrottle: false,
			readFile: () => 'some avg10=1.25 avg60=0.50 avg300=0.10 total=100\n'
		})).not.toThrow();
		expect(() => pressureMetricsMod.setOsPressureSources(null)).not.toThrow();

		const sharedRegistry = platform.metrics;
		expect(sharedRegistry).not.toBeNull();
		// Pre-attach 403 bad_origin was replayed!
		expect(sharedRegistry.get('upgrade_rejected_total', { reason: 'bad_origin' })).toBe(1);

		// 3. Foreign origin (403 bad_origin) after attach.
		const badOrigin = makeFakeUpgradeReqRes({ origin: 'http://evil.test', ip: '198.51.100.2' });
		capturedWsBehavior.upgrade(badOrigin.res, badOrigin.req, {});
		expect(badOrigin.state.status).toBe('403 Forbidden');
		expect(sharedRegistry.get('upgrade_rejected_total', { reason: 'bad_origin' })).toBe(2);

		// 4. Rate limit (429 ip_rate_limit): upgradeRateLimit=2 on same IP 198.51.100.2,
		// where the refused origin above did not count. Two accepted upgrades spend
		// it, given up by their client so that neither keeps a place.
		for (let i = 0; i < 2; i++) {
			const accepted = makeFakeUpgradeReqRes({ origin: 'http://allowed.test', ip: '198.51.100.2' });
			capturedWsBehavior.upgrade(accepted.res, accepted.req, {});
			expect(accepted.state.status).toBe(null);
			accepted.state.abortFn();
		}
		const rate3 = makeFakeUpgradeReqRes({ origin: 'http://allowed.test', ip: '198.51.100.2' });
		capturedWsBehavior.upgrade(rate3.res, rate3.req, {});
		expect(rate3.state.status).toBe('429 Too Many Requests');
		expect(sharedRegistry.get('upgrade_rejected_total', { reason: 'ip_rate_limit' })).toBe(1);

		// 5. In-flight capacity (503 over_capacity): park one async ?hold=1 upgrade (maxConcurrent=1).
		let liveWs = null;
		const held = makeFakeUpgradeReqRes({
			origin: 'http://allowed.test',
			query: 'hold=1',
			ip: '198.51.100.3',
			onUpgrade(ud) {
				liveWs = new (class MockWs {
					getUserData() { return ud; }
					send() { return 1; }
					end() {}
					close() {}
					getBufferedAmount() { return 0; }
					getTopics() { return []; }
					unsubscribe() { return true; }
				})();
				capturedWsBehavior.open(liveWs);
			}
		});
		capturedWsBehavior.upgrade(held.res, held.req, {});
		const overCap = makeFakeUpgradeReqRes({ origin: 'http://allowed.test', ip: '198.51.100.4' });
		capturedWsBehavior.upgrade(overCap.res, overCap.req, {});
		expect(overCap.state.status).toBe('503 Service Unavailable');
		expect(sharedRegistry.get('upgrade_rejected_total', { reason: 'over_capacity' })).toBe(1);

		// Release the held upgrade through the real app SvelteKit route `/runtime-metrics?release=1`.
		const releaseRes = await kitServer.respond(
			new Request('http://allowed.test/runtime-metrics?release=1&bump=1'),
			{ getClientAddress: () => '127.0.0.1', platform }
		);
		expect(releaseRes.status).toBe(200);
		await new Promise((r) => setImmediate(r));
		expect(held.state.upgraded).toBe(true);
		expect(liveWs).not.toBeNull();
		expect(sharedRegistry.get('upgrade_admitted_total')).toBe(1);

		// 6. Connection capacity (503 connection_capacity): held upgrade holds the 1 maxConnections permit.
		const connCap = makeFakeUpgradeReqRes({ origin: 'http://allowed.test', ip: '198.51.100.5' });
		capturedWsBehavior.upgrade(connCap.res, connCap.req, {});
		expect(connCap.state.status).toBe('503 Service Unavailable');
		expect(sharedRegistry.get('upgrade_rejected_total', { reason: 'connection_capacity' })).toBe(1);

		// Close the held connection to release its permit.
		capturedWsBehavior.close(liveWs, 1000, new ArrayBuffer(0));

		// 7. Deferred overflow (503 deferred_overflow): admit one upgrade in this tick
		// (consuming perTickBudget=1), release it, then attempt a second upgrade in the
		// SAME tick while maxDeferred=0 -> deferred_overflow!
		await new Promise((r) => setTimeout(r, 10));
		let firstWs = null;
		const firstInTick = makeFakeUpgradeReqRes({
			origin: 'http://allowed.test',
			ip: '198.51.100.6',
			onUpgrade(ud) {
				firstWs = new (class {
					getUserData() { return ud; }
					send() { return 1; }
					end() {}
					close() {}
					getBufferedAmount() { return 0; }
					getTopics() { return []; }
					unsubscribe() { return true; }
				})();
				capturedWsBehavior.open(firstWs);
			}
		});
		capturedWsBehavior.upgrade(firstInTick.res, firstInTick.req, {});
		await Promise.resolve();
		await Promise.resolve();
		expect(firstInTick.state.upgraded).toBe(true);
		expect(firstWs).not.toBeNull();
		capturedWsBehavior.close(firstWs, 1000, new ArrayBuffer(0));

		const overflow = makeFakeUpgradeReqRes({ origin: 'http://allowed.test', ip: '198.51.100.7' });
		capturedWsBehavior.upgrade(overflow.res, overflow.req, {});
		await Promise.resolve();
		await Promise.resolve();
		expect(overflow.state.status).toBe('503 Service Unavailable');
		expect(sharedRegistry.get('upgrade_rejected_total', { reason: 'deferred_overflow' })).toBe(1);
		expect(sharedRegistry.get('upgrade_deferred_rejected_total')).toBe(1);

		// 8. Query the app's own SvelteKit route importing runtime-metrics-store.js:
		//    - Module-level boot side effect ran EXACTLY ONCE!
		//    - platform.metrics === app-graph runtimeMetrics (single shared instance)!
		//    - All 403/429/503 refusal reasons + app probe + metricsSnapshot() agree!
		const finalRes = await kitServer.respond(
			new Request('http://allowed.test/runtime-metrics'),
			{ getClientAddress: () => '127.0.0.1', platform }
		);
		const report = await finalRes.json();
		expect(report.evalCount).toBe(1);
		expect(report.sameInstance).toBe(true);
		expect(report.series['app_runtime_probe_total']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="bad_origin"}']).toBe(2);
		expect(report.series['upgrade_rejected_total{reason="ip_rate_limit"}']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="over_capacity"}']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="connection_capacity"}']).toBe(1);
		expect(report.series['upgrade_rejected_total{reason="deferred_overflow"}']).toBe(1);
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="bad_origin"} 2');
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="ip_rate_limit"} 1');
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="connection_capacity"} 1');
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="over_capacity"} 1');
		expect(report.snapshotText).toContain('upgrade_rejected_total{reason="deferred_overflow"} 1');
	}, 400000);

	it('attaches HTTP RED metrics atomically on HTTP-only deployments (WS_ENABLED === false)', async () => {
		expect(buildFixtureOnce('cachebase')).toBe(true);
		const builtDir = path.join(ROOT, 'test/fixture', variantOut('cachebase'));
		const configMod = await import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href);
		const metricsUtil = await import(pathToFileURL(path.join(builtDir, 'utils/metrics.js')).href);

		let capturedCatchAll = null;
		const origAny = configMod.app.any.bind(configMod.app);
		configMod.app.any = (pattern, fn) => {
			if (pattern === '/*') capturedCatchAll = fn;
			return origAny(pattern, fn);
		};

		await import(pathToFileURL(path.join(builtDir, 'handler.js')).href);
		const { platform } = await import(pathToFileURL(path.join(builtDir, 'handler/platform.js')).href);
		expect(capturedCatchAll).not.toBeNull();
		expect(metricsUtil.readMetricMirror()).toEqual([]);

		// Throwing registry rolls back cleanly in HTTP-only mode too.
		const broken = {
			counter(name) {
				if (name === 'framework_assertion_violations_total') throw new Error('http boom');
				return { inc() {} };
			},
			gauge() { return { set() {}, remove() {} }; },
			histogram() { return { observe() {} }; }
		};
		expect(() => platform.setMetrics(broken)).toThrow(/http boom/);
		expect(metricsUtil.readMetricMirror()).toEqual([]);

		// Healthy registry attaches ONLY HTTP RED + assertion families (no WS series).
		const registeredNames = [];
		const baseReg = makeLabelRegistry();
		const httpRegistry = {
			counter(name, help, labels) {
				registeredNames.push(name);
				return baseReg.counter(name, help, labels);
			},
			gauge(name, help, labels) {
				registeredNames.push(name);
				return baseReg.gauge(name, help, labels);
			},
			histogram(name, help, opts) {
				registeredNames.push(name);
				return baseReg.histogram(name, help, opts);
			}
		};
		platform.setMetrics(httpRegistry);
		expect(platform.metrics).toBe(httpRegistry);
		expect(registeredNames).toContain('http_requests_total');
		expect(registeredNames).toContain('http_request_duration_seconds');
		expect(registeredNames).toContain('framework_assertion_violations_total');
		expect(registeredNames).not.toContain('upgrade_admitted_total');
		expect(registeredNames).not.toContain('ws_connections');

		// Dispatch a real HTTP request through the late-instrumented catch-all route
		// (an invalid request target answers synchronously with 400).
		let status = null;
		const req = {
			getMethod: () => 'get',
			getUrl: () => '/foo/bad\x00path',
			getQuery: () => '',
			getHeader: () => '',
			forEach: () => {}
		};
		const res = {
			cork(fn) { fn(); return this; },
			writeStatus(s) { status = s; return this; },
			writeHeader() { return this; },
			end() { return this; },
			endWithoutBody() { return this; },
			close() { return this; },
			onAborted() { return this; },
			getRemoteAddressAsText() { return Buffer.from('127.0.0.1').buffer; },
			getProxiedRemoteAddressAsText() { return new ArrayBuffer(0); }
		};
		capturedCatchAll(res, req);
		expect(status).toBe('400 Bad Request');
		expect(baseReg.get('http_requests_total', { method: 'get', outcome: 'client_error' })).toBe(1);
		expect(baseReg.get('http_request_duration_seconds_count', { method: 'get', outcome: 'client_error' })).toBe(1);

		const snap = await platform.metricsSnapshot();
		expect(snap).toContain('http_requests_total{method="get",outcome="client_error"} 1');
	}, 400000);
});
