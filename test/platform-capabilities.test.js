import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { assertPlatformContract, definePlatformContract, INVALID_PLATFORM_CONTRACT, PLATFORM_ACTIVATION_FAILED, PLATFORM_CONTRACT, TEST_PLATFORM_CONTRACT } from '../src/platform-contract.js';
import { createTestServer } from '../src/testing.js';
import { connectRealClient } from './helpers/real-runtime.js';

let server;
let client;
afterEach(async () => { client?.close(); await server?.close(); client = null; server = null; });
const define = members => definePlatformContract({ schemaVersion: 1, adapter: 'example-adapter', members });

it('validates a positive alternate contract without inferring an adapter from absent methods', () => {
	const contract = define({ publish: { kind: 'function', context: 'worker' }, traceContext: { kind: 'object|null', context: 'worker' } });
	let calls = 0;
	const platform = { publish() { calls++; }, traceContext: null };
	expect(() => assertPlatformContract(platform, contract, { context: 'worker' })).not.toThrow();
	expect(calls).toBe(0);
	for (const name of ['batch', 'publishBatched', 'request', 'requestTopic']) expect(name in platform).toBe(false);
	expect(() => assertPlatformContract(platform, PLATFORM_CONTRACT, { context: 'worker' })).toThrow(/batch: missing function/);
	expect(Object.isFrozen(contract)).toBe(true);
	expect(Object.isFrozen(contract.members)).toBe(true);
	expect(Object.isFrozen(contract.members.publish)).toBe(true);
});

it('aggregates failures in name order without exposing values or getter exceptions', () => {
	const contract = define({ z: { kind: 'string', context: 'worker' }, b: { kind: 'function', context: 'worker' }, a: { kind: 'object|null', context: 'worker' } });
	let calls = 0;
	const source = { b: 'private-token', get a() { calls++; throw new Error('secret exception'); } };
	expect(() => assertPlatformContract(source, contract, { context: 'worker' })).toThrow(
		'Platform activation failed for example-adapter (worker): a: unreadable; expected object|null; b: expected function; z: missing string. Supply the complete platform or the explicit contract declared by its adapter.'
	);
	expect(calls).toBe(1);
});

it('checks inherited worker members in connection context and keeps getter receivers live', () => {
	const contract = define({ connections: { kind: 'number', context: 'worker' }, requestId: { kind: 'string', context: 'connection' } });
	let reads = 0;
	const base = { count: 2, get connections() { reads++; return this.count; } };
	expect(() => assertPlatformContract(base, contract, { context: 'worker' })).not.toThrow();
	const connection = Object.assign(Object.create(base), { count: 3, requestId: 'one' });
	expect(() => assertPlatformContract(connection, contract, { context: 'connection' })).not.toThrow();
	connection.count = 'private';
	expect(() => assertPlatformContract(connection, contract, { context: 'connection' })).toThrow(/connections: expected number/);
	expect(reads).toBe(3);
	delete connection.requestId;
	expect(() => assertPlatformContract(connection, contract, { context: 'connection' })).toThrow(/requestId: missing string/);
});

it.each([
	{ schemaVersion: 2, adapter: 'example', members: {} },
	{ schemaVersion: 1, adapter: 'private token', members: {} },
	{ schemaVersion: 1, adapter: 'example', members: { send: { kind: 'callable', context: 'worker' } } },
	{ schemaVersion: 1, adapter: 'example', members: { send: { kind: 'function', context: 'request' } } },
	{ schemaVersion: 1, adapter: 'example', members: { send: { kind: 'function', context: 'worker', extra: true } } },
	{ schemaVersion: 1, adapter: 'example', get members() { throw new Error('must not read getter'); } }
])('rejects invalid schema before probing platform values: %#', contract => {
	let probes = 0;
	const platform = new Proxy({}, { get() { probes++; }, has() { probes++; } });
	expect(() => assertPlatformContract(platform, contract, { context: 'worker' })).toThrow(/^Invalid platform contract:/);
	expect(probes).toBe(0);
});

it('validates every advertised test-server member on worker and real connection platforms', async () => {
	server = await createTestServer({ handler: {
		init({ platform }) { assertPlatformContract(platform, TEST_PLATFORM_CONTRACT, { context: 'worker' }); },
		open(ws, { platform }) {
			assertPlatformContract(platform, TEST_PLATFORM_CONTRACT, { context: 'connection' });
			platform.send(ws, 'contract', 'ready', { requestId: platform.requestId });
		}
	} });
	expect(() => assertPlatformContract(server.platform, PLATFORM_CONTRACT, { context: 'worker' })).toThrow(
		'Platform activation failed for svelte-adapter-uws (worker): onPressure: missing function; onPublishRate: missing function. Supply the complete platform or the explicit contract declared by its adapter. ' +
		'If a package such as svelte-adapter-uws-extensions wrapped the platform, update it together with the adapter.'
	);
	client = await connectRealClient(server.wsUrl);
	const answer = await client.waitFor(frame => frame?.event === 'ready');
	expect(answer?.parsed.data.requestId).toEqual(expect.any(String));
});

it('accepts a callable metrics registry where the contract declares an object', async () => {
	const instrument = () => ({ inc() {}, set() {}, observe() {} });
	const registry = Object.assign(function metricsRegistry() {}, {
		counter: instrument, gauge: instrument, histogram: instrument, serialize: () => ''
	});
	const seen = [];
	server = await createTestServer({ metrics: registry, handler: {
		init({ platform }) {
			assertPlatformContract(platform, TEST_PLATFORM_CONTRACT, { context: 'worker' });
			seen.push(typeof platform.metrics);
		},
		open(ws, { platform }) {
			assertPlatformContract(platform, TEST_PLATFORM_CONTRACT, { context: 'connection' });
			platform.send(ws, 'contract', 'ready', { metrics: typeof platform.metrics });
		}
	} });
	client = await connectRealClient(server.wsUrl);
	const answer = await client.waitFor(frame => frame?.event === 'ready');
	expect(answer?.parsed.data.metrics).toBe('function');
	expect(seen).toEqual(['function']);
	// A primitive still fails the object requirement.
	expect(() => assertPlatformContract({ metrics: 1 }, define({ metrics: { kind: 'object|null', context: 'worker' } }), { context: 'worker' }))
		.toThrow(/metrics: expected object\|null/);
	// A plain object does not satisfy a function requirement.
	expect(() => assertPlatformContract({ publish: {} }, define({ publish: { kind: 'function', context: 'worker' } }), { context: 'worker' }))
		.toThrow(/publish: expected function/);
});

for (const canonical of [PLATFORM_CONTRACT, TEST_PLATFORM_CONTRACT]) {
	it.each(['missing', 'kind', 'context'])('refuses a reduced reserved contract before probing: ' + canonical.adapter + ' %s', change => {
		const members = { ...canonical.members, publish: { ...canonical.members.publish } };
		if (change === 'missing') delete members.publish;
		else if (change === 'kind') members.publish.kind = 'object';
		else members.publish.context = 'connection';
		let probes = 0;
		const source = new Proxy({}, { get() { probes++; }, has() { probes++; } });
		expect(() => assertPlatformContract(source, { ...canonical, members }, { context: 'worker' })).toThrow(/^Invalid platform contract: reserved adapter .* requires canonical member declarations: publish/);
		expect(probes).toBe(0);
	});
}

it('runs the documented wrapper and preserves live getters, method receivers and explicit association', () => {
	const markdown = readFileSync(new URL('../docs/platform-contract.md', import.meta.url), 'utf8');
	const blocks = [...markdown.matchAll(/```js\n([\s\S]*?)```/g)].map(match => match[1].replace(/^export /gm, ''));
	expect(blocks).toHaveLength(2);
	const result = execFileSync(process.execPath, ['--input-type=module', '-e', blocks.join('\n') + `
const source = { value: 1, publish() { return this.value; }, get traceContext() { return this.value ? { version: this.value } : null; } };
const wrapped = forwardPlatform(source, contract, 'worker');
source.value = 2;
const published = wrapped.platform.publish();
const context = wrapped.platform.traceContext;
source.value = 0;
console.log(JSON.stringify({ associated: wrapped.contract === contract, published, context, cleared: wrapped.platform.traceContext }));
`], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' });
	expect(JSON.parse(result)).toEqual({ associated: true, published: 2, context: { version: 2 }, cleared: null });
});

it('gives both failure kinds a stable code and the activation error its failures', () => {
	let invalid;
	try { definePlatformContract({ schemaVersion: 2, adapter: 'example', members: {} }); } catch (error) { invalid = error; }
	expect(invalid).toBeInstanceOf(TypeError);
	expect(invalid.code).toBe(INVALID_PLATFORM_CONTRACT);
	let activation;
	const contract = define({ b: { kind: 'function', context: 'worker' }, a: { kind: 'number', context: 'worker' }, c: { kind: 'string', context: 'worker' } });
	try { assertPlatformContract({ b: 1, get a() { throw new Error('secret'); } }, contract, { context: 'worker' }); } catch (error) { activation = error; }
	expect(activation).toBeInstanceOf(TypeError);
	expect(activation).toMatchObject({ code: PLATFORM_ACTIVATION_FAILED, adapter: 'example-adapter', context: 'worker' });
	expect(activation.failures).toEqual([
		{ member: 'a', problem: 'unreadable', expected: 'number' },
		{ member: 'b', problem: 'wrong-kind', expected: 'function' },
		{ member: 'c', problem: 'missing', expected: 'string' }
	]);
	expect(Object.isFrozen(activation.failures) && Object.isFrozen(activation.failures[0])).toBe(true);
	expect(JSON.stringify(activation.failures)).not.toContain('secret');
});

it('does not count Object.prototype members as platform capabilities', () => {
	const contract = define({ toString: { kind: 'function', context: 'worker' }, hasOwnProperty: { kind: 'function', context: 'worker' } });
	expect(() => assertPlatformContract({}, contract, { context: 'worker' })).toThrow('toString: missing function');
	expect(() => assertPlatformContract(() => {}, define({ call: { kind: 'function', context: 'worker' } }), { context: 'worker' })).toThrow('call: missing function');
	// An own or inherited non-built-in definition still counts.
	const base = { toString() { return 'platform'; }, hasOwnProperty() { return true; } };
	expect(() => assertPlatformContract(Object.create(base), contract, { context: 'worker' })).not.toThrow();
});

it('reserves the whole svelte-adapter-uws namespace and refuses malformed names', () => {
	for (const adapter of ['svelte-adapter-uws/vite', 'svelte-adapter-uws/testing/extra', 'svelte-adapter-uws/', 'example//x', '/example', 'Example']) {
		expect(() => definePlatformContract({ schemaVersion: 1, adapter, members: {} }), adapter).toThrow(/^Invalid platform contract:/);
	}
	for (const adapter of ['@scope/adapter', '@scope/adapter/testing', 'svelte-adapter-bunserve', 'svelte-adapter-uws-extensions']) {
		expect(() => definePlatformContract({ schemaVersion: 1, adapter, members: {} }), adapter).not.toThrow();
	}
});

it('returns an already defined declaration as is, without validating it again', () => {
	expect(definePlatformContract(PLATFORM_CONTRACT)).toBe(PLATFORM_CONTRACT);
	const own = define({ publish: { kind: 'function', context: 'worker' } });
	expect(definePlatformContract(own)).toBe(own);
	// A copy is not a declaration this module produced: it is validated afresh.
	expect(definePlatformContract({ ...own })).not.toBe(own);
});

it('refuses to generate an optional Platform member as a required capability', () => {
	const root = fileURLToPath(new URL('../', import.meta.url));
	const temp = mkdtempSync(join(root, 'test', '.generate-'));
	try {
		cpSync(join(root, 'src'), join(temp, 'src'), { recursive: true });
		mkdirSync(join(temp, 'scripts'));
		for (const script of ['generate-platform-contract.js', 'source-equivalence.js']) {
			cpSync(join(root, 'scripts', script), join(temp, 'scripts', script));
		}
		const declaration = readFileSync(join(temp, 'src', 'index.d.ts'), 'utf8');
		const marker = 'export interface Platform {';
		expect(declaration.split(marker)).toHaveLength(2);
		writeFileSync(join(temp, 'src', 'index.d.ts'), declaration.replace(marker, marker + '\n\tmaybeLater?(): void;'));
		const run = spawnSync(process.execPath, ['scripts/generate-platform-contract.js', '--check'], { cwd: temp, encoding: 'utf8' });
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain('Platform member maybeLater is optional; define its contract policy in the generator.');
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}, 60000);

it('does not read a metrics getter, because the first read turns the metrics on', () => {
	const contract = define({ metrics: { kind: 'object', context: 'worker' } });
	const check = platform => () => assertPlatformContract(platform, contract, { context: 'worker' });
	let reads = 0;
	const platform = { get metrics() { reads++; return {}; } };
	const wrapper = { get metrics() { return platform.metrics; } };
	const forward = new Proxy({}, { has: (_target, name) => name in platform, get: (_target, name) => platform[name] });
	for (const source of [platform, Object.create(platform), wrapper, new Proxy(platform, {}), forward]) check(source)();
	expect(reads).toBe(0);
	expect(check({})).toThrow('metrics: missing object');
	expect(check({ metrics: 'text' })).toThrow('metrics: expected object');
	expect(check({ set metrics(registry) {} })).toThrow('metrics: expected object');
});

it('accepts a forwarding Proxy through its has trap, except for built-in prototype names', () => {
	const source = { publish() { return 'sent'; } };
	const forward = new Proxy({}, { has: (_target, name) => name in source, get: (_target, name) => source[name] });
	expect(() => assertPlatformContract(forward, define({ publish: { kind: 'function', context: 'worker' } }), { context: 'worker' })).not.toThrow();
	expect(() => assertPlatformContract(forward, define({ batch: { kind: 'function', context: 'worker' } }), { context: 'worker' })).toThrow('batch: missing function');
	// A has trap that claims everything cannot satisfy a name Object.prototype carries.
	const claimsAll = new Proxy({}, { has: () => true, get: () => () => {} });
	expect(() => assertPlatformContract(claimsAll, define({ toString: { kind: 'function', context: 'worker' } }), { context: 'worker' })).toThrow('toString: missing function');
});
