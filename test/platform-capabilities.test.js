import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { assertPlatformContract, definePlatformContract, PLATFORM_CONTRACT, TEST_PLATFORM_CONTRACT } from '../src/platform-contract.js';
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
		'Platform activation failed for svelte-adapter-uws (worker): onPressure: missing function; onPublishRate: missing function. Supply the complete platform or the explicit contract declared by its adapter.'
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
