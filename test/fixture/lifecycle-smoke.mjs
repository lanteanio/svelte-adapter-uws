import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { COLD_ROUTE_EXTRA_MS, createSmokeRouteProbe } from './smoke-timing.mjs';
import { runRestartSmoke, runSmokeChild } from './smoke-process.mjs';

const fixtureIndex = process.argv.indexOf('--fixture');
const fixture = fixtureIndex < 0 ? fileURLToPath(new URL('.', import.meta.url)) : resolve(process.argv[fixtureIndex + 1]);
const scenarioIndex = process.argv.indexOf('--scenario');
const scenario = scenarioIndex < 0 ? null : process.argv[scenarioIndex + 1];
const shutdownDeadlineId = 'ADAPTER-ERR-WS-SHUTDOWN-HOOK-UNSETTLED';
const shutdownFailureId = 'ADAPTER-ERR-WS-SHUTDOWN-HOOK-THREW';
const kit3 = existsSync(resolve(fixture, 'src/socket.js'));
const vite5 = JSON.parse(readFileSync(resolve(fixture, 'node_modules/vite/package.json'))).version.startsWith('5.');
const scenarios = ['metrics-reload', 'close-before-shutdown', 'close-deadline', 'live-exports', 'finite-import', 'finite-import-rejection', ...(!vite5 ? ['unresolved-import'] : []), ...(!vite5 && !kit3 ? ['unresolved-dependency'] : []), 'direct-import', 'direct-import-rejection', 'dependency-import', 'dependency-import-rejection', 'pending-recreate', 'pending-restart', ...(!kit3 ? ['pending-handler-switch'] : []), 'async-restart', 'platform-subscription-owner', 'platform-reset-guard', 'platform-reset-generation', 'platform-reset-global', 'platform-cleanup', 'platform-persistent', 'platform-persistent-shutdown', 'platform-persistent-current', 'platform-persistent-fixed', 'platform-persistent-nonextensible', 'platform-constrained-delete', 'platform-constrained-readonly', 'platform-constrained-cleanup', 'platform-constrained-setter', 'platform-constrained-fixed-setter', 'platform-constrained-add-setter', 'platform-constrained-remove-setter', 'platform-constrained-sealed-noop', 'platform-proto-resource', 'platform-foreign', 'platform-foreign-active', 'platform-init-throw', 'platform-throw', 'platform-timeout', 'platform-init-timeout', 'hung-init-save', 'hung-init-close', 'hung-init-restart', 'hung-shutdown-save', 'hung-shutdown-close', 'hung-shutdown-restart', 'handler-recreated', 'handler-recreated-interleaved', 'handler-renamed', 'handler-renamed-back', 'handler-discovered-recreated', 'handler-precedence', ...(!kit3 ? ['dependency-filtered'] : []), ...(!kit3 && !vite5 ? ['coordinator-replaced', 'coordinator-wrapped', 'coordinator-chained'] : []), 'configured-handler-created', 'dependency-syntax', 'dependency-created', 'dependency-transitive-created', ...(!kit3 ? ['handler-created'] : [])];
const hooks = resolve(fixture, 'src', kit3 ? 'socket.js' : 'hooks.ws.js');
const config = resolve(fixture, 'vite.config.js');
const dependency = resolve(fixture, 'src/lifecycle-proof-state.js');
const missing = resolve(fixture, 'src/lifecycle-proof-missing.js');
const alternate = resolve(fixture, 'src/lifecycle-proof-alternate.js');
const routeDir = resolve(fixture, 'src/routes/lifecycle-proof');
const route = resolve(routeDir, '+server.js');
const metricsFile = resolve(fixture, 'src/metrics.js');
const kitConfig = resolve(fixture, 'svelte.config.js');
const discoveredJs = resolve(fixture, 'src/hooks.ws.js');
const discoveredTs = resolve(fixture, 'src/hooks.ws.ts');
const created = [
	dependency, missing, alternate, route, hooks + '.next', dependency + '.next',
	missing + '.next', alternate + '.next', config + '.next', route + '.next',
	discoveredTs, discoveredTs + '.next',
	...(kit3 ? [discoveredJs, discoveredJs + '.next'] : [])
];
if (!scenario) {
	const sources = [hooks, config, kitConfig, metricsFile, metricsFile + '.next', ...created];
	for (const name of scenarios) {
		const timeout = (name === 'platform-reset-generation' ? 100000 : 75000) + COLD_ROUTE_EXTRA_MS;
		const result = runSmokeChild([fileURLToPath(import.meta.url), '--fixture', fixture, '--scenario', name], timeout, sources, [routeDir]);
		assert.equal(result.status, 0, name + ' failed: ' + (result.error?.message ?? ''));
	}
	runRestartSmoke(fixture);
} else {
	assert.ok(scenarios.includes(scenario), 'Unknown lifecycle scenario');
	await run();
}

async function run() {
	process.chdir(fixture);
	const probeRoute = createSmokeRouteProbe('/lifecycle-proof');
	if (kit3) process.env.KIT3_MODULE_TOKEN = 'fixture-secret';
	// The discovery scenarios run without a configured handler; the Kit 3
	// fixture names one in its config, so they use the alternative config.
	const discoveryScenario = ['handler-renamed', 'handler-renamed-back', 'handler-discovered-recreated', 'handler-precedence'].includes(scenario);
	if (kit3 && discoveryScenario) process.env.DRIVE_CASE_DISCOVER = '1';
	const configFile = kit3 && discoveryScenario ? resolve(fixture, 'vite.drive-case.config.js') : undefined;
	if (scenario === 'metrics-reload' && !kit3 && !vite5) process.env.FIXTURE_VARIANT = 'metrics';
	const { createServer, version } = await import(pathToFileURL(resolve(fixture, 'node_modules/vite/dist/node/index.js')));
	const { WebSocket } = await import(pathToFileURL(resolve(fixture, 'node_modules/ws/wrapper.mjs')));
	const originalHooks = readFileSync(hooks);
	const originalConfig = readFileSync(config);
	function configureAlternateHandler() {
		const source = originalConfig.toString();
		const plugin = /uws\((?:\{[^}]*\})?\)/;
		assert.match(source, plugin);
		writeFileSync(config, source.replace(plugin, "uws({ handler: './src/lifecycle-proof-alternate.js' })"));
	}
	const originalMetrics = existsSync(metricsFile) ? readFileSync(metricsFile) : null;
	const originalKitConfig = existsSync(kitConfig) ? readFileSync(kitConfig) : null;
	for (const file of [...created, routeDir]) assert.equal(existsSync(file), false, file + ' must not exist');
	const key = '__uwsLifecycleProof';
	const probe = globalThis[key] = { events: [], active: new Set(), edits: 0, releases: [], diagnostics: [], resources: [] };
	const sockets = new Set();
	const originalError = console.error;
	const thrown = [];
	console.error = (...args) => {
		probe.diagnostics.push(args.map(String).join(' '));
		if (args[0] === '[adapter-uws] What was thrown:') thrown.push(args[1]);
		originalError(...args);
	};
	let server;
	let origin;
	let listenPort;

	const blockImport = rejecting => 'await new Promise((resolve, reject) => { const probe = globalThis[' + JSON.stringify(key) + ']; probe.releaseImport = ' + (rejecting ? "() => reject(new Error('Earlier import failed'))" : 'resolve') + '; probe.releases.push(probe.releaseImport); });\n';
	const stateSource = (value, pending = false, rejecting = false) => (pending ? blockImport(rejecting) : '') + 'export const state = { id: crypto.randomUUID(), count: 0, value: ' + JSON.stringify(value) + ' };\n';
	function handler(value, { pendingImport = false, rejectImport = false, pendingInit = false, pendingShutdown = false, shutdownDelay = 0 } = {}) {
		return `import { state } from './lifecycle-proof-state.js';
const probe = globalThis[${JSON.stringify(key)}];
const owner = crypto.randomUUID();
const value = ${JSON.stringify(value)};
const event = name => probe.events.push({ name, owner, value, time: performance.now() });
event('load');
${pendingImport ? blockImport(rejectImport) + "event('import:end');" : ''}
let initialized = false;
let captured;
const snapshot = () => ({ owner, value, initialized, state, resourceOwner: captured?.ownedResource?.owner, resourceClosed: captured?.ownedResource?.closed });
export async function init({ platform }) {
	event('init:start');
	${pendingInit ? "await new Promise(resolve => { probe.releaseInit = resolve; probe.releases.push(resolve); });" : ''}
	if (probe.lock) throw new Error('The old handler still owns the lifecycle lock');
	probe.lock = owner;
	const resource = { owner, closed: false };
	platform.ownedResource = resource;
	${scenario === 'hung-shutdown-save' ? (value === 'first'
		? "platform.retiredOnly = owner; Object.defineProperty(platform, 'oldMarker', { value: owner, enumerable: true });"
		: "delete platform.retiredOnly; Object.defineProperty(platform, 'newMarker', { value: owner, enumerable: true });") : ''}
	probe.resources.push(resource);
	captured = platform;
	initialized = true;
	probe.active.add(owner);
	event('init:end');
}
export async function shutdown({ platform }) {
	event('shutdown:start');
	${pendingShutdown ? "await new Promise(resolve => { probe.releaseShutdown = resolve; probe.releases.push(resolve); });" : ''}
	await new Promise(resolve => setTimeout(resolve, ${shutdownDelay}));
	${scenario === 'hung-shutdown-save' && value === 'first' ? `
	probe.reflection = {
		keys: Reflect.ownKeys(platform), hasOld: 'retiredOnly' in platform, hasNew: 'newMarker' in platform,
		oldDescriptor: Object.getOwnPropertyDescriptor(platform, 'oldMarker'),
		newDescriptor: Object.getOwnPropertyDescriptor(platform, 'newMarker')
	};
	const resource = Object.getOwnPropertyDescriptor(platform, 'ownedResource')?.value;
	if (resource) resource.closed = true;` : 'if (platform.ownedResource) platform.ownedResource.closed = true;'}
	if (probe.lock === owner) probe.lock = null;
	probe.active.delete(owner);
	event('shutdown:end');
}
export function open(ws) { (probe.accepted ??= new Map()).set(owner, { ws, platform: captured }); ws.send(JSON.stringify(snapshot())); }
export function message(ws) { state.count++; ws.send(JSON.stringify(snapshot())); }
export function authenticate() { return Response.json(snapshot()); }
${scenario.startsWith('close-') ? "export function subscribe() { return 'OWNER-' + value; }" : ''}
export function close(_ws, { code }) {
	probe.events.push({ name: 'close', code, owner, value, resourceClosed: captured.ownedResource.closed, resourceOwner: captured.ownedResource.owner, lock: probe.lock });
}
`;
	}
	function platformHandler(value, { passive = false } = {}) {
		return `const probe = globalThis[${JSON.stringify(key)}];
const value = ${JSON.stringify(value)};
const owner = crypto.randomUUID();
let captured;
let previousPublish;
let previousDepth;
function failCleanup(message) {
	probe.cleanupError = new Error(message);
	throw probe.cleanupError;
}
const snapshot = () => ({ value, owner, depth: captured.platformDepth ?? null, poolOwner: captured.platformPool?.owner, poolClosed: captured.platformPool?.closed });
export async function init({ platform }) {
	captured = platform;
	probe.platform = platform;
	probe.inherited.push({ value, depth: platform.platformDepth, pool: platform.platformPool, handoff: platform.platformHandoff, marker: platform.platformMarker });
	${passive ? '' : `previousPublish = platform.publish;
	previousDepth = platform.platformDepth;
	platform.publish = (...args) => { probe.wrapperHits++; return previousPublish(...args); };
	platform.platformDepth = (previousDepth ?? 0) + 1;
	platform.platformPool = { owner, closed: false };
	probe.resources.push(platform.platformPool);
	platform.platformInitOnly = owner;
	Object.defineProperty(platform, 'platformMarker', { value: owner, enumerable: true, configurable: true });
	Object.defineProperty(platform, 'platformAccessor', { get: () => owner, enumerable: true, configurable: true });`}
	${value === 'first' && scenario === 'platform-init-throw' ? "throw new Error('Platform initialization failed');" : ''}
	${value === 'first' && scenario === 'platform-init-timeout' ? 'await new Promise(resolve => { probe.releaseInit = resolve; probe.releases.push(resolve); });' : ''}
	probe.events.push({ name: 'init:end', owner, value });
}
export async function shutdown({ platform }) {
	probe.events.push({ name: 'shutdown:start', owner, value });
	${value === 'first' && ['platform-foreign', 'platform-foreign-active', 'platform-timeout'].includes(scenario) ? 'await new Promise(resolve => { probe.releaseShutdown = resolve; probe.releases.push(resolve); });' : 'await new Promise(resolve => setTimeout(resolve, 40));'}
	${value === 'first' && scenario === 'platform-throw' ? "failCleanup('Platform cleanup failed');" : ''}
	${passive ? '' : `const pool = Object.getOwnPropertyDescriptor(platform, 'platformPool')?.value;
	if (pool) pool.closed = true;
	delete platform.platformPool;
	if (!Reflect.deleteProperty(platform, 'platformInitOnly')) failCleanup('The handler cannot remove the fixed platformInitOnly');
	delete platform.platformAccessor;
	platform.publish = previousPublish;
	if (previousDepth === undefined) delete platform.platformDepth;
	else platform.platformDepth = previousDepth;
	platform.platformHandoff = value;`}
	probe.events.push({ name: 'shutdown:end', owner, value });
}
export function open(ws) { ws.send(JSON.stringify(snapshot())); }
export function authenticate() { return Response.json(snapshot()); }
`;
	}
	function persistentPlatformHandler(value) {
		return `const probe = globalThis[${JSON.stringify(key)}];
const value = ${JSON.stringify(value)};
let captured;
const snapshot = () => ({ value, marker: captured.persistentMarker, counter: captured.persistentCounter });
export async function init({ platform }) {
	captured = platform;
	${['platform-persistent-current', 'platform-persistent-fixed', 'platform-persistent-nonextensible'].includes(scenario) ? "platform.persistentCounter = ['first', 'second', 'third', 'fourth'].indexOf(value) * 100;" : ''}
	platform.persistentCurrent = value;
	if (value !== 'first') await new Promise(resolve => { probe.releaseInit = resolve; probe.releases.push(resolve); });
	// This guard survives module reloads and is independent of the platform.
	if (!probe.wrapped) {
		probe.wrapped = true;
		const publish = platform.publish;
		${scenario === 'platform-persistent-fixed' ? "Object.defineProperty(platform, 'persistentCounter', { value: 0, writable: true, enumerable: true, configurable: false });" : 'platform.persistentCounter = 0;'}
		platform.publish = (...args) => {
			probe.wrapperHits++;
			platform.persistentCounter++;
			probe.reflection = {
				has: 'persistentCurrent' in platform,
				current: Object.getOwnPropertyDescriptor(platform, 'persistentCurrent')?.value,
				keys: Reflect.ownKeys(platform).includes('persistentCurrent')
			};
			return publish(...args);
		};
		platform.persistentMarker = 'installed once';
		${scenario === 'platform-persistent-nonextensible' ? 'Object.preventExtensions(platform);' : ''}
	}
	probe.events.push({ name: 'init:end', value });
}
${scenario === 'platform-persistent-shutdown' ? "export function shutdown() { probe.events.push({ name: 'shutdown:end', value }); }" : ''}
export function open(ws) { ws.send(JSON.stringify(snapshot())); }
export function authenticate() { return Response.json(snapshot()); }
`;
	}
	async function checkPersistentPlatform() {
		writeFileSync(route, `export function GET({ platform }) {
	const probe = globalThis[${JSON.stringify(key)}];
	probe.wrapperHits = 0;
	probe.reflection = null;
	platform.publish('lifecycle-proof', 'message');
	return Response.json({ hits: probe.wrapperHits, marker: platform.persistentMarker, counter: platform.persistentCounter, current: platform.persistentCurrent, reflection: probe.reflection });
}
`);
		let counter = 0;
		const checkHttp = async value => {
			const response = await probeRoute(origin);
			assert.equal(response.status, 200, await response.clone().text());
			assert.deepEqual(await response.json(), { hits: 1, marker: 'installed once', counter: ++counter, current: value, reflection: { has: true, current: value, keys: true } }, 'Timely init writes and retained functions must share current platform values');
		};
		// The guard lives outside the platform, so the wrapper stays on the
		// platform it decorated. The next platform starts with fresh built-ins
		// and without the properties the first init created, during and after
		// its own init; a counter each init sets is its own.
		const replacedState = value => counter === undefined ? { value } : { value, counter };
		const checkReplaced = async value => {
			const response = await probeRoute(origin);
			assert.equal(response.status, 200, await response.clone().text());
			const { value: current, ...rest } = replacedState(value);
			assert.deepEqual(await response.json(), { hits: 0, ...rest, current, reflection: null }, 'A replacement platform must have fresh built-ins and none of the properties an earlier init created');
		};
		const checkWebSocket = async (value, first = false) => {
			const { ws, body } = await connect();
			assert.deepEqual(body, first ? { value, marker: 'installed once', counter } : replacedState(value));
			ws.terminate();
			const auth = await fetch(origin + '/__ws/auth', {
				method: 'POST', headers: { Origin: origin, 'x-requested-with': 'XMLHttpRequest' }, signal: AbortSignal.timeout(5000)
			});
			assert.equal(auth.status, 200);
			assert.deepEqual(await auth.json(), body);
		};
		writeFileSync(hooks, persistentPlatformHandler('first'));
		await start();
		await until(() => saw('init:end', 'first'), 'Initial platform setup');
		await checkHttp('first');
		await checkWebSocket('first', true);
		for (const value of ['second', 'third', 'fourth']) {
			probe.releaseInit = null;
			await save(hooks, persistentPlatformHandler(value));
			await until(() => probe.releaseInit, 'Paused replacement initialization');
			counter = ['platform-persistent-current', 'platform-persistent-fixed', 'platform-persistent-nonextensible'].includes(scenario) ? ['first', 'second', 'third', 'fourth'].indexOf(value) * 100 : undefined;
			await checkReplaced(value);
			probe.releaseInit();
			await until(() => saw('init:end', value), 'Replacement initialization');
			await checkReplaced(value);
			await checkWebSocket(value);
		}
	}
	async function checkPrototypeResource() {
		const source = value => `const probe = globalThis[${JSON.stringify(key)}];
const value = ${JSON.stringify(value)};
export function init({ platform }) {
	if (value === 'first') {
		probe.pool = { closed: false };
		Object.defineProperty(platform, '__proto__', { value: probe.pool, writable: true, enumerable: true, configurable: true });
	}
	probe.events.push({ name: 'init:end', value });
}
export function shutdown({ platform }) {
	if (value !== 'first') return;
	probe.cleanupMatched = platform.__proto__ === probe.pool;
	if (probe.cleanupMatched) platform.__proto__.closed = true;
	delete platform.__proto__;
}
const snapshot = () => ({ value, matched: probe.cleanupMatched, closed: probe.pool.closed });
export function open(ws) { ws.send(JSON.stringify(snapshot())); }
export function authenticate() { return Response.json(snapshot()); }
`;
		writeFileSync(route, `export function GET() { const probe = globalThis[${JSON.stringify(key)}]; return Response.json({ value: 'second', matched: probe.cleanupMatched, closed: probe.pool.closed }); }
`);
		writeFileSync(hooks, source('first'));
		await start();
		await until(() => saw('init:end', 'first'), 'Initial own prototype-key resource');
		await save(hooks, source('second'));
		await until(() => saw('init:end', 'second'), 'Replacement after prototype-key cleanup');
		const expected = { value: 'second', matched: true, closed: true };
		const response = await probeRoute(origin);
		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), expected, 'An own prototype-key resource must reach its shutdown hook');
		const { ws, body } = await connect();
		assert.deepEqual(body, expected);
		ws.terminate();
		const auth = await fetch(origin + '/__ws/auth', { method: 'POST', headers: { Origin: origin }, signal: AbortSignal.timeout(5000) });
		assert.equal(auth.status, 200);
		assert.deepEqual(await auth.json(), expected);
		assert.equal(Object.hasOwn(globalThis.__uws_dev_platform, '__proto__'), false);
		assert.equal(Object.getPrototypeOf(globalThis.__uws_dev_platform), Object.prototype);
	}
	async function checkConstrainedPlatform() {
		const sealed = scenario === 'platform-constrained-sealed-noop';
		const readonly = scenario === 'platform-constrained-readonly' || sealed;
		const setter = scenario.endsWith('-setter');
		const setterAdded = scenario.endsWith('-add-setter');
		const setterRemoved = scenario.endsWith('-remove-setter');
		const fixed = (readonly && !sealed) || scenario === 'platform-constrained-fixed-setter';
		const cleanup = scenario === 'platform-constrained-cleanup';
		const source = value => `const probe = globalThis[${JSON.stringify(key)}];
const value = ${JSON.stringify(value)};
export function init({ platform }) {
	if (!probe.retained) {
		${fixed ? "Object.defineProperty(platform, 'constrainedCounter', { value: 1, writable: true, enumerable: true, configurable: false });" : setter ? `probe.oldValue = 1; Object.defineProperty(platform, 'constrainedCounter', { get: () => probe.oldValue, ${setterAdded ? '' : 'set: value => { probe.oldValue = value; },'} enumerable: true, configurable: true });` : 'platform.constrainedCounter = 1; platform.constrainedExtra = 1;'}
		${cleanup ? 'platform.constrainedPool = probe.pool = { closed: false };' : ''}
		probe.retained = platform;
		${fixed ? '' : sealed ? 'Object.seal(platform);' : 'Object.preventExtensions(platform);'}
	}
	probe.events.push({ name: 'init:end', value });
}
${cleanup ? "export function shutdown({ platform }) { if (value === 'first') { probe.pool.closed = true; delete platform.constrainedPool; probe.cleanupDeleted = platform.constrainedPool === undefined; } }" : ''}
function snapshot() {
	const platform = probe.retained;
	return ${readonly || setter ? "{ value: platform.constrainedCounter }" : "{ has: 'constrainedCounter' in platform, extraKeys: Reflect.ownKeys(platform).includes('constrainedExtra'), keys: Reflect.ownKeys(platform).includes('constrainedCounter'), own: Object.hasOwn(platform, 'constrainedCounter') }"};
}
export function open(ws) { ws.send(JSON.stringify(snapshot())); }
export function authenticate() { return Response.json(snapshot()); }
`;
		writeFileSync(route, `export function GET() {
	const probe = globalThis[${JSON.stringify(key)}];
	const platform = probe.retained;
	const shared = globalThis.__uws_dev_platform;
	${scenario === 'platform-constrained-fixed-setter' ? `let threw = false;
	try { Object.defineProperty(shared, 'constrainedCounter', { get: () => 100, configurable: true }); } catch (error) { if (!(error instanceof TypeError)) throw error; threw = true; }
	return Response.json({ threw, value: platform.constrainedCounter, descriptor: Object.getOwnPropertyDescriptor(platform, 'constrainedCounter') });` : setter ? `probe.currentValue = 100;
	Object.defineProperty(shared, 'constrainedCounter', { get: () => probe.currentValue, ${setterRemoved ? 'set: undefined,' : 'set(value) { probe.setterReceiver = this === platform; probe.currentValue = value; },'} enumerable: true, configurable: true });
	const before = platform.constrainedCounter;
	let threw = false;
	try { platform.constrainedCounter = 200; } catch (error) { if (!(error instanceof TypeError)) throw error; threw = true; }
	return Response.json({ before, value: platform.constrainedCounter, shared: shared.constrainedCounter, receiver: probe.setterReceiver ?? false, old: probe.oldValue ?? 1, threw });` : readonly ? `shared.constrainedCounter = 100;
	const before = platform.constrainedCounter;
	const noops = [];
	for (const descriptor of [{ enumerable: true }, { writable: true }]) { Object.defineProperty(platform, 'constrainedCounter', descriptor); noops.push(platform.constrainedCounter); }
	Object.defineProperty(platform, 'constrainedCounter', { writable: false });
	const descriptor = Object.getOwnPropertyDescriptor(platform, 'constrainedCounter');
	return Response.json({ before, value: platform.constrainedCounter, shared: shared.constrainedCounter, descriptor: descriptor.value, writable: descriptor.writable, noops });` : `delete shared.constrainedCounter; delete shared.constrainedExtra;
	${cleanup ? "delete shared.constrainedPool; Reflect.ownKeys(platform); probe.readded = Reflect.set(shared, 'constrainedPool', { closed: false });" : ''}
	return Response.json({ has: 'constrainedCounter' in platform, extraKeys: Reflect.ownKeys(platform).includes('constrainedExtra'), keys: Reflect.ownKeys(platform).includes('constrainedCounter'), own: Object.hasOwn(platform, 'constrainedCounter') });`}
}
`);
		writeFileSync(hooks, source('first'));
		await start();
		await until(() => saw('init:end', 'first'), 'Initial constrained platform setup');
		if (!cleanup) {
			await save(hooks, source('second'));
			await until(() => saw('init:end', 'second'), 'Replacement constrained platform setup');
		}
		// Except in the cleanup case, the route runs after a reload: the platform
		// kept by the first init is retired and stays separate from the current
		// platform, which received copies of its custom properties.
		const response = await probeRoute(origin);
		assert.equal(response.status, 200, await response.clone().text());
		assert.deepEqual(await response.json(), scenario === 'platform-constrained-fixed-setter'
			? { threw: false, value: 1, descriptor: { value: 1, writable: true, enumerable: true, configurable: false } } : setter
			? { before: 1, value: setterAdded ? 1 : 200, shared: 100, receiver: false, old: setterAdded ? 1 : 200, threw: setterAdded } : readonly
			? { before: 1, value: 1, shared: 100, descriptor: 1, writable: false, noops: [1, 1] }
			: { has: !cleanup, extraKeys: !cleanup, keys: !cleanup, own: !cleanup }, 'A retired platform must stay separate from the current platform');
		if (cleanup) {
			assert.equal(probe.readded, false, 'Deleted keys cannot be re-added to the shared nonextensible platform');
			await save(hooks, source('second'));
			await until(() => saw('init:end', 'second'), 'Replacement after constrained cleanup');
			assert.equal(probe.pool.closed, true, 'Cleanup can retain its resource explicitly after a shared deletion');
			assert.equal(probe.cleanupDeleted, true, 'Explicit cleanup deletion must preserve the absent shared property');
		}
		const expected = scenario === 'platform-constrained-fixed-setter' ? { value: 1 } : setter ? { value: setterAdded ? 1 : 200 } : readonly ? { value: 1 } : { has: !cleanup, extraKeys: !cleanup, keys: !cleanup, own: !cleanup };
		const { ws, body } = await connect();
		assert.deepEqual(body, expected);
		ws.terminate();
		const auth = await fetch(origin + '/__ws/auth', { method: 'POST', headers: { Origin: origin }, signal: AbortSignal.timeout(5000) });
		assert.equal(auth.status, 200);
		assert.deepEqual(await auth.json(), expected);
	}
	async function platformState(expected) {
		const { ws, body } = await connect();
		assert.equal(body.value, expected);
		ws.terminate();
		const response = await probeRoute(origin);
		assert.equal(response.status, 200, await response.clone().text());
		const http = await response.json();
		assert.equal(http.depth, body.depth, 'HTTP and WebSocket must see the same platform depth');
		assert.equal(http.poolOwner, body.poolOwner);
		assert.equal(http.poolClosed, body.poolClosed);
		return { body, http };
	}
	async function checkPlatform() {
		probe.inherited = [];
		probe.wrapperHits = 0;
		probe.foreignHits = 0;
		writeFileSync(route, `export function GET({ platform }) {
	const probe = globalThis[${JSON.stringify(key)}];
	probe.wrapperHits = 0;
	probe.foreignHits = 0;
	platform.publish('lifecycle-proof', 'message');
	return Response.json({ hits: probe.wrapperHits, foreignHits: probe.foreignHits, depth: platform.platformDepth ?? null,
		poolOwner: platform.platformPool?.owner, poolClosed: platform.platformPool?.closed,
		initOnly: platform.platformInitOnly, accessor: platform.platformAccessor, handoff: platform.platformHandoff });
}
`);
		writeFileSync(hooks, platformHandler('first'));
		await start();
		if (scenario === 'platform-init-throw') {
			await until(() => saw('shutdown:end', 'first'), 'Failed initialization cleanup');
			await assert.rejects(connect());
			await save(hooks, platformHandler('second'));
			await until(() => saw('init:end', 'second'), 'Replacement after failed initialization');
			const current = await platformState('second');
			assert.equal(current.http.depth, 1);
			assert.equal(current.http.hits, 1);
			assert.equal(probe.inherited[1].pool, undefined);
			assert.equal(probe.inherited[1].marker, undefined, 'Properties a failed init created must not carry over');
			assert.equal(current.http.handoff, 'first', 'Successful cleanup writes must survive failed initialization');
			assert.ok(probe.diagnostics.some(message => message.includes('Platform initialization failed')));
			return;
		}
		if (scenario === 'platform-init-timeout') {
			await until(() => probe.releaseInit, 'Paused initialization');
			const abandoned = probe.platform;
			await save(hooks, platformHandler('second'));
			await until(() => saw('init:end', 'second'), 'Replacement after init timeout', 38000);
			const current = await platformState('second');
			assert.equal(current.http.depth, 1, 'Timed-out init must replace the shared platform with fresh primitives');
			assert.equal(current.http.hits, 1);
			assert.equal(probe.inherited[1].pool, undefined);
			assert.ok(probe.diagnostics.some(message => message.includes('WebSocket init hook did not finish')));
			assert.notEqual(globalThis.__uws_dev_platform, abandoned);
			assert.equal(await abandoned.checkSubscribe({ getUserData: () => ({}) }, 'abandoned'), 'INTERNAL_ERROR', 'A platform abandoned after an init deadline must deny unowned sockets');
			probe.releaseInit();
			await until(() => saw('shutdown:end', 'first'), 'Late init cleanup');
			assert.equal(probe.resources[0].closed, true);
			assert.equal(probe.resources[1].closed, false);
			const after = await platformState('second');
			assert.equal(after.http.depth, 1);
			assert.equal(after.http.hits, 1);
			assert.equal(after.http.handoff, undefined);
			return;
		}
		const first = await platformState('first');
		assert.equal(first.http.depth, 1);
		assert.equal(first.http.hits, 1);
		if (scenario === 'platform-cleanup') {
			for (const [previous, value] of [['first', 'second'], ['second', 'third'], ['third', 'fourth']]) {
				await save(hooks, platformHandler(value));
				await until(() => saw('init:end', value), 'Replacement platform initialization');
				const current = await platformState(value);
				assert.equal(current.http.depth, 1, 'Shutdown must restore the previous depth before the next init');
				assert.equal(current.http.hits, 1, 'Shutdown must remove the previous publish wrapper');
				assert.equal(current.http.handoff, previous, 'Successful shutdown writes must survive retirement');
				const inherited = probe.inherited.find(entry => entry.value === value);
				assert.equal(inherited.pool, undefined, 'The next init must not inherit a closed pool deleted by shutdown');
				assert.equal(inherited.marker, undefined, 'Properties an earlier init created must not carry over');
				assert.equal(probe.resources.at(-2).closed, true);
			}
		} else {
			const foreign = scenario.startsWith('platform-foreign');
			const activeForeign = scenario === 'platform-foreign-active';
			const replaceShared = () => {
				const shared = globalThis.__uws_dev_platform;
				shared.publish = () => { probe.foreignHits++; return 0; };
				shared.platformDepth = 40;
				shared.platformPool = probe.foreignPool = { owner: 'foreign', closed: false };
				Object.defineProperty(shared, 'platformInitOnly', { value: 'foreign', writable: false, enumerable: false, configurable: false });
				Object.defineProperty(shared, 'platformAccessor', { get: () => 'foreign', enumerable: false, configurable: true });
				shared.platformHandoff = 'foreign';
			};
			if (activeForeign) {
				replaceShared();
				const active = await platformState('first');
				assert.equal(active.body.poolOwner, 'foreign', 'Active reads must see shared changes');
				assert.equal(Object.getOwnPropertyDescriptor(probe.platform, 'platformPool').value.owner, 'foreign');
				assert.equal('platformHandoff' in probe.platform, true);
				assert.ok(Reflect.ownKeys(probe.platform).includes('platformHandoff'));
			}
			await save(hooks, platformHandler('second', { passive: foreign }));
			if (foreign) {
				await until(() => probe.releaseShutdown, 'Paused shutdown');
				if (!activeForeign) replaceShared();
				probe.releaseShutdown();
			}
			await until(() => saw('init:end', 'second'), 'Replacement platform initialization', 38000);
			const current = await platformState('second');
			assert.equal(current.http.depth, foreign ? null : 1, 'Properties an earlier init created must not carry over, also when other code or a failed cleanup left them');
			assert.equal(current.http.hits, foreign ? 0 : 1, 'Built-in methods must start fresh on the next platform');
			if (foreign) {
				assert.equal(current.http.foreignHits, 0, 'A built-in replaced by other code must not carry over');
				assert.equal(current.http.poolOwner, undefined, 'Cleanup deletes the actual shared pool');
				assert.equal(probe.foreignPool.closed, true, 'Ordinary cleanup sees the actual shared resource');
				assert.equal(probe.resources[0].closed, false, 'Application cleanup must retain a resource explicitly if another writer replaces it');
				// Keys the first init created stay behind with its platform, also when
				// other code redefined them; a key only other code created carries over.
				assert.equal(current.http.initOnly, undefined);
				assert.equal(current.http.accessor, undefined);
				assert.equal(current.http.handoff, 'foreign', 'A key other code created must carry over');
				assert.equal(Object.getOwnPropertyDescriptor(globalThis.__uws_dev_platform, 'platformInitOnly'), undefined);
				assert.equal(Object.getOwnPropertyDescriptor(globalThis.__uws_dev_platform, 'platformAccessor'), undefined);
			} else {
				assert.equal(probe.inherited[1].pool, undefined, 'Properties an earlier init created must not carry over, also after a failed cleanup');
				assert.equal(probe.inherited[1].marker, undefined);
				if (scenario === 'platform-throw') assert.equal(probe.resources[0].closed, false);
			}
			if (scenario === 'platform-timeout') {
				assert.equal(probe.diagnostics.filter(message => message.includes(shutdownDeadlineId)).length, 1);
				assert.ok(!probe.diagnostics.some(message => message.includes('Platform cleanup failed')));
				probe.releaseShutdown();
				await until(() => saw('shutdown:end', 'first'), 'Late platform cleanup');
				assert.equal(probe.resources[0].closed, true, 'Late cleanup must retain the retired pool');
				assert.equal(probe.resources[1].closed, false, 'Late cleanup must not close the replacement pool');
				const after = await platformState('second');
				assert.equal(after.http.depth, 1);
				assert.equal(after.http.hits, 1);
				assert.equal(after.http.handoff, undefined, 'Late shutdown writes must stay isolated');
			} else {
				// The first hook failed. The replacement must shut down normally.
				await close();
				assert.deepEqual(probe.events.filter(event => event.name.startsWith('shutdown:')), [
					{ name: 'shutdown:start', owner: first.body.owner, value: 'first' },
					{ name: 'shutdown:start', owner: current.body.owner, value: 'second' },
					{ name: 'shutdown:end', owner: current.body.owner, value: 'second' }
				]);
				assert.ok(!probe.diagnostics.some(line => line.includes(shutdownDeadlineId)));
				const message = foreign ? 'The handler cannot remove the fixed platformInitOnly' : 'Platform cleanup failed';
				assert.equal(probe.cleanupError?.message, message);
				assert.equal(probe.diagnostics.filter(line => line.includes(shutdownFailureId)).length, 1);
				// Vite prints the original error separately from the diagnostic.
				assert.equal(thrown.length, 1);
				assert.equal(thrown[0], probe.cleanupError);
				assert.deepEqual(probe.diagnostics.filter(line => line.includes(message)), ['[adapter-uws] What was thrown: ' + probe.cleanupError]);
				assert.ok(!probe.diagnostics.some(line => line.includes('Cannot delete property')));
			}
		}
	}

	async function checkSubscriptionOwners() {
		probe.records = {};
		probe.decorations = { subscribe: 0, checkSubscribe: 0, unsubscribe: 0 };
		probe.gates = [];
		probe.unsubscribed = [];
		const source = value => `const probe = globalThis[${JSON.stringify(key)}];
const value = ${JSON.stringify(value)};
const synthetic = { getUserData: () => ({}) };
export async function init({ platform }) {
	const record = probe.records[value] = { platform };
	if (value === 'first') {
		for (const name of ['subscribe', 'checkSubscribe', 'unsubscribe']) {
			const native = platform[name];
			platform[name] = function(...args) { probe.decorations[name]++; return native.apply(this, args); };
		}
	}
	record.initGate = await platform.checkSubscribe(synthetic, 'init-owner');
	probe.events.push({ name: 'init:end', value });
}
export async function shutdown({ platform }) {
	probe.records[value].shutdownGate = await platform.checkSubscribe(synthetic, 'shutdown-owner');
}
export async function subscribe(ws, topic) {
	probe.gates.push({ value, topic });
	if (topic === 'await-owner') await new Promise(resolve => { probe.releaseGate = resolve; probe.releases.push(resolve); });
	return value === 'first' || topic === 'live-topic';
}
export function unsubscribe(ws, topic) { probe.unsubscribed.push({ value, topic }); }
export async function open(ws, { platform }) {
	Object.assign(probe.records[value], { ws, wsPlatform: platform });
	const subscribed = await platform.subscribe(ws, 'owned-topic');
	ws.send(JSON.stringify({ value, subscribed }));
}
export async function close(ws, { platform, subscriptions }) {
	if (value !== 'first') return;
	await new Promise(resolve => { probe.releaseClose = resolve; probe.releases.push(resolve); });
	probe.oldCloseGate = await platform.checkSubscribe(ws, 'old-close');
	probe.ownedAtClose = subscriptions.has('owned-topic');
	const before = platform.closedWsAborts;
	probe.oldCloseUnsubscribed = platform.unsubscribe(ws, 'owned-topic');
	probe.closeAborts = platform.closedWsAborts - before;
	probe.closeComplete = true;
}
export function authenticate({ platform }) {
	probe.records[value].auth = platform;
	return Response.json({ value });
}
`;
		writeFileSync(route, `export async function GET({ platform }) {
	const probe = globalThis[${JSON.stringify(key)}];
	const first = probe.records.first;
	const second = probe.records.second;
	const synthetic = { getUserData: () => ({}) };
	const detached = first.auth.checkSubscribe;
	return Response.json({
		staleReceiverNewSocket: await first.auth.checkSubscribe(second.ws, 'new-socket'),
		staleSubscribeNewSocket: await first.auth.subscribe(second.ws, 'denied-topic'),
		detachedNewSocket: await detached(second.ws, 'detached-new'),
		newReceiverOldSocket: await second.auth.checkSubscribe(first.ws, 'old-socket'),
		oldSynthetic: await first.auth.checkSubscribe(synthetic, 'synthetic-old'),
		newSynthetic: await second.auth.checkSubscribe(synthetic, 'synthetic-new'),
		httpCurrent: await platform.checkSubscribe(synthetic, 'http-current'),
		newSocketSubscribed: second.ws.isSubscribed('denied-topic'),
		separate: first.platform !== second.platform && Object.getPrototypeOf(platform) === second.platform
	});
}
`);
		const authenticate = async value => {
			const response = await fetch(origin + '/__ws/auth', { method: 'POST', headers: { Origin: origin }, signal: AbortSignal.timeout(5000) });
			assert.equal(response.status, 200);
			assert.deepEqual(await response.json(), { value });
		};
		const removeLive = async value => {
			const { ws, auth } = probe.records[value];
			assert.equal(await auth.subscribe(ws, 'live-topic'), null);
			assert.equal(ws.isSubscribed('live-topic'), true);
			// Even through a retained platform, the socket selects the unsubscribe hook.
			assert.equal(probe.records.first.auth.unsubscribe(ws, 'live-topic'), true);
			assert.equal(ws.isSubscribed('live-topic'), false);
			assert.equal(auth.unsubscribe(ws, 'live-topic'), false);
		};
		writeFileSync(hooks, source('first'));
		await start();
		await until(() => saw('init:end', 'first'), 'Initial subscription owner');
		const first = await connect();
		assert.deepEqual(first.body, { value: 'first', subscribed: null });
		await authenticate('first');
		await removeLive('first');
		assert.deepEqual(probe.unsubscribed, [{ value: 'first', topic: 'live-topic' }]);
		const waiting = probe.records.first.auth.checkSubscribe(probe.records.first.ws, 'await-owner');
		await until(() => probe.releaseGate, 'Paused old authorization');
		await save(hooks, source('second'));
		await until(() => saw('init:end', 'second') && probe.releaseClose, 'Replacement and delayed old close');
		const second = await connect();
		assert.deepEqual(second.body, { value: 'second', subscribed: 'FORBIDDEN' });
		await authenticate('second');
		await removeLive('second');
		probe.releaseGate();
		assert.equal(await waiting, null, 'An awaiting gate must keep the owner selected before it awaited');
		probe.releaseClose();
		await until(() => probe.closeComplete, 'Old close ownership');
		assert.equal(probe.oldCloseGate, null);
		assert.deepEqual(probe.gates.filter(gate => gate.topic === 'old-close'), [{ value: 'first', topic: 'old-close' }]);
		assert.equal(probe.ownedAtClose, true);
		assert.equal(probe.oldCloseUnsubscribed, false);
		assert.equal(probe.closeAborts, 1);
		assert.deepEqual(probe.unsubscribed, [
			{ value: 'first', topic: 'live-topic' },
			{ value: 'second', topic: 'live-topic' }
		]);
		assert.equal(probe.records.first.initGate, null);
		assert.equal(probe.records.first.shutdownGate, null);
		assert.equal(probe.records.second.initGate, 'FORBIDDEN');
		const response = await probeRoute(origin);
		assert.equal(response.status, 200, await response.clone().text());
		// Sockets stay with the hooks of the instance that accepted them; any other
		// socket checked through a retired instance's platform is denied.
		assert.deepEqual(await response.json(), { staleReceiverNewSocket: 'FORBIDDEN', staleSubscribeNewSocket: 'FORBIDDEN', detachedNewSocket: 'FORBIDDEN', newReceiverOldSocket: null, oldSynthetic: 'INTERNAL_ERROR', newSynthetic: 'FORBIDDEN', httpCurrent: 'FORBIDDEN', newSocketSubscribed: false, separate: true });
		for (const name of Object.keys(probe.decorations)) assert.ok(probe.decorations[name] > 0, name + ' decoration must remain visible on its own platform');
		assert.notEqual(probe.records.first.auth.subscribe, probe.records.second.wsPlatform.subscribe, 'A decoration the next init does not install must not reach the next platform');
		second.ws.terminate();
	}

	async function checkResetPlatform() {
		probe.records = {};
		probe.wrapperHits = 0;
		const generation = scenario === 'platform-reset-generation';
		const otherPlugin = scenario === 'platform-reset-global';
		const source = value => `const probe = globalThis[${JSON.stringify(key)}];
const value = ${JSON.stringify(value)};
const resource = { value, closed: false };
let captured;
export async function init({ platform }) {
	if (value === 'third') {
		probe.thirdSawLateCleanupDeadline = probe.diagnostics.some(message => message.includes(${JSON.stringify(shutdownDeadlineId)}));
	}
	captured = platform;
	probe.records[value] = { platform, resource };
	if (value === 'first') {
		platform.applicationPool = resource;
		Object.defineProperty(platform, 'applicationGetter', { get() { probe.getterReads = (probe.getterReads ?? 0) + 1; return resource; }, configurable: true });
		Object.defineProperty(platform, 'applicationFixed', { value: resource });
		Object.setPrototypeOf(platform, { applicationPrototype: resource });
	}
	if (!probe.wrapped) {
		probe.wrapped = true;
		const publish = platform.publish;
		platform.publish = (...args) => { probe.wrapperHits++; return publish(...args); };
		platform.applicationGuard = 'installed once';
	}
	platform.currentMarker = value;
	${generation && value === 'first' ? 'await new Promise(resolve => { probe.releaseInit = resolve; probe.releases.push(resolve); });' : ''}
	probe.events.push({ name: 'init:end', value });
}
export async function shutdown({ platform }) {
	probe.events.push({ name: 'shutdown:start', value });
	if (value === 'first') {
		await new Promise(resolve => { probe.releaseShutdown = resolve; probe.releases.push(resolve); });
		resource.closed = true;
		platform.applicationPool = resource;
		platform.currentMarker = 'late';
		platform.lateOnly = true;
	}
	probe.events.push({ name: 'shutdown:end', value });
}
const snapshot = () => ({ value, marker: captured.currentMarker, guard: captured.applicationGuard ?? null });
export function open(ws) { ws.send(JSON.stringify(snapshot())); }
export function authenticate() { return Response.json(snapshot()); }
`;
		writeFileSync(route, `export function GET({ platform }) {
	const probe = globalThis[${JSON.stringify(key)}];
	probe.wrapperHits = 0;
	platform.publish('lifecycle-proof', 'message');
	const shared = globalThis.__uws_dev_platform;
	return Response.json({ marker: platform.currentMarker, guard: platform.applicationGuard ?? null, hits: probe.wrapperHits,
		pool: 'applicationPool' in shared, getter: Object.hasOwn(shared, 'applicationGetter'), fixed: Object.hasOwn(shared, 'applicationFixed'),
		late: 'lateOnly' in shared, nativePrototype: Object.getPrototypeOf(shared) === Object.prototype });
}
`);
		writeFileSync(hooks, source('first'));
		await start();
		await until(() => generation ? probe.releaseInit : saw('init:end', 'first'), 'First platform generation');
		const expired = probe.records.first.platform;
		await save(hooks, source('second'));
		if (!generation) await until(() => probe.releaseShutdown, 'Paused shutdown before reset');
		const foreignResource = { closed: false };
		expired.applicationPool = foreignResource;
		let foreignPlatform;
		if (otherPlugin) {
			const { default: uws } = await import(pathToFileURL(resolve(fixture, 'node_modules/svelte-adapter-uws/src/vite.js')));
			uws();
			foreignPlatform = globalThis.__uws_dev_platform;
			foreignPlatform.currentMarker = 'another plugin';
		}
		await until(() => saw('init:end', 'second'), 'Fresh platform after actual deadline', 38000);
		const current = probe.records.second.platform;
		assert.notEqual(current, expired);
		assert.equal(Object.getPrototypeOf(current), Object.prototype);
		for (const key of ['applicationPool', 'applicationGetter', 'applicationFixed', 'applicationGuard', 'applicationPrototype']) assert.equal(key in current, false, 'Deadline reset must not copy custom state or closures');
		assert.equal(probe.getterReads, undefined, 'Reset must not evaluate application getters');
		assert.equal(foreignResource.closed, false);
		assert.equal(probe.wrapped, true, 'External once guards survive the exceptional reset');
		assert.ok(probe.diagnostics.some(message => message.includes('Dev platform state was reset') && message.includes('Restart the dev process')));
		const check = async value => {
			const { ws, body } = await connect();
			assert.deepEqual(body, { value, marker: value, guard: null });
			ws.terminate();
			const response = await probeRoute(origin);
			assert.equal(response.status, 200, await response.clone().text());
			assert.deepEqual(await response.json(), { marker: otherPlugin ? 'another plugin' : value, guard: null, hits: 0, pool: false, getter: false, fixed: false, late: false, nativePrototype: true });
			const auth = await fetch(origin + '/__ws/auth', { method: 'POST', headers: { Origin: origin }, signal: AbortSignal.timeout(5000) });
			assert.equal(auth.status, 200);
			assert.deepEqual(await auth.json(), body);
		};
		await check('second');
		if (generation) {
			probe.releaseInit();
			await until(() => probe.releaseShutdown, 'Late init cleanup started');
			await save(hooks, source('third'));
			await until(() => saw('init:end', 'third'), 'Replacement after queued late cleanup deadline', 38_000);
			assert.equal(probe.thirdSawLateCleanupDeadline, true, 'Replacement init must begin after the late cleanup deadline');
			assert.equal(saw('shutdown:end', 'first'), false, 'The fixture must keep the retired cleanup pending past its deadline');
			assert.notEqual(probe.records.third.platform, current, 'Each handler instance must get its own platform');
			assert.equal(globalThis.__uws_dev_platform, probe.records.third.platform, 'A retired epoch deadline must not reset the newer epoch');
			await check('third');
		}
		if (otherPlugin) assert.equal(globalThis.__uws_dev_platform, foreignPlatform, 'An older plugin deadline must not replace another plugin platform');
		probe.releaseShutdown();
		await until(() => saw('shutdown:end', 'first'), 'Late cleanup completion');
		assert.equal(probe.records.first.resource.closed, true);
		const live = generation ? probe.records.third.platform : current;
		assert.equal(live.currentMarker, generation ? 'third' : 'second');
		assert.equal(live.lateOnly, undefined);
		await check(generation ? 'third' : 'second');
	}

	async function until(check, label, timeout = 10000) {
		const deadline = Date.now() + timeout;
		let last;
		while (Date.now() < deadline) {
			try { const result = await check(); if (result) return result; } catch (error) { last = error; }
			await delay(20);
		}
		throw new Error(label + ' timed out' + (last ? ': ' + last.message : ''));
	}
	async function bounded(promise, label, timeout = 38000) {
		let timer;
		try { return await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out')), timeout); })]); }
		finally { clearTimeout(timer); }
	}
	async function save(file, text, observe = true) {
		const before = probe.edits;
		writeFileSync(file + '.next', text);
		renameSync(file + '.next', file);
		if (observe) await until(() => probe.edits > before, 'Observed save');
	}
	async function start() {
		if (!listenPort) {
			const reservation = createNetServer();
			await new Promise((resolve, reject) => {
				reservation.once('error', reject);
				reservation.listen(0, '127.0.0.1', resolve);
			});
			listenPort = reservation.address().port;
			await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
		}
		server = await createServer({
			...(configFile ? { configFile } : {}),
			// The port can be taken between the reservation and Vite's bind.
			server: { host: '127.0.0.1', port: listenPort },
			plugins: [{ name: 'observe-lifecycle-proof', enforce: 'post',
				handleHotUpdate() { probe.edits++; }, hotUpdate: { order: 'post', handler() { probe.edits++; } }
			}, {
				// Another plugin's HMR choices: one that filters the handler's
				// dependency update to no modules, and one that assigns its own
				// environment update coordinator, replacing or wrapping the adapter's.
				name: 'composed-hmr-plugin',
				handleHotUpdate({ file }) {
					if (scenario === 'dependency-filtered' && resolve(file) === dependency) return [];
				},
				configureServer(vite) {
					if (!vite.environments || !scenario.startsWith('coordinator-')) return;
					const runUpdates = (server, update) => Promise.all(Object.values(server.environments).map(environment => update(environment)));
					const previous = vite.config.server.hotUpdateEnvironments;
					vite.config.server.hotUpdateEnvironments = scenario === 'coordinator-replaced'
						? runUpdates
						: async (server, update) => { probe.wrappedCoordinator = (probe.wrappedCoordinator ?? 0) + 1; return previous ? previous(server, update) : runUpdates(server, update); };
				}
			}, {
				// A coordinator assigned before the adapter's, which must keep running.
				name: 'earlier-coordinator', enforce: 'pre',
				configureServer(vite) {
					if (!vite.environments || scenario !== 'coordinator-chained') return;
					vite.config.server.hotUpdateEnvironments = async (server, update) => {
						probe.earlierCoordinator = (probe.earlierCoordinator ?? 0) + 1;
						return Promise.all(Object.values(server.environments).map(environment => update(environment)));
					};
				}
			}, {
				// On Vite 5, holds the watcher event for the handler file until an
				// unrelated update has been broadcast, which puts that broadcast
				// between the handler's file event and Vite's own update for it.
				name: 'interleave-handler-events',
				configureServer(vite) {
					if (vite.environments) return;
					const hot = vite.hot ?? vite.ws;
					const send = hot.send;
					hot.send = function (...args) {
						if (args[0]?.type === 'full-reload' || args[0]?.type === 'update') probe.broadcasts = (probe.broadcasts ?? 0) + 1;
						return send.apply(this, args);
					};
				},
				async watchChange(id, change) {
					const interleave = probe.interleave;
					if (!interleave || resolve(id) !== resolve(hooks)) return;
					probe.interleave = null;
					const before = probe.broadcasts ?? 0;
					interleave(change.event);
					await until(() => (probe.broadcasts ?? 0) > before, 'Unrelated broadcast before the handler update');
					// Long enough for any reload that broadcast starts to finish importing
					// before Vite goes on to invalidate the handler file.
					await delay(400);
					probe.interleaved = (probe.interleaved ?? 0) + 1;
				}
			}]
		});
		await server.listen();
		// Without a handler file yet, the watched source directory is what reports its creation.
		const watchedHooks = existsSync(hooks) && !discoveryScenario ? basename(hooks) : null;
		await until(() => Object.entries(server.watcher.getWatched()).some(([directory, files]) => resolve(directory) === resolve(fixture, 'src') && (!watchedHooks || files.includes(watchedHooks))), 'Handler watcher registration');
		await delay(150);
		probeRoute.resetCold();
		origin = 'http://127.0.0.1:' + server.httpServer.address().port;
	}
	function connect() {
		const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: { Origin: origin } });
		sockets.add(ws);
		ws.on('error', () => {});
		return bounded(new Promise((resolveResult, reject) => {
			ws.once('unexpected-response', (_request, response) => {
				response.resume();
				reject(new Error('WebSocket admission returned ' + response.statusCode));
			});
			ws.once('error', reject);
			ws.on('message', data => {
				const body = JSON.parse(data.toString());
				if (body.type !== 'welcome') resolveResult({ ws, body });
			});
		}), 'WebSocket admission', 5000).finally(() => { if (ws.readyState !== WebSocket.OPEN) ws.terminate(); });
	}
	// A WebSocket the server accepts, without waiting for a handler's message.
	function admitted() {
		const ws = new WebSocket(origin.replace('http:', 'ws:') + '/ws', { headers: { Origin: origin } });
		sockets.add(ws);
		ws.on('error', () => {});
		return bounded(new Promise((resolveResult, reject) => {
			ws.once('unexpected-response', (_request, response) => { response.resume(); reject(new Error('WebSocket admission returned ' + response.statusCode)); });
			ws.once('open', () => { ws.terminate(); resolveResult(true); });
		}), 'WebSocket admission', 5000);
	}
	async function healthy(expected) {
		const { ws, body } = await connect();
		assert.equal(body.value, expected);
		assert.equal(body.initialized, true);
		assert.equal(body.resourceOwner, body.owner, 'The active handler must see its own initialized resource');
		assert.equal(body.resourceClosed, false, 'Old cleanup must not close the replacement resource');
		const response = await probeRoute(origin);
		assert.equal(response.status, 200, await response.clone().text());
		assert.deepEqual(await response.json(), body.state, 'HTTP and WebSocket must share one state object');
		const auth = await fetch(origin + '/__ws/auth', {
			method: 'POST', headers: { Origin: origin, 'x-requested-with': 'XMLHttpRequest' }, signal: AbortSignal.timeout(5000)
		});
		assert.equal(auth.status, 200);
		assert.deepEqual(await auth.json(), body);
		ws.terminate();
		return body;
	}
	async function eventuallyHealthy(expected, timeout = 12000) {
		return until(() => healthy(expected), 'Healthy handler ' + expected, timeout);
	}
	const saw = (name, value) => probe.events.some(event => event.name === name && event.value === value);
	async function close() {
		for (const socket of sockets) socket.terminate();
		await bounded(server?.close(), 'Server close');
		server = null;
	}
	async function restart() {
		for (const socket of sockets) socket.terminate();
		await bounded(server.restart(), 'Server restart');
		probeRoute.resetCold();
		origin = 'http://127.0.0.1:' + server.httpServer.address().port;
	}
	try {
		mkdirSync(routeDir);
		writeFileSync(route, "import { state } from '../../lifecycle-proof-state.js';\nexport function GET() { return Response.json(state); }\n");
		writeFileSync(dependency, stateSource('shared'));
		if (scenario === 'metrics-reload') {
			if (vite5) {
				const configSource = originalKitConfig.toString();
				assert.ok(configSource.includes("websocket: { handler: 'src/hooks.ws.js' }"));
				writeFileSync(kitConfig, configSource.replace("websocket: { handler: 'src/hooks.ws.js' }", "websocket: { handler: 'src/hooks.ws.js', metrics: './src/metrics.js' }"));
			}
			const registrySource = value => 'export default { id: crypto.randomUUID(), value: ' + JSON.stringify(value) + ', count: 0 };\n';
			writeFileSync(metricsFile, registrySource('first'));
			writeFileSync(hooks, "import registry from './metrics.js';\n" + handler('handler')
				.replace('captured = platform;', "if (platform.metrics !== registry) throw new Error('Handler and platform registries differ');\ncaptured = platform;")
				.replace('resourceClosed: captured?.ownedResource?.closed', 'resourceClosed: captured?.ownedResource?.closed, registry: captured?.metrics'));
			const metricsRoute = "import registry from '../../metrics.js';\nexport function GET() { const current = globalThis.__uws_dev_platform.metrics; registry.count++; return Response.json({ registry, current, same: registry === current }); }\n";
			writeFileSync(route, metricsRoute);
			await start();
			async function shared(expected) {
				const { ws, body } = await connect();
				try {
					const response = await probeRoute(origin);
					assert.equal(response.status, 200);
					const view = await response.json();
					assert.equal(view.same, true, 'HTTP import and current platform must share the registry');
					assert.equal(view.registry.value, expected);
					assert.equal(body.registry.id, view.registry.id, 'WebSocket and HTTP must share the registry');
					const auth = await fetch(origin + '/__ws/auth', { method: 'POST', headers: { Origin: origin, 'x-requested-with': 'XMLHttpRequest' }, signal: AbortSignal.timeout(5000) });
					assert.equal(auth.status, 200);
					assert.deepEqual((await auth.json()).registry, view.registry, 'An HTTP registry write must be visible through authentication');
					return body;
				} finally { ws.terminate(); }
			}
			const first = await until(() => shared('first'), 'Initial metrics graph');
			await save(metricsFile, registrySource('second'));
			const second = await until(() => shared('second'), 'Replacement metrics graph');
			assert.notEqual(second.registry.id, first.registry.id);
			await save(route, metricsRoute + '\n// Reload this route.\n');
			await until(() => shared('second'), 'Metrics graph after route reload');
			console.log('Metrics graph sharing passed on Vite ' + version);
			return;
		}
		// A fixture whose Kit config names the handler has no auto-discovery.
		const kitHandler = "websocket: { handler: 'src/hooks.ws.js' }";
		const kitNamesHandler = originalKitConfig?.toString().includes(kitHandler) ?? false;
		if (scenario === 'handler-created') {
			if (kitNamesHandler) writeFileSync(kitConfig, originalKitConfig.toString().replace(kitHandler, 'websocket: {}'));
			unlinkSync(hooks);
			await start();
			const synthetic = { getUserData: () => ({}) };
			assert.equal(await globalThis.__uws_dev_platform.checkSubscribe(synthetic, 'no-handler'), null, 'Without a handler file checks must allow');
			await save(hooks, handler('first'), false);
			await eventuallyHealthy('first');
			assert.equal(probe.events.filter(event => event.name === 'init:end').length, 1, 'A created handler must initialize once');
			console.log('Lifecycle recovery passed on Vite ' + version + ': ' + scenario);
			return;
		}
		if (scenario === 'dependency-filtered' || scenario.startsWith('coordinator-')) {
			writeFileSync(hooks, handler('first'));
			await start();
			const first = await eventuallyHealthy('first');
			await save(dependency, stateSource('edited'));
			const current = await until(async () => { const body = await healthy('first'); return body.state.value === 'edited' && body; }, 'Handler following the dependency edit', 15000);
			assert.notEqual(current.owner, first.owner);
			assert.deepEqual([...probe.active], [current.owner]);
			if (scenario !== 'coordinator-replaced' && scenario.startsWith('coordinator-')) assert.ok(probe.wrappedCoordinator > 0, 'The wrapping coordinator must run');
			if (scenario === 'coordinator-chained') assert.ok(probe.earlierCoordinator > 0, 'A coordinator assigned before the adapter must still run');
			console.log('Lifecycle recovery passed on Vite ' + version + ': ' + scenario);
			return;
		}
		if (discoveryScenario) {
			if (kitNamesHandler) writeFileSync(kitConfig, originalKitConfig.toString().replace(kitHandler, 'websocket: {}'));
			if (scenario === 'handler-renamed') {
				writeFileSync(discoveredJs, handler('first'));
				await start();
				const first = await eventuallyHealthy('first');
				// A rename reaches the watcher as a deletion and a creation.
				renameSync(discoveredJs, discoveredTs);
				const renamed = await until(async () => { const body = await healthy('first'); return body.owner !== first.owner && body; }, 'Renamed handler', 15000);
				assert.ok(saw('shutdown:end', 'first'));
				assert.deepEqual([...probe.active], [renamed.owner], 'Only the renamed handler may stay initialized');
			} else if (scenario === 'handler-renamed-back') {
				// Pins rediscovery across a rename and back: each rename switches to
				// the file now present and retires the other instance. The stale
				// runner module of a re-created path is pinned by
				// handler-discovered-recreated; the saves between the renames here
				// already reload the runner.
				writeFileSync(discoveredJs, handler('first'));
				await start();
				await eventuallyHealthy('first');
				renameSync(discoveredJs, discoveredTs);
				await until(async () => (await healthy('first')) && probe.active.size === 1 && saw('shutdown:end', 'first'), 'Renamed handler', 15000);
				await save(discoveredTs, handler('second'), false);
				await eventuallyHealthy('second', 15000);
				// Back under the name it was first loaded from, with new content.
				renameSync(discoveredTs, discoveredJs);
				const back = await until(async () => { const body = await healthy('second'); return probe.active.has(body.owner) && probe.active.size === 1 && saw('shutdown:end', 'second') && body; }, 'Handler renamed back', 15000);
				// The watcher folds a write that follows a rename too closely into it.
				await delay(300);
				await save(discoveredJs, handler('third'), false);
				const third = await eventuallyHealthy('third', 15000);
				assert.notEqual(third.owner, back.owner);
				assert.deepEqual([...probe.active], [third.owner]);
			} else if (scenario === 'handler-discovered-recreated') {
				writeFileSync(discoveredJs, handler('first'));
				await start();
				const first = await eventuallyHealthy('first');
				unlinkSync(discoveredJs);
				await until(() => probe.events.some(event => event.name === 'shutdown:end' && event.owner === first.owner) && probe.active.size === 0, 'Deleted handler shutdown', 15000);
				const synthetic = { getUserData: () => ({}) };
				assert.equal(await globalThis.__uws_dev_platform.checkSubscribe(synthetic, 'deleted'), null, 'A deleted discovered handler must leave checks as without a handler');
				await admitted();
				// The same path again, with different code: the new code is served.
				await save(discoveredJs, handler('second'), false);
				const second = await eventuallyHealthy('second', 15000);
				assert.notEqual(second.owner, first.owner);
				assert.equal(probe.events.filter(event => event.name === 'load' && event.value === 'first').length, 1, 'The deleted code must not be evaluated again');
				assert.deepEqual([...probe.active], [second.owner]);
			} else {
				if (existsSync(discoveredJs)) unlinkSync(discoveredJs);
				writeFileSync(discoveredTs, handler('first'));
				await start();
				await eventuallyHealthy('first');
				// A candidate with higher precedence takes over, as it would in the build.
				await save(discoveredJs, handler('second'), false);
				const second = await eventuallyHealthy('second');
				assert.ok(existsSync(discoveredTs));
				assert.deepEqual([...probe.active], [second.owner]);
			}
			console.log('Lifecycle recovery passed on Vite ' + version + ': ' + scenario);
			return;
		}
		if (scenario.startsWith('handler-recreated')) {
			// A discovered handler that is deleted leaves the server as a fresh
			// start without one; a configured one fails closed until it returns.
			const discovered = !kit3 && !kitNamesHandler;
			// Interleaved, an unrelated route edit lands between the handler file
			// event and Vite's own update for it.
			const interleaved = scenario.endsWith('-interleaved');
			const routeSource = readFileSync(route, 'utf8');
			const touchRoute = edit => { writeFileSync(route + '.next', routeSource + '// ' + edit + '\n'); renameSync(route + '.next', route); };
			writeFileSync(hooks, handler('first'));
			await start();
			const first = await eventuallyHealthy('first');
			const synthetic = { getUserData: () => ({}) };
			if (interleaved && vite5) probe.interleave = touchRoute;
			unlinkSync(hooks);
			if (interleaved && !vite5) touchRoute('deleted');
			await until(() => probe.events.some(event => event.name === 'shutdown:end' && event.owner === first.owner), 'Deleted handler shutdown');
			// An update processed before the deletion reaches the SSR graph can
			// still evaluate the cached source once; the deletion then retires it.
			const deletedAnswer = discovered ? null : 'INTERNAL_ERROR';
			if (interleaved) await until(async () => probe.active.size === 0 && await globalThis.__uws_dev_platform.checkSubscribe(synthetic, 'deleted') === deletedAnswer, 'Deleted handler retirement');
			assert.equal(await globalThis.__uws_dev_platform.checkSubscribe(synthetic, 'deleted'), deletedAnswer, discovered ? 'A deleted discovered handler must leave checks as without a handler' : 'A deleted configured handler must fail closed');
			assert.equal(probe.active.size, 0, 'No handler instance may stay initialized after its file is deleted');
			if (discovered) await admitted();
			else await assert.rejects(connect(), /returned 500/);
			if (interleaved && vite5) probe.interleave = touchRoute;
			await save(hooks, handler('second'), false);
			if (interleaved && !vite5) touchRoute('created');
			const second = await eventuallyHealthy('second');
			assert.notEqual(second.owner, first.owner);
			if (interleaved && vite5) await until(() => probe.interleaved === 2, 'Both handler file events held behind an unrelated broadcast');
			assert.equal(probe.events.filter(event => event.name === 'init:end' && event.value === 'second').length, 1, 'A recreated handler must initialize once');
			assert.deepEqual([...probe.active], [second.owner]);
			console.log('Lifecycle recovery passed on Vite ' + version + ': ' + scenario);
			return;
		}
		if (scenario === 'configured-handler-created') {
			// Fixtures that configure their handler path use it; the others
			// discover theirs and get a plugin option naming a new file.
			let file = hooks;
			if (kit3 || kitNamesHandler) unlinkSync(hooks);
			else {
				configureAlternateHandler();
				file = alternate;
			}
			await start();
			const synthetic = { getUserData: () => ({}) };
			assert.equal(await globalThis.__uws_dev_platform.checkSubscribe(synthetic, 'missing'), 'INTERNAL_ERROR', 'A missing configured handler must fail closed');
			await save(file, handler('first'), false);
			await eventuallyHealthy('first');
			await save(file, handler('second'));
			await eventuallyHealthy('second');
			unlinkSync(file);
			await until(() => saw('shutdown:end', 'second') && probe.active.size === 0, 'Deleted handler shutdown');
			await until(() => probe.diagnostics.some(message => message.includes('Create the configured handler file')), 'Missing configured handler advice');
			assert.equal(await globalThis.__uws_dev_platform.checkSubscribe(synthetic, 'deleted'), 'INTERNAL_ERROR', 'A deleted handler must fail closed');
			await assert.rejects(connect(), /returned 500/);
			await save(file, handler('third'), false);
			const third = await eventuallyHealthy('third');
			for (const value of ['first', 'second', 'third']) {
				assert.equal(probe.events.filter(event => event.name === 'init:end' && event.value === value).length, 1, value + ' must initialize once');
			}
			assert.deepEqual([...probe.active], [third.owner]);
			console.log('Lifecycle recovery passed on Vite ' + version + ': ' + scenario);
			return;
		}
		if (scenario.startsWith('platform-')) {
			if (scenario === 'platform-subscription-owner') await checkSubscriptionOwners();
			else if (scenario.startsWith('platform-reset-')) await checkResetPlatform();
			else if (scenario === 'platform-proto-resource') await checkPrototypeResource();
			else if (scenario.startsWith('platform-constrained')) await checkConstrainedPlatform();
			else if (scenario.startsWith('platform-persistent')) await checkPersistentPlatform();
			else await checkPlatform();
			console.log('Platform lifecycle passed on Vite ' + version + ': ' + scenario);
			return;
		}
		if (scenario === 'dependency-syntax') writeFileSync(dependency, 'export const state = { ;\n');
		if (scenario === 'dependency-created') unlinkSync(dependency);
		if (scenario === 'dependency-transitive-created') writeFileSync(dependency, "export { state } from './lifecycle-proof-missing.js';\n");
		const pendingImport = scenario.startsWith('finite-import') || scenario.startsWith('pending-') || scenario === 'unresolved-import';
		const pendingInit = scenario.startsWith('hung-init');
		const pendingShutdown = scenario.startsWith('hung-shutdown');
		let firstHandler = handler('first', { pendingImport, rejectImport: scenario.endsWith('-rejection'), pendingInit, pendingShutdown, shutdownDelay: scenario === 'async-restart' ? 300 : 0 });
		if (scenario === 'live-exports') firstHandler = firstHandler
			.replace('export function authenticate() { return Response.json(snapshot()); }', "export let authenticate = () => new Response('before init', { status: 401 });")
			.replace("event('init:end');", "authenticate = () => Response.json(snapshot());\nevent('init:end');");
		writeFileSync(hooks, firstHandler);
		await start();
		if (scenario === 'live-exports') {
			await healthy('first');
			console.log('Live hook exports passed on Vite ' + version);
			return;
		}
		if (scenario === 'close-before-shutdown' || scenario === 'close-deadline') {
			const { ws, body } = await connect();
			ws.pause();
			await save(hooks, handler('second'));
			await delay(150);
			assert.equal(saw('shutdown:start', 'first'), false, 'Shutdown must wait for the retired socket close callback');
			if (scenario === 'close-before-shutdown') ws.resume();
			await until(() => saw('init:end', 'second'), 'Replacement after socket close', 8000);
			const closeIndex = probe.events.findIndex(event => event.name === 'close' && event.owner === body.owner);
			const shutdownIndex = probe.events.findIndex(event => event.name === 'shutdown:start' && event.owner === body.owner);
			assert.ok(closeIndex >= 0 && shutdownIndex > closeIndex, 'The old close hook must finish before its shutdown begins');
			assert.equal(probe.events[closeIndex].code, scenario === 'close-deadline' ? 1006 : 1012, 'An unresponsive client is terminated with 1006; one that answers closes with 1012');
			assert.equal(probe.events[closeIndex].resourceClosed, false);
			assert.equal(probe.events[closeIndex].resourceOwner, body.owner);
			assert.equal(probe.events[closeIndex].lock, body.owner);
			// A closed socket stays with the hooks that accepted it, whichever
			// platform asks; a socket the retired instance never accepted is denied.
			const accepted = probe.accepted.get(body.owner);
			const synthetic = { getUserData: () => ({}) };
			assert.equal(await accepted.platform.checkSubscribe(accepted.ws, 'old-owner'), 'OWNER-first');
			assert.equal(await globalThis.__uws_dev_platform.checkSubscribe(accepted.ws, 'old-owner'), 'OWNER-first');
			assert.equal(await accepted.platform.checkSubscribe(synthetic, 'retired'), 'INTERNAL_ERROR', 'A retired platform cannot authorize sockets it did not accept');
			assert.equal(await globalThis.__uws_dev_platform.checkSubscribe(synthetic, 'current'), 'OWNER-second');
			ws.resume();
			await eventuallyHealthy('second');
			assert.equal(probe.events.filter(event => event.name === 'close' && event.owner === body.owner).length, 1);
			console.log('Socket close ownership passed on Vite ' + version + ': ' + scenario);
			return;
		}
		if (['dependency-syntax', 'dependency-created', 'dependency-transitive-created'].includes(scenario)) {
			await assert.rejects(connect());
			await save(scenario === 'dependency-transitive-created' ? missing : dependency, stateSource('fixed'), false);
			const current = await eventuallyHealthy('first');
			assert.equal(current.state.value, 'fixed');
		} else if (scenario === 'unresolved-dependency') {
			const first = await healthy('first');
			await save(dependency, stateSource('pending', true));
			await until(() => probe.releaseImport, 'Unresolved dependency import');
			await delay(150);
			await save(dependency, stateSource('fixed'));
			await until(() => probe.events.some(event => event.name === 'init:end' && event.owner !== first.owner), 'Replacement initialization without the old dependency', 3000);
			const current = await healthy('first');
			assert.equal(current.state.value, 'fixed');
			await delay(1500);
			assert.equal((await healthy('first')).state.id, current.state.id, 'The replacement graph must stay shared while the old dependency is unresolved');
		} else if (scenario === 'unresolved-import') {
			await until(() => probe.releaseImport, 'Unresolved startup import');
			await delay(150);
			await save(hooks, handler('second'));
			await until(() => saw('init:end', 'second'), 'Replacement initialization without the old import', 3000);
			await healthy('second');
			assert.equal(saw('init:start', 'first'), false);
		} else if (scenario.startsWith('finite-import')) {
			await until(() => probe.releaseImport, 'Pending startup import');
			await delay(150);
			await save(hooks, handler('second'));
			probe.releaseImport();
			await eventuallyHealthy('second');
			assert.equal(saw('init:start', 'first'), false, 'The superseded import must never initialize');
			await delay(150);
			await save(hooks, handler('third'));
			await eventuallyHealthy('third');
		} else if (scenario.startsWith('direct-import') || scenario.startsWith('dependency-import')) {
			await healthy('first');
			const dependencyEdit = scenario.startsWith('dependency-import');
			await save(dependencyEdit ? dependency : hooks, dependencyEdit
				? stateSource('pending', true, scenario.endsWith('-rejection'))
				: handler('second', { pendingImport: true, rejectImport: scenario.endsWith('-rejection') }));
			await until(() => probe.releaseImport, 'Pending replacement import');
			await delay(150);
			await save(dependencyEdit ? dependency : hooks, dependencyEdit ? stateSource('fixed') : handler('third'));
			probe.releaseImport();
			const current = await eventuallyHealthy(dependencyEdit ? 'first' : 'third');
			if (dependencyEdit) assert.equal(current.state.value, 'fixed');
			await delay(150);
			await save(hooks, handler('fourth'));
			await eventuallyHealthy('fourth');
		} else if (scenario === 'pending-restart' || scenario === 'pending-handler-switch') {
			await until(() => probe.releaseImport, 'Pending startup import');
			const release = probe.releaseImport;
			await server.watcher.close();
			if (scenario === 'pending-handler-switch') {
				writeFileSync(alternate, handler('second'));
				// Switch the handler where the fixture names it: the adapter option
				// when its Kit config has one, as naming it twice must agree.
				const kitSource = originalKitConfig?.toString() ?? '';
				if (kitSource.includes("websocket: { handler: 'src/hooks.ws.js' }")) {
					writeFileSync(kitConfig, kitSource.replace("websocket: { handler: 'src/hooks.ws.js' }", "websocket: { handler: 'src/lifecycle-proof-alternate.js' }"));
				} else {
					configureAlternateHandler();
				}
			} else writeFileSync(hooks, handler('second'));
			await restart();
			release();
			await eventuallyHealthy('second');
		} else if (scenario === 'pending-recreate') {
			await until(() => probe.releaseImport, 'Pending startup import');
			const release = probe.releaseImport;
			await close();
			writeFileSync(hooks, handler('second'));
			await start();
			release();
			await eventuallyHealthy('second');
			await close();
			writeFileSync(hooks, handler('third'));
			await start();
			await eventuallyHealthy('third');
		} else if (scenario === 'async-restart') {
			const first = await healthy('first');
			await save(config, originalConfig.toString() + '\n// Restart lifecycle configuration.\n', false);
			await until(() => probe.events.some(event => event.name === 'init:end' && event.owner !== first.owner), 'Configuration restart initialization');
			probeRoute.resetCold();
			origin = 'http://127.0.0.1:' + server.httpServer.address().port;
			const current = await eventuallyHealthy('first');
			assert.notEqual(current.owner, first.owner);
			const shutdown = probe.events.findIndex(event => event.name === 'shutdown:end' && event.owner === first.owner);
			const init = probe.events.findIndex(event => event.name === 'init:start' && event.owner === current.owner);
			assert.ok(shutdown >= 0 && init > shutdown, 'Replacement init must await the previous asynchronous shutdown');
		} else {
			await until(() => saw('init:start', 'first'), 'Initial initialization');
			if (pendingShutdown) await healthy('first');
			if (scenario.endsWith('-save')) {
				// A hung hook may retain external resources; this test tracks ordering separately.
				if (pendingShutdown) probe.lock = null;
				await save(hooks, handler('second'));
				await eventuallyHealthy('second', 38000);
			} else if (scenario.endsWith('-restart')) {
				await server.watcher.close();
				writeFileSync(hooks, handler('second'));
				if (pendingShutdown) probe.lock = null;
				await restart();
				await eventuallyHealthy('second');
			} else {
				await close();
			}
			if (scenario === 'hung-shutdown-save') {
				probe.releaseShutdown();
				await until(() => saw('shutdown:end', 'first'), 'Late shutdown cleanup');
				const oldOwner = probe.events.find(event => event.name === 'init:start' && event.value === 'first').owner;
				assert.equal(probe.resources.find(resource => resource.owner === oldOwner)?.closed, true, 'Reflected cleanup must close the retired resource');
				assert.ok(probe.reflection.keys.includes('oldMarker'));
				assert.equal(probe.reflection.keys.includes('newMarker'), false, 'Retired ownKeys must exclude replacement properties');
				assert.equal(probe.reflection.hasOld, true);
				assert.equal(probe.reflection.hasNew, false);
				assert.equal(probe.reflection.oldDescriptor.value, oldOwner);
				assert.equal(probe.reflection.oldDescriptor.configurable, false);
				assert.equal(probe.reflection.newDescriptor, undefined);
				await healthy('second');
			}
			if (pendingInit) {
				// A late completion is cleaned up and cannot replace the current owner.
				const currentLock = probe.lock;
				probe.lock = null;
				probe.releaseInit();
				await until(() => saw('shutdown:end', 'first'), 'Late initialization cleanup');
				const oldOwner = probe.events.find(event => event.name === 'init:start' && event.value === 'first').owner;
				assert.equal(probe.resources.find(resource => resource.owner === oldOwner)?.closed, true, 'Late init writes must remain available to its own cleanup');
				probe.lock = currentLock;
				if (server) await eventuallyHealthy('second');
			}
		}
		if (scenario.startsWith('hung-')) {
			const diagnostic = pendingInit ? 'WebSocket init hook did not finish' : shutdownDeadlineId;
			assert.ok(probe.diagnostics.some(message => message.includes(diagnostic)), 'An abandoned hook must have an actionable diagnostic');
		}
		console.log('Lifecycle recovery passed on Vite ' + version + ': ' + scenario);
	} catch (error) {
		console.error('Lifecycle events:', JSON.stringify(probe.events));
		throw error;
	} finally {
		for (const release of probe.releases) release();
		try { await close(); } finally {
			writeFileSync(hooks, originalHooks);
			writeFileSync(config, originalConfig);
			if (originalKitConfig !== null) writeFileSync(kitConfig, originalKitConfig);
			if (scenario === 'metrics-reload') {
				if (originalMetrics === null) { if (existsSync(metricsFile)) unlinkSync(metricsFile); }
				else writeFileSync(metricsFile, originalMetrics);
				if (existsSync(metricsFile + '.next')) unlinkSync(metricsFile + '.next');
			}

			for (const file of created) if (existsSync(file)) unlinkSync(file);
			if (existsSync(routeDir)) rmdirSync(routeDir);
			console.error = originalError;
			delete globalThis[key];
		}
	}
}
