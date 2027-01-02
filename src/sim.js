// Deterministic simulation runner. Drives the same createTestServer dispatch
// that runs over real uWS, but over an in-memory app under a virtual clock and a
// seeded fault engine, so a seed plus a commit is the entire bug report:
// runSim() explores an interleaving, runSim with the same seed reproduces it
// bit-for-bit, and replaySim() self-gates that determinism.
//
// Public subpath: `svelte-adapter-uws/sim`.

import { createRequire } from 'node:module';
import { createScheduler, createSeededRng, createFaultEngine, DEFAULT_SEED, FIXED_EPOCH } from './runtime/sim-core.js';
import { createInMemoryApp, createInMemoryUwsHelpers } from './runtime/sim-inmemory.js';
import { setRuntimeEnv, resetRuntimeEnv } from './runtime/runtime.js';
import { createTestServer } from './testing.js';
import { WS_SUBSCRIPTIONS, WS_PLATFORM, WS_SYNC_TOPIC_EPOCH, resetProcessEpoch, processEpoch } from './runtime/utils.js';
import { isReplayGenerationEpoch } from './runtime/replay-generation.js';
import { WS_REPLAY_AUTHORITY, createReplayAuthority, releaseAdvertisedReplayAuthority } from './runtime/utils/epoch.js';
import { createDeliveryAuthorization, DELIVERY_REFUSED_CLOSE_CODE, DELIVERY_FAILED_CLOSE_CODE } from './runtime/utils/delivery-authorization.js';
import { setOperationalEventSink } from './runtime/diagnostic.js';
import { checkSubscriptionBookkeeping } from './runtime/invariants.js';
import { createConsistencyAuditor } from './runtime/auditor.js';
import { createResourceTracker } from './runtime/leak-detect.js';
import { structuralResourceProbes } from './runtime/leak-probes.js';
import { createClusterRelay, createClusterBus, createSupervisor, clusterFinalState, checkNoMisdelivery, checkStateConvergence } from './runtime/sim-cluster.js';
import { runSteadyState, faultClasses } from './runtime/steadystate.js';

const packageManifest = createRequire(import.meta.url)('../package.json');

// Building blocks for composing a custom multi-instance runner over the SAME
// virtual clock and seam (e.g. a redis/postgres-backed sim in a downstream
// package): the seam install/teardown, the per-process epoch latch, and the
// in-memory uWS helper bundle, alongside the scheduler / rng / fault-engine /
// app factories. createTestServer is exported from svelte-adapter-uws/testing.
export {
	createScheduler, createSeededRng, createFaultEngine, createInMemoryApp,
	createInMemoryUwsHelpers, setRuntimeEnv, resetRuntimeEnv, resetProcessEpoch,
	DEFAULT_SEED, FIXED_EPOCH
};

// The reusable resource-leak harness. The pure trend kernel + multi-series
// tracker + assertion (leak-detect.js) and the live-collection probe factories
// (leak-probes.js) are the only source downstream packages re-export,
// so a framework leak test and the adapter's own DST harness share one detector.
export { detectGrowth, createResourceTracker, assertNoResourceGrowth, LeakError } from './runtime/leak-detect.js';
export { structuralResourceProbes, processResourceProbes, createResourceGrowthAuditor } from './runtime/leak-probes.js';
export { LEAK_LANE_THRESHOLDS, judge as judgeLeakLane, selfCheckVerdict as judgeLeakLaneSelfCheck } from './runtime/leak-lane-rules.js';

import { readAssertionCounts } from './runtime/utils/assertions.js';

function recordFrameworkAssertions(before, recordViolation) {
	const counts = readAssertionCounts();
	for (const category of [...counts.keys()].sort()) {
		const assertions = counts.get(category) - (before.get(category) ?? 0);
		if (assertions > 0) recordViolation({ category, context: { assertions } });
	}
}

/**
 * Build the plain state snapshot the shared invariant predicates read from the
 * live in-memory app. Structure only: per-connection subscribed set (the one
 * fan-out reads) and bookkeeping set (the one counted against the cap), keyed by
 * the connection's sim id. `bookkeeping` is `null` when the userData slot is not
 * a Set, so the shape check in `checkSubscriptionBookkeeping` fires identically.
 *
 * @param {ReturnType<typeof createInMemoryApp>} app
 * @returns {import('./runtime/invariants.js').StateSnapshot}
 */
function buildInvariantSnapshot(app) {
	const connections = [];
	for (const ws of app._connections) {
		const subs = ws.getUserData()[WS_SUBSCRIPTIONS];
		connections.push({
			id: ws._simId,
			// Cohort topics (`topic\0bin` / `topic\0json`, shared binary fan-out) live in
			// native membership but NOT in WS_SUBSCRIPTIONS by design, so filter them out
			// of the fan-out projection or checkSubscriptionBookkeeping would false-fire
			// (bookkeeping reads WS_SUBSCRIPTIONS). `\0` never appears in a user topic.
			subscribed: [...ws._topics].filter((t) => !t.includes('\0')),
			bookkeeping: subs instanceof Set ? [...subs] : null
		});
	}
	return { connections };
}

/**
 * Build a consistency auditor that drives the SAME shared predicate the live
 * worker runs, against the live in-memory app, so the simulator and production
 * share one invariant path (no separate inline check). The auditor's `snapshot`
 * returns the full connections-only shape from `buildInvariantSnapshot` (no
 * `total`, so the round-robin window stays at offset 0 and every step sees every
 * connection - the sim is not bounded the way a million-connection worker is).
 *
 * Predicate set is the single `checkSubscriptionBookkeeping` the sim has always
 * run - NOT `defaultInvariants` - because the snapshot supplies neither
 * `totalSubscriptions` nor `topicCounts`, so the extra predicates would have no
 * inputs and switching to them would silently change the recorded violation set.
 *
 * Sinks are sim-LOCAL non-throwing capture functions, NOT the assertions.js
 * sinks: under vitest assertions.js `assert`/`fatal` THROW, which would abort the
 * scheduler mid-step. The auditor's `runOnce()` return value (the Violation[])
 * is the sim's input; the sim owns de-dup. No `hardCategories` - the sim never
 * escalates (its job is to surface violations, and a hard escalation would need a
 * result field the SimResult shape does not carry).
 *
 * @param {() => ReturnType<typeof createInMemoryApp>} getApp
 * @returns {{ runOnce(): Array<{ category: string, context: any }> }}
 */
function createSimAuditor(getApp) {
	return createConsistencyAuditor({
		snapshot: () => buildInvariantSnapshot(getApp()),
		assert: () => {},
		fatal: () => {},
		predicates: [checkSubscriptionBookkeeping]
	});
}

/**
 * A deterministic, sorted snapshot of the server's structural state. Sorted so
 * two runs of the same seed produce byte-identical snapshots for the self-gate.
 * Carries NO payload bytes or user data - structure only.
 * @param {ReturnType<typeof createInMemoryApp>} app
 */
function snapshot(app) {
	const connections = [];
	/** @type {Record<string, number>} */
	const topicCounts = {};
	for (const ws of app._connections) {
		const subs = ws.getUserData()[WS_SUBSCRIPTIONS];
		// Exclude shared fan-out cohort topics (`topic\0bin` / `topic\0json`) from the
		// determinism snapshot: they are a transport detail kept out of WS_SUBSCRIPTIONS,
		// so the logical-topic view stays consistent with the bookkeeping set.
		const logicalTopics = [...ws._topics].filter((t) => !t.includes('\0'));
		connections.push({
			id: ws._simId,
			subscribed: logicalTopics.slice().sort(),
			bookkeeping: subs instanceof Set ? [...subs].sort() : null
		});
		for (const t of logicalTopics) topicCounts[t] = (topicCounts[t] || 0) + 1;
	}
	connections.sort((a, b) => a.id - b.id);
	// Canonical (sorted) key order so JSON.stringify(finalState) is byte-stable.
	const sortedTopicCounts = {};
	for (const t of Object.keys(topicCounts).sort()) sortedTopicCounts[t] = topicCounts[t];
	return { connections, topicCounts: sortedTopicCounts, openConnections: connections.length };
}

/**
 * The default scenario when a caller passes none: connect N clients, subscribe
 * each to every topic, then publish a few events per topic, advancing the clock
 * between phases so frames flow. A self-contained exercise of the
 * connect/subscribe/publish path.
 */
async function defaultScenario(api, opts) {
	const conns = [];
	for (let i = 0; i < opts.clients; i++) conns.push(api.connect());
	await api.advance();
	for (const c of conns) for (const t of opts.topics) c.subscribe(t);
	await api.advance();
	for (const t of opts.topics) for (let n = 0; n < 3; n++) api.publish(t, 'tick', { n });
	await api.advance();
}

// Number of open/close cycles churnScenario runs. Enough samples that the trend
// kernel has a well-populated post-warmup window on the structural series.
const CHURN_CYCLES = 12;

/**
 * A connection-churn scenario: repeatedly connect a batch of clients, subscribe
 * them, publish, then CLOSE them, advancing between phases. A healthy close path
 * sheds every per-connection and per-topic bookkeeping entry, so the structural
 * resource series (sampled when `leakProbe` is set) oscillates around a flat
 * baseline rather than trending upward. Exported so a leak test can use it as the
 * scenario, and as a template for a downstream churn harness.
 *
 * @param {any} api the sim api (single-worker)
 * @param {{ clients: number, topics: string[] }} opts
 */
export async function churnScenario(api, opts) {
	const topics = opts.topics;
	const perCycle = Math.max(1, opts.clients);
	for (let cycle = 0; cycle < CHURN_CYCLES; cycle++) {
		const conns = [];
		for (let i = 0; i < perCycle; i++) conns.push(api.connect());
		await api.advance();
		for (const c of conns) for (const t of topics) c.subscribe(t);
		await api.advance();
		for (const t of topics) api.publish(t, 'tick', { cycle });
		await api.advance();
		for (const c of conns) c.close();
		await api.advance();
	}
}

/**
 * The default structural resource sources the simulator trends when
 * `leakProbe` is set: live population sizes that a correct close path returns to
 * baseline. Both are read functions over the in-memory app, so they carry NO
 * app-external state and reproduce bit-for-bit across runs of the same seed.
 * Only `.size`-style live populations here - never a monotonic counter (see the
 * exclusion list in leak-probes.js).
 *
 * @param {ReturnType<typeof createInMemoryApp>} app
 * @returns {Record<string, () => number>}
 */
function structuralSimSources(app) {
	return {
		// Live connection count: rises on connect, must fall on close.
		connections: () => app._connections.size,
		// Total membership across all live connections (per-connection topic Sets):
		// a subscribe/close path that stops shedding shows here.
		subscriptions: () => {
			let n = 0;
			for (const ws of app._connections) n += ws._topics.size;
			return n;
		}
	};
}

/**
 * Run one simulation.
 *
 * @param {{
 *   seed?: string,
 *   clients?: number,
 *   topics?: string[],
 *   steps?: number,
 *   faults?: import('./runtime/sim-core.js').createFaultEngine extends (...a:any)=>any ? any : any,
 *   handler?: object,
 *   scenario?: (api: any, opts: { clients: number, topics: string[] }) => void | Promise<void>,
 *   tz?: string,
 *   startEpoch?: number,
 *   gitCommit?: string,
 *   allowSystemTopicSubscribe?: boolean,
 *   allowNonAsciiTopics?: boolean,
 *   authorizeWireSubscribe?: boolean | 'strict',
 *   upgradeAdmission?: object,
 *   protection?: string,
 *   leakProbe?: boolean
 * }} [config]
 * @returns {Promise<any>} a SimResult
 */
export async function runSim(config = {}) {
	// Multi-worker runs take the cluster path; the single-worker body below is left
	// byte-identical so every existing sim is unaffected.
	if (Number.isInteger(config.workers) && config.workers > 1) return runClusterSim(config);
	const seed = config.seed ?? DEFAULT_SEED;
	const clients = config.clients ?? 2;
	const topics = config.topics ?? ['room'];
	const maxSteps = config.steps ?? 100000;

	const rng = createSeededRng(seed);
	const scheduler = createScheduler({ startEpoch: config.startEpoch ?? FIXED_EPOCH, tz: config.tz });
	const faultEngine = createFaultEngine({ rng, faults: config.faults || {} });

	// Install the seeded virtual environment across the seam for the duration of
	// the run, then always restore the native environment.
	setRuntimeEnv(scheduler.buildEnv(rng), { force: true });
	// Re-latch the per-process seq-space generation from the virtual clock so the
	// `subscribed` ack epoch (and any timestamp derived from it) reproduces
	// bit-for-bit across runs / processes, not the real wall time at module load.
	resetProcessEpoch();
	const assertionsBefore = new Map(readAssertionCounts());
	try {
		const app = createInMemoryApp({ scheduler, faultEngine });
		const uws = createInMemoryUwsHelpers(app);
		const server = await createTestServer({
			handler: config.handler || {},
			authorizeWireSubscribe: config.authorizeWireSubscribe,
			allowSystemTopicSubscribe: config.allowSystemTopicSubscribe === true,
			allowNonAsciiTopics: config.allowNonAsciiTopics === true,
			upgradeAdmission: config.upgradeAdmission,
			protection: config.protection,
			__processId: simProcessId(seed),
			__app: app,
			__uws: uws
		});

		/** @type {Array<{ category: string, context: any }>} */
		const violations = [];
		const seen = new Set();
		function recordViolation(v) {
			if (!v) return;
			const key = v.category + ':' + JSON.stringify(v.context);
			if (!seen.has(key)) { seen.add(key); violations.push(v); }
		}
		const auditor = createSimAuditor(() => app);
		// Opt-in structural resource sampling. Reads only live Map/Set-derived
		// sizes (deterministic), so the resulting reports join the reproducer gate.
		// Null (and zero cost) unless the caller sets `leakProbe`.
		const leakTracker = config.leakProbe
			? createResourceTracker(structuralResourceProbes(structuralSimSources(app)))
			: null;
		// Whole-run trajectory recorder (folded into the steady-state pass at
		// end-of-run). Each per-step accumulator is O(1), the same posture as
		// leakTracker.sample above.
		//
		// The virtual clock, sampled once per round: dedup'd on the value so the
		// series stays bounded by the count of distinct virtual times (dropping an
		// equal consecutive reading cannot hide a backward step). Monotonic by
		// construction; recorded so a future clock regression is caught.
		/** @type {number[]} */
		const clockSamples = [];
		let lastClock = null;
		function observeClock(nowMs) {
			if (nowMs !== lastClock) { clockSamples.push(nowMs); lastClock = nowMs; }
		}
		// The publish-time subscriber set per broadcast: captured when the publish
		// fans out (NOT at end-of-run) so a later subscribe/unsubscribe cannot make
		// the starvation hypothesis misfire. Reads the same native membership
		// `app.publish` fans out on, so the log is exactly the eligible-receiver set.
		/** @type {Array<{ topic: string, subscribers: number[] }>} */
		const publishLog = [];
		function recordPublish(topic) {
			if (typeof topic !== 'string') return;
			const subscribers = [];
			for (const ws of app._connections) if (ws._topics.has(topic)) subscribers.push(ws._simId);
			publishLog.push({ topic, subscribers });
		}
		function checkInvariants() {
			for (const v of auditor.runOnce()) recordViolation(v);
			if (leakTracker) leakTracker.sample();
			observeClock(scheduler.now());
		}

		let totalSteps = 0;
		const clientList = [];
		const api = {
			rng,
			now: () => scheduler.now(),
			server,
			app,
			connect(opts) { const c = app.connect(opts); clientList.push(c); return c; },
			publish: (topic, event, data, opts) => { recordPublish(topic); return server.platform.publish(topic, event, data, opts); },
			publishBatched: (messages, opts) => {
				if (Array.isArray(messages)) for (const m of messages) recordPublish(m && m.topic);
				return server.platform.publishBatched(messages, opts);
			},
			async advance(rounds) {
				totalSteps += await scheduler.run({ maxSteps: rounds ?? maxSteps, onStep: checkInvariants });
			}
		};

		const scenario = config.scenario || defaultScenario;
		await scenario(api, { clients, topics });
		// Final drain to quiescence so any deferred frames / timers settle. Capture
		// the drained/pending signals here (before teardown): a healthy run reaches a
		// fixpoint within the budget and leaves zero refed work.
		const quiesceSteps = await scheduler.run({ maxSteps, onStep: checkInvariants });
		totalSteps += quiesceSteps;
		checkInvariants();
		const drained = quiesceSteps < maxSteps;
		const pendingAtQuiesce = scheduler.pending();

		const finalState = snapshot(app);
		const frames = clientList.reduce((sum, c) => sum + c.frames().length, 0);

		// End-of-run steady-state pass: fold whole-run predicate violations into the
		// same de-dup'd list the per-step auditor feeds. Extraction is O(frames), the
		// same order as building clientFrames below.
		const deliveredPairs = clientList.map((c) => ({
			id: c.serverWs ? c.serverWs._simId : null,
			raw: c.frames(),
			decoded: c.json()
		}));
		for (const v of runSteadyState({
			clockSamples,
			drained,
			pending: pendingAtQuiesce,
			terminal: finalState,
			publishLog,
			clients: deliveredPairs,
			faults: faultClasses(config.faults)
		})) recordViolation(v);

		await server.close();
		totalSteps += await scheduler.run({ maxSteps, onStep: checkInvariants });
		recordFrameworkAssertions(assertionsBefore, recordViolation);

		const result = {
			seed,
			gitCommit: config.gitCommit ?? (typeof process !== 'undefined' ? process.env.GIT_COMMIT : null) ?? null,
			// The full set of run-determining inputs, so a serialized
			// { seed, gitCommit, config } reconstructs the run in a fresh process.
			config: {
				clients,
				topics,
				steps: maxSteps,
				faults: config.faults || {},
				tz: config.tz ?? null,
				startEpoch: config.startEpoch ?? FIXED_EPOCH,
				...(config.authorizeWireSubscribe === undefined ? {} : { authorizeWireSubscribe: config.authorizeWireSubscribe }),
				allowSystemTopicSubscribe: config.allowSystemTopicSubscribe === true,
				allowNonAsciiTopics: config.allowNonAsciiTopics === true
			},
			steps: totalSteps,
			virtualTimeMs: scheduler.now() - (config.startEpoch ?? FIXED_EPOCH),
			invariantViolations: violations,
			fatals: [],
			schedulerUncaught: scheduler.uncaught.map((u) => String(u.error && u.error.message || u.error)),
			metrics: { clients: clientList.length, framesDelivered: frames },
			// Per-client decoded frames, for assertions and for inspecting a failing
			// seed. Excluded from the reproducer comparison (which is violations +
			// structural state only).
			clientFrames: clientList.map((c) => c.json()),
			// Structural resource-growth trend per series (only when leakProbe is set).
			// Deterministic (structural sizes only), so replaySim compares it too.
			resourceGrowth: leakTracker ? leakTracker.analyze().metrics : undefined,
			finalState,
			// Non-serializable carriers for in-process replaySim (the CODE is what
			// a cross-process reproducer pins via gitCommit).
			_handler: config.handler,
			_scenario: config.scenario,
			_seedConfig: config
		};
		return result;
	} finally {
		resetRuntimeEnv();
		resetProcessEpoch();
	}
}

/**
 * The default multi-worker scenario: connect `clients` clients on every worker,
 * subscribe each to every topic, then publish a few events per topic FROM worker 0
 * so the relay carries them to subscribers on the other workers. Advancing between
 * phases lets the relay batch + the cross-worker delivery settle.
 */
async function defaultClusterScenario(api, opts) {
	for (let w = 0; w < opts.workers; w++) {
		for (let i = 0; i < opts.clients; i++) api.worker(w).connect();
	}
	await api.advance();
	for (let w = 0; w < opts.workers; w++) {
		for (const c of api.worker(w).clients()) for (const t of opts.topics) c.subscribe(t);
	}
	await api.advance();
	for (const t of opts.topics) for (let n = 0; n < 3; n++) api.worker(0).publish(t, 'tick', { n });
	await api.advance();
}

/**
 * The simulated process's platform.processId: drawn from its own stream derived
 * from the seed, so it reproduces for a seed and reading it never shifts the
 * seam's uuid stream that framework code draws from.
 * @param {string} seed
 * @returns {string}
 */
function simProcessId(seed) {
	return createSeededRng(seed + ':process-id').uuid();
}

/**
 * Run one multi-worker simulation. N createTestServer instances share ONE virtual
 * clock and ONE seam env; a fault-gated relay bus + a restart-budget supervisor
 * model the production primary (src/runtime/index.js) and the cross-worker relay
 * (src/runtime/handler.js), neither of which is drivable in-sim. The seam + the per-cohort
 * process epoch are established ONCE before any worker is built and torn down once.
 *
 * @param {object} config see runSim, plus `workers`, `clusterMode`
 *   ('reuseport' | 'acceptor'), and `relayFaults` (the IPC-bus fault spec).
 * @returns {Promise<any>} a multi-worker SimResult
 */
async function runClusterSim(config) {
	const seed = config.seed ?? DEFAULT_SEED;
	const workersN = config.workers;
	const clients = config.clients ?? 2;
	const topics = config.topics ?? ['room'];
	const maxSteps = config.steps ?? 100000;
	const startEpoch = config.startEpoch ?? FIXED_EPOCH;
	const mode = config.clusterMode === 'acceptor' ? 'acceptor' : 'reuseport';

	// The global seam stream (uuid / random for framework code, shared by all
	// workers). Per-worker ws faults and the relay bus draw from their OWN derived
	// streams so a fault-config change never perturbs the seam's uuid stream.
	const rng = createSeededRng(seed);
	const scheduler = createScheduler({ startEpoch, tz: config.tz });
	const relayRng = createSeededRng(seed + ':relay');
	const processId = simProcessId(seed);
	const busMetrics = { forwarded: 0, delivered: 0, dropped: 0 };
	const bus = createClusterBus({
		faultEngine: createFaultEngine({ rng: relayRng, faults: config.relayFaults || {} }),
		metrics: busMetrics
	});

	setRuntimeEnv(scheduler.buildEnv(rng), { force: true });
	resetProcessEpoch();
	const assertionsBefore = new Map(readAssertionCounts());
	try {
		/** @type {Array<{ category: string, context: any }>} */
		const violations = [];
		const seen = new Set();
		/** @type {Map<number, { id: number, app: any, server: any, relay: any, epoch: number, clients: any[], auditor: { runOnce(): any[] } }>} */
		const workers = new Map();
		// Distinct topic generation per worker INCARNATION, not per worker id. A
		// production restart re-latches a fresh random token, which is what makes
		// a client's held offset die against the restarted worker; deriving the
		// sim's token from the id alone handed a respawn its predecessor's
		// generation, so a restarted worker claimed continuity with a sequence
		// space it had just reset and no scenario could exercise the rehydrate
		// that follows. Counting incarnations in creation order keeps the
		// initial cohort's tokens exactly what the id-derived form produced, so
		// a run without a respawn is unchanged.
		let incarnations = 0;
		// Every client ever opened, tagged by its worker at connect time. A respawn
		// replaces workers.get(id) with a fresh (empty) wobj, so this accumulates the
		// terminated worker's facades across restarts: clusterFrames intentionally
		// retains that pre-restart delivery history, while finalState reads the current
		// (possibly fresh) worker via the workers map.
		/** @type {Array<{ workerId: number, facade: any, subTopics: Set<string> }>} */
		const allClients = [];
		/** @type {any[]} */
		const fatals = [];
		let listenPaused = false;

		function recordViolation(v) {
			if (!v) return;
			const key = v.category + ':' + JSON.stringify(v.context);
			if (!seen.has(key)) { seen.add(key); violations.push(v); }
		}
		// Whole-run trajectory recorder (folded into the steady-state pass at
		// end-of-run), same O(1)-per-step posture as the single-worker path.
		/** @type {number[]} */
		const clockSamples = [];
		let lastClock = null;
		function observeClock(nowMs) {
			if (nowMs !== lastClock) { clockSamples.push(nowMs); lastClock = nowMs; }
		}
		// The publish-time subscriber set per broadcast, captured across EVERY
		// worker's native membership (a publish on one worker relays to subscribers
		// on the others), keyed globally by `workerId:simId` since each worker's
		// `_simId` space restarts at 0. `originators` tracks which workers published
		// each topic so a topic with more than one publisher (two interleaved seq
		// spaces) suppresses the delivery-monotonic hypothesis.
		/** @type {Array<{ topic: string, subscribers: string[] }>} */
		const publishLog = [];
		/** @type {Map<string, Set<number>>} */
		const originators = new Map();
		function recordPublish(fromWorkerId, topic) {
			if (typeof topic !== 'string') return;
			const subscribers = [];
			for (const w of workers.values()) {
				for (const ws of w.app._connections) if (ws._topics.has(topic)) subscribers.push(w.id + ':' + ws._simId);
			}
			publishLog.push({ topic, subscribers });
			let set = originators.get(topic);
			if (!set) { set = new Set(); originators.set(topic, set); }
			set.add(fromWorkerId);
		}
		function checkInvariants() {
			for (const w of workers.values()) for (const v of w.auditor.runOnce()) recordViolation(v);
			observeClock(scheduler.now());
		}

		async function makeWorker(id) {
			const wRng = createSeededRng(seed + ':ws:' + id);
			const wFaultEngine = createFaultEngine({ rng: wRng, faults: config.faults || {} });
			const app = createInMemoryApp({ scheduler, faultEngine: wFaultEngine });
			const uws = createInMemoryUwsHelpers(app);
			const relay = createClusterRelay({ workerId: id, bus });
			const server = await createTestServer({
				handler: config.handler || {},
				authorizeWireSubscribe: config.authorizeWireSubscribe,
				allowSystemTopicSubscribe: config.allowSystemTopicSubscribe === true,
				allowNonAsciiTopics: config.allowNonAsciiTopics === true,
				upgradeAdmission: config.upgradeAdmission,
				protection: config.protection,
				// Every worker of the simulated process, and every respawn,
				// reports one platform.processId, as the production primary
				// hands one to all of its workers.
				__processId: processId,
				__app: app,
				__uws: uws,
				__onPublish: relay.onPublish
			});
			// Per-incarnation topic generation - the opaque token a subscribe ack
			// carries. Production latches a random u32 per worker (never the wall
			// clock, which would leak the process start time); the sim models the
			// same domain deterministically by offsetting the seeded process
			// token by a count of the workers built so far, so every worker AND
			// every respawn of one presents a DISTINCT opaque u32 that
			// reproduces across runs.
			const epoch = (processEpoch() + incarnations++) >>> 0;
			// A topic bumped on this worker answers its own minted value from then
			// on, as production's per-worker override does. Mints step through a
			// per-worker sequence offset from the worker's token, so they are
			// distinct, reproducible, and never the token itself.
			const minted = new Map();
			let mints = 0;
			server.platform.topicEpoch = (t) => { const v = minted.get(t); return v === undefined ? epoch : v; };
			server.platform.bumpTopicEpoch = (t) => {
				const v = (epoch + Math.imul(++mints, 0x9e3779b1)) >>> 0;
				minted.set(t, v);
				return v;
			};
			server.platform[WS_SYNC_TOPIC_EPOCH] = (t, e) => {
				if (isReplayGenerationEpoch(e) && server.platform.topicEpoch(t) !== e) minted.set(t, e);
			};
			server.platform[WS_REPLAY_AUTHORITY] = createReplayAuthority({
				topicEpoch: server.platform.topicEpoch,
				sync: server.platform[WS_SYNC_TOPIC_EPOCH],
				forget: server.platform.bumpTopicEpoch
			});
			releaseAdvertisedReplayAuthority(server.platform);
			bus.register(id, server.platform.__relayReceive);
			const wobj = { id, app, server, relay, epoch, clients: [], auditor: createSimAuditor(() => app) };
			workers.set(id, wobj);
			return wobj;
		}

		// Worker ids whose respawn should fail (a worker that crashes on init); used
		// to drive the restart-budget-exhausted outcome via flapWorker(id, { recover:false }).
		const crashLooping = new Set();

		const supervisor = createSupervisor({
			mode,
			bootTimeoutMs: config.workerBootTimeoutMs,
			hooks: {
				terminate(id) {
					const w = workers.get(id);
					if (!w) return;
					w.relay.abandon();
					bus.unregister(id);
					bus.cancelFor(id);
					// Close every live connection on the worker (the worker-flap
					// one-shot), the in-sim analog of the worker thread dying.
					try { w.server.platform.__chaos({ scenario: 'worker-flap', code: 1012, reason: 'worker restart' }); } catch {}
				},
				async spawn(id) {
					if (crashLooping.has(id)) throw new Error('worker crashed on init');
					await makeWorker(id);
				},
				onFatal(entry) { fatals.push(entry); },
				onListenPause(p) { listenPaused = p; }
			}
		});

		// Build the cohort. The seam + epoch are already latched, so all initial
		// workers share startEpoch (+id for distinctness).
		for (let id = 0; id < workersN; id++) {
			const w = await makeWorker(id);
			supervisor.addWorker(id);
			supervisor.markReady(id);
			void w;
		}

		let totalSteps = 0;
		const api = {
			rng,
			now: () => scheduler.now(),
			workersCount: workersN,
			worker(id) {
				return {
					connect: (opts) => {
						const w = workers.get(id);
						if (!w) return null;
						const facade = w.app.connect(opts);
						const subTopics = new Set();
						const origSub = facade.subscribe.bind(facade);
						facade.subscribe = (topic, ref) => { subTopics.add(topic); return origSub(topic, ref); };
						w.clients.push(facade);
						allClients.push({ workerId: id, facade, subTopics });
						return facade;
					},
					clients: () => (workers.get(id) ? workers.get(id).clients.slice() : []),
					publish: (topic, event, data, opts) => {
						const w = workers.get(id);
						if (!w) return false;
						recordPublish(id, topic);
						return w.server.platform.publish(topic, event, data, opts);
					},
					publishBatched: (messages, opts) => {
						const w = workers.get(id);
						if (!w) return undefined;
						if (Array.isArray(messages)) for (const m of messages) recordPublish(id, m && m.topic);
						return w.server.platform.publishBatched(messages, opts);
					}
				};
			},
			flapWorker: (id, opts) => {
				// recover:false models a worker that crashes on every restart - it
				// never re-readies, so the budget marches to exhaustion.
				if (opts && opts.recover === false) crashLooping.add(id);
				supervisor.flap(id);
			},
			wedgeWorker: (id) => supervisor.wedge(id),
			initWedgeWorker: (id) => supervisor.initWedge(id),
			attachFailWorker: (id, opts) => supervisor.attachFail(id, opts),
			async advance(rounds) {
				totalSteps += await scheduler.run({ maxSteps: rounds ?? maxSteps, onStep: checkInvariants });
			},
			async advanceTime(ms) {
				// Pull the virtual clock forward by `ms` even when only unref'd timers
				// (the heartbeat interval) are pending, so time-driven supervisor
				// behaviour - wedged-worker detection at HEARTBEAT_TIMEOUT_MS - is
				// observable in an otherwise idle cohort. A refed wake keeps the run
				// loop advancing; everything due in the window fires along the way.
				scheduler._scheduleTimer(() => {}, Math.max(0, ms | 0), [], false);
				totalSteps += await scheduler.run({ maxSteps, onStep: checkInvariants });
			}
		};

		const scenario = config.scenario || defaultClusterScenario;
		await scenario(api, { clients, topics, workers: workersN });
		// Drain to quiescence so every relay batch + in-flight delivery + restart
		// timer settles before the snapshot. Capture the drained/pending signals
		// here (before teardown) for the natural-quiescence hypothesis.
		const quiesceSteps = await scheduler.run({ maxSteps, onStep: checkInvariants });
		totalSteps += quiesceSteps;
		checkInvariants();
		const drained = quiesceSteps < maxSteps;
		const pendingAtQuiesce = scheduler.pending();

		// Quiescent no-misdelivery check: every data frame a client received names a
		// topic it actually subscribed to (catches a relay routing leak).
		const byWorker = new Map();
		for (const id of workers.keys()) byWorker.set(id, []);
		for (const c of allClients) {
			if (!byWorker.has(c.workerId)) byWorker.set(c.workerId, []);
			// Raw frames carry the uncorrupted routingTopic the check needs (the decoded
			// body topic can be mangled by the corrupt fault).
			byWorker.get(c.workerId).push({ subscribed: c.subTopics, frames: c.facade.frames() });
		}
		recordViolation(checkNoMisdelivery([...byWorker].map(([id, cl]) => ({ id, clients: cl }))));

		// Quiescent cross-worker convergence check: workers that subscribe to a shared
		// topic should have received the same originator-stamped seq run for it, so
		// their per-topic delivered-seq projections hash identically. Only meaningful
		// once every relay delivery has settled (not per step, where a mid-flight
		// worker legitimately trails), so it runs here over the same byWorker grouping.
		recordViolation(checkStateConvergence([...byWorker].map(([id, cl]) => ({ id, clients: cl }))));

		// Build the deterministic, sorted result aggregates.
		const workerSummaries = [...workers.values()].map((w) => ({
			id: w.id,
			snapshot: snapshot(w.app),
			framesDelivered: w.clients.reduce((s, c) => s + c.frames().length, 0)
		}));
		const finalState = clusterFinalState(workerSummaries);
		const clusterFrames = [...byWorker]
			.map(([id]) => id)
			.sort((a, b) => a - b)
			.map((id) => ({
				worker: id,
				clients: allClients.filter((c) => c.workerId === id).map((c) => c.facade.json())
			}));
		const totalFrames = allClients.reduce((s, c) => s + c.facade.frames().length, 0);

		// End-of-run steady-state pass over the whole-run trajectory, folded into the
		// same de-dup'd list. delivery-monotonic is guarded by the combined per-worker
		// wire + cross-worker relay fault classes, and by a topic published from more
		// than one worker (two interleaved seq spaces read as non-monotonic at a
		// subscriber); starvation is additionally guarded by cluster disruption (a
		// flapped / wedged / restarted / budget-exhausted worker legitimately drops
		// in-flight deliveries to its clients). The terminal orphan-topic check reads
		// the merged per-worker topic index.
		const steadyFaults = faultClasses(config.faults, config.relayFaults);
		steadyFaults.disrupted = fatals.length > 0 || supervisor.metrics.flaps > 0
			|| supervisor.metrics.wedges > 0 || supervisor.metrics.initWedges > 0 || supervisor.metrics.attachFailures > 0
			|| supervisor.metrics.restarts > 0;
		steadyFaults.multiOriginator = [...originators.values()].some((s) => s.size > 1);
		/** @type {Record<string, number>} */
		const mergedTopicCounts = {};
		for (const w of workerSummaries) {
			for (const t of Object.keys(w.snapshot.topicCounts)) {
				mergedTopicCounts[t] = (mergedTopicCounts[t] || 0) + w.snapshot.topicCounts[t];
			}
		}
		const deliveredPairs = allClients.map((c) => ({
			id: c.workerId + ':' + (c.facade.serverWs ? c.facade.serverWs._simId : 'x'),
			raw: c.facade.frames(),
			decoded: c.facade.json()
		}));
		// A cross-worker subscriber is delivered its topic by the DEFERRED relay, so a
		// client captured in the publish-time set that unsubscribes inside the relay
		// window (after the origin publish, before the relay lands) legitimately
		// receives nothing. Restrict the cluster starvation check to clients still
		// subscribed to the topic at end-of-run (subscribed at BOTH endpoints): this
		// drops that relay-window-unsubscribe false positive while still catching a
		// client that stayed subscribed the whole run yet never received. Single-worker
		// delivery is synchronous with the publish fan-out, so its publishLog needs no
		// such restriction (see runSim) and stays byte-identical.
		/** @type {Set<string>} `${workerId}:${simId} ${topic}` still subscribed at end-of-run */
		const endSubscribed = new Set();
		for (const w of workerSummaries) {
			for (const conn of w.snapshot.connections) {
				for (const t of conn.subscribed) endSubscribed.add(w.id + ':' + conn.id + ' ' + t);
			}
		}
		const eligiblePublishLog = publishLog.map((entry) => ({
			topic: entry.topic,
			subscribers: entry.subscribers.filter((subId) => endSubscribed.has(subId + ' ' + entry.topic))
		}));
		for (const v of runSteadyState({
			clockSamples,
			drained,
			pending: pendingAtQuiesce,
			terminal: { topicCounts: mergedTopicCounts },
			publishLog: eligiblePublishLog,
			clients: deliveredPairs,
			faults: steadyFaults
		})) recordViolation(v);

		supervisor.shutdown();
		for (const w of workers.values()) { try { await w.server.close(); } catch {} }
		totalSteps += await scheduler.run({ maxSteps, onStep: checkInvariants });
		recordFrameworkAssertions(assertionsBefore, recordViolation);

		return {
			seed,
			gitCommit: config.gitCommit ?? (typeof process !== 'undefined' ? process.env.GIT_COMMIT : null) ?? null,
			config: {
				workers: workersN,
				clusterMode: mode,
				clients,
				topics,
				steps: maxSteps,
				faults: config.faults || {},
				relayFaults: config.relayFaults || {},
				...(config.authorizeWireSubscribe === undefined ? {} : { authorizeWireSubscribe: config.authorizeWireSubscribe }),
				tz: config.tz ?? null,
				startEpoch,
				allowSystemTopicSubscribe: config.allowSystemTopicSubscribe === true,
				allowNonAsciiTopics: config.allowNonAsciiTopics === true
			},
			steps: totalSteps,
			virtualTimeMs: scheduler.now() - startEpoch,
			invariantViolations: violations,
			fatals,
			schedulerUncaught: scheduler.uncaught.map((u) => String(u.error && u.error.message || u.error)),
			metrics: {
				workers: workersN,
				clients: allClients.length,
				framesDelivered: totalFrames,
				relay: { forwarded: busMetrics.forwarded, delivered: busMetrics.delivered, dropped: busMetrics.dropped },
				restarts: supervisor.metrics.restarts,
				flaps: supervisor.metrics.flaps,
				wedges: supervisor.metrics.wedges,
				initWedges: supervisor.metrics.initWedges,
				attachFailures: supervisor.metrics.attachFailures,
				// Live ready workers at quiescence. A concurrent recovering flap can leave
				// the cohort below `workers` (a recovery clears the shared restart-timer set,
				// cancelling a sibling's pending respawn - faithful to the production primary's
				// single restart budget), so this surfaces a silent deficit that `restarts`
				// (which counts only fired respawns) would not.
				workersLive: supervisor.liveReady(),
				listenPaused
			},
			clusterFrames,
			clientFrames: allClients.map((c) => c.facade.json()),
			finalState,
			_handler: config.handler,
			_scenario: config.scenario,
			_seedConfig: config
		};
	} finally {
		resetRuntimeEnv();
		resetProcessEpoch();
	}
}

/**
 * Run many simulations. Accepts either an array of full configs, or
 * `{ seeds, base }` to run `base` once per seed.
 *
 * @param {Array<object> | { seeds: string[], base?: object }} spec
 * @returns {Promise<any[]>}
 */
export async function runSimMany(spec) {
	if (Array.isArray(spec)) {
		const out = [];
		for (const cfg of spec) out.push(await runSim(cfg));
		return out;
	}
	const base = spec.base || {};
	const out = [];
	for (const seed of spec.seeds) out.push(await runSim({ ...base, seed }));
	return out;
}

/**
 * Re-run a reproducer and assert the same invariant violations appear. This is
 * the determinism self-gate: a deterministic run reproduces its violation set
 * exactly; a change that alters the outcome flips `reproduced` to false.
 *
 * @param {any} reproducer a SimResult returned by runSim
 * @returns {Promise<any>} the fresh SimResult, plus `reproduced: boolean`
 */
export async function replaySim(reproducer) {
	const cfg = {
		...(reproducer._seedConfig || {}),
		seed: reproducer.seed,
		handler: reproducer._handler,
		scenario: reproducer._scenario,
		gitCommit: reproducer.gitCommit
	};
	const result = await runSim(cfg);
	const sameViolations = JSON.stringify(result.invariantViolations) === JSON.stringify(reproducer.invariantViolations);
	const sameState = JSON.stringify(result.finalState) === JSON.stringify(reproducer.finalState);
	// fatals (restart-budget outcomes) and, for a multi-worker run, the per-worker
	// delivered frames are part of the reproduced gate: a relay or supervisor whose
	// outcome drifts across runs flips `reproduced` to false. Single-worker results
	// carry fatals:[] and no clusterFrames, so this stays a no-op there.
	const sameFatals = JSON.stringify(result.fatals ?? []) === JSON.stringify(reproducer.fatals ?? []);
	const sameCluster = JSON.stringify(result.clusterFrames ?? null) === JSON.stringify(reproducer.clusterFrames ?? null);
	// What each client received. The state counts only how much was sent, so a
	// payload that differs between two runs would pass without this.
	const sameFrames = JSON.stringify(result.clientFrames ?? null) === JSON.stringify(reproducer.clientFrames ?? null);
	const sameUncaught = JSON.stringify(result.schedulerUncaught ?? []) === JSON.stringify(reproducer.schedulerUncaught ?? []);
	// metrics (relay accounting, restart/flap/wedge counts, live workers, listen pause)
	// and the virtual end-time are run-determining outputs that a no-subscriber or
	// relay-only drift can move without touching any client frame - so the gate covers
	// them too. metrics has a fixed key order in both paths, so JSON.stringify is stable.
	const sameMetrics = JSON.stringify(result.metrics) === JSON.stringify(reproducer.metrics);
	const sameVirtualTime = result.virtualTimeMs === reproducer.virtualTimeMs;
	// Structural resource-growth trend (leakProbe runs only; undefined otherwise,
	// which compares equal). Fed by structural sizes only, so it is deterministic
	// and a close/eviction path that drifts across runs flips `reproduced`.
	const sameResourceGrowth = JSON.stringify(result.resourceGrowth ?? null) === JSON.stringify(reproducer.resourceGrowth ?? null);
	result.reproduced = sameViolations && sameState && sameFatals && sameUncaught && sameCluster && sameFrames && sameMetrics && sameVirtualTime && sameResourceGrowth;
	return result;
}

/**
 * Deterministic structural fingerprint of a run: folds the byte-stable
 * result fields into one 8-hex-char FNV-1a digest. Same seed ->
 * same fingerprint; if it ever differs for a fixed seed, determinism has
 * regressed - a cheap canary that needs no full trace diff.
 *
 * @param {any} result a SimResult
 * @returns {string}
 */
function runFingerprint(result) {
	const canonical = JSON.stringify({
		finalState: result.finalState,
		invariantViolations: result.invariantViolations,
		fatals: result.fatals ?? [],
		clusterFrames: result.clusterFrames ?? null,
		metrics: result.metrics,
		virtualTimeMs: result.virtualTimeMs
	});
	// FNV-1a 32-bit, the same hash family sim-core uses for seeding. Pure: no
	// Date / Math.random / timers, so it stays inside the determinism seam.
	let h = 2166136261 >>> 0;
	for (let i = 0; i < canonical.length; i++) {
		h ^= canonical.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * The failure oracle for one run: any recorded invariant violation, any
 * hard-tier fatal, or any uncaught scheduler error. Mirrors the production
 * assert()/fatal() surface a swarm exists to flush out.
 * @param {any} result a SimResult
 */
function runFailed(result) {
	return (result.invariantViolations && result.invariantViolations.length > 0)
		|| (result.fatals && result.fatals.length > 0)
		|| (result.schedulerUncaught && result.schedulerUncaught.length > 0);
}

/**
 * Run a swarm of seeds and aggregate pass/fail plus an exact reproduce key for
 * each failing seed. The deterministic core behind the CI seed-swarm: it owns
 * no wall clock and reads no environment (so it stays inside the determinism
 * seam); a runner script supplies the seed range from the environment and
 * stamps the wall-clock metadata onto the report it writes.
 *
 * Seeds: pass an explicit `seeds` list, or `count` consecutive integer seeds
 * from `startSeed` (the one-base-int-plus-a-count contract, where the failing
 * seed string is itself the entire local reproduce command).
 *
 * `faultMode` is the fault-enablement knob: 'off' (default - each run uses
 * `base.faults` as given, byte-identical to runSimMany), 'on' (every run layers
 * `faultProfile` over the base faults), or 'random' (a per-seed seeded coin at
 * `faultProbability`, default 0.25, decides whether that run is faulted - so
 * one swarm covers both the quiet and the chaotic interleavings, reproducibly).
 * With no `faultProfile`, 'on'/'random' are no-ops.
 *
 * `checkRatio` (in [0,1], default 0) re-runs a deterministically-chosen
 * fraction of seeds through replaySim and asserts they reproduce; a run that
 * fails to reproduce is a determinism regression, counted separately from a
 * normal invariant failure. `onResult(run, index)` fires as each run completes
 * (a runner uses it to stream progress and print the first reproduce line).
 *
 * @param {{
 *   seeds?: Array<string | number>,
 *   count?: number,
 *   startSeed?: number,
 *   base?: object,
 *   faultMode?: 'off' | 'on' | 'random',
 *   faultProfile?: object,
 *   faultProbability?: number,
 *   checkRatio?: number,
 *   gitCommit?: string,
 *   onResult?: (run: any, index: number) => void | Promise<void>
 * }} [config]
 * @returns {Promise<{ summary: any, runs: any[] }>}
 */
export async function runSimSwarm(config = {}) {
	const base = config.base || {};
	const faultMode = config.faultMode || 'off';
	const faultProbability = config.faultProbability ?? 0.25;
	const checkRatio = config.checkRatio ?? 0;
	const faultProfile = config.faultProfile || {};

	let seeds;
	if (Array.isArray(config.seeds)) {
		seeds = config.seeds.map(String);
	} else {
		const startSeed = Number.isInteger(config.startSeed) ? config.startSeed : 1;
		const count = Number.isInteger(config.count) ? config.count : 50;
		seeds = [];
		for (let i = 0; i < count; i++) seeds.push(String(startSeed + i));
	}

	const runs = [];
	const failingSeeds = [];
	const determinismFailingSeeds = [];
	let determinismChecks = 0;
	let gitCommit = config.gitCommit ?? base.gitCommit ?? null;

	for (let i = 0; i < seeds.length; i++) {
		const seed = seeds[i];

		// Per-seed fault enablement, seeded from the seed so the faulted set is
		// itself reproducible across swarm runs.
		let faulted = faultMode === 'on';
		if (faultMode === 'random') faulted = createSeededRng(seed + ':faultmode').float() < faultProbability;
		const faults = faulted ? { ...(base.faults || {}), ...faultProfile } : (base.faults || {});

		const result = await runSim({ ...base, seed, faults });
		if (gitCommit === null) gitCommit = result.gitCommit;

		const failed = runFailed(result);

		// Deterministically-chosen determinism re-check (the check ratio).
		let reproduced = null;
		if (checkRatio > 0 && createSeededRng(seed + ':check').float() < checkRatio) {
			determinismChecks++;
			reproduced = (await replaySim(result)).reproduced === true;
			if (!reproduced) determinismFailingSeeds.push(seed);
		}

		const run = {
			seed,
			ok: !failed && reproduced !== false,
			faulted,
			fingerprint: runFingerprint(result),
			violations: (result.invariantViolations || []).length,
			fatals: (result.fatals || []).length,
			uncaught: (result.schedulerUncaught || []).length,
			violationCategories: [...new Set((result.invariantViolations || []).map((v) => v.category))].sort(),
			reproduced
		};
		runs.push(run);
		if (failed) failingSeeds.push(seed);
		if (config.onResult) await config.onResult(run, i);
	}

	const determinismFailures = determinismFailingSeeds.length;
	const summary = {
		total: seeds.length,
		passed: runs.filter((r) => r.ok).length,
		failed: failingSeeds.length,
		firstFailingSeed: failingSeeds.length ? failingSeeds[0] : null,
		failingSeeds,
		faultMode,
		faulted: runs.filter((r) => r.faulted).length,
		determinismChecks,
		determinismFailures,
		determinismFailingSeeds,
		gitCommit,
		ok: seeds.length > 0 && failingSeeds.length === 0 && determinismFailures === 0
	};
	return { summary, runs };
}

/**
 * Numeric-aware seed comparator: "2" sorts before "10". Numeric seeds sort
 * ahead of non-numeric ones, which sort lexically. Keeps the committed golden
 * corpus and the drift report in a stable, human-scannable order.
 * @param {string|number} a
 * @param {string|number} b
 */
function compareSeeds(a, b) {
	const na = Number(a);
	const nb = Number(b);
	const aNum = Number.isFinite(na);
	const bNum = Number.isFinite(nb);
	if (aNum && bNum) return na - nb || String(a).localeCompare(String(b));
	if (aNum) return -1;
	if (bNum) return 1;
	return String(a).localeCompare(String(b));
}

/**
 * Project a runSimSwarm result into a committable golden corpus: one entry per
 * seed carrying the structural fingerprint the swarm already stamped plus a
 * small digest for triage, and corpus-level metadata (the swarm config the
 * fingerprints are only comparable under). Pure - no clock, no environment, no
 * fingerprint recomputation - so it stays inside the determinism seam; a runner
 * outside the seam stamps recordedAt / gitCommit.
 *
 * Entries are sorted by seed (numeric-aware) so the committed file has a stable,
 * reviewable diff. A per-seed weight (default 1) sets how much that seed's drift
 * counts against the gate budget; weight 0 is a watch-list seed (recorded and
 * reported on drift, but never fails the gate).
 *
 * @param {import('./sim.js').SimSwarmResult} swarmResult
 * @param {{ weights?: Record<string, number>, gitCommit?: string|null, recordedAt?: string|null, swarm?: object|null }} [opts]
 * @returns {import('./sim.js').SimGoldenCorpus}
 */
export function buildSimGoldens(swarmResult, opts = {}) {
	const weights = opts.weights || {};
	const entries = swarmResult.runs.map((r) => ({
		seed: String(r.seed),
		weight: weights[r.seed] ?? weights[String(r.seed)] ?? 1,
		fingerprint: r.fingerprint,
		digest: {
			violations: r.violations,
			fatals: r.fatals,
			uncaught: r.uncaught,
			violationCategories: r.violationCategories,
			faulted: r.faulted
		}
	}));
	entries.sort((a, b) => compareSeeds(a.seed, b.seed));
	return {
		schemaVersion: 1,
		gitCommit: opts.gitCommit ?? swarmResult.summary?.gitCommit ?? null,
		recordedAt: opts.recordedAt ?? null,
		swarm: opts.swarm ?? null,
		entries
	};
}

/**
 * Compare a golden corpus against a fresh runSimSwarm result, weighting each
 * drifted seed by its recorded weight. Pure. The runner runs exactly the corpus
 * seeds under the corpus config, so an entry is matched (fingerprint identical),
 * changed (fingerprint differs - deterministic behavior moved - or a replay of
 * the seed gave another outcome), or missing (seed absent from the run).
 * driftWeight is the summed weight over {changed, missing}; the gate passes when
 * there is no config mismatch and driftWeight is within maxDriftWeight (default
 * 0 - any drift on a weighted seed fails). A corpus without seeds compares
 * nothing and never passes. A seed present in the run but absent from the corpus
 * is counted as 'added' and has nothing to drift from, but if it failed, or did
 * not reproduce, it is listed in `newFailures` and the report is not ok: no
 * corpus says that it may. An intentional behavior change is blessed by
 * regenerating the corpus, whose diff is the reviewable record of what moved.
 *
 * @param {import('./sim.js').SimGoldenCorpus} golden
 * @param {import('./sim.js').SimSwarmResult} swarmResult
 * @param {{ maxDriftWeight?: number }} [opts]
 * @returns {import('./sim.js').SimGoldenReport}
 */
export function checkSimGoldens(golden, swarmResult, opts = {}) {
	const maxDriftWeight = opts.maxDriftWeight ?? 0;
	// Every run of a seed: with only the last one kept, two runs of one seed that
	// differ would pass.
	const actual = new Map();
	for (const r of swarmResult.runs) {
		const seed = String(r.seed);
		if (actual.has(seed)) actual.get(seed).push(r);
		else actual.set(seed, [r]);
	}

	// The corpus fingerprints are comparable only to a run produced under the
	// same swarm config - the fault mode above all, since it decides which
	// seeds are faulted. A mismatch means the runner ran the wrong config; fail
	// loudly rather than silently comparing incomparable fingerprints.
	let configMismatch = null;
	const gFaultMode = golden.swarm ? golden.swarm.faultMode : undefined;
	const aFaultMode = swarmResult.summary ? swarmResult.summary.faultMode : undefined;
	if (gFaultMode !== undefined && gFaultMode !== null && aFaultMode !== undefined && gFaultMode !== aFaultMode) {
		configMismatch = "fault mode differs: corpus recorded '" + gFaultMode + "', run used '" + aFaultMode +
			"' - fingerprints are not comparable; regenerate the corpus or fix the runner config";
	}

	if (golden.entries.length === 0) configMismatch ??= 'the corpus has no seeds, so nothing was compared';

	const drifts = [];
	let changed = 0;
	let missing = 0;
	let matched = 0;
	let totalWeight = 0;
	let driftWeight = 0;
	for (const entry of golden.entries) {
		const w = Math.max(0, entry.weight ?? 1);
		totalWeight += w;
		const runs = actual.get(String(entry.seed));
		if (!runs) {
			missing++;
			driftWeight += w;
			drifts.push({ seed: entry.seed, weight: w, kind: 'missing', golden: { fingerprint: entry.fingerprint, digest: entry.digest }, actual: null });
			continue;
		}
		const a = runs.find((r) => r.fingerprint !== entry.fingerprint) ?? runs.find((r) => r.reproduced === false);
		if (!a) {
			matched++;
		} else {
			changed++;
			driftWeight += w;
			drifts.push({
				seed: entry.seed,
				weight: w,
				kind: a.fingerprint === entry.fingerprint ? 'unreproduced' : 'changed',
				golden: { fingerprint: entry.fingerprint, digest: entry.digest },
				actual: {
					fingerprint: a.fingerprint,
					digest: { violations: a.violations, fatals: a.fatals, uncaught: a.uncaught, violationCategories: a.violationCategories, faulted: a.faulted }
				}
			});
		}
	}

	let added = 0;
	const newFailures = [];
	const goldenSeeds = new Set(golden.entries.map((e) => String(e.seed)));
	for (const r of swarmResult.runs) {
		if (goldenSeeds.has(String(r.seed))) continue;
		added++;
		if (r.ok === false || r.reproduced === false || r.violations || r.fatals || r.uncaught) {
			newFailures.push({ seed: String(r.seed), violations: r.violations, fatals: r.fatals, uncaught: r.uncaught, violationCategories: r.violationCategories, reproduced: r.reproduced ?? null });
		}
	}

	drifts.sort((x, y) => (y.weight - x.weight) || compareSeeds(x.seed, y.seed));
	const ok = configMismatch === null && driftWeight <= maxDriftWeight && newFailures.length === 0;
	return { ok, totalWeight, driftWeight, maxDriftWeight, drifts, newFailures, configMismatch, counts: { changed, missing, added, matched } };
}

// - Delivery-authorization recipient-queue conformance model -----------------
// Independent bounded executable reference model, 10-invariant checker,
// versioned trace runner, and seeded delta-minimizing history explorer for one
// recipient delivery queue (`src/runtime/utils/delivery-authorization.js`).
//
// Semantic case not settled by `runSim` / `replaySim`:
// `createInMemoryApp` sockets keep `getBufferedAmount() === 0`, never block
// or drain mid-authorization, never step to exact timer equality
// (`now === deadline`), never separate async settlement from transport-fill
// re-decision across a policy revision change, and never verify single-release
// payload ownership or late-callback isolation across recipient replacement.
//
// Frozen linearization points & revocation guarantee:
//   L1. Inline admit (empty queue + empty transport buffer): policy runs
//       synchronously; allow transmits immediately, async holds + arms one
//       deadline timer at `now + timeoutMs`, refusal fails closed (1013/1011).
//   L2. Queued admit (held frames or buffered transport): bound check is
//       `bufferedBytes + pendingAccountedBytes <= maxPendingBytes` (strict `>`
//       drops with status 2; a single frame on an empty queue + empty buffer
//       whose policy returns async always admits once). Control frames pass
//       directly when nothing is held and never invoke policy; once any frame
//       is held they queue strictly FIFO behind held frames.
//   L3. Revocation guarantee: every held application frame is decided at
//       dequeue time when `bufferedBytes === 0` immediately prior to transmit;
//       an async approval landing while `bufferedBytes > 0` is discarded and
//       the frame is re-decided against the current policy revision on drain.
//   L4. Deadline equality: timeout does not fire at `now < deadline` and fires
//       at exact equality `now === deadline`, closing with 1011 (`timeout`).
//       When the graceful-end deadline falls on the same instant, the one
//       armed first decides the close code.
//   L5. Reentrancy & replacement: operations issued inside a synchronous
//       policy call run FIFO after the enclosing operation finishes, never
//       transmitting to a socket that closed meanwhile; late callbacks after
//       close/timeout/replacement never revive a closed queue or touch a new
//       recipient.

/** Schema version for portable recipient delivery-queue conformance traces. */
export const DELIVERY_CONFORMANCE_SCHEMA_VERSION = 1;

const DELIVERY_ENTRY_OVERHEAD = 128;
const DELIVERY_SECRET_SENTINEL = 'SECRET_CREDENTIAL_DO_NOT_LEAK';
const DELIVERY_DEFAULT_REVISION = packageManifest.version;

/**
 * Build a deterministic, synthetic, credential-free payload for a delivery
 * conformance action. Also runs on svelte-adapter-ws and svelte-adapter-bunserve.
 *
 * @param {{
 *   frameClass?: 'application' | 'control',
 *   payloadId: string,
 *   binary?: boolean,
 *   topic?: string,
 *   sizeClass?: 'zero' | 'normal' | 'limit-adjacent',
 *   padBytes?: number,
 *   sizeBytes?: number,
 *   malformed?: boolean
 * }} action
 * @param {number} maxPendingBytes
 * @returns {{
 *   frameClass: 'application' | 'control',
 *   payloadId: string,
 *   binary: boolean,
 *   topic: string,
 *   payload: string | Uint8Array,
 *   sizeBytes: number,
 *   accountedBytes: number,
 *   malformed: boolean
 * }}
 */
function materializeDeliveryPayload(action, maxPendingBytes) {
	const frameClass = action.frameClass === 'control' ? 'control' : 'application';
	const payloadId = String(action.payloadId);
	const topic = typeof action.topic === 'string' && action.topic.length > 0 ? action.topic : 'room';
	const binary = frameClass === 'application' && action.binary === true;
	const malformed = frameClass === 'application' && !binary && action.malformed === true;

	let payload;
	if (malformed) {
		// Unclosed JSON embedding a synthetic sentinel so invariant 10 verifies
		// parser errors never leak raw payload or credential text into diagnostics.
		payload = `{"topic":"${topic}","event":"ev","data":"${payloadId}:${DELIVERY_SECRET_SENTINEL}"`;
	} else if (frameClass === 'control') {
		if (action.sizeClass === 'zero' || action.sizeBytes === 0) {
			payload = '';
		} else {
			let pad = typeof action.padBytes === 'number' && action.padBytes >= 0 ? Math.floor(action.padBytes) : 0;
			if (action.sizeClass === 'limit-adjacent' && action.padBytes === undefined) {
				pad = Math.max(0, maxPendingBytes - DELIVERY_ENTRY_OVERHEAD - 40);
			}
			payload = pad > 0
				? JSON.stringify({ type: 'note', id: payloadId, p: 'c'.repeat(pad) })
				: JSON.stringify({ type: 'note', id: payloadId });
		}
	} else if (binary) {
		let len = typeof action.sizeBytes === 'number' && action.sizeBytes >= 0 ? Math.floor(action.sizeBytes) : 16;
		if (action.sizeClass === 'zero') len = 0;
		else if (action.sizeClass === 'limit-adjacent' && action.sizeBytes === undefined) {
			len = Math.max(1, maxPendingBytes - DELIVERY_ENTRY_OVERHEAD);
		}
		const bytes = new Uint8Array(len);
		const tag = payloadId.length > 0 ? payloadId.charCodeAt(payloadId.length - 1) & 0xff : 0x42;
		bytes.fill(tag);
		payload = bytes;
	} else {
		let pad = typeof action.padBytes === 'number' && action.padBytes >= 0 ? Math.floor(action.padBytes) : 0;
		if (action.sizeClass === 'zero') {
			payload = JSON.stringify({ topic, event: 'ev', data: '' });
		} else {
			if (action.sizeClass === 'limit-adjacent' && action.padBytes === undefined) {
				const baseLen = Buffer.byteLength(JSON.stringify({ topic, event: 'ev', data: payloadId + ':' }));
				pad = Math.max(0, Math.floor((maxPendingBytes - DELIVERY_ENTRY_OVERHEAD) / 2) - baseLen);
			}
			const data = pad > 0 ? payloadId + ':' + 'x'.repeat(pad) : payloadId;
			payload = JSON.stringify({ topic, event: 'ev', data });
		}
	}

	const sizeBytes = binary ? payload.byteLength : Buffer.byteLength(payload);
	const accountedBytes = (frameClass === 'application' && !binary ? 2 : 1) * sizeBytes + DELIVERY_ENTRY_OVERHEAD;
	return { frameClass, payloadId, binary, topic, payload, sizeBytes, accountedBytes, malformed };
}

/**
 * Independent bounded executable reference model for one recipient delivery
 * queue. Implemented directly from the frozen specification without importing
 * or calling `createDeliveryAuthorization`, so it serves as an independent
 * differential oracle.
 *
 * @param {{
 *   maxPendingBytes?: number,
 *   timeoutMs?: number,
 *   closeOnOverflow?: boolean,
 *   startEpoch?: number,
 *   connectionId?: string
 * }} [config]
 */
export function createDeliveryQueueModel(config = {}) {
	const cfg = {
		maxPendingBytes: Number.isSafeInteger(config.maxPendingBytes) && config.maxPendingBytes > 0 ? config.maxPendingBytes : 512,
		timeoutMs: Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 50,
		closeOnOverflow: config.closeOnOverflow === true,
		entryOverheadBytes: DELIVERY_ENTRY_OVERHEAD
	};

	let nowMs = typeof config.startEpoch === 'number' ? config.startEpoch : FIXED_EPOCH;
	let generation = 1;
	let nextEntryId = 1;
	let nextAuthId = 1;

	/** @type {Map<string, any>} */
	const connections = new Map();
	/** @type {Map<number, { authId: number, targetConnectionId: string, entryId: number, payloadId: string, deadline: number, startedAt: number, settled: boolean, failedConnection: boolean }>} */
	const authRegistry = new Map();
	/** @type {Map<string, { payloadId: string, acquires: number, releases: number, live: boolean }>} */
	const payloadRefs = new Map();
	/** @type {Array<{ connectionId: string, payloadId: string, frameClass: 'application' | 'control', at: number }>} */
	const sent = [];
	/** @type {Array<{ event: string, reason: string, closeCode: number | null, connectionId: string }>} */
	const diagnostics = [];

	const policy = {
		revision: 1,
		mode: 'allow-sync',
		/** @type {string[]} */
		deniedTopics: [],
		/** @type {any} */
		reentrantAction: null
	};

	function makeConn(id) {
		const conn = {
			connectionId: id,
			generation,
			lifecycle: 'open',
			terminalReason: null,
			closeCode: null,
			failed: false,
			transport: { state: 'ready', bufferedBytes: 0 },
			queue: [],
			pendingBytes: 0,
			heldPayloadBytes: 0,
			pendingAuth: null,
			ending: null,
			enqueueOrder: [],
			sentOrder: [],
			forbiddenSendAttempts: 0
		};
		connections.set(id, conn);
		return conn;
	}

	let active = makeConn(config.connectionId ?? 'conn-1');
	/** @type {string | null} */
	let previousConnectionId = null;

	function acquireRef(payloadId) {
		const rec = payloadRefs.get(payloadId);
		if (rec) {
			rec.acquires++;
			rec.live = true;
		} else {
			payloadRefs.set(payloadId, { payloadId, acquires: 1, releases: 0, live: true });
		}
	}

	function releaseRef(payloadId) {
		const rec = payloadRefs.get(payloadId);
		if (!rec) {
			payloadRefs.set(payloadId, { payloadId, acquires: 0, releases: 1, live: false });
			return;
		}
		rec.releases++;
		rec.live = false;
	}

	function releaseAllHeld(conn) {
		for (const entry of conn.queue) releaseRef(entry.payloadId);
		conn.queue.length = 0;
		conn.pendingBytes = 0;
		conn.heldPayloadBytes = 0;
	}

	function emitDiagnostic(conn, reason, closeCode) {
		diagnostics.push({
			event: reason === 'denied' ? 'delivery-authorization.denied' : 'delivery-authorization.failed',
			reason,
			closeCode,
			connectionId: conn.connectionId
		});
	}

	function closeImmediate(conn, terminalReason, closeCode, markFailed = false) {
		if (conn.lifecycle === 'closed') return;
		if (markFailed) conn.failed = true;
		if (conn.pendingAuth !== null) {
			const rec = authRegistry.get(conn.pendingAuth.authId);
			if (rec && markFailed) rec.failedConnection = true;
			conn.pendingAuth = null;
		}
		conn.ending = null;
		releaseAllHeld(conn);
		conn.lifecycle = 'closed';
		conn.transport.state = 'closed';
		conn.terminalReason = terminalReason;
		conn.closeCode = closeCode;
	}

	/** @type {Array<{ connectionId: string, payloadId: string }>} */
	let stepRefusedEntries = [];
	/** @type {Array<{ connectionId: string, payloadId: string }>} */
	let stepEnqueuedEntries = [];

	function recordRefusal(connOrId, payloadId) {
		const connectionId = typeof connOrId === 'string' ? connOrId : connOrId.connectionId;
		if (!stepRefusedEntries.some((r) => r.connectionId === connectionId && r.payloadId === payloadId)) {
			stepRefusedEntries.push({ connectionId, payloadId });
		}
	}

	function recordEnqueue(conn, payloadId) {
		stepEnqueuedEntries.push({ connectionId: conn.connectionId, payloadId });
	}

	function failConnection(conn, reason, deferClose) {
		if (conn.failed) return;
		conn.failed = true;
		const alreadyClosed = conn.lifecycle === 'closed';
		const code = alreadyClosed ? null : (reason === 'denied' ? DELIVERY_REFUSED_CLOSE_CODE : DELIVERY_FAILED_CLOSE_CODE);
		if (conn.pendingAuth !== null) {
			const rec = authRegistry.get(conn.pendingAuth.authId);
			if (rec) rec.failedConnection = true;
			conn.pendingAuth = null;
		}
		conn.ending = null;
		for (const entry of conn.queue) recordRefusal(conn, entry.payloadId);
		releaseAllHeld(conn);
		emitDiagnostic(conn, reason, code);
		if (!alreadyClosed) {
			conn.lifecycle = 'closed';
			conn.transport.state = 'closed';
			conn.terminalReason = reason;
			conn.closeCode = code;
			if (!deferClose) return;
		}
	}

	function evalPolicy(conn, frame, deferred) {
		if (frame.malformed) return { kind: 'refusal', reason: 'unattributed' };
		const reentrant = policy.reentrantAction;
		if (reentrant !== null) {
			// Consume one-shot reentrant hook so recursive sends do not infinite-loop.
			policy.reentrantAction = null;
			if (reentrant.type === 'close' && reentrant.mode === 'direct') {
				closeImmediate(conn, 'peer-close', reentrant.code ?? 4401, false);
			} else if (reentrant.type === 'close') {
				deferred.push({ type: 'close', mode: 'graceful', code: reentrant.code ?? 4001, reason: reentrant.reason ?? 'closing' });
			} else if (reentrant.type === 'enqueue') {
				deferred.push({ ...reentrant });
			}
		}
		if (policy.deniedTopics.includes(frame.topic)) return { kind: 'refusal', reason: 'denied' };
		if (policy.mode === 'allow-sync') return { kind: 'allow' };
		if (policy.mode === 'deny-sync') return { kind: 'refusal', reason: 'denied' };
		if (policy.mode === 'throw-sync') return { kind: 'refusal', reason: 'error' };
		if (policy.mode === 'invalid-sync') return { kind: 'refusal', reason: 'invalid-result' };
		const authId = nextAuthId++;
		return { kind: 'async', authId };
	}

	function transmitFrame(conn, frame, fromQueue) {
		if (conn.lifecycle === 'closed') {
			conn.forbiddenSendAttempts++;
			return;
		}
		if (fromQueue) releaseRef(frame.payloadId);
		sent.push({ connectionId: conn.connectionId, payloadId: frame.payloadId, frameClass: frame.frameClass, at: nowMs });
		conn.sentOrder.push(frame.payloadId);
	}

	function flushDeferred(conn, deferred) {
		while (deferred.length > 0) {
			const job = deferred.shift();
			if (job.type === 'enqueue') {
				if (conn.lifecycle === 'closed') continue;
				enqueueInner(conn, job, deferred);
			} else if (job.type === 'close') {
				if (conn.lifecycle === 'closed') continue;
				applyClose(conn, job);
			}
		}
	}

	function pump(conn, deferred) {
		while (conn.queue.length > 0 && conn.pendingAuth === null && conn.lifecycle !== 'closed') {
			const head = conn.queue[0];
			if (conn.transport.bufferedBytes > 0) {
				// Revocation linearization point: discard any prior approval that met a full buffer.
				head.approved = false;
				return;
			}
			if (head.frameClass === 'application') {
				let verdict;
				if (head.approved) {
					head.approved = false;
					verdict = { kind: 'allow' };
				} else {
					verdict = evalPolicy(conn, head, deferred);
				}
				if (conn.lifecycle === 'closed') {
					if (verdict.kind === 'async') {
						authRegistry.set(verdict.authId, {
							authId: verdict.authId,
							targetConnectionId: conn.connectionId,
							entryId: head.entryId,
							payloadId: head.payloadId,
							startedAt: nowMs,
							deadline: Infinity,
							settled: false,
							failedConnection: conn.failed
						});
					} else if (verdict.kind === 'refusal' && !conn.failed) {
						recordRefusal(conn, head.payloadId);
						conn.failed = true;
						emitDiagnostic(conn, verdict.reason, null);
					}
					return;
				}
				if (verdict.kind === 'async') {
					const rec = {
						authId: verdict.authId,
						targetConnectionId: conn.connectionId,
						entryId: head.entryId,
						payloadId: head.payloadId,
						startedAt: nowMs,
						deadline: nowMs + cfg.timeoutMs,
						settled: false,
						failedConnection: false
					};
					authRegistry.set(verdict.authId, rec);
					conn.pendingAuth = rec;
					return;
				}
				if (verdict.kind === 'refusal') {
					recordRefusal(conn, head.payloadId);
					failConnection(conn, verdict.reason, true);
					return;
				}
			}
			conn.queue.shift();
			conn.pendingBytes -= head.accountedBytes;
			conn.heldPayloadBytes -= head.sizeBytes;
			transmitFrame(conn, head, true);
		}
		if (conn.queue.length === 0 && conn.ending !== null && conn.lifecycle !== 'closed') {
			const endSpec = conn.ending;
			closeImmediate(conn, 'graceful-end', endSpec.code, false);
		}
	}

	function enqueueInner(conn, action, deferred) {
		const frame = materializeDeliveryPayload(action, cfg.maxPendingBytes);
		if (conn.lifecycle === 'closed') {
			return { status: 'closed-error', payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
		}
		if (conn.lifecycle === 'closing') {
			recordRefusal(conn, frame.payloadId);
			return { status: 2, payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
		}
		if (frame.frameClass === 'control' && conn.queue.length === 0) {
			conn.enqueueOrder.push(frame.payloadId);
			recordEnqueue(conn, frame.payloadId);
			transmitFrame(conn, frame, false);
			return { status: 1, payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
		}
		if (frame.frameClass === 'application' && conn.queue.length === 0 && conn.transport.bufferedBytes === 0) {
			const verdict = evalPolicy(conn, frame, deferred);
			if (conn.lifecycle === 'closed') {
				if (verdict.kind === 'async') {
					authRegistry.set(verdict.authId, {
						authId: verdict.authId,
						targetConnectionId: conn.connectionId,
						entryId: 0,
						payloadId: frame.payloadId,
						startedAt: nowMs,
						deadline: Infinity,
						settled: false,
						failedConnection: conn.failed
					});
				} else if (verdict.kind === 'refusal' && !conn.failed) {
					recordRefusal(conn, frame.payloadId);
					conn.failed = true;
					emitDiagnostic(conn, verdict.reason, null);
				}
				return { status: 'closed-error', payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
			}
			if (verdict.kind === 'allow') {
				conn.enqueueOrder.push(frame.payloadId);
				recordEnqueue(conn, frame.payloadId);
				transmitFrame(conn, frame, false);
				return { status: 1, payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
			}
			if (verdict.kind === 'async') {
				const entry = {
					entryId: nextEntryId++,
					...frame,
					enqueuedAt: nowMs,
					enqueuedPolicyRev: policy.revision,
					approved: false
				};
				acquireRef(frame.payloadId);
				conn.enqueueOrder.push(frame.payloadId);
				recordEnqueue(conn, frame.payloadId);
				conn.queue.push(entry);
				conn.pendingBytes += entry.accountedBytes;
				conn.heldPayloadBytes += entry.sizeBytes;
				const rec = {
					authId: verdict.authId,
					targetConnectionId: conn.connectionId,
					entryId: entry.entryId,
					payloadId: frame.payloadId,
					startedAt: nowMs,
					deadline: nowMs + cfg.timeoutMs,
					settled: false,
					failedConnection: false
				};
				authRegistry.set(verdict.authId, rec);
				conn.pendingAuth = rec;
				return { status: 0, authId: verdict.authId, payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
			}
			recordRefusal(conn, frame.payloadId);
			failConnection(conn, verdict.reason, true);
			return { status: 2, payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
		}

		// Bound admission check: buffered + already-held accounted bytes must not exceed maxPendingBytes.
		if (conn.transport.bufferedBytes + conn.pendingBytes > cfg.maxPendingBytes) {
			recordRefusal(conn, frame.payloadId);
			if (cfg.closeOnOverflow) closeImmediate(conn, 'overflow', 1006, false);
			return { status: 2, payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
		}
		const entry = {
			entryId: nextEntryId++,
			...frame,
			enqueuedAt: nowMs,
			enqueuedPolicyRev: policy.revision,
			approved: false
		};
		acquireRef(frame.payloadId);
		conn.enqueueOrder.push(frame.payloadId);
		recordEnqueue(conn, frame.payloadId);
		conn.queue.push(entry);
		conn.pendingBytes += entry.accountedBytes;
		conn.heldPayloadBytes += entry.sizeBytes;
		return { status: 0, payloadId: frame.payloadId, sizeBytes: frame.sizeBytes };
	}

	function applyClose(conn, action) {
		if (conn.lifecycle === 'closed') return { closed: true };
		const mode = action.mode ?? 'peer';
		if (mode === 'graceful' && conn.ending !== null) return { closed: false, closing: true };
		if (mode === 'graceful' && conn.queue.length > 0) {
			conn.lifecycle = 'closing';
			conn.ending = {
				code: action.code ?? 4001,
				reason: action.reason ?? 'closing',
				deadline: nowMs + cfg.timeoutMs,
				nextAuthId
			};
			return { closed: false, closing: true };
		}
		closeImmediate(
			conn,
			mode === 'graceful' ? 'graceful-end' : 'peer-close',
			mode === 'abrupt' ? 1006 : (action.code ?? (mode === 'graceful' ? 4001 : 1000)),
			false
		);
		return { closed: true };
	}

	function step(action) {
		const deferred = [];
		stepRefusedEntries = [];
		stepEnqueuedEntries = [];
		let outcome = {};
		switch (action.type) {
			case 'enqueue': {
				outcome = enqueueInner(active, action, deferred);
				flushDeferred(active, deferred);
				break;
			}
			case 'policyChange': {
				policy.revision++;
				if (action.mode !== undefined) policy.mode = action.mode;
				if (Array.isArray(action.deniedTopics)) policy.deniedTopics = [...action.deniedTopics];
				if (action.reentrantAction !== undefined) policy.reentrantAction = action.reentrantAction;
				outcome = { policyRevision: policy.revision };
				break;
			}
			case 'transport': {
				if (active.lifecycle !== 'closed') {
					if (action.state === 'blocked') {
						active.transport.state = 'blocked';
						active.transport.bufferedBytes = typeof action.bufferedBytes === 'number' && action.bufferedBytes > 0
							? action.bufferedBytes
							: 64;
					} else {
						active.transport.state = 'ready';
						active.transport.bufferedBytes = 0;
						pump(active, deferred);
						flushDeferred(active, deferred);
					}
				}
				outcome = { bufferedBytes: active.transport.bufferedBytes, drained: active.lifecycle !== 'closed' };
				break;
			}
			case 'resolve': {
				const targetAuthId = action.authId ?? active.pendingAuth?.authId ?? null;
				const rec = targetAuthId !== null ? authRegistry.get(targetAuthId) : null;
				if (!rec || rec.settled) {
					outcome = { settled: false, ignored: true };
					break;
				}
				rec.settled = true;
				const conn = connections.get(rec.targetConnectionId);
				const isLive = conn !== undefined && conn.lifecycle !== 'closed' && conn.pendingAuth !== null && conn.pendingAuth.authId === rec.authId;
				if (!isLive) {
					// Late callback on a closed or replaced connection: never revive, never send.
					if (action.outcome !== 'allow') {
						recordRefusal(rec.targetConnectionId, rec.payloadId);
						if (conn !== undefined && !rec.failedConnection && !conn.failed) {
							const reason = action.outcome === 'deny' ? 'denied' : action.outcome === 'reject' ? 'error' : 'invalid-result';
							emitDiagnostic(conn, reason, null);
						}
					}
					outcome = { settled: true, late: true };
					break;
				}
				conn.pendingAuth = null;
				if (action.outcome !== 'allow') {
					const reason = action.outcome === 'deny' ? 'denied' : action.outcome === 'reject' ? 'error' : 'invalid-result';
					recordRefusal(conn, rec.payloadId);
					failConnection(conn, reason, false);
					outcome = { settled: true, refused: reason };
					break;
				}
				if (conn.queue.length > 0) conn.queue[0].approved = true;
				pump(conn, deferred);
				flushDeferred(conn, deferred);
				outcome = { settled: true, allowed: true };
				break;
			}
			case 'advance': {
				let target = nowMs;
				if (action.toDeadline === true) {
					const nextDead = active.pendingAuth?.deadline ?? active.ending?.deadline ?? null;
					target = nextDead !== null && Number.isFinite(nextDead) ? Math.max(nowMs, nextDead) : nowMs + (action.deltaMs ?? 1);
				} else {
					target = nowMs + Math.max(0, Number(action.deltaMs) || 0);
				}
				// Fire timers in exact due order at exact equality `due <= target`.
				for (;;) {
					const authDue = active.pendingAuth !== null ? active.pendingAuth.deadline : Infinity;
					const endDue = active.ending !== null ? active.ending.deadline : Infinity;
					const earliest = Math.min(authDue, endDue);
					if (earliest > target || !Number.isFinite(earliest)) break;
					nowMs = earliest;
					// Equal deadlines fire in the order they were armed.
					const endFirst = authDue === endDue && active.ending.nextAuthId <= active.pendingAuth.authId;
					if (authDue <= endDue && !endFirst) {
						const rec = authRegistry.get(active.pendingAuth.authId);
						if (rec) rec.failedConnection = true;
						recordRefusal(active, active.pendingAuth.payloadId);
						active.pendingAuth = null;
						failConnection(active, 'timeout', false);
					} else {
						const endSpec = active.ending;
						closeImmediate(active, 'graceful-end', endSpec.code, false);
					}
				}
				if (target > nowMs) nowMs = target;
				outcome = { nowMs };
				break;
			}
			case 'close': {
				outcome = applyClose(active, action);
				break;
			}
			case 'replace': {
				if (active.lifecycle !== 'closed') closeImmediate(active, 'peer-close', 1000, false);
				previousConnectionId = active.connectionId;
				generation++;
				active = makeConn(action.connectionId ?? ('conn-' + generation));
				outcome = { connectionId: active.connectionId };
				break;
			}
			case 'lateDrain': {
				const id = action.targetConnectionId ?? previousConnectionId ?? active.connectionId;
				const conn = connections.get(id);
				if (!conn || conn.lifecycle === 'closed') {
					outcome = { drained: false };
				} else {
					pump(conn, deferred);
					flushDeferred(conn, deferred);
					outcome = { drained: conn.lifecycle !== 'closed' };
				}
				break;
			}
			default:
				throw new TypeError('Unknown delivery conformance action: ' + String(action.type));
		}
		outcome.refusedPayloadIds = stepRefusedEntries.map((r) => r.payloadId);
		outcome.refusedEntries = stepRefusedEntries;
		outcome.enqueuedEntries = stepEnqueuedEntries;
		return outcome;
	}

	function stateSnapshot() {
		let holdingCount = 0;
		const closeCodes = {};
		const lifecycles = {};
		for (const [id, c] of connections) {
			if (c.queue.length > 0 && c.lifecycle !== 'closed') holdingCount++;
			closeCodes[id] = c.closeCode;
			lifecycles[id] = c.lifecycle;
		}
		return {
			nowMs,
			activeConnectionId: active.connectionId,
			lifecycle: active.lifecycle,
			terminalReason: active.terminalReason,
			closeCode: active.closeCode,
			closeCodes,
			lifecycles,
			queueLength: active.queue.length,
			pendingAccountedBytes: active.pendingBytes,
			pendingPayloadBytes: active.heldPayloadBytes,
			holdingCount,
			pendingAuth: active.pendingAuth ? {
				authId: active.pendingAuth.authId,
				targetConnectionId: active.pendingAuth.targetConnectionId,
				payloadId: active.pendingAuth.payloadId,
				deadline: active.pendingAuth.deadline
			} : null,
			transport: { ...active.transport },
			policyRevision: policy.revision,
			sent: sent.map((s) => ({ connectionId: s.connectionId, payloadId: s.payloadId, frameClass: s.frameClass })),
			diagnostics: diagnostics.map((d) => ({ event: d.event, reason: d.reason, closeCode: d.closeCode, connectionId: d.connectionId })),
			payloadRefs: [...payloadRefs.values()].map((r) => ({ ...r })),
			forbiddenSendAttempts: [...connections.values()].reduce((n, c) => n + c.forbiddenSendAttempts, 0)
		};
	}

	return {
		step,
		snapshot: stateSnapshot,
		config: { ...cfg }
	};
}

/**
 * Evaluate all 10 recipient delivery-queue invariants after a step on a state
 * snapshot (either the reference model or an instrumented SUT).
 *
 * @param {any} snap
 * @param {any} ctx
 * @returns {Array<{ invariant: string, detail: string }>}
 */
function checkDeliveryInvariants(snap, ctx) {
	const violations = [];
	// 1. No send attempt for a closed recipient.
	if (snap.forbiddenSendAttempts > 0) {
		violations.push({ invariant: 'no-send-closed', detail: `observed ${snap.forbiddenSendAttempts} send attempt(s) on a closed recipient` });
	}
	// 2. Held frames not overtaken contrary to policy (per-connection sent order respects held FIFO).
	for (const [connId, info] of ctx.connections) {
		const order = info.enqueuedFifo;
		const delivered = snap.sent.filter((s) => s.connectionId === connId).map((s) => s.payloadId);
		let prevIdx = -1;
		for (const pid of delivered) {
			const idx = order.indexOf(pid);
			if (idx !== -1) {
				if (idx < prevIdx) {
					violations.push({ invariant: 'no-overtake', detail: `${connId}: payload ${pid} overtook earlier held frame` });
					break;
				}
				prevIdx = idx;
			}
		}
	}
	// 3. Denial or failure never becomes an implicit allow.
	for (const key of ctx.refusedEntries) {
		const sep = key.indexOf('\0');
		const connId = key.slice(0, sep);
		const refusedId = key.slice(sep + 1);
		if (snap.sent.some((s) => s.connectionId === connId && s.payloadId === refusedId)) {
			violations.push({ invariant: 'fail-closed', detail: `${connId}: refused/failed payload ${refusedId} was transmitted` });
		}
	}
	// 4. Pending entries and bytes follow admission and cleanup rules.
	if (snap.pendingPayloadBytes < 0) {
		violations.push({ invariant: 'admission-and-cleanup', detail: `negative pendingPayloadBytes (${snap.pendingPayloadBytes})` });
	}
	if (snap.lifecycle === 'closed' && (snap.pendingPayloadBytes !== 0 || snap.holdingCount !== 0)) {
		violations.push({
			invariant: 'admission-and-cleanup',
			detail: `closed connection retained pendingPayloadBytes=${snap.pendingPayloadBytes}, holdingCount=${snap.holdingCount}`
		});
	}
	// 5. Late callback never revives a closed queue or touches a replacement connection.
	for (const [connId, closedSnap] of ctx.closedSentCounts) {
		const nowSent = snap.sent.filter((s) => s.connectionId === connId).length;
		if (nowSent > closedSnap) {
			violations.push({ invariant: 'no-late-revival-or-cross-talk', detail: `closed connection ${connId} sent after close (${closedSnap} -> ${nowSent})` });
		}
		if (snap.lifecycles[connId] !== 'closed') {
			violations.push({ invariant: 'no-late-revival-or-cross-talk', detail: `closed connection ${connId} revived to ${snap.lifecycles[connId]}` });
		}
	}
	// 6. Every acquired payload reference released exactly once (never >1, and 0 live when closed/idle).
	for (const ref of snap.payloadRefs) {
		if (ref.releases > ref.acquires) {
			violations.push({ invariant: 'payload-ref-once', detail: `payload ${ref.payloadId} double-released (${ref.releases} > ${ref.acquires})` });
		}
		if (snap.lifecycle === 'closed' && snap.holdingCount === 0 && ref.live) {
			violations.push({ invariant: 'payload-ref-once', detail: `payload ${ref.payloadId} leaked after queue close` });
		}
	}
	// 7. Deadlines have a defined boundary result at equality (`now === deadline`).
	if (ctx.deadlineCheck !== null) {
		if (ctx.deadlineCheck.kind === 'before' && snap.closeCode === DELIVERY_FAILED_CLOSE_CODE && snap.diagnostics.some((d) => d.reason === 'timeout' && d.connectionId === ctx.deadlineCheck.connectionId)) {
			violations.push({ invariant: 'deadline-equality', detail: `timeout fired strictly before deadline (${ctx.deadlineCheck.nowMs} < ${ctx.deadlineCheck.deadline})` });
		}
		if (ctx.deadlineCheck.kind === 'at' && snap.lifecycles[ctx.deadlineCheck.connectionId] !== 'closed') {
			violations.push({ invariant: 'deadline-equality', detail: `timeout failed to close at exact equality now === deadline (${ctx.deadlineCheck.deadline})` });
		}
	}
	// 8. Control frames keep the current FIFO contract (never asked policy, never overtake held app frame).
	if (ctx.controlPolicyCalls > 0) {
		violations.push({ invariant: 'control-fifo', detail: `control frame invoked authorization policy ${ctx.controlPolicyCalls} time(s)` });
	}
	// 9. No double settlement (at most one refusal close / failure diagnostic per connection decision).
	if (ctx.doubleSettlements > 0) {
		violations.push({ invariant: 'no-double-settlement', detail: `observed ${ctx.doubleSettlements} duplicate settlement(s)` });
	}
	// 10. Diagnostics explain transitions without payloads or credentials.
	for (const rawDiag of ctx.rawDiagnostics) {
		const serialized = JSON.stringify(rawDiag);
		if (serialized.includes(DELIVERY_SECRET_SENTINEL)) {
			violations.push({ invariant: 'safe-diagnostics', detail: 'diagnostic leaked synthetic credential/payload sentinel' });
		}
		if (typeof rawDiag?.attributes?.reason !== 'string') {
			violations.push({ invariant: 'safe-diagnostics', detail: 'diagnostic missing transition reason' });
		}
	}
	return violations;
}

/**
 * Default SUT driver that executes a portable trace action-by-action against
 * the real `createDeliveryAuthorization` implementation under `createScheduler`
 * and `setRuntimeEnv`.
 *
 * @param {{ maxPendingBytes: number, timeoutMs: number, closeOnOverflow: boolean, startEpoch: number }} cfg
 * @param {ReturnType<typeof createScheduler>} scheduler
 */
function createRealDeliverySut(cfg, scheduler) {
	const gate = createDeliveryAuthorization({
		maxPendingBytes: cfg.maxPendingBytes,
		closeOnOverflow: cfg.closeOnOverflow
	});

	/** @type {Map<string, any>} */
	const sockets = new Map();
	/** @type {Map<object, string>} */
	const socketIds = new Map();
	/** @type {Map<number, { resolve: (v: any) => void, reject: (e: any) => void, settled: boolean, connectionId: string, payloadId: string }>} */
	const pendingResolvers = new Map();
	/** @type {Map<string, { payloadId: string, acquires: number, releases: number, live: boolean }>} */
	const payloadRefs = new Map();
	/** @type {Array<{ connectionId: string, payloadId: string, frameClass: 'application' | 'control', at: number }>} */
	const sent = [];
	/** @type {Array<{ event: string, reason: string, closeCode: number | null, connectionId: string }>} */
	const diagnostics = [];
	/** @type {any[]} */
	const rawDiagnostics = [];

	const policy = {
		revision: 1,
		mode: 'allow-sync',
		/** @type {string[]} */
		deniedTopics: [],
		/** @type {any} */
		reentrantAction: null
	};

	let nextAuthId = 1;
	let generation = 1;
	let activeId = 'conn-1';
	/** @type {string | null} */
	let previousId = null;
	let controlPolicyCalls = 0;
	let doubleSettlements = 0;
	let forbiddenSendAttempts = 0;

	/** @type {WeakMap<object, { payloadId: string, frameClass: 'application' | 'control' }>} */
	const binaryPayloadMeta = new WeakMap();

	function registerPayloadMeta(conn, payload, meta) {
		if (typeof payload === 'string') {
			let list = conn.textPayloadMeta.get(payload);
			if (!list) conn.textPayloadMeta.set(payload, list = []);
			list.push(meta);
		} else {
			binaryPayloadMeta.set(payload, meta);
		}
	}

	function consumePayloadMeta(conn, payload) {
		if (typeof payload === 'string') {
			const list = conn.textPayloadMeta.get(payload);
			if (list && list.length > 0) return list.shift();
			return { payloadId: 'unknown', frameClass: 'application' };
		}
		return binaryPayloadMeta.get(payload) ?? { payloadId: 'unknown', frameClass: 'application' };
	}

	function acquireRef(payloadId) {
		const rec = payloadRefs.get(payloadId);
		if (rec) { rec.acquires++; rec.live = true; }
		else payloadRefs.set(payloadId, { payloadId, acquires: 1, releases: 0, live: true });
	}

	function releaseRef(payloadId) {
		const rec = payloadRefs.get(payloadId);
		if (!rec) { payloadRefs.set(payloadId, { payloadId, acquires: 0, releases: 1, live: false }); return; }
		rec.releases++;
		rec.live = false;
	}

	function releaseRemainingHeldFor(conn) {
		for (const pid of conn.heldIds) releaseRef(pid);
		conn.heldIds.length = 0;
		conn.textPayloadMeta.clear();
	}

	function makeSocket(id) {
		const conn = {
			id,
			closed: false,
			closing: false,
			closeCode: null,
			endCalls: 0,
			buffered: 0,
			heldIds: [],
			textPayloadMeta: new Map(),
			ws: null
		};
		const ws = {
			id,
			send(payload) {
				if (conn.closed) {
					forbiddenSendAttempts++;
					throw new Error('Invalid access of closed uWS.WebSocket');
				}
				const meta = consumePayloadMeta(conn, payload);
				const heldIdx = conn.heldIds.indexOf(meta.payloadId);
				if (heldIdx !== -1) {
					conn.heldIds.splice(heldIdx, 1);
					releaseRef(meta.payloadId);
				}
				sent.push({ connectionId: id, payloadId: meta.payloadId, frameClass: meta.frameClass, at: scheduler.now() });
				return 1;
			},
			getBufferedAmount() {
				if (conn.closed) throw new Error('Invalid access of closed uWS.WebSocket');
				return conn.buffered;
			},
			getUserData() {
				return { id, [WS_PLATFORM]: { requestId: id } };
			},
			end(code) {
				conn.endCalls++;
				if (conn.endCalls > 1) doubleSettlements++;
				if (!conn.closed) {
					conn.closed = true;
					conn.closing = false;
					conn.closeCode = code ?? 1000;
					gate.closed(ws);
					releaseRemainingHeldFor(conn);
				}
			},
			close() {
				if (!conn.closed) {
					conn.closed = true;
					conn.closing = false;
					conn.closeCode = 1006;
					gate.closed(ws);
					releaseRemainingHeldFor(conn);
				}
			},
			isSubscribed() { return true; }
		};
		conn.ws = ws;
		sockets.set(id, conn);
		socketIds.set(ws, id);
		return conn;
	}

	let active = makeSocket(activeId);

	const disposeSink = setOperationalEventSink((record) => {
		rawDiagnostics.push(record);
		if (record?.component !== 'runtime.delivery-authorization') return;
		diagnostics.push({
			event: record.event,
			reason: record.attributes?.reason ?? 'unknown',
			closeCode: record.attributes?.closeCode ?? null,
			connectionId: record.attributes?.requestId ?? activeId
		});
	});

	gate.configure((ws, delivery) => {
		if (delivery && delivery.kind === undefined) controlPolicyCalls++;
		const connId = socketIds.get(ws) ?? activeId;
		const conn = sockets.get(connId);
		const reentrant = policy.reentrantAction;
		if (reentrant !== null) {
			policy.reentrantAction = null;
			if (reentrant.type === 'close' && reentrant.mode === 'direct') {
				ws.end(reentrant.code ?? 4401, 'policy-close');
			} else if (reentrant.type === 'close') {
				gate.end(ws, reentrant.code ?? 4001, reentrant.reason ?? 'closing');
				if (conn && !conn.closed) conn.closing = true;
			} else if (reentrant.type === 'enqueue') {
				const nestedFrame = materializeDeliveryPayload(reentrant, cfg.maxPendingBytes);
				if (conn && !conn.closed) {
					registerPayloadMeta(conn, nestedFrame.payload, { payloadId: nestedFrame.payloadId, frameClass: nestedFrame.frameClass });
					const neededHeldWrites = 2;
					let heldWrites = 0;
					let isHeld = false;
					const nestedReceipt = {
						status: 2,
						get held() { return isHeld; },
						set held(v) {
							isHeld = Boolean(v);
							if (v === true) {
								heldWrites++;
								if (heldWrites === neededHeldWrites) {
									acquireRef(nestedFrame.payloadId);
									conn.heldIds.push(nestedFrame.payloadId);
								}
							}
						},
						onDrop() {}
					};
					if (nestedFrame.frameClass === 'control') {
						gate.control(ws, nestedFrame.payload, false, nestedReceipt);
					} else {
						gate.send(ws, nestedFrame.payload, nestedFrame.binary, false, nestedFrame.topic, null, nestedReceipt);
					}
					gate.deferOperation(() => {
						if (heldWrites < neededHeldWrites && !conn.closed && typeof nestedFrame.payload === 'string') {
							const list = conn.textPayloadMeta.get(nestedFrame.payload);
							if (list) {
								const idx = list.findIndex((m) => m.payloadId === nestedFrame.payloadId);
								if (idx !== -1) list.splice(idx, 1);
							}
						}
					});
				}
			}
		}
		if (policy.deniedTopics.includes(delivery.topic)) return false;
		if (policy.mode === 'allow-sync') return true;
		if (policy.mode === 'deny-sync') return false;
		if (policy.mode === 'throw-sync') throw new Error('policy-error');
		if (policy.mode === 'invalid-sync') return /** @type {any} */ ('not-a-boolean');
		const authId = nextAuthId++;
		return new Promise((resolve, reject) => {
			pendingResolvers.set(authId, {
				resolve,
				reject,
				settled: false,
				connectionId: connId,
				payloadId: typeof delivery.data === 'string' ? delivery.data.split(':', 1)[0] : 'bin'
			});
		});
	}, { maxPendingBytes: cfg.maxPendingBytes, timeoutMs: cfg.timeoutMs });

	async function step(action) {
		let outcome = {};
		switch (action.type) {
			case 'enqueue': {
				const frame = materializeDeliveryPayload(action, cfg.maxPendingBytes);
				const receipt = { held: false, status: 2 };
				const wasClosed = active.closed;
				if (!wasClosed) {
					registerPayloadMeta(active, frame.payload, { payloadId: frame.payloadId, frameClass: frame.frameClass });
				}
				try {
					let status;
					if (frame.frameClass === 'control') {
						status = gate.control(active.ws, frame.payload, false, receipt);
						if (status === 0 && !active.closed) {
							acquireRef(frame.payloadId);
							active.heldIds.push(frame.payloadId);
						} else if (status === 2 && typeof frame.payload === 'string') {
							const list = active.textPayloadMeta.get(frame.payload);
							if (list) list.pop();
						}
					} else {
						const beforeAuth = nextAuthId;
						status = gate.send(active.ws, frame.payload, frame.binary, false, frame.topic, null, receipt);
						if (status === 0 && !active.closed && receipt.held) {
							acquireRef(frame.payloadId);
							active.heldIds.push(frame.payloadId);
						} else if (status === 2 && typeof frame.payload === 'string') {
							const list = active.textPayloadMeta.get(frame.payload);
							if (list) list.pop();
						}
						if (nextAuthId > beforeAuth) outcome.authId = nextAuthId - 1;
					}
					outcome.status = status;
				} catch {
					outcome.status = 'closed-error';
				}
				await scheduler.drainMicrotasks();
				break;
			}
			case 'policyChange': {
				policy.revision++;
				if (action.mode !== undefined) policy.mode = action.mode;
				if (Array.isArray(action.deniedTopics)) policy.deniedTopics = [...action.deniedTopics];
				if (action.reentrantAction !== undefined) policy.reentrantAction = action.reentrantAction;
				outcome = { policyRevision: policy.revision };
				break;
			}
			case 'transport': {
				if (!active.closed) {
					if (action.state === 'blocked') {
						active.buffered = typeof action.bufferedBytes === 'number' && action.bufferedBytes > 0 ? action.bufferedBytes : 64;
						outcome = { bufferedBytes: active.buffered, drained: true };
					} else {
						active.buffered = 0;
						const drained = gate.drain(active.ws);
						await scheduler.drainMicrotasks();
						outcome = { bufferedBytes: 0, drained };
					}
				} else {
					outcome = { bufferedBytes: 0, drained: false };
				}
				break;
			}
			case 'resolve': {
				const targetAuthId = action.authId ?? [...pendingResolvers.entries()].find(([, v]) => v.connectionId === activeId && !v.settled)?.[0] ?? null;
				const rec = targetAuthId !== null ? pendingResolvers.get(targetAuthId) : null;
				if (!rec || rec.settled) {
					outcome = { settled: false, ignored: true };
					break;
				}
				rec.settled = true;
				if (action.outcome === 'allow') rec.resolve(true);
				else if (action.outcome === 'deny') rec.resolve(false);
				else if (action.outcome === 'reject') rec.reject(new Error('async-policy-rejection'));
				else rec.resolve('invalid-non-boolean');
				await scheduler.drainMicrotasks();
				outcome = { settled: true };
				break;
			}
			case 'advance': {
				const target = action.toDeadline === true
					? (action._modelTargetNow ?? (scheduler.now() + (action.deltaMs ?? 1)))
					: scheduler.now() + Math.max(0, Number(action.deltaMs) || 0);
				await scheduler.advanceTo(target);
				outcome = { nowMs: scheduler.now() };
				break;
			}
			case 'close': {
				const mode = action.mode ?? 'peer';
				if (!active.closed) {
					if (mode === 'graceful') {
						if (gate.pendingBytes(active.ws) > 0 || gate.holding > 0) active.closing = true;
						gate.end(active.ws, action.code ?? 4001, action.reason ?? 'closing');
					} else if (mode === 'abrupt') {
						active.ws.close();
					} else {
						active.ws.end(action.code ?? 1000, action.reason ?? 'peer-close');
					}
				}
				await scheduler.drainMicrotasks();
				outcome = { closed: active.closed };
				break;
			}
			case 'replace': {
				if (!active.closed) active.ws.end(1000, 'replaced');
				previousId = activeId;
				generation++;
				activeId = action.connectionId ?? ('conn-' + generation);
				active = makeSocket(activeId);
				await scheduler.drainMicrotasks();
				outcome = { connectionId: activeId };
				break;
			}
			case 'lateDrain': {
				const id = action.targetConnectionId ?? previousId ?? activeId;
				const conn = sockets.get(id);
				const drained = conn ? gate.drain(conn.ws) : false;
				await scheduler.drainMicrotasks();
				outcome = { drained };
				break;
			}
			default:
				throw new TypeError('Unknown delivery conformance action: ' + String(action.type));
		}
		return outcome;
	}

	function snapshot() {
		const closeCodes = {};
		const lifecycles = {};
		for (const [id, c] of sockets) {
			closeCodes[id] = c.closeCode;
			lifecycles[id] = c.closed ? 'closed' : (c.closing ? 'closing' : 'open');
		}
		return {
			nowMs: scheduler.now(),
			activeConnectionId: activeId,
			lifecycle: active.closed ? 'closed' : (active.closing ? 'closing' : 'open'),
			closeCode: active.closeCode,
			closeCodes,
			lifecycles,
			pendingPayloadBytes: gate.pendingBytes(active.ws),
			holdingCount: gate.holding,
			sent: sent.map((s) => ({ connectionId: s.connectionId, payloadId: s.payloadId, frameClass: s.frameClass })),
			diagnostics: diagnostics.map((d) => ({ event: d.event, reason: d.reason, closeCode: d.closeCode, connectionId: d.connectionId })),
			payloadRefs: [...payloadRefs.values()].map((r) => ({ ...r })),
			forbiddenSendAttempts,
			controlPolicyCalls,
			doubleSettlements,
			rawDiagnostics
		};
	}

	function cleanup() {
		gate.reset();
		disposeSink();
	}

	return { step, snapshot, cleanup };
}

/**
 * Execute one versioned delivery-authorization trace artifact against BOTH the
 * independent bounded reference model and the real `createDeliveryAuthorization`
 * implementation (or a custom follower `sutFactory`), verifying all 10
 * invariants and model-vs-SUT equivalence at every step.
 *
 * @param {{
 *   schemaVersion?: number,
 *   id?: string,
 *   seed?: string,
 *   implementationRevision?: string,
 *   config?: { maxPendingBytes?: number, timeoutMs?: number, closeOnOverflow?: boolean, startEpoch?: number },
 *   actions: Array<Record<string, any>>,
 *   expected?: { deliveredPayloadIds?: string[], lifecycle?: string, closeCode?: number | null, diagnosticReasons?: string[] }
 * }} trace
 * @param {{ sutFactory?: (cfg: any, scheduler: any) => any }} [opts]
 */
export async function runDeliveryConformanceTrace(trace, opts = {}) {
	const cfg = {
		maxPendingBytes: trace?.config?.maxPendingBytes ?? 512,
		timeoutMs: trace?.config?.timeoutMs ?? 50,
		closeOnOverflow: trace?.config?.closeOnOverflow === true,
		startEpoch: trace?.config?.startEpoch ?? FIXED_EPOCH
	};
	const seed = trace?.seed ?? DEFAULT_SEED;
	const rng = createSeededRng(seed);
	const scheduler = createScheduler({ startEpoch: cfg.startEpoch });

	setRuntimeEnv(scheduler.buildEnv(rng), { force: true });
	const model = createDeliveryQueueModel(cfg);
	const sut = typeof opts.sutFactory === 'function'
		? opts.sutFactory(cfg, scheduler)
		: createRealDeliverySut(cfg, scheduler);

	const tracker = {
		connections: new Map([['conn-1', { enqueuedFifo: [] }]]),
		refusedEntries: new Set(),
		closedSentCounts: new Map(),
		deadlineCheck: null,
		controlPolicyCalls: 0,
		doubleSettlements: 0,
		rawDiagnostics: []
	};

	/** @type {any} */
	let firstMismatch = null;
	let stepsExecuted = 0;

	try {
		const actions = Array.isArray(trace?.actions) ? trace.actions : [];
		for (let i = 0; i < actions.length; i++) {
			const rawAction = actions[i];
			const beforeModel = model.snapshot();

			// Record pre-step deadline boundary expectation when advancing time.
			tracker.deadlineCheck = null;
			if (rawAction.type === 'advance' && beforeModel.pendingAuth !== null) {
				const deadline = beforeModel.pendingAuth.deadline;
				const targetNow = rawAction.toDeadline === true
					? Math.max(beforeModel.nowMs, deadline)
					: beforeModel.nowMs + Math.max(0, Number(rawAction.deltaMs) || 0);
				if (targetNow < deadline) {
					tracker.deadlineCheck = { kind: 'before', nowMs: targetNow, deadline, connectionId: beforeModel.pendingAuth.targetConnectionId };
				} else if (targetNow === deadline) {
					tracker.deadlineCheck = { kind: 'at', nowMs: targetNow, deadline, connectionId: beforeModel.pendingAuth.targetConnectionId };
				}
			}

			const mOut = model.step(rawAction);
			const afterModel = model.snapshot();
			const sutAction = rawAction.type === 'advance' && rawAction.toDeadline === true
				? { ...rawAction, _modelTargetNow: afterModel.nowMs }
				: rawAction;
			const sOut = await sut.step(sutAction);
			const afterSut = sut.snapshot();
			stepsExecuted++;

			// Track FIFO enqueue order (including reentrant enqueues), exact refused payloads, and closed sent counts for invariant checks.
			if (!tracker.connections.has(afterModel.activeConnectionId)) {
				tracker.connections.set(afterModel.activeConnectionId, { enqueuedFifo: [] });
			}
			for (const enq of mOut.enqueuedEntries ?? []) {
				let connTrack = tracker.connections.get(enq.connectionId);
				if (!connTrack) {
					connTrack = { enqueuedFifo: [] };
					tracker.connections.set(enq.connectionId, connTrack);
				}
				if (!connTrack.enqueuedFifo.includes(enq.payloadId)) {
					connTrack.enqueuedFifo.push(enq.payloadId);
				}
			}
			for (const refused of mOut.refusedEntries ?? []) {
				tracker.refusedEntries.add(`${refused.connectionId}\0${refused.payloadId}`);
			}

			tracker.controlPolicyCalls = afterSut.controlPolicyCalls ?? 0;
			tracker.doubleSettlements = afterSut.doubleSettlements ?? 0;
			tracker.rawDiagnostics = afterSut.rawDiagnostics ?? [];

			const modelViolations = checkDeliveryInvariants(afterModel, {
				...tracker,
				controlPolicyCalls: 0,
				doubleSettlements: 0,
				rawDiagnostics: []
			});
			const sutViolations = checkDeliveryInvariants(afterSut, tracker);

			// Update closed sent counts AFTER checking the step so subsequent steps catch post-close sends.
			for (const [cid, lc] of Object.entries(afterModel.lifecycles)) {
				if (lc === 'closed' && !tracker.closedSentCounts.has(cid)) {
					tracker.closedSentCounts.set(cid, afterModel.sent.filter((s) => s.connectionId === cid).length);
				}
			}

			if (modelViolations.length > 0 && firstMismatch === null) {
				firstMismatch = {
					stepIndex: i,
					action: rawAction,
					kind: 'model-invariant',
					invariant: modelViolations[0].invariant,
					detail: modelViolations[0].detail,
					modelState: afterModel,
					sutState: afterSut
				};
				break;
			}
			if (sutViolations.length > 0 && firstMismatch === null) {
				firstMismatch = {
					stepIndex: i,
					action: rawAction,
					kind: 'sut-invariant',
					invariant: sutViolations[0].invariant,
					detail: sutViolations[0].detail,
					modelState: afterModel,
					sutState: afterSut
				};
				break;
			}

			// Differential model vs SUT state equivalence check.
			const diffFields = [
				['activeConnectionId', afterModel.activeConnectionId, afterSut.activeConnectionId],
				['lifecycle', afterModel.lifecycle, afterSut.lifecycle],
				['closeCodes', afterModel.closeCodes, afterSut.closeCodes],
				['pendingPayloadBytes', afterModel.pendingPayloadBytes, afterSut.pendingPayloadBytes],
				['holdingCount', afterModel.holdingCount, afterSut.holdingCount],
				['sent', afterModel.sent, afterSut.sent],
				['diagnostics', afterModel.diagnostics, afterSut.diagnostics]
			];
			if (rawAction.type === 'enqueue') {
				diffFields.push(['enqueueStatus', mOut.status, sOut.status]);
			}
			if (rawAction.type === 'lateDrain') {
				diffFields.push(['lateDrainResult', mOut.drained, sOut.drained]);
			}
			for (const [field, mVal, sVal] of diffFields) {
				if (JSON.stringify(mVal) !== JSON.stringify(sVal)) {
					firstMismatch = {
						stepIndex: i,
						action: rawAction,
						kind: 'state-divergence',
						field,
						detail: `${field} diverged: model=${JSON.stringify(mVal)} sut=${JSON.stringify(sVal)}`,
						modelValue: mVal,
						sutValue: sVal
					};
					break;
				}
			}
			if (firstMismatch !== null) break;
		}

		const finalModel = model.snapshot();
		const finalSut = sut.snapshot();

		// Optional expected-constraint check declared in the trace artifact.
		if (firstMismatch === null && trace?.expected) {
			const exp = trace.expected;
			const deliveredIds = finalSut.sent.map((s) => s.payloadId);
			if (Array.isArray(exp.deliveredPayloadIds) && JSON.stringify(deliveredIds) !== JSON.stringify(exp.deliveredPayloadIds)) {
				firstMismatch = {
					stepIndex: stepsExecuted,
					action: null,
					kind: 'expected-constraint',
					field: 'deliveredPayloadIds',
					detail: `expected deliveredPayloadIds=${JSON.stringify(exp.deliveredPayloadIds)}, got ${JSON.stringify(deliveredIds)}`
				};
			} else if (exp.lifecycle !== undefined && finalSut.lifecycle !== exp.lifecycle) {
				firstMismatch = {
					stepIndex: stepsExecuted,
					action: null,
					kind: 'expected-constraint',
					field: 'lifecycle',
					detail: `expected lifecycle=${exp.lifecycle}, got ${finalSut.lifecycle}`
				};
			} else if (exp.closeCode !== undefined && finalSut.closeCode !== exp.closeCode) {
				firstMismatch = {
					stepIndex: stepsExecuted,
					action: null,
					kind: 'expected-constraint',
					field: 'closeCode',
					detail: `expected closeCode=${exp.closeCode}, got ${finalSut.closeCode}`
				};
			} else if (Array.isArray(exp.diagnosticReasons)) {
				const actualReasons = finalSut.diagnostics.map((d) => d.reason);
				if (JSON.stringify(actualReasons) !== JSON.stringify(exp.diagnosticReasons)) {
					firstMismatch = {
						stepIndex: stepsExecuted,
						action: null,
						kind: 'expected-constraint',
						field: 'diagnosticReasons',
						detail: `expected diagnosticReasons=${JSON.stringify(exp.diagnosticReasons)}, got ${JSON.stringify(actualReasons)}`
					};
				}
			}
		}

		return {
			schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
			id: trace?.id ?? seed,
			seed,
			implementationRevision: trace?.implementationRevision ?? DELIVERY_DEFAULT_REVISION,
			ok: firstMismatch === null,
			stepsExecuted,
			firstMismatch,
			finalModel,
			finalSut
		};
	} finally {
		sut.cleanup();
		resetRuntimeEnv();
	}
}

/**
 * Generate one bounded deterministic action history for the recipient delivery
 * queue conformance explorer using `createSeededRng`.
 *
 * @param {string} seed
 * @param {{ maxSteps?: number, maxPendingBytesChoices?: number[], timeoutMsChoices?: number[], implementationRevision?: string }} [bounds]
 */
function generateDeliveryHistory(seed, bounds = {}) {
	const rng = createSeededRng(seed);
	const maxSteps = bounds.maxSteps ?? 18;
	const byteChoices = bounds.maxPendingBytesChoices ?? [224, 384, 512];
	const timeoutChoices = bounds.timeoutMsChoices ?? [10, 25, 50];
	const maxPendingBytes = byteChoices[rng.int(byteChoices.length)];
	const timeoutMs = timeoutChoices[rng.int(timeoutChoices.length)];
	const closeOnOverflow = rng.float() < 0.25;
	const steps = 6 + rng.int(Math.max(1, maxSteps - 5));

	const actions = [];
	const policyModes = ['allow-sync', 'async', 'deny-sync', 'throw-sync', 'invalid-sync'];
	const sizeClasses = ['zero', 'normal', 'limit-adjacent'];
	const resolveOutcomes = ['allow', 'allow', 'deny', 'reject', 'invalid'];

	// Start with a valid initial policy mode (mostly async or allow-sync to build rich queues).
	actions.push({ type: 'policyChange', mode: rng.float() < 0.7 ? 'async' : 'allow-sync', deniedTopics: [] });

	let seq = 1;
	let knownAuthIds = [];
	let connGen = 1;

	// Track lightweight generation hints so we exercise deadlines, late callbacks, and replacement.
	const probe = createDeliveryQueueModel({ maxPendingBytes, timeoutMs, closeOnOverflow });
	probe.step(actions[0]);

	for (let i = 1; i < steps; i++) {
		const snap = probe.snapshot();
		const r = rng.float();
		let action;

		if (snap.lifecycle === 'closed') {
			if (r < 0.35 && knownAuthIds.length > 0) {
				action = {
					type: 'resolve',
					authId: knownAuthIds[rng.int(knownAuthIds.length)],
					outcome: resolveOutcomes[rng.int(resolveOutcomes.length)]
				};
			} else if (r < 0.55) {
				action = { type: 'lateDrain' };
			} else if (r < 0.85) {
				connGen++;
				action = { type: 'replace', connectionId: 'conn-' + connGen };
			} else {
				action = { type: 'enqueue', frameClass: 'application', payloadId: 'p-' + (seq++), sizeClass: 'normal', topic: 'room' };
			}
		} else if (snap.pendingAuth !== null && r < 0.35) {
			if (rng.float() < 0.45) {
				// Half the time advance to exact deadline equality (`now === deadline`), else deadline - 1.
				if (rng.float() < 0.6) {
					action = { type: 'advance', toDeadline: true };
				} else {
					const rem = Math.max(0, snap.pendingAuth.deadline - snap.nowMs - 1);
					action = { type: 'advance', deltaMs: rem };
				}
			} else {
				action = {
					type: 'resolve',
					authId: snap.pendingAuth.authId,
					outcome: resolveOutcomes[rng.int(resolveOutcomes.length)]
				};
			}
		} else if (r < 0.58) {
			const isControl = rng.float() < 0.25;
			const binary = !isControl && rng.float() < 0.25;
			const malformed = !isControl && !binary && rng.float() < 0.08;
			const sizeClass = sizeClasses[rng.int(sizeClasses.length)];
			action = {
				type: 'enqueue',
				frameClass: isControl ? 'control' : 'application',
				payloadId: (isControl ? 'ctrl-' : 'p-') + (seq++),
				binary,
				sizeClass,
				topic: rng.float() < 0.8 ? 'room' : 'restricted',
				malformed
			};
		} else if (r < 0.72) {
			if (snap.transport.state === 'ready') {
				action = { type: 'transport', state: 'blocked', bufferedBytes: 1 + rng.int(maxPendingBytes) };
			} else {
				action = { type: 'transport', state: 'ready' };
			}
		} else if (r < 0.84) {
			const mode = policyModes[rng.int(policyModes.length)];
			let reentrantAction = null;
			if (rng.float() < 0.2) {
				const reKind = rng.float();
				if (reKind < 0.5) {
					reentrantAction = { type: 'enqueue', frameClass: rng.float() < 0.5 ? 'application' : 'control', payloadId: 're-' + (seq++) };
				} else {
					reentrantAction = { type: 'close', mode: rng.float() < 0.5 ? 'direct' : 'graceful' };
				}
			}
			action = {
				type: 'policyChange',
				mode,
				deniedTopics: rng.float() < 0.25 ? ['restricted'] : [],
				reentrantAction
			};
		} else if (r < 0.92) {
			const closeModes = ['peer', 'graceful', 'abrupt'];
			action = { type: 'close', mode: closeModes[rng.int(closeModes.length)] };
		} else if (r < 0.96) {
			action = { type: 'advance', deltaMs: 1 + rng.int(timeoutMs) };
		} else {
			action = { type: 'lateDrain' };
		}

		actions.push(action);
		const out = probe.step(action);
		if (typeof out.authId === 'number') knownAuthIds.push(out.authId);
	}

	return {
		schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
		id: 'generated-' + seed,
		seed,
		implementationRevision: bounds.implementationRevision ?? DELIVERY_DEFAULT_REVISION,
		config: { maxPendingBytes, timeoutMs, closeOnOverflow, startEpoch: FIXED_EPOCH },
		actions
	};
}

/**
 * Delta-minimize a failing delivery conformance trace using deterministic
 * chunk removal followed by 1-minimal single-action pruning, while keeping the
 * original failing history intact alongside the minimized reproducer.
 *
 * @param {any} originalTrace
 * @param {{ sutFactory?: (cfg: any, scheduler: any) => any }} [opts]
 */
async function minimizeDeliveryTrace(originalTrace, opts) {
	let best = { ...originalTrace, actions: [...originalTrace.actions] };
	const fails = async (candidateActions) => {
		if (candidateActions.length === 0) return false;
		const res = await runDeliveryConformanceTrace({ ...originalTrace, actions: candidateActions }, opts);
		return !res.ok;
	};

	// First, ddmin chunk removal.
	let n = 2;
	while (best.actions.length >= 2 && n <= best.actions.length) {
		const chunkSize = Math.ceil(best.actions.length / n);
		let reduced = false;
		for (let i = 0; i < best.actions.length; i += chunkSize) {
			const candidate = best.actions.slice(0, i).concat(best.actions.slice(i + chunkSize));
			if (await fails(candidate)) {
				best = { ...best, actions: candidate };
				n = Math.max(2, n - 1);
				reduced = true;
				break;
			}
		}
		if (!reduced) {
			if (n >= best.actions.length) break;
			n = Math.min(best.actions.length, n * 2);
		}
	}

	// Then a 1-minimal backward single-action pass.
	let changed = true;
	while (changed && best.actions.length > 1) {
		changed = false;
		for (let i = best.actions.length - 1; i >= 0; i--) {
			const candidate = best.actions.slice(0, i).concat(best.actions.slice(i + 1));
			if (await fails(candidate)) {
				best = { ...best, actions: candidate };
				changed = true;
			}
		}
	}

	const finalRun = await runDeliveryConformanceTrace(best, opts);
	return { minimized: best, result: finalRun };
}

/**
 * Explore bounded deterministic seeded histories for one recipient delivery
 * queue against the independent reference model and the real (or custom) SUT.
 * Stops at the first discrepancy, runs delta-minimization while retaining the
 * original failing history alongside the minimized one, or reports
 * `'no discrepancy within the declared scope'`.
 *
 * @param {{
 *   seeds?: string[],
 *   count?: number,
 *   startSeed?: number,
 *   maxSteps?: number,
 *   implementationRevision?: string,
 *   sutFactory?: (cfg: any, scheduler: any) => any
 * }} [opts]
 */
export async function exploreDeliveryConformance(opts = {}) {
	const count = opts.count ?? 64;
	const startSeed = opts.startSeed ?? 1;
	const maxSteps = opts.maxSteps ?? 18;
	const seeds = Array.isArray(opts.seeds)
		? opts.seeds.map(String)
		: Array.from({ length: count }, (_, i) => `dq-${startSeed + i}`);
	const scope = {
		schemaVersion: DELIVERY_CONFORMANCE_SCHEMA_VERSION,
		seedsCount: seeds.length,
		maxSteps,
		maxPendingBytesChoices: [224, 384, 512],
		timeoutMsChoices: [10, 25, 50],
		implementationRevision: opts.implementationRevision ?? DELIVERY_DEFAULT_REVISION
	};

	let historiesChecked = 0;
	let totalStepsChecked = 0;

	for (const seed of seeds) {
		const trace = generateDeliveryHistory(seed, { maxSteps, implementationRevision: scope.implementationRevision });
		const res = await runDeliveryConformanceTrace(trace, { sutFactory: opts.sutFactory });
		historiesChecked++;
		totalStepsChecked += res.stepsExecuted;
		if (!res.ok) {
			const { minimized, result: minResult } = await minimizeDeliveryTrace(trace, { sutFactory: opts.sutFactory });
			return {
				ok: false,
				status: 'discrepancy',
				scope,
				historiesChecked,
				totalStepsChecked,
				firstMismatch: {
					seed,
					originalSteps: trace.actions.length,
					minimizedSteps: minimized.actions.length,
					mismatch: minResult.firstMismatch ?? res.firstMismatch,
					original: trace,
					minimized
				}
			};
		}
	}

	return {
		ok: historiesChecked > 0,
		status: historiesChecked > 0 ? 'no discrepancy within the declared scope' : 'nothing was checked',
		scope,
		historiesChecked,
		totalStepsChecked,
		firstMismatch: null
	};
}
