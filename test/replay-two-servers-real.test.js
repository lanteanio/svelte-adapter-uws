// Replay through a publish-only wrapper while two servers with their own copy
// of the package run in one process. createTestServer and vite dev use the copy
// under src, the built server the one in its build.

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { variantOut } from './fixture/variants.js';
import { createTestServer } from '../src/testing.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { createReplay as otherCopy } from '../src/plugins/replay/server.js?copy';
import { WS_REPLAY_AUTHORITY, replayServers } from '../src/runtime/utils/epoch.js';

const wrappers = {
	'the platform itself': (platform) => platform,
	'a bound publish': (platform) => ({ publish: platform.publish.bind(platform) }),
	'a forwarding publish with its own options': (platform) => ({ publish: (topic, event, data, options) => platform.publish(topic, event, data, { ...options, compress: false }) }),
	'a wrapper with publish and topicEpoch': (platform) => ({ publish: platform.publish.bind(platform), topicEpoch: platform.topicEpoch.bind(platform) })
};

// Wrappers whose frames the buffer cannot follow to a server.
const hiding = {
	'a wrapper that copies the data': (platform) => ({ publish: (topic, event, data, options) => platform.publish(topic, event, { ...data }, options) }),
	'a wrapper that renames the topic': (platform) => ({ publish: (topic, event, data, options) => platform.publish('app:' + topic, event, data, options) }),
	'a publisher without a server': () => ({ publish: () => true })
};

describe.skipIf(!hasUWS)('replay with two servers in one process', () => {
	const servers = {};
	const clients = [];
	let topics = 0;

	const startTestServer = async () => {
		const server = await createTestServer();
		servers['test server'] = { url: server.wsUrl, platform: server.platform, close: () => server.close() };
	};
	beforeAll(async () => {
		await startTestServer();
		let vitePlatform;
		const vite = await bootViteDev({ handler: { open(_ws, ctx) { vitePlatform = ctx.platform; } }, pluginOptions: { allowedOrigins: '*' } });
		servers['vite dev'] = { url: 'ws://127.0.0.1:' + vite.port + '/ws', get platform() { return vitePlatform; }, close: vite.close };
		const runtime = await startRealRuntime();
		const { platform } = await import(pathToFileURL(path.resolve('test/fixture', variantOut('default'), 'handler/platform.js')).href);
		servers['built server'] = { url: runtime.wsUrl, platform, close: () => runtime.stop() };
	}, 400000);
	afterAll(async () => {
		for (const client of clients) client.close();
		for (const server of Object.values(servers)) await server.close();
	});

	/** Subscribe a client, to a fresh topic if none is given, and return its answer. */
	async function subscriber(name, topic = 'two-servers-' + ++topics) {
		const client = await connectRealClient(servers[name].url);
		clients.push(client);
		client.send({ type: 'subscribe', topic, ref: 1 });
		const { epoch } = (await client.waitFor((f) => f?.type === 'subscribed', 5000)).parsed;
		return { topic, client, epoch, platform: servers[name].platform };
	}

	/** Publish two rows and check that the client, the buffer and the server name one epoch. */
	async function expectOneEpoch(name, wrap) {
		const { topic, client, epoch, platform } = await subscriber(name);
		const replay = createReplay();
		const target = wrap(platform);
		for (const data of ['first', 'second']) expect(replay.publish(target, topic, 'row', data).outcome).toBe('committed');
		const last = await client.waitFor((f) => f?.data === 'second', 5000);
		// Dev frames carry a number of their own and no epoch.
		if (name !== 'vite dev') {
			const rows = client.frames.map((raw) => JSON.parse(raw)).filter((f) => f.event === 'row');
			expect(rows.map((f) => [f.data, f.seq, f.epoch])).toEqual([['first', 1, epoch], ['second', 2, epoch]]);
		}
		expect(last).not.toBeNull();
		expect(platform.topicEpoch(topic)).toBe(epoch);
		expect(replay.read(topic, 0, epoch)).toMatchObject({ complete: true, seq: 2, epoch });
		expect(platform[WS_REPLAY_AUTHORITY].forward).toBeUndefined();
	}

	describe.each(['the test server first', 'the built server first'])('%s', (order) => {
		beforeAll(async () => {
			if (order === 'the test server first') return;
			await servers['vite dev'].close();
			await servers['test server'].close();
			delete servers['vite dev'];
			await startTestServer();
		});
		const names = order === 'the test server first' ? ['test server', 'built server', 'vite dev'] : ['test server', 'built server'];
		it.each(names.flatMap((name) => Object.keys(wrappers).map((wrapper) => [name, wrapper])))('gives a client of the %s the epoch of its server through %s', (name, wrapper) => expectOneEpoch(name, wrappers[wrapper]));
		it.each(names.flatMap((name) => Object.keys(hiding).map((wrapper) => [name, wrapper])))('gives the number of a row on the %s out once through %s, after a page load read the epoch', (name, wrapper) => {
			const { platform } = servers[name];
			const inner = hiding[wrapper](platform);
			const sent = {};
			let during = () => {};
			const target = { publish(topic, event, data, options) {
				sent[data.id] = { seq: options.seq, epoch: options.epoch };
				const result = inner.publish(topic, event, data, options);
				during(data.id);
				return result;
			} };
			const publish = (replay, topic, id, through = target) => replay.publish(through, topic, 'row', { id });

			// Both the first row and one published during its call throw after they were sent.
			const thrown = 'hidden-' + ++topics, own = createReplay();
			own.currentEpoch(thrown);
			during = (id) => {
				if (id === 'first') publish(own, thrown, 'inner');
				if (id !== 'second') throw new Error('after sending');
			};
			expect(publish(own, thrown, 'first').outcome).toBe('indeterminate');
			expect(publish(own, thrown, 'second').outcome).toBe('committed');
			expect(sent.second).not.toEqual(sent.first);
			// A client that has the first row is told that the second one is missing.
			expect(own.read(thrown, sent.first.seq, sent.first.epoch)).toMatchObject({ complete: false });

			// Another buffer that publishes straight to the server.
			during = () => {};
			const shared = 'hidden-' + ++topics;
			const [hidden, direct] = [createReplay(), createReplay()];
			hidden.currentEpoch(shared);
			publish(hidden, shared, 'hidden');
			publish(direct, shared, 'direct', platform);
			expect(direct.read(shared, sent.hidden.seq, sent.hidden.epoch)).toMatchObject({ complete: false });
			expect(direct.read(shared, 1, platform.topicEpoch(shared))).toMatchObject({ complete: true, seq: 1 });
		});
		it.each(names.flatMap((name) => Object.keys(hiding).map((wrapper) => [name, wrapper])))('remembers on the %s what went out through %s after the topic was cleared', (name, wrapper) => {
			const { platform } = servers[name];
			const inner = hiding[wrapper](platform);
			const topic = 'cleared-' + ++topics;
			const sent = [];
			const target = { publish(name, event, data, options) { sent.push([options.epoch, options.seq]); return inner.publish(name, event, data, options); } };
			/** A page reads the topic, then its first row goes out and the topic is cleared. */
			const visit = (clear = true) => {
				const replay = createReplay();
				replay.publish(platform, 'other-' + topic, 'row', {});
				const epoch = replay.currentEpoch(topic);
				replay.publish(target, topic, 'row', {});
				if (clear) replay.clearTopic(topic);
				replay.publish(platform, 'other-' + topic, 'row', {});
				return { replay, epoch };
			};

			// The page comes back with what it read, and the row it missed is gone.
			const { replay, epoch } = visit();
			expect(replay.read(topic, 0, epoch)).toMatchObject({ complete: false });

			// Two buffers used one epoch each. Clearing the first keeps the record of the second.
			platform.bumpTopicEpoch(topic);
			const { replay: earlier } = visit(false);
			platform.bumpTopicEpoch(topic);
			visit();
			earlier.clearTopic(topic);
			const direct = createReplay();
			direct.publish({ publish(...args) { sent.push([args[3].epoch, args[3].seq]); return platform.publish(...args); }, __proto__: platform }, topic, 'row', {});
			expect(new Set(sent.map(String)).size).toBe(4);
		});
		it.each(names)('gives a row on the %s no epoch and number twice when a row during the first one reaches the server and all throw', (name) => {
			const { platform } = servers[name];
			const topic = 'nested-' + ++topics;
			const own = createReplay();
			const sent = {};
			const through = (send) => (topic, event, data, options) => {
				sent[data.id] = { seq: options.seq, epoch: options.epoch };
				send(topic, event, data, options);
				if (data.id === 1) own.publish({ publish: through(platform.publish.bind(platform)) }, topic, 'row', { id: 2 });
				if (data.id < 4) throw new Error('after sending');
			};
			const copies = { publish: through((topic, event, data, options) => platform.publish(topic, event, { ...data }, options)) };
			for (const id of [1, 3, 4]) own.publish(copies, topic, 'row', { id });
			expect(own.read(topic, sent[1].seq, sent[1].epoch)).toMatchObject({ complete: false });
			expect(new Set([1, 3, 4].map((id) => sent[id].epoch + ':' + sent[id].seq)).size).toBe(3);
		});
		it.each(names)('keeps the epochs of other topics on the %s after thousands of topics went through a wrapper that hides it', async (name) => {
			const { platform } = servers[name];
			const copies = hiding['a wrapper that copies the data'](platform);
			const replay = createReplay();
			let sent;
			const direct = Object.create(platform);
			direct.publish = (topic, event, data, options) => { sent = options; return platform.publish(topic, event, data, options); };
			const run = ++topics;
			replay.publish(platform, 'warm-' + run, 'row', {});
			const use = (from, to) => {
				for (let i = from; i < to; i++) {
					replay.publish(copies, 'wrapped-' + run + '-' + i, 'row', {});
					replay.clearTopic('wrapped-' + run + '-' + i);
				}
			};
			// The client holds a topic whose row went out under the epoch it was told.
			const held = 'wrapped-' + run + '-0';
			const { client, epoch } = await subscriber(name, held);
			use(0, 6000);
			for (let i = 0; i < 2000; i++) {
				const named = platform.topicEpoch('other-' + run + '-' + i);
				replay.publish(direct, 'other-' + run + '-' + i, 'row', {});
				expect(sent.epoch).toBe(named);
			}
			expect(platform.topicEpoch(held)).toBe(epoch);
			expect(platform.topicEpoch('wrapped-' + run + '-1')).not.toBe(epoch);
			createReplay().publish(direct, held, 'row', {});
			expect(sent).not.toMatchObject({ seq: 1, epoch });
			client.close();
		}, 30000);
		it.each(names.flatMap((name) => Object.keys(wrappers).map((wrapper) => [name, wrapper])))('names one epoch on the %s through %s after the app bumped the topic', async (name, wrapper) => {
			const { topic, platform } = await subscriber(name);
			const replay = createReplay();
			const target = wrappers[wrapper](platform);
			replay.publish(target, topic, 'row', 1);
			platform.bumpTopicEpoch(topic);
			for (const n of [2, 3]) replay.publish(target, topic, 'row', n);
			const { epoch } = await subscriber(name, topic);
			expect(replay.currentEpoch(topic)).toBe(epoch);
			expect(replay.read(topic, 1, epoch)).toMatchObject({ complete: true, events: [{ data: 2 }, { data: 3 }] });
		});
	});

	it.each(['test server', 'built server'].flatMap((name) => Object.keys(wrappers).flatMap((wrapper) => [1, 2].map((row) => [name, wrapper, row]))))('names one new epoch on the %s after %s threw twice from row %i on', async (name, wrapper, row) => {
		const { topic, platform, ...first } = await subscriber(name);
		let { epoch } = first;
		const replay = createReplay();
		const inner = wrappers[wrapper](platform);
		let fails = false;
		const target = Object.assign(Object.create(inner), { publish(...args) {
			const sent = inner.publish(...args);
			if (fails) throw new Error('after sending');
			return sent;
		} });
		for (let i = 1; i < row; i++) replay.publish(target, topic, 'row', i);
		for (const after of ['after the first', 'after the second']) {
			fails = true;
			expect(replay.publish(target, topic, 'row', 'lost').outcome).toBe('indeterminate');
			fails = false;
			const { client, epoch: next } = await subscriber(name, topic);
			expect(next).not.toBe(epoch);
			expect(replay.currentEpoch(topic)).toBe(next);
			const { seq } = replay.publish(target, topic, 'row', after);
			expect((await client.waitFor((f) => f?.data === after, 5000)).parsed).toMatchObject({ seq, epoch: next });
			expect(platform.topicEpoch(topic)).toBe(next);
			expect(replay.read(topic, seq - 1, next)).toMatchObject({ complete: true, events: [{ data: after }] });
			epoch = next;
		}
	});

	it('stays with the first server when a wrapper publishes to both', async () => {
		const first = await subscriber('built server');
		const replay = createReplay();
		const both = { publish: (...args) => { first.platform.publish(...args); return servers['test server'].platform.publish(...args); } };
		replay.publish(both, first.topic, 'row', 'one');
		expect(replay.read(first.topic, 0, first.epoch)).toMatchObject({ complete: true, epoch: first.epoch });
	});

	it('goes on with a topic dropped past maxTopics when its next row reaches the other server', async () => {
		const { topic, epoch, platform } = await subscriber('built server');
		const other = await subscriber('test server', topic);
		const replay = createReplay({ maxTopics: 1 });
		for (const data of [1, 2]) replay.publish(platform, topic, 'row', data);
		replay.publish(platform, topic + '-more', 'row', 0);
		expect(replay.publish(servers['test server'].platform, topic, 'row', 3)).toMatchObject({ outcome: 'committed', seq: 3 });
		expect((await other.client.waitFor((f) => f?.data === 3, 5000)).parsed).toMatchObject({ seq: 3, epoch });
		expect(servers['test server'].platform.topicEpoch(topic)).toBe(epoch);
		expect(replay.read(topic, 2, epoch)).toMatchObject({ complete: true, events: [{ data: 3 }] });
		expect(replay.read(topic, 1, epoch).complete).toBe(false);
	});

	it('binds a nested publish to the other server without moving the outer one', async () => {
		const outer = await subscriber('built server');
		const inner = await subscriber('test server');
		const replay = createReplay();
		replay.publish({ publish(...args) {
			replay.publish(wrappers['a bound publish'](inner.platform), inner.topic, 'row', 'inner');
			return outer.platform.publish(...args);
		} }, outer.topic, 'row', 'outer');
		for (const { topic, epoch } of [outer, inner]) expect(replay.read(topic, 0, epoch)).toMatchObject({ complete: true, seq: 1, epoch });
	});

	it('gives the row of another copy of the plugin an epoch of its own when it publishes during a publish', async () => {
		const { topic, client, platform } = await subscriber('built server');
		const second = otherCopy();
		const wrapped = Object.create(platform);
		wrapped.publish = (...args) => {
			const result = platform.publish(...args);
			second.publish(platform, topic, 'row', 'nested');
			return result;
		};
		createReplay().publish(wrapped, topic, 'row', 'outer');
		const rows = [];
		for (const data of ['outer', 'nested']) rows.push((await client.waitFor((f) => f?.data === data, 5000)).parsed);
		expect(rows.map((row) => row.seq)).toEqual([1, 1]);
		expect(rows[1].epoch).not.toBe(rows[0].epoch);
		// A client that has only the first row is told to load the topic again.
		expect(second.read(topic, 1, rows[0].epoch)).toMatchObject({ complete: false, events: [] });
		expect(second.read(topic, 1, rows[1].epoch).complete).toBe(true);
	});

	it.each(['kept', 'cleared'])('refuses the cursor of a buffer of another copy that was %s and published without a server', (mode) => {
		const topic = 'plain-' + mode;
		const sent = [];
		const publisher = { publish(_topic, _event, data, { seq, epoch }) { sent.push([data, seq, epoch]); return true; } };
		const first = createReplay();
		const old = first.read(topic, 0).epoch;
		first.publish(publisher, topic, 'row', 1);
		if (mode === 'cleared') first.clear();
		const second = otherCopy();
		const fresh = second.read(topic, 0).epoch;
		for (const data of [2, 3]) second.publish(publisher, topic, 'row', data);
		expect(sent).toEqual([[1, 1, old], [2, 1, fresh], [3, 2, fresh]]);
		expect(second.read(topic, 1, old)).toMatchObject({ complete: false, events: [] });
	});

	it('reads the epoch of the server that is left when the newer one closed, and holds none after the last', async () => {
		const { topic, epoch, platform } = await subscriber('built server');
		await servers['test server'].close();
		delete servers['test server'];
		expect(globalThis[WS_REPLAY_AUTHORITY]).toBe(platform[WS_REPLAY_AUTHORITY]);
		const replay = createReplay();
		expect(replay.currentEpoch(topic)).toBe(epoch);
		replay.publish(wrappers['a bound publish'](platform), topic, 'row', 'first');
		expect(replay.read(topic, 0, epoch)).toMatchObject({ complete: true, seq: 1, epoch });
		await servers['built server'].close();
		delete servers['built server'];
		expect(replayServers.live).toEqual([]);
		expect(globalThis[WS_REPLAY_AUTHORITY]).toBeUndefined();
	});
});
