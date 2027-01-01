// Type declarations for the deterministic simulation runner
// (svelte-adapter-uws/sim).

export interface SimFaults {
	/** Probability in [0,1] that a wire frame is dropped. */
	drop?: number;
	/** Probability in [0,1] that a wire frame is re-delivered. */
	duplicate?: number;
	/** Probability in [0,1] that a wire frame has one byte flipped. */
	corrupt?: number;
	/** Fixed delay (ms) or a [min,max] range sampled per frame. */
	delayMs?: number | [number, number];
	/** Probability in [0,1] that a frame gets independent jitter (reorder). */
	reorder?: number;
	/** Cap on the sampled jitter window (ms). */
	maxJitterMs?: number;
}

export interface SimClientFacade {
	readonly state: 'connecting' | 'open' | 'rejected' | 'closed';
	readonly rejection: { status: string; body: string } | null;
	readonly closeInfo: { code: number; reason: string } | null;
	readonly serverWs: any;
	frames(): Array<{ payload: string | Uint8Array; isBinary: boolean }>;
	texts(): string[];
	json(): any[];
	onMessage(cb: (frame: { payload: string | Uint8Array; isBinary: boolean }) => void): void;
	sendRaw(payload: string | Uint8Array, isBinary?: boolean): boolean;
	send(obj: unknown): boolean;
	subscribe(topic: string, ref?: number | string): boolean;
	unsubscribe(topic: string): boolean;
	/** Abort an in-flight upgrade; returns false if not still connecting. */
	abort(): boolean;
	/**
	 * Close from the client side (default 1000). The code and reason follow
	 * the server's `ws.end()` rule: an unsendable code throws a TypeError.
	 */
	close(code?: number, reason?: string): void;
}

export interface SimApi {
	rng: SeededRng;
	now(): number;
	server: any;
	app: InMemoryApp;
	connect(opts?: { headers?: Record<string, string>; query?: string }): SimClientFacade;
	publish(topic: string, event: string, data?: unknown, options?: unknown): boolean;
	publishBatched(messages: unknown[], options?: unknown): void;
	advance(rounds?: number): Promise<void>;
}

/** One worker's handle within a multi-worker scenario. */
export interface SimWorkerApi {
	connect(opts?: { headers?: Record<string, string>; query?: string }): SimClientFacade | null;
	clients(): SimClientFacade[];
	publish(topic: string, event: string, data?: unknown, options?: unknown): boolean;
	publishBatched(messages: unknown[], options?: unknown): void;
}

/** The api passed to a multi-worker scenario (runSim with `workers` > 1). */
export interface SimClusterApi {
	rng: SeededRng;
	now(): number;
	workersCount: number;
	worker(id: number): SimWorkerApi;
	/** Restart a worker (close its connections, then respawn under the budget). Pass
	 *  `{ recover: false }` to model a worker that crashes on every restart. */
	flapWorker(id: number, opts?: { recover?: boolean }): void;
	/** Stop a worker acking heartbeats so the supervisor terminates it after the timeout. */
	wedgeWorker(id: number): void;
	/** Force a worker into a re-boot whose `init` hook wedges - it never reaches ready,
	 *  so the boot-deadline watchdog (not the steady-state timeout) escalates it. */
	initWedgeWorker(id: number): void;
	/** Force a worker into a re-boot that reports ready and never reports its relay
	 *  reader live. It keeps acking heartbeats, so neither the steady-state timeout nor
	 *  the boot deadline sees it; the attach regime escalates it once the ready-to-attach
	 *  gap outlives the steady timeout, and the unattached ready edge does not reset the
	 *  restart budget. What is modelled is the detection: the simulated bus still hands
	 *  the worker relay frames while it is in this state. Pass `{ recover: false }` to
	 *  model a worker whose every respawn fails to attach, which exhausts the budget. */
	attachFailWorker(id: number, opts?: { recover?: boolean }): void;
	advance(rounds?: number): Promise<void>;
	/** Advance the virtual clock by `ms`, firing time-driven supervisor behaviour. */
	advanceTime(ms: number): Promise<void>;
}

export interface SimConfig {
	/** Seed string; the same seed reproduces the run bit-for-bit. */
	seed?: string;
	clients?: number;
	topics?: string[];
	/** Max scheduler rounds per drive call. */
	steps?: number;
	faults?: SimFaults;
	/** Number of workers to model. Omitted or 1 runs the single-worker path
	 *  (byte-identical to a non-cluster run); > 1 builds a cluster cohort. */
	workers?: number;
	/** Cluster topology when `workers` > 1. Defaults to 'reuseport'. */
	clusterMode?: 'reuseport' | 'acceptor';
	/** Boot-deadline (ms) for the modeled supervisor: how long a worker may run its
	 *  `init` hook before a non-acking boot is escalated. Defaults to 60000; `0`
	 *  disables it (mirrors the WORKER_BOOT_TIMEOUT_MS env var). Multi-worker only. */
	workerBootTimeoutMs?: number;
	/** Fault spec applied to the cross-worker relay (IPC) channel, independent of
	 *  the per-worker `faults` (the client wire channel). Multi-worker only. */
	relayFaults?: SimFaults;
	/** The WS handler hooks under test (open/message/subscribe/etc.). */
	handler?: Record<string, any>;
	/** Scripts client actions; defaults to connect+subscribe+publish. A multi-worker
	 *  scenario receives the cluster api and a `workers` count. */
	scenario?: (api: SimApi & SimClusterApi, opts: { clients: number; topics: string[]; workers?: number }) => void | Promise<void>;
	tz?: string;
	startEpoch?: number;
	/** Pins the source for a cross-process reproducer; the CI/caller supplies it. */
	gitCommit?: string;
	allowSystemTopicSubscribe?: boolean;
	allowNonAsciiTopics?: boolean;
	/** Match the server's client subscription policy, including public topics behind upgrade. */
	authorizeWireSubscribe?: boolean | 'strict';
	/** Forwarded to createTestServer to make the upgrade-admission gate live. */
	upgradeAdmission?: Record<string, any>;
	protection?: 'normal' | 'auto' | 'elevated' | 'siege';
	/** Sample structural resource sizes each step and populate `resourceGrowth`
	 *  on the result. Structural (Map/Set-size) only, so it stays inside the
	 *  determinism gate. Off (and zero cost) by default. */
	leakProbe?: boolean;
}

/** A single-server structural snapshot (the single-worker finalState). */
export interface SimSnapshot {
	connections: Array<{ id: number; subscribed: string[]; bookkeeping: string[] | null }>;
	topicCounts: Record<string, number>;
	openConnections: number;
}

/** The multi-worker finalState aggregate (one snapshot per worker, sorted by id). */
export interface SimClusterFinalState {
	workers: Array<{ id: number } & SimSnapshot>;
	framesDelivered: Array<{ worker: number; frames: number }>;
}

/** A reproducible supervisor outcome (e.g. a worker that died after N restarts). */
export interface SimFatal {
	worker: number;
	reason: string;
	attempts: number;
	schedule: number[];
}

export interface SimResult {
	seed: string;
	gitCommit: string | null;
	/** Multi-worker runs additionally carry `workers`, `clusterMode`, `relayFaults`. */
	config: { clients: number; topics: string[]; steps: number; faults: SimFaults; tz: string | null; startEpoch: number; authorizeWireSubscribe?: boolean | 'strict'; allowSystemTopicSubscribe: boolean; allowNonAsciiTopics: boolean; workers?: number; clusterMode?: 'reuseport' | 'acceptor'; relayFaults?: SimFaults };
	steps: number;
	virtualTimeMs: number;
	/** Per-step invariant violations plus end-of-run steady-state hypotheses folded in
	 *  under `steady.*` categories (steady.time-nonmonotonic, steady.no-quiescence,
	 *  steady.delivery-nonmonotonic, steady.starvation) and terminal `topic.zero-subscribers`. */
	invariantViolations: Array<{ category: string; context: any }>;
	fatals: SimFatal[];
	schedulerUncaught: string[];
	/** Multi-worker runs extend metrics with workers/relay/restarts/flaps/wedges/initWedges/attachFailures/workersLive/listenPaused. */
	metrics: { clients: number; framesDelivered: number; workers?: number; relay?: { forwarded: number; delivered: number; dropped: number }; restarts?: number; flaps?: number; wedges?: number; initWedges?: number; attachFailures?: number; workersLive?: number; listenPaused?: boolean };
	clientFrames: any[][];
	/** Per-worker client frames (multi-worker only), sorted by worker id. */
	clusterFrames?: Array<{ worker: number; clients: any[][] }>;
	finalState: SimSnapshot | SimClusterFinalState;
	/** Per-series structural resource-growth trend (present only when the run set
	 *  `leakProbe`). Deterministic, so replaySim compares it too. */
	resourceGrowth?: GrowthReport[];
	/** True only on a replaySim result whose violations + state + fatals + cluster frames matched the reproducer. */
	reproduced?: boolean;
}

export function runSim(config?: SimConfig): Promise<SimResult>;
export function runSimMany(spec: SimConfig[] | { seeds: string[]; base?: SimConfig }): Promise<SimResult[]>;
export function replaySim(reproducer: SimResult): Promise<SimResult>;

/** One run's compact outcome within a swarm. The heavy SimResult is discarded;
 *  the seed reproduces it on demand via runSim. */
export interface SimSwarmRun {
	seed: string;
	/** Clean: no invariant/fatal/uncaught failure, and (if re-checked) it reproduced. */
	ok: boolean;
	/** Whether this run had the fault profile enabled (see faultMode). */
	faulted: boolean;
	/** 8-hex-char structural fingerprint; a determinism canary for a fixed seed. */
	fingerprint: string;
	violations: number;
	fatals: number;
	uncaught: number;
	violationCategories: string[];
	/** null when this run was not selected for the determinism re-check. */
	reproduced: boolean | null;
}

export interface SimSwarmSummary {
	total: number;
	/** Runs that were fully clean (ok === true). */
	passed: number;
	/** Runs with at least one invariant violation, fatal, or uncaught error. */
	failed: number;
	/** The first failing seed - the entire local reproduce command - or null. */
	firstFailingSeed: string | null;
	failingSeeds: string[];
	faultMode: 'off' | 'on' | 'random';
	/** How many runs had the fault profile enabled. */
	faulted: number;
	/** How many runs were re-checked for determinism (the checkRatio sample). */
	determinismChecks: number;
	/** Re-checked runs that failed to reproduce (a determinism regression). */
	determinismFailures: number;
	determinismFailingSeeds: string[];
	gitCommit: string | null;
	/** True iff no invariant failures and no determinism regressions. */
	ok: boolean;
}

export interface SimSwarmConfig {
	/** Explicit seed list; takes precedence over count/startSeed. */
	seeds?: Array<string | number>;
	/** Number of consecutive integer seeds to run (default 50). */
	count?: number;
	/** First integer seed when using `count` (default 1). */
	startSeed?: number;
	/** Base SimConfig applied to every run (its `seed`/`faults` are overridden per run). */
	base?: SimConfig;
	/** Fault-enablement knob. 'off' (default), 'on' (always layer faultProfile), or
	 *  'random' (a per-seed seeded coin at faultProbability). */
	faultMode?: 'off' | 'on' | 'random';
	/** The fault profile layered on when a run is faulted. */
	faultProfile?: SimFaults;
	/** Probability a run is faulted under faultMode:'random' (default 0.25). */
	faultProbability?: number;
	/** Fraction in [0,1] of runs also replayed to assert determinism (default 0). */
	checkRatio?: number;
	gitCommit?: string;
	/** Called as each run completes; a runner streams progress through it. */
	onResult?: (run: SimSwarmRun, index: number) => void | Promise<void>;
}

export interface SimSwarmResult {
	summary: SimSwarmSummary;
	runs: SimSwarmRun[];
}

export function runSimSwarm(config?: SimSwarmConfig): Promise<SimSwarmResult>;

/** One seed's committed golden: the structural fingerprint plus a small digest
 *  for triage, weighted by how much its drift counts against the gate. */
export interface SimGoldenEntry {
	seed: string;
	/** How much this seed's drift counts against maxDriftWeight. Default 1;
	 *  0 is a watch-list seed (drift is reported but never gates). */
	weight: number;
	/** The 8-hex-char structural fingerprint recorded for this seed. */
	fingerprint: string;
	digest: {
		violations: number;
		fatals: number;
		uncaught: number;
		violationCategories: string[];
		faulted: boolean;
	};
}

/** A committable golden corpus: the per-seed fingerprints plus the swarm config
 *  they are only comparable under. Regenerate (bless) when behavior changes. */
export interface SimGoldenCorpus {
	schemaVersion: number;
	gitCommit: string | null;
	recordedAt: string | null;
	/** The swarm knobs the fingerprints were recorded under (faultMode /
	 *  faultProbability / faultProfile / base). Regenerate if any change. */
	swarm: object | null;
	entries: SimGoldenEntry[];
}

/** One drifted seed in a golden check: the recorded vs the freshly-observed
 *  fingerprint + digest, for triage. */
export interface SimGoldenDrift {
	seed: string;
	weight: number;
	/** `unreproduced`: the recorded fingerprint, but a replay of the seed gave another outcome. */
	kind: 'changed' | 'missing' | 'unreproduced';
	golden: { fingerprint: string; digest: SimGoldenEntry['digest'] };
	/** null when the seed was missing from the run. */
	actual: { fingerprint: string; digest: SimGoldenEntry['digest'] } | null;
}

/** The result of checking a corpus against a fresh swarm. */
export interface SimGoldenReport {
	/** True iff something was compared under the same config, driftWeight <= maxDriftWeight and no new seed failed. */
	ok: boolean;
	totalWeight: number;
	driftWeight: number;
	maxDriftWeight: number;
	/** Drifted seeds, sorted weight-desc then seed. */
	drifts: SimGoldenDrift[];
	/** Seeds that failed or did not reproduce in the run and are not in the corpus. */
	newFailures: Array<{ seed: string; violations: number; fatals: number; uncaught: number; violationCategories: string[]; reproduced: boolean | null }>;
	/** Non-null when the run's swarm config is incomparable to the corpus, or the corpus is empty. */
	configMismatch: string | null;
	counts: { changed: number; missing: number; added: number; matched: number };
}

/** Project a swarm result into a committable golden corpus. Pure. */
export function buildSimGoldens(swarmResult: SimSwarmResult, opts?: { weights?: Record<string, number>; gitCommit?: string | null; recordedAt?: string | null; swarm?: object | null }): SimGoldenCorpus;

/** Compare a golden corpus against a fresh swarm result (weighted drift gate). Pure. */
export function checkSimGoldens(golden: SimGoldenCorpus, swarmResult: SimSwarmResult, opts?: { maxDriftWeight?: number }): SimGoldenReport;

// - Building blocks (re-exported for advanced harnesses) ---------------------

export interface SeededRng {
	float(): number;
	u32(): number;
	bytes(n: number): Uint8Array;
	uuid(): string;
	int(n: number): number;
}

export interface InMemoryApp {
	ws(path: string, behavior: Record<string, any>): InMemoryApp;
	get(path: string, handler: Function): InMemoryApp;
	publish(topic: string, message: string | Uint8Array, isBinary?: boolean, compress?: boolean): boolean;
	numSubscribers(topic: string): number;
	listen(...args: any[]): InMemoryApp;
	connect(opts?: { headers?: Record<string, string>; query?: string }): SimClientFacade;
}

export function createSeededRng(seed: string | number): SeededRng;
export function createScheduler(opts?: { startEpoch?: number; tz?: string }): any;
export function createFaultEngine(opts: { rng: SeededRng; faults?: SimFaults }): { plan(payload: string | Uint8Array): Array<{ delayMs: number; payload: string | Uint8Array }>; active: boolean };
export function createInMemoryApp(opts: { scheduler: any; faultEngine: any; port?: number }): InMemoryApp;

/** The runtime-seam env that `createScheduler(...).buildEnv(rng)` produces. */
export interface RuntimeEnv {
	clock: { now(): number; monotonic(): number; wallEpoch(): number };
	rng: { float(): number; u32(): number; uuid(): string; bytes(n: number): Uint8Array };
	timers: {
		set(cb: Function, ms?: number, ...args: any[]): any;
		setInterval(cb: Function, ms?: number, ...args: any[]): any;
		setImmediate(cb: Function, ...args: any[]): any;
		clear(handle: any): void;
		clearInterval(handle: any): void;
		/** Cancel a check-phase callback; optional for existing custom schedulers. */
		clearImmediate?(handle: any): void;
		queueMicrotask(cb: Function): void;
	};
	tz?: string;
}

/** The uWS helper bundle createTestServer needs alongside the in-memory app. */
export interface InMemoryUwsHelpers {
	App(): InMemoryApp;
	SSLApp(): InMemoryApp;
	us_socket_local_port(): number;
	us_listen_socket_close(): void;
	SHARED_COMPRESSOR: number;
	DISABLED: number;
}

// Composition primitives: install/teardown the runtime seam, re-latch the
// per-process epoch, and build the uWS helper bundle - so a downstream package
// can drive createTestServer over the in-memory app on the same virtual clock.
export function setRuntimeEnv(env: Partial<RuntimeEnv>, opts?: { force?: boolean }): void;
export function resetRuntimeEnv(): void;
export function resetProcessEpoch(): void;
export function createInMemoryUwsHelpers(app: InMemoryApp): InMemoryUwsHelpers;

export const DEFAULT_SEED: string;
export const FIXED_EPOCH: number;

// - Resource-leak harness ----------------------------------------------------
// A reusable, pure trend detector over a numeric time series, plus the live
// probe factories and an optional observe-only in-process auditor. Downstream
// packages re-export these so a framework leak test shares one detector.

/** The verdict of the pure trend kernel over one numeric series. */
export interface GrowthReport {
	/** Series label (set by the tracker; absent for a bare detectGrowth call). */
	name?: string;
	/** Number of samples analyzed (post-warmup window length). */
	n: number;
	first: number;
	last: number;
	min: number;
	max: number;
	/** last - first. */
	delta: number;
	/** Least-squares slope over the analyzed window (per sample). */
	slope: number;
	/** Fraction of consecutive pairs that did not decrease, in [0,1]. */
	monotonicFraction: number;
	/**
	 * Share of the window's own variance the least-squares fit explains, in
	 * [0,1]. Near 1 the samples lie on the line; near 0 the slope is an artifact
	 * of where the window started and stopped. 1 for a window whose samples are
	 * all equal.
	 */
	rSquared: number;
	/** True only when the slope, monotonic-fraction, delta and fit votes all agree. */
	leaking: boolean;
	/** Stable machine-readable verdict tag. */
	reason: string;
}

export interface GrowthOptions {
	/** Leading samples to discard before analysis (a startup transient). Default 0. */
	warmup?: number;
	/** Minimum analyzed-window length below which the verdict short-circuits. Default 8. */
	minSamples?: number;
	/** The delta (last - first) must EXCEED this to count. Default 0. */
	tolerance?: number;
	/** The least-squares slope must EXCEED this to count. Default 0. */
	minSlope?: number;
	/** The non-decreasing fraction must be at least this to count. Default 0.9. */
	minMonotonicFraction?: number;
	/**
	 * The fit's coefficient of determination must be at least this to count,
	 * which is what keeps a least-squares line through a noisy flat series from
	 * reading as a trend. Default 0 (fit quality ignored).
	 */
	minRSquared?: number;
}

/** A single probe: a named numeric reading of some live resource. */
export interface ResourceProbe {
	name: string;
	read: () => number;
}

/** A live source for structuralResourceProbes: a Map/Set (probed by `.size`) or a read function. */
export type ResourceSource = { size?: number } | (() => number);

export interface ResourceTracker {
	/** Read every probe once and append to its series. */
	sample(): void;
	/** A copy of one probe's recorded series. */
	series(name: string): number[];
	/** The probe names, in order. */
	names(): string[];
	/** Run the trend kernel over every series. */
	analyze(opts?: GrowthOptions): { metrics: GrowthReport[]; leaks: GrowthReport[]; leaking: boolean };
	/** Clear all series. */
	reset(): void;
}

/** Thrown by assertNoResourceGrowth; carries the offending reports on `.leaks`. */
export class LeakError extends Error {
	leaks: GrowthReport[];
	constructor(leaks: GrowthReport[]);
}

export function detectGrowth(samples: number[], opts?: GrowthOptions): GrowthReport;

/** Shared resident-memory lane thresholds, including measurement window and sample floors. */
export const LEAK_LANE_THRESHOLDS: Readonly<{
	minWindowMinutes: number;
	maxWindowMinutes: number;
	minSamples: number;
	minRSquared: number;
	minMonotonicFraction: number;
	maxErrorRate: number;
	maxP95Creep: number;
	rssToleranceBytes: number;
	rssMinSlopeBytes: number;
	maxRetainedGrowth: number;
	retainedToleranceBytes: number;
	warmupMs: number;
	resettleMs: number;
	cooldownMs: number;
	settledProbeRounds: number;
	settledProbeTolerance: number;
}>;

export interface LeakLaneMeasurements {
	rss: number[];
	errors: number;
	requests: number;
	baselineP95: number;
	windowP95: number;
	settled: boolean;
	retained?: { baseline: number; final: number; settled: boolean };
	connectionsAfter?: number;
}

export interface LeakLaneOptions {
	minRSquared?: number;
	maxErrorRate?: number;
	maxP95Creep?: number;
	tolerance?: number;
	minSlope?: number;
	maxRetainedGrowth?: number;
	retainedTolerance?: number;
}

export interface LeakLaneVerdict {
	growth: GrowthReport;
	retained?: { baseline: number; final: number; delta: number; ratio: number; leaking: boolean };
	errorRate: number;
	p95Creep: number | null;
	failures: string[];
	health: string[];
	failing: boolean;
}

/** Judge the measured series; an empty health list is required for a usable verdict. */
export function judgeLeakLane(measurements: LeakLaneMeasurements, options?: LeakLaneOptions): LeakLaneVerdict;
/** A planted memory leak must be detected by the growth gate itself. */
export function judgeLeakLaneSelfCheck(record: { growth?: { leaking?: boolean }; failing?: boolean; failures?: string[] }): { pass: boolean; reason: string };
export function createResourceTracker(probes: ResourceProbe[] | Record<string, () => number>, opts?: { maxSamples?: number }): ResourceTracker;
export function assertNoResourceGrowth(trackerOrReport: ResourceTracker | GrowthReport[] | GrowthReport | { leaks: GrowthReport[] }, opts?: GrowthOptions): void;
export function structuralResourceProbes(sources: Record<string, ResourceSource>): ResourceProbe[];
export function processResourceProbes(opts?: { forceGc?: boolean }): ResourceProbe[];
export function createResourceGrowthAuditor(config: {
	probes: ResourceProbe[];
	intervalMs?: number;
	window?: number;
	jitterMs?: number;
	onGrowth?: (report: GrowthReport) => void;
	metrics?: { inc?: (labels?: Record<string, string>) => void };
	analyze?: GrowthOptions;
}): { start(): void; stop(): void; runOnce(): void; stats: { ticks: number; samples: number; suspected: number } };

/** A connection-churn scenario (connect+subscribe+publish+close cycles); use as `scenario`. */
export function churnScenario(api: SimApi, opts: { clients: number; topics: string[] }): Promise<void>;

// - Delivery-authorization recipient-queue conformance model -----------------

/** Schema version for portable recipient delivery-queue conformance traces. */
export const DELIVERY_CONFORMANCE_SCHEMA_VERSION: number;

export interface DeliveryConformanceConfig {
	maxPendingBytes?: number;
	timeoutMs?: number;
	closeOnOverflow?: boolean;
	startEpoch?: number;
	connectionId?: string;
}

export interface DeliveryConformanceAction {
	type: 'enqueue' | 'resolve' | 'advance' | 'policyChange' | 'transport' | 'close' | 'replace' | 'lateDrain';
	[key: string]: any;
}

export interface DeliveryConformanceTrace {
	schemaVersion?: number;
	id?: string;
	title?: string;
	seed?: string;
	implementationRevision?: string;
	config?: DeliveryConformanceConfig;
	actions: DeliveryConformanceAction[];
	expected?: {
		deliveredPayloadIds?: string[];
		lifecycle?: 'open' | 'closing' | 'closed';
		closeCode?: number | null;
		diagnosticReasons?: string[];
		allInvariantsHold?: boolean;
	};
}

export interface DeliveryConformanceTraceResult {
	schemaVersion: number;
	id: string;
	seed: string;
	implementationRevision: string;
	ok: boolean;
	stepsExecuted: number;
	firstMismatch: Record<string, any> | null;
	finalModel: Record<string, any>;
	finalSut: Record<string, any>;
}

export interface DeliveryConformanceExploreResult {
	ok: boolean;
	status: 'no discrepancy within the declared scope' | 'discrepancy' | 'nothing was checked';
	scope: {
		schemaVersion: number;
		seedsCount: number;
		maxSteps: number;
		maxPendingBytesChoices: number[];
		timeoutMsChoices: number[];
		implementationRevision: string;
	};
	historiesChecked: number;
	totalStepsChecked: number;
	firstMismatch: {
		seed: string;
		originalSteps: number;
		minimizedSteps: number;
		mismatch: Record<string, any> | null;
		original: DeliveryConformanceTrace;
		minimized: DeliveryConformanceTrace;
	} | null;
}

/** Independent bounded executable reference model for one recipient delivery queue. */
export function createDeliveryQueueModel(config?: DeliveryConformanceConfig): {
	step(action: DeliveryConformanceAction): Record<string, any>;
	snapshot(): Record<string, any>;
	config: Required<Pick<DeliveryConformanceConfig, 'maxPendingBytes' | 'timeoutMs' | 'closeOnOverflow'>> & { entryOverheadBytes: number };
};

/** Replay a versioned delivery-queue conformance trace against the independent reference model and real (or custom) SUT, checking all 10 invariants at every step. */
export function runDeliveryConformanceTrace(
	trace: DeliveryConformanceTrace,
	opts?: { sutFactory?: (cfg: any, scheduler: any) => any }
): Promise<DeliveryConformanceTraceResult>;

/** Explore bounded seeded delivery-queue histories with delta-minimization shrinking on the first discrepancy. */
export function exploreDeliveryConformance(opts?: {
	seeds?: string[];
	count?: number;
	startSeed?: number;
	maxSteps?: number;
	implementationRevision?: string;
	sutFactory?: (cfg: any, scheduler: any) => any;
}): Promise<DeliveryConformanceExploreResult>;
