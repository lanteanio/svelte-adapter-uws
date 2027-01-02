import path from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
	beginMetricRegistration,
	createMetricMirror,
	createMetricRegistry,
	hasBuiltInUserMetrics,
	isBuiltInMetricsRegistry,
	readBuiltInCustomSamples,
	readMetricMirror
} from '../src/runtime/utils/metrics.js';
import { mergeSamples } from '../src/runtime/utils/metrics-merge.js';
import { createMetricsCollections } from '../src/runtime/metrics-collector.js';
import { assertPlatformContract, PLATFORM_CONTRACT } from '../src/platform-contract.js';
import { createTestServer } from '../src/testing.js';
import { createSmoothAuthority } from '../src/plugins/smooth/server.js';
import uws from '../src/vite.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { variantOut } from './fixture/variants.js';

const describeUWS = hasUWS ? describe : describe.skip;

describe('built-in metrics registry (createMetricRegistry)', () => {
	it('supports counter, gauge, histogram, serialize, and custom sample export', () => {
		const reg = createMetricRegistry({ builtIn: true });
		expect(isBuiltInMetricsRegistry(reg)).toBe(true);
		expect(hasBuiltInUserMetrics(reg)).toBe(false);

		const c = reg.counter('app_jobs_total', 'Jobs processed', ['kind']);
		expect(reg.counter('app_jobs_total', 'Jobs processed', ['kind'])).toBe(c);
		expect(() => reg.gauge('app_jobs_total', 'clash')).toThrow(/already registered as counter/);
		c.inc({ kind: 'email' });
		c.inc({ kind: 'email' }, 4);
		c.inc({ kind: 'sms' }, 2);

		const zeroCounter = reg.counter('app_zero_total', 'Unlabelled zero counter');
		expect(zeroCounter).toBeTruthy();

		const g = reg.gauge('app_queue_depth', 'Queue depth', ['lane']);
		g.set({ lane: 'fast' }, 10);
		g.inc({ lane: 'fast' }, 2);
		g.dec({ lane: 'fast' }, 5);
		g.set({ lane: 'drop' }, 99);
		g.remove({ lane: 'drop' });

		const h = reg.histogram('app_work_seconds', 'Work duration', { labelNames: ['op'], buckets: [0.1, 0.5] });
		h.observe({ op: 'render' }, 0.05);
		h.observe({ op: 'render' }, 0.25);

		expect(hasBuiltInUserMetrics(reg)).toBe(true);

		const text = reg.serialize();
		expect(text).toContain('# HELP app_jobs_total Jobs processed');
		expect(text).toContain('# TYPE app_jobs_total counter');
		expect(text).toContain('app_jobs_total{kind="email"} 5');
		expect(text).toContain('app_jobs_total{kind="sms"} 2');
		expect(text).toContain('app_zero_total 0');
		expect(text).toContain('app_queue_depth{lane="fast"} 7');
		expect(text).not.toContain('lane="drop"');
		expect(text).toContain('app_work_seconds_bucket{le="0.1",op="render"} 1');
		expect(text).toContain('app_work_seconds_bucket{le="0.5",op="render"} 2');
		expect(text).toContain('app_work_seconds_bucket{le="+Inf",op="render"} 2');
		expect(text).toContain('app_work_seconds_count{op="render"} 2');

		// Custom samples merge across multiple workers and carry counters/histograms across worker retirement.
		const samplesA = readBuiltInCustomSamples(reg);
		const regB = createMetricRegistry({ builtIn: true });
		regB.counter('app_jobs_total', 'Jobs processed', ['kind']).inc({ kind: 'email' }, 3);
		regB.gauge('app_queue_depth', 'Queue depth', ['lane']).set({ lane: 'fast' }, 4);
		regB.histogram('app_work_seconds', 'Work duration', { labelNames: ['op'], buckets: [0.1, 0.5] }).observe({ op: 'render' }, 0.4);
		const samplesB = readBuiltInCustomSamples(regB);

		const merged = mergeSamples(
			[{ worker: 1, samples: samplesA }, { worker: 2, samples: samplesB }],
			{ expected: 2, reporting: 2, degraded: false }
		);
		expect(merged).toContain('app_jobs_total{kind="email"} 8');
		expect(merged).toContain('app_queue_depth{lane="fast"} 11');
		expect(merged).toContain('app_work_seconds_bucket{le="0.1",op="render"} 1');
		expect(merged).toContain('app_work_seconds_bucket{le="0.5",op="render"} 3');
		expect(merged).toContain('app_work_seconds_count{op="render"} 3');

		// Degraded snapshot omits custom counters and histograms while preserving gauges.
		const degraded = mergeSamples(
			[{ worker: 1, samples: samplesA }],
			{ expected: 2, reporting: 1, degraded: true }
		);
		expect(degraded).not.toContain('app_jobs_total');
		expect(degraded).not.toContain('app_work_seconds');
		expect(degraded).toContain('app_queue_depth{lane="fast"} 7');

		// Cluster collector retires exited worker counters & histograms without carrying gauges.
		const col = createMetricsCollections();
		col.begin('w1', 'c1', [1, 2]);
		col.note('c1', 1, samplesA);
		col.note('c1', 2, samplesB);
		col.take();
		col.retire(1);
		const retired = col.retiredReport();
		expect(retired).not.toBeNull();
		const afterExit = mergeSamples(
			[{ worker: 2, samples: samplesB }, retired],
			{ expected: 2, reporting: 1, degraded: false }
		);
		expect(afterExit).toContain('app_jobs_total{kind="email"} 8');
		expect(afterExit).toContain('app_work_seconds_count{op="render"} 3');
		expect(afterExit).toContain('app_queue_depth{lane="fast"} 4');
	});
});

describe('zero-config built-in metrics across createTestServer, Vite dev, and built runtime', () => {
	/** @type {any[]} */
	const cleanups = [];
	afterEach(async () => {
		while (cleanups.length > 0) {
			try { await cleanups.pop()(); } catch {}
		}
	});

	it('works with nothing configured in createTestServer and refuses setMetrics after custom registration', async () => {
		let initCounter = null;
		const server = await createTestServer({
			handler: {
				init({ platform }) {
					initCounter = platform.metrics.counter('init_boot_total', 'Boot count');
					initCounter.inc();
				}
			}
		});
		cleanups.push(() => server.close());

		expect(initCounter).not.toBeNull();
		expect(server.platform.metrics.serialize()).toContain('init_boot_total 1');
		const snap = await server.platform.metricsSnapshot();
		expect(snap).toContain('init_boot_total 1');
		expect(snap).toContain('upgrade_deferred_depth');

		// Refuses replacing after a custom instrument was registered on the built-in registry.
		const replacement = { counter: () => ({ inc() {} }), gauge: () => ({ set() {} }) };
		expect(() => server.platform.setMetrics(replacement)).toThrow(/Cannot replace the built-in metrics registry/);
	});

	it('works with nothing configured in Vite dev and refuses setMetrics after custom registration', async () => {
		const httpServer = createServer();
		await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
		cleanups.push(() => new Promise((resolve) => httpServer.close(resolve)));

		const plugin = uws({ allowedOrigins: '*', handler: '/virtual-zero-metrics' });
		let captured = null;
		await plugin.configureServer({
			httpServer,
			middlewares: { stack: [], use() {} },
			config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {}, plugins: [] },
			async ssrLoadModule() {
				return {
					init({ platform }) {
						captured = platform;
						platform.metrics.counter('vite_zero_total', 'Zero config Vite counter').inc(undefined, 2);
					},
					message() {}
				};
			}
		});
		await new Promise((r) => setTimeout(r, 80));
		expect(captured).not.toBeNull();
		expect(captured.metrics.serialize()).toContain('vite_zero_total 2');
		expect(await captured.metricsSnapshot()).toContain('vite_zero_total 2');
		const replacement = { counter: () => ({ inc() {} }), gauge: () => ({ set() {} }) };
		expect(() => captured.setMetrics(replacement)).toThrow(/Cannot replace the built-in metrics registry/);
	});

	it('does not double-count upgrade_admission_recoveries_total when setMetrics replaces an untouched built-in registry', async () => {
		let releaseUpgrade = null;
		const server = await createTestServer({
			upgradeAdmission: { maxConcurrent: 1 },
			handler: {
				async upgrade() {
					if (releaseUpgrade === null) {
						await new Promise((resolve) => { releaseUpgrade = resolve; });
					}
					return {};
				}
			}
		});
		cleanups.push(() => server.close());

		// Activate the built-in registry without registering custom metrics.
		const held = server.platform.metrics;
		const first = new WebSocket(server.wsUrl);
		cleanups.push(() => first.terminate());
		await expect.poll(() => releaseUpgrade !== null).toBe(true);

		// Trigger an over-capacity refusal while slot 1 is held.
		const rejected = await new Promise((resolve) => {
			const ws = new WebSocket(server.wsUrl);
			ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
			ws.on('error', () => {});
		});
		expect(rejected).toBe(503);

		// Release slot 1 so admission records 1 recovery.
		releaseUpgrade();
		await new Promise((resolve, reject) => {
			first.once('open', resolve);
			first.once('error', reject);
		});

		const userReg = createMetricRegistry();
		server.platform.setMetrics(userReg);
		expect(() => held.counter('late_total')).toThrow(/read platform\.metrics again/i);
		server.platform.metrics.counter('current_total').inc();
		expect(userReg.serialize()).toContain('current_total 1');

		expect(userReg.serialize()).toContain('upgrade_admission_recoveries_total 1');
		expect(await server.platform.metricsSnapshot()).toContain('upgrade_admission_recoveries_total 1');
	});

	it('contains an increment getter that tries to register on the old registry during replay', async () => {
		const server = await createTestServer({});
		cleanups.push(() => server.close());
		const held = server.platform.metrics;
		const ws = new WebSocket(server.wsUrl);
		cleanups.push(() => ws.terminate());
		await new Promise((resolve, reject) => {
			ws.once('open', resolve);
			ws.once('error', reject);
		});
		const target = createMetricRegistry();
		let replayed = false;
		const replacement = {
			...target,
			counter(name, ...args) {
				const counter = target.counter(name, ...args);
				if (name !== 'upgrade_admitted_total') return counter;
				return {
					get inc() {
						replayed = true;
						held.counter('during_replay_total').inc();
						return counter.inc;
					}
				};
			}
		};
		server.platform.setMetrics(replacement);
		expect(replayed).toBe(true);
		expect(server.platform.metrics).toBe(replacement);
		expect(held.serialize()).not.toContain('during_replay_total');
		expect(await server.platform.metricsSnapshot()).toContain('upgrade_admitted_total 1');
	});

	it('keeps a held built-in usable after a failed bind or a same-registry call', async () => {
		const server = await createTestServer({});
		cleanups.push(() => server.close());
		const target = createMetricRegistry();
		expect(() => server.platform.setMetrics({
			...target,
			gauge(...args) {
				server.platform.metrics.counter('during_first_bind').inc();
				return target.gauge(...args);
			}
		})).toThrow(/read platform\.metrics again/i);
		const held = server.platform.metrics;
		server.platform.setMetrics(held);
		const conflicting = createMetricRegistry();
		conflicting.gauge('upgrade_admitted_total');
		expect(() => server.platform.setMetrics(conflicting)).toThrow(/already registered/);
		expect(server.platform.metrics).toBe(held);
		held.counter('still_active_total').inc();
		expect(await server.platform.metricsSnapshot()).toContain('still_active_total 1');
	});

	it('rejects a registration if reading its options replaced the built-in registry', async () => {
		const server = await createTestServer({});
		cleanups.push(() => server.close());
		const held = server.platform.metrics;
		const target = createMetricRegistry();
		expect(() => held.histogram('latency_seconds', 'Duration', {
			get buckets() {
				server.platform.setMetrics(target);
				return [1, 2];
			}
		})).toThrow(/read platform\.metrics again/i);
		expect(server.platform.metrics).toBe(target);
		expect(held.serialize()).not.toContain('latency_seconds');
	});

	it('keeps custom label values with commas or equals distinct and rejects incompatible retired histogram buckets', () => {
		const merged = mergeSamples([
			{
				worker: 1,
				samples: [
					{ name: 'custom_events_total', custom: true, type: 'counter', help: 'Custom', labels: { a: 'x,b=y' }, value: 3 },
					{ name: 'custom_events_total', custom: true, type: 'counter', help: 'Custom', labels: { a: 'x', b: 'y' }, value: 7 }
				]
			}
		], { expected: 1, answered: 1, stale: 0 });
		expect(merged).toContain('custom_events_total{a="x,b=y"} 3');
		expect(merged).toContain('custom_events_total{a="x",b="y"} 7');

		const collector = createMetricsCollections();
		collector.begin('req', 1, [1]);
		collector.note(1, 1, [
			{ name: 'custom_events_total', custom: true, type: 'counter', help: 'Custom', labels: { a: 'x,b=y' }, value: 2 },
			{ name: 'custom_events_total', custom: true, type: 'counter', help: 'Custom', labels: { a: 'x', b: 'y' }, value: 5 },
			{ name: 'custom_hist', custom: true, type: 'histogram', help: 'H', labels: {}, histogram: { buckets: [1, 2], counts: [1, 2], count: 2, sum: 3 } }
		]);
		collector.retire(1);
		collector.take();

		collector.begin('req', 2, [2]);
		collector.note(2, 2, [
			{ name: 'custom_hist', custom: true, type: 'histogram', help: 'H', labels: {}, histogram: { buckets: [5, 10], counts: [4, 4], count: 4, sum: 20 } }
		]);
		collector.retire(2);
		collector.take();

		const report = collector.retiredReport();
		const byKey = new Map(report.samples.map((s) => [s.name + JSON.stringify(s.labels), s]));
		expect(byKey.get('custom_events_total{"a":"x,b=y"}').value).toBe(2);
		expect(byKey.get('custom_events_total{"a":"x","b":"y"}').value).toBe(5);
		expect(byKey.get('custom_hist{}').histogram).toEqual({ buckets: [1, 2], counts: [1, 2], count: 2, sum: 3 });
	});

	it.each(['bucket', 'count', 'sum'])('reserves the adapter histogram _%s sample names', suffix => {
		const builtIn = createMetricRegistry({ builtIn: true });
		const name = 'http_request_duration_seconds_' + suffix;
		for (const method of ['counter', 'gauge', 'histogram']) {
			expect(() => builtIn[method](name)).toThrow(/reserved/);
		}
		expect(hasBuiltInUserMetrics(builtIn)).toBe(false);
		expect(() => builtIn.counter('ws_connections_' + suffix)).not.toThrow();
		expect(() => createMetricRegistry().counter(name)).not.toThrow();
	});

	it('rejects reserved adapter manifest names on the built-in registry and prevents NUL label-key collisions', () => {
		const builtIn = createMetricRegistry({ builtIn: true });
		expect(() => builtIn.counter('http_requests_total', 'conflict', ['method'])).toThrow(/reserved/);
		expect(() => builtIn.gauge('ws_connections', 'conflict')).toThrow(/reserved/);
		expect(() => builtIn.histogram('http_request_duration_seconds', 'conflict')).toThrow(/reserved/);

		// Standalone user registry (not builtIn) still permits any valid Prometheus name.
		const standalone = createMetricRegistry();
		const standaloneHttp = standalone.counter('http_requests_total', 'custom standalone', ['method']);
		standaloneHttp.inc({ method: 'GET' }, 2);
		expect(standalone.serialize()).toContain('http_requests_total{method="GET"} 2');

		// Label values containing NUL bytes must never collide into a single series across
		// registry serialization, multi-worker merge, or retired-worker collection.
		const nul = String.fromCharCode(0);
		const c = builtIn.counter('app_nul_sep_total', 'NUL separation test', ['a', 'b', 'c']);
		c.inc({ a: `x${nul}b${nul}y`, c: 'z' }, 3);
		c.inc({ a: 'x', b: `y${nul}c${nul}z` }, 7);

		const samples = readBuiltInCustomSamples(builtIn);
		expect(samples).toHaveLength(2);
		expect(samples.map((s) => s.value).sort((x, y) => x - y)).toEqual([3, 7]);

		const merged = mergeSamples([{ worker: 1, samples }], { expected: 1, answered: 1, stale: 0 });
		expect(merged).toContain(' 3\n');
		expect(merged).toContain(' 7\n');
		expect(merged).not.toContain(' 10\n');

		const collector = createMetricsCollections();
		collector.begin('req', 1, [1]);
		collector.note(1, 1, samples);
		collector.retire(1);
		collector.take();
		expect(collector.retiredReport().samples).toHaveLength(2);
	});

	it('allows manifest-declared plugin counters via pluginMetricRegistry on the built-in registry', async () => {
		const server = await createTestServer({});
		cleanups.push(() => server.close());
		const smooth = createSmoothAuthority({
			apply: (state) => state,
			metrics: server.platform.metrics
		});
		cleanups.push(() => smooth.destroy());

		expect(hasBuiltInUserMetrics(server.platform.metrics)).toBe(true);
		expect(() => server.platform.setMetrics(createMetricRegistry())).toThrow(/Cannot replace the built-in metrics registry/);
	});

	/** A plugin on `metrics` that counted one dropped command. */
	function evictCommand(metrics) {
		const authority = createSmoothAuthority({ apply: (s, n) => s + n, queueCap: 1, metrics });
		authority.ensure('p', {}, 0);
		authority.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }]);
		return authority;
	}
	const evicted = (count) => 'smooth_commands_evicted_total{queue="client"} ' + count + '\n';

	it('keeps plugins of a replaced registry out of the snapshot of the new one', () => {
		const scope = createMetricMirror();
		const [old, next] = [createMetricRegistry(), createMetricRegistry()];
		const scrape = () => mergeSamples([{ worker: 0, samples: readMetricMirror(scope) }], { expected: 1, degraded: false });
		beginMetricRegistration(old, scope).commit();
		const stale = evictCommand(old);
		expect(scrape()).toContain(evicted(1));

		beginMetricRegistration(next, scope).commit();
		stale.enqueue('p', [{ id: 3, cmd: 3 }]);
		expect(old.serialize()).toContain(evicted(2));
		expect(next.serialize()).not.toContain('smooth_commands_evicted_total{');
		expect(scrape()).toContain(evicted(1));

		evictCommand(next);
		expect(next.serialize()).toContain(evicted(1));
		expect(scrape()).toContain(evicted(2));
	});

	it.each(['the built-in registry', 'a registry of the app'])('serves the counters of a plugin on %s from Vite dev until the server closes', async (kind) => {
		const own = kind === 'a registry of the app' ? createMetricRegistry() : null;
		let platform, authority;
		const dev = await bootViteDev({
			handler: { init(ctx) {
				platform = ctx.platform;
				if (own) platform.setMetrics(own);
				authority = evictCommand(platform.metrics);
			} },
			app: async (_req, res) => res.end(await platform.metricsSnapshot())
		});
		let registry;
		try {
			await expect.poll(() => authority).toBeDefined();
			registry = platform.metrics;
			const text = await (await fetch('http://127.0.0.1:' + dev.port + '/metrics')).text();
			expect(text).toContain(evicted(1));
			expect(registry.serialize()).toContain(evicted(1));
		} finally {
			await dev.close();
		}
		authority.enqueue('p', [{ id: 3, cmd: 3 }]);
		expect(registry.serialize()).toContain(evicted(2));
		expect(await platform.metricsSnapshot()).toContain(evicted(1));
	});

	describeUWS('built production runtime lazy built-in registry', () => {
		it('stays completely inert until first touch, then serves custom + adapter metrics and blocks silent replacement', async () => {
			const runtime = await startRealRuntime({ variant: 'default' });
			cleanups.push(() => runtime.stop());

			const builtDir = path.resolve(process.cwd(), 'test/fixture', variantOut('default'));
			const { counters } = await import(pathToFileURL(path.join(builtDir, 'handler/state.js')).href);
			const { platform } = await import(pathToFileURL(path.join(builtDir, 'handler/platform.js')).href);

			// A bus of the extensions checks the platform like this when it starts.
			assertPlatformContract(platform, PLATFORM_CONTRACT, { context: 'worker' });

			// Zero-cost check: never touched -> still completely inert!
			expect(counters.activeMetricsRegistry).toBeNull();
			expect(counters.metricsSampleHook).toBeNull();
			expect(counters.publishOutcomeHook).toBeNull();

			// First touch activates built-in lazily and includes custom counter in both serialize() and metricsSnapshot().
			const counter = platform.metrics.counter('prod_zero_config_total', 'Zero-config prod counter', ['route']);
			counter.inc({ route: '/metrics' }, 5);
			expect(counters.activeMetricsRegistry).toBe(platform.metrics);
			expect(isBuiltInMetricsRegistry(platform.metrics)).toBe(true);
			expect(platform.metrics.serialize()).toContain('prod_zero_config_total{route="/metrics"} 5');

			// A real HTTP request hits the built-in scrape endpoint (/metrics) and shows both custom + adapter metrics.
			const scrapeRes = await fetch(runtime.httpUrl + '/metrics');
			expect(scrapeRes.status).toBe(200);
			const scrapedText = await scrapeRes.text();
			expect(scrapedText).toContain('prod_zero_config_total{route="/metrics"} 5');
			expect(scrapedText).toContain('http_requests_total');

			const snap = await platform.metricsSnapshot();
			expect(snap).toContain('prod_zero_config_total{route="/metrics"} 5');
			expect(snap).toContain('http_requests_total');
			expect(snap).toContain('metrics_snapshot_workers_expected 1');

			// Reserved adapter manifest names are refused loudly on the built-in registry.
			expect(() => platform.metrics.counter('http_requests_total', 'shadow')).toThrow(/reserved/);

			// Replacing after custom registration refuses loudly rather than dropping the counter.
			const external = { counter: () => ({ inc() {} }), gauge: () => ({ set() {} }) };
			expect(() => platform.setMetrics(external)).toThrow(/Cannot replace the built-in metrics registry/);
		}, 400000);
	});
});
