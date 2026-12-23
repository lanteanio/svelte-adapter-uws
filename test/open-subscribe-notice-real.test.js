import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { markSideEffectHooks, registerPrefixSubscribeGate, trackedSubscribe } from '../src/subscriptions.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { connectRealClient, freePort, hasUWS } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import adapter from '../src/index.js';
import { variantOut } from './fixture/variants.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const EVENT = 'runtime.subscription.open';
const REFUSED = 'runtime.subscription.ungranted';
const UNHELD = 'runtime.subscription.snapshot-unheld';
const SINGLE = { type: 'subscribe', topic: 'user:2' };
const BATCH = { type: 'subscribe-batch', topics: ['user:2'] };

async function ask(client, frame, ref) {
	client.send({ ...frame, ref });
	return (await client.waitFor((f) => f?.topic === 'user:2' && f.ref === ref, 5000))?.parsed.type;
}

describe.skipIf(!hasUWS)('the open-subscription notice of a built app', () => {
	async function run(variant, env = {}, frames = [], watchers = 0) {
		expect(buildFixtureOnce(variant)).toBe(true);
		const port = await freePort();
		const child = spawn(process.execPath, [path.join(fixtureDir, variantOut(variant), 'index.js')], {
			cwd: fixtureDir,
			stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: 'http://127.0.0.1:' + port, ...env }
		});
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		child.stderr.on('data', (chunk) => { output += chunk; });
		try {
			await expect.poll(async () => {
				if (child.exitCode !== null) throw new Error('exited early\n' + output);
				return fetch('http://127.0.0.1:' + port + '/readyz').then((res) => res.status, () => 0);
			}, { timeout: 30000 }).toBe(200);
			// Every worker reports before it becomes ready; leave the pipes a turn.
			await new Promise((resolve) => setTimeout(resolve, env.CLUSTER_WORKERS ? 3000 : 250));
			for (const frame of frames) {
				const client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
				try { expect(await ask(client, frame, 1)).toMatch(/^subscribe/); }
				finally { client.close(); }
			}
			for (let i = 0; i < watchers; i++) {
				const client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
				for (const type of ['presence-snapshot', 'cursor-snapshot']) client.send({ type, topic: 'user:2' });
				await new Promise((resolve) => setTimeout(resolve, 1500));
				client.close();
			}
			if (frames.length) await new Promise((resolve) => setTimeout(resolve, 250));
			const lines = output.split('\n');
			return {
				open: lines.filter(line => line.includes('event=' + EVENT)),
				refused: lines.filter(line => line.includes('event=' + REFUSED)),
				unheld: lines.filter(line => line.includes('event=' + UNHELD)),
				unbounded: lines.filter(line => line.includes('event=runtime.connection.unbounded'))
			};
		} finally {
			const exited = new Promise((resolve) => child.once('exit', resolve));
			child.kill('SIGKILL');
			await exited;
		}
	}

	it('is printed once for public subscriptions, also with several workers', async () => {
		const single = await run('resumeopen');
		expect(single.open).toHaveLength(1);
		expect(single.open[0]).toContain('Check access in subscribeBatch if present, or in subscribe');
		expect(single.open[0]).toContain('websocket.authorizeWireSubscribe to "strict"');
		expect(single.unbounded).toHaveLength(1);
		expect(single.unbounded[0]).toContain('websocket.upgradeAdmission.maxConnections');
		const cluster = await run('resumeopen', { CLUSTER_WORKERS: '3', CLUSTER_MODE: 'acceptor' });
		expect(cluster.open).toHaveLength(1);
		expect(cluster.unbounded).toHaveLength(1);
	}, 400000);

	it('omits the capacity notice when the worker has a live connection ceiling', async () => {
		expect((await run('addresscapacity')).unbounded).toEqual([]);
	}, 400000);

	it('stays silent with WebSockets disabled', async () => {
		expect((await run('noprecompress')).open).toEqual([]);
	}, 400000);

	it.each([['a subscribe hook', 'pagecache', 0], ['armed authorization', 'grant', 0], ['a stated false', 'capwire', 0], ['an upgrade hook and only a plugin hook', 'upgradegrant', 1], ['an upgrade hook with a plugin subscribeBatch masking subscribe', 'mixedsubhooks', 1]])(
		'stays away with %s', async (_what, variant, refused) => {
			const lines = await run(variant, {}, [SINGLE, SINGLE]);
			expect(lines.open).toEqual([]);
			expect(lines.refused).toHaveLength(refused);
		}, 400000);

	it('names the choices once when several workers refuse a client', async () => {
		const { refused } = await run('upgradegrant', { CLUSTER_WORKERS: '3', CLUSTER_MODE: 'acceptor' }, Array(6).fill(BATCH));
		expect(refused).toHaveLength(1);
		for (const choice of ['platform.subscribe(ws, topic)', 'in subscribe', 'set websocket.authorizeWireSubscribe to false']) {
			expect(refused[0]).toContain(choice);
		}
		expect(refused[0]).not.toContain('user:2');
	}, 400000);

	it.each([['one process', {}], ['two workers', { CLUSTER_WORKERS: '2', CLUSTER_MODE: 'acceptor' }]])('says once in %s why a page that only watches stays empty', async (_name, env) => {
		const { unheld } = await run('observermembership', env, [], 4);
		expect(unheld).toHaveLength(1);
		for (const way of ['on(topic)', 'platform.subscribe(ws, topic)']) expect(unheld[0]).toContain(way);
		expect(unheld[0]).not.toContain('user:2');
	}, 400000);
});

const GATE = '@notice/';
const NO_FILE = { handler: undefined };
const upgrade = () => ({ id: 1 });
// The last column is how a client subscription fares: admitted (the default),
// refused without a word on the server, or refused with one warning.
const cases = [
	['no hook at all', {}, {}, 1],
	['an upgrade hook alone', { upgrade }, {}, 0, 'warned'],
	['an upgrade hook and a plugin hook', markSideEffectHooks({ upgrade, subscribe() {} }, ['subscribe']), {}, 0, 'warned'],
	['a plugin hook alone', markSideEffectHooks({ subscribe() {} }, ['subscribe']), {}, 1],
	['an app subscribe masked by a plugin subscribeBatch', { subscribe: () => 'FORBIDDEN', ...markSideEffectHooks({ subscribeBatch: () => ({}) }, ['subscribeBatch']) }, {}, 1],
	['an upgrade hook with an app subscribe masked by a plugin subscribeBatch', { upgrade, subscribe: () => 'FORBIDDEN', ...markSideEffectHooks({ subscribeBatch: () => ({}) }, ['subscribeBatch']) }, {}, 0, 'warned'],
	['an upgrade hook and the option on', { upgrade }, { authorizeWireSubscribe: true }, 0, 'refused'],
	['an upgrade hook and the option stated as false', { upgrade }, { authorizeWireSubscribe: false }, 0],
	['an upgrade hook and authorization armed by init', { upgrade, init: ({ platform }) => { platform.authorizeWireSubscribe(); } }, {}, 0, 'refused'],
	['an upgrade hook and an app hook that refuses', { upgrade, subscribe: () => false }, {}, 0, 'refused'],
	['an upgrade hook and a granted topic', { upgrade, open: (ws, { platform }) => platform.subscribe(ws, 'user:2') }, {}, 0],
	['a plugin subscribe alongside an app subscribeBatch', { ...markSideEffectHooks({ subscribe() {} }, ['subscribe']), subscribeBatch: () => ({}) }, {}, 0],
	['a subscribe hook that allows everything', { subscribe: () => null }, {}, 0],
	['a subscribeBatch hook', { subscribeBatch: () => ({}) }, {}, 0],
	['the option on', {}, { authorizeWireSubscribe: true }, 0, 'refused'],
	['the option stated as false', {}, { authorizeWireSubscribe: false }, 0],
	['authorization armed by init', { init: ({ platform }) => { platform.authorizeWireSubscribe('strict'); } }, {}, 0, 'refused'],
	['a prefix gate registered by init', { init: () => registerPrefixSubscribeGate(GATE, () => null) }, {}, 0]
];

// Pages that show who is in a room: how the application lets one watch, whether
// it then gets both snapshots, is in the list itself, and what the server says.
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const join = (presence) => ({ subscribe: (ws, topic, ctx) => presence.hooks.subscribe(ws, topic, ctx) });
const recording = () => markSideEffectHooks({ subscribe() {} }, ['subscribe'], { observerCheck: true });
const watching = [
	['only watches, with a subscribe hook of the app', join, {}, { warned: 1 }],
	['reads the topic too', join, {}, { reads: true, sees: true, listed: true }],
	['reads the topic too, behind a slow hook', (presence) => ({ async subscribe(...args) { if (!args[2].authorizationOnly) await pause(1300); return presence.hooks.subscribe(...args); } }), {}, { reads: true, sees: true, listed: true }],
	['reads the topic too and is left after a moment', join, {}, { reads: true, sees: true, leaves: true }],
	['reads the topic too and is left before its next snapshot', join, {}, { reads: true, sees: true, asksAgain: true, leaves: true }],
	['reads the topic too and is left with its request on the way', join, {}, { reads: true, sees: null, asksAgain: true, leaves: true }],
	['is left before its subscribe was sent', join, {}, { leaves: true }],
	['is granted the topic', (presence) => ({ upgrade, subscribe: presence.hooks.subscribe, open: (ws, { platform }) => platform.subscribe(ws, 'room') }), {}, { sees: true, listed: true }],
	['is subscribed by a tracked call', (presence) => ({ ...join(presence), open(ws) { trackedSubscribe(ws, 'room'); } }), {}, { sees: true }],
	['watches a public room', recording, {}, { sees: true }],
	['watches a public room behind an upgrade hook', () => ({ upgrade, ...recording() }), { authorizeWireSubscribe: false }, { sees: true }],
	['is subscribed by the socket alone', (presence) => ({ ...join(presence), open(ws) { ws.subscribe('room'); ws.subscribe('__cursor:room'); } }), {}, { warned: 1 }],
	['reads a topic that the hook refuses', () => ({ subscribe: () => 'FORBIDDEN' }), {}, { reads: true }],
	['only watches with the authorization on', join, { authorizeWireSubscribe: true }, {}]
];
for (const surface of ['test server', 'vite dev']) {
	describe.skipIf(surface === 'test server' && !hasUWS)('the open-subscription notice on ' + surface, () => {
		let close = null;
		const marks = ['open-subscribe', 'ungranted-subscribe', 'unheld-snapshot'].map((name) => Symbol.for('adapter-uws.' + name + '-noticed'));
		const unheld = [];
		const events = [];
		const refusals = [];

		async function start(handler, options) {
			for (const mark of marks) delete globalThis[mark];
			events.length = refusals.length = unheld.length = 0;
			setOperationalEventSink((record) => { (record.event === EVENT ? events : record.event === REFUSED ? refusals : record.event === UNHELD ? unheld : []).push(record); });
			if (surface === 'vite dev') {
				const { onAdapter, warn, ...pluginOptions } = options;
				const server = await bootViteDev({
					handler,
					pluginOptions: { allowedOrigins: '*', ...pluginOptions },
					// null is an adapter of ours that does not set the option.
					adapter: onAdapter === undefined ? undefined : adapter({ websocket: onAdapter === null ? true : { authorizeWireSubscribe: onAdapter } }),
					logger: warn && { info() {}, warn, warnOnce() {}, error() {}, clearScreen() {}, hasErrorLogged: () => false, hasWarned: false }
				});
				close = server.close;
				return server.port;
			}
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler, ...options });
			close = () => server.close();
			return server.port;
		}

		afterEach(async () => {
			setOperationalEventSink(null);
			for (const mark of marks) globalThis[mark] = true;
			globalThis[Symbol.for('adapter-uws.prefix-subscribe-gates')]?.delete(GATE);
			await close?.();
			close = null;
		});

		it.each(surface === 'vite dev' ? [
			...cases,
			['the option on for the adapter', {}, { onAdapter: true }, 0, 'refused'],
			['the option strict for the adapter and a subscribe hook', { subscribe: () => null }, { onAdapter: 'strict' }, 0, 'refused'],
			['an upgrade hook and the option stated as false for the adapter', { upgrade }, { onAdapter: false }, 0],
			['the option on for the adapter and off for the plugin', {}, { onAdapter: true, authorizeWireSubscribe: false }, 0],
			['no handler file', {}, NO_FILE, 1],
			['no handler file and the option on', {}, { ...NO_FILE, authorizeWireSubscribe: true }, 0, 'refused'],
			['no handler file and the option stated as false', {}, { ...NO_FILE, authorizeWireSubscribe: false }, 0]
		] : cases)('with %s', async (_name, handler, options, expected, outcome = 'admitted') => {
			const port = await start(handler, options);
			if (expected) await expect.poll(() => events.length, { timeout: 5000 }).toBe(1);
			else await new Promise((resolve) => setTimeout(resolve, 400));
			expect(events).toHaveLength(expected);
			if (expected) expect(events[0]).toMatchObject({ severity: 'warn', component: 'runtime.subscription' });
			const client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
			try {
				for (const frame of [SINGLE, BATCH]) {
					delete globalThis[marks[1]];
					refusals.length = 0;
					for (const ref of [1, 2]) {
						expect(await ask(client, frame, frame.type + ref)).toBe(outcome === 'admitted' ? 'subscribed' : 'subscribe-denied');
					}
					expect(refusals).toHaveLength(Number(outcome === 'warned'));
				}
			} finally { client.close(); }
		});

		it.each(watching)('answers a page that %s', async (_name, app, options, { reads = false, sees = false, listed = false, asksAgain = false, leaves = false, warned = 0 }) => {
			const presence = createPresence({ select: () => ({ id: 'watcher' }) }), cursors = createCursor();
			const port = await start({ ...app(presence), unsubscribe: presence.hooks.unsubscribe, message(ws, ctx) { presence.hooks.message(ws, ctx); cursors.hooks.message(ws, ctx); } }, options);
			const client = await connectRealClient('ws://127.0.0.1:' + port + '/ws');
			const snapshots = () => { for (const type of ['presence-snapshot', 'cursor-snapshot']) client.send({ type, topic: 'room' }); };
			try {
				if (reads) client.send({ type: 'subscribe', topic: 'room', ref: 1 });
				// The bundled stores ask before their page is subscribed, and again after.
				if (!asksAgain) snapshots();
				if (reads) await client.waitFor((f) => f?.type?.startsWith('subscribe') && f.ref === 1, 5000);
				if (reads && sees) snapshots();
				if (leaves) {
					if (sees) for (const topic of ['__presence:room', '__cursor:room']) await client.waitFor((f) => f?.topic === topic, 900);
					// After an answer this recent, both wait for the snapshot limit.
					if (asksAgain) snapshots();
					client.send({ type: 'unsubscribe', topic: 'room' });
				}
				await pause(1400);
				const topics = client.frames.map((raw) => JSON.parse(raw).topic);
				if (sees !== null) for (const topic of ['__presence:room', '__cursor:room']) expect(topics.includes(topic), topic).toBe(sees);
				expect(presence.list('room')).toEqual(listed ? [{ id: 'watcher' }] : []);
				expect(unheld).toHaveLength(warned);
			} finally {
				client.close();
				presence.clear();
				cursors.clear();
			}
		});

		if (surface === 'vite dev') it('says when the plugin replaces the policy of the adapter', async () => {
			const lines = [];
			const warn = (line) => { lines.push(line); };
			await start({}, { onAdapter: true, authorizeWireSubscribe: false, warn });
			await close();
			await start({}, { onAdapter: true, authorizeWireSubscribe: true, warn });
			await close();
			await start({}, { authorizeWireSubscribe: false, warn });
			expect(lines.filter(line => line.includes('authorizeWireSubscribe'))).toEqual([
				expect.stringContaining("uws({ authorizeWireSubscribe: false }) replaces the adapter's websocket.authorizeWireSubscribe: true on the dev server only.")
			]);
		});

		if (surface === 'vite dev') it('says when only the plugin asks for grants', async () => {
			const lines = [];
			const warn = (line) => { lines.push(line); };
			const said = async (options) => {
				lines.length = 0;
				await start({}, { ...options, warn });
				await close();
				return lines.filter(line => line.includes('authorizeWireSubscribe'));
			};
			for (const policy of [true, 'strict']) {
				expect(await said({ onAdapter: null, authorizeWireSubscribe: policy })).toEqual([
					expect.stringMatching(new RegExp(`uws\\(\\{ authorizeWireSubscribe: ${JSON.stringify(policy)} \\}\\) applies to the dev server only\\..*Set the option on the adapter`))
				]);
				// Without an adapter of ours the dev server cannot tell what the build does.
				expect(await said({ authorizeWireSubscribe: policy })).toEqual([]);
				expect(await said({ onAdapter: policy, authorizeWireSubscribe: policy })).toEqual([]);
			}
			expect(await said({ onAdapter: null, authorizeWireSubscribe: false })).toEqual([]);
			expect(await said({ onAdapter: null })).toEqual([]);
		});

		if (surface === 'test server') it('does not guess at the policy of a dynamic handler', async () => {
			const handler = new Proxy({ upgrade: () => ({}) }, {});
			await start(handler, {});
			expect(events).toHaveLength(0);
		});
	});
}
