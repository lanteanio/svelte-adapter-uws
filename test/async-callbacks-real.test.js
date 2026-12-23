// A callback that is only told about something may be async. Nothing waits for
// it, so its rejection must be reported and must not end the process.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { serverSurfaces } from './helpers/server-surfaces.js';
import { connectRealClient } from './helpers/real-runtime.js';
import { createGroup } from '../src/plugins/groups/server.js';
import { createQueue } from '../src/plugins/queue/server.js';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { createSmoothAuthority } from '../src/plugins/smooth/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { runSimSwarm } from '../src/sim.js';
import { variantOut } from './fixture/variants.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const rejects = async () => { throw new Error('page the person on call'); };
const events = [], unhandled = [];
const onUnhandled = (error) => { unhandled.push(error); };
beforeEach(() => {
	events.length = unhandled.length = 0;
	setOperationalEventSink((record) => { events.push(record); });
	process.on('unhandledRejection', onUnhandled);
});
afterEach(() => {
	setOperationalEventSink(null);
	process.off('unhandledRejection', onUnhandled);
});
const reported = () => events.filter((record) => record.event === 'runtime.callback.rejected').map((record) => record.attributes.callback);

describe.each(serverSurfaces)('an async onCommit on %s', (_name, boot) => {
	it('is reported once for every publish that has one, and a throw still reaches the caller', async () => {
		const server = await boot();
		try {
			const { platform } = server;
			const options = { seq: false, onCommit: rejects };
			const entry = { topic: 'news', event: 'e', data: 1 };
			const codec = { capability: 'async-commit-test', schemaVersion: 1, encode: () => null };
			const calls = {
				publish: () => platform.publish('news', 'e', 1, options),
				'publish through a wrapper': () => ({ publish: (topic, event, data, o) => platform.publish(topic, event, data, o) }).publish('news', 'e', 1, options),
				'topic helper': () => platform.topic('news').publish('e', 1, options),
				publishWire: () => platform.publishWire('news', 'e', 1, codec, options),
				publishWireBatch: () => platform.publishWireBatch('news', 'e', [{ data: 1 }], codec, options),
				publishBatched: () => platform.publishBatched([{ ...entry, options: { seq: false } }], { onCommit: rejects }),
				'publishBatched entry': () => platform.publishBatched([{ ...entry, options }]),
				batch: () => platform.batch([{ ...entry, options: { seq: false } }], { onCommit: rejects }),
				'batch entry': () => platform.batch([{ ...entry, options }]),
				relayCoalesced: () => platform.relayCoalesced('news', 'e', 'key', 1, { onCommit: rejects })
			};
			for (const [name, call] of Object.entries(calls)) {
				events.length = 0;
				call();
				await settle();
				expect(reported(), name).toEqual([name.split(' ')[0].replace('topic', 'publish') + ' onCommit']);
			}
			expect(() => platform.publish('news', 'e', 1, { seq: false, onCommit() { throw new Error('at once'); } })).toThrow('at once');
			expect(unhandled).toEqual([]);
		} finally {
			await server.stop();
		}
	}, 400000);
});

describe.each(serverSurfaces)('an async function whose value is needed at once on %s', (name, boot) => {
	it('picks no connection as a filter, and its rejection is reported once per call', async () => {
		const server = await boot();
		const clients = [];
		try {
			for (let i = 0; i < 2; i++) clients.push(await connectRealClient(server.wsUrl));
			await expect.poll(() => server.platform.connections, { timeout: 5000 }).toBe(2);
			expect(server.platform.sendTo(rejects, 'news', 'e', 1)).toBe(0);
			expect(server.platform.adviseReconnect({ windowMs: 100, filter: rejects })).toBe(0);
			await settle();
			expect(reported()).toEqual(['sendTo filter', 'adviseReconnect filter']);
			expect(unhandled).toEqual([]);
		} finally {
			for (const client of clients) client.close();
			await server.stop();
		}
	}, 400000);

	it.skipIf(name === 'built production')('refuses the connection as attribution, and its rejection is reported', async () => {
		const server = await boot({ attribution: rejects });
		try {
			const { ws } = await connectRealClient(server.wsUrl);
			await expect.poll(() => ws.readyState, { timeout: 5000 }).toBe(ws.CLOSED);
			await settle();
			expect(reported()).toEqual(['attribution']);
			expect(unhandled).toEqual([]);
		} finally {
			await server.stop();
		}
	});
});

const socket = () => {
	const ud = {}, topics = new Set();
	return { getUserData: () => ud, subscribe: (topic) => topics.add(topic), unsubscribe: (topic) => topics.delete(topic), isSubscribed: (topic) => topics.has(topic), getBufferedAmount: () => 0 };
};
const platform = { publish: () => true, send: () => 1 };

describe('an async callback of a plugin', () => {
	it.each([
		['groups', ['group onFull', 'group onLeave', 'group onClose'], () => {
			const group = createGroup('async', { maxMembers: 1, onFull: rejects, onLeave: rejects, onClose: rejects });
			const member = socket();
			group.join(member, platform);
			expect(group.join(socket(), platform)).toBe(false);
			group.leave(member, platform);
			group.close(platform);
		}],
		['ratelimit onEvict', ['ratelimit onEvict', 'ratelimit onEvict'], () => {
			const limiter = createRateLimit({ points: 1, interval: 1000, maxBuckets: 1, keyBy: (ws) => ws.key, onEvict: rejects });
			limiter.consume({ key: 'a' });
			limiter.consume({ key: 'b' });
			limiter.ban('c', 1000);
		}],
		['ratelimit keyBy, whose value is needed', ['ratelimit keyBy'], () => {
			expect(() => createRateLimit({ points: 1, interval: 1000, keyBy: rejects }).consume({})).toThrow('must return a string');
		}],
		['presence select, whose value is needed', ['presence select'], () => {
			const presence = createPresence({ select: rejects });
			presence.join(socket(), 'room', platform);
			presence.clear();
		}],
		['cursor select and position, whose values are needed', ['cursor position', 'cursor select'], () => {
			const cursors = createCursor({ select: rejects, position: rejects, minMove: 1 });
			cursors.update(socket(), 'canvas', { x: 1, y: 1 }, platform);
			cursors.clear();
		}]
	])('%s', async (_name, callbacks, use) => {
		use();
		await settle();
		expect([...new Set(reported())].sort()).toEqual([...new Set(callbacks)].sort());
		expect(unhandled).toEqual([]);
	});

	it('counts one that queue and smooth count when it throws', async () => {
		const queue = createQueue({ maxSize: 1, onDrop: rejects });
		const running = queue.push('k', () => settle());
		queue.push('k', () => {});
		await expect(queue.push('k', () => {})).rejects.toThrow();
		const smooth = createSmoothAuthority({ initial: () => 0, apply: (state, command) => state + command, queueCap: 1, onEvict: rejects });
		smooth.ensure('p', socket(), 0);
		smooth.enqueue('p', [{ id: 1, cmd: 1 }, { id: 2, cmd: 1 }]);
		await running;
		await settle();
		expect(queue.stats().onDropErrorsTotal).toBe(1);
		expect(smooth.stats().onEvictErrorsTotal).toBe(1);
		expect(unhandled).toEqual([]);
	});

	it('does not stop a CRDT document whose store fails', async () => {
		let told = 0;
		const authority = createCrdtAuthority({ persist: { load() { throw new Error('no store'); } }, onError() { told++; return rejects(); } });
		await expect(authority.acquire('doc')).rejects.toThrow();
		await settle();
		expect(told).toBe(1);
		expect(unhandled).toEqual([]);
		authority.destroy();
	});
});

const [builtName, bootBuilt] = serverSurfaces[0];
it.runIf(builtName === 'built production')('reports an async pressure and publish-rate listener of a built server like one that throws', async () => {
	const server = await bootBuilt();
	const { startPressureSampling, stopPressureSampling } = await import(new URL('./fixture/' + variantOut('default') + '/handler/pressure-metrics.js', import.meta.url).href);
	const stops = [server.platform.onPressure(rejects), server.platform.onPublishRate(rejects)];
	try {
		stopPressureSampling();
		startPressureSampling({ sampleIntervalMs: 20, publishRatePerSec: 1, topicPublishRatePerSec: 1 });
		const until = Date.now() + 5000;
		const seen = () => new Set(events.map((record) => record.event));
		while (Date.now() < until && !(seen().has('pressure.listener-failed') && seen().has('pressure.publish-rate-listener-failed'))) {
			for (let i = 0; i < 200; i++) server.platform.publish('busy', 'e', i, { seq: false });
			await settle();
		}
		expect([...seen()]).toEqual(expect.arrayContaining(['pressure.listener-failed', 'pressure.publish-rate-listener-failed']));
		expect(unhandled).toEqual([]);
	} finally {
		for (const stop of stops) stop();
		await server.stop();
	}
}, 400000);

it('runSimSwarm waits for onResult', async () => {
	const order = [];
	await runSimSwarm({ seeds: 2, base: { clients: 1 }, async onResult(run) { order.push('start ' + run.seed); await settle(); order.push('end ' + run.seed); } });
	expect(order).toEqual(order.filter((_, i) => i % 2 === 0).flatMap((line) => [line, line.replace('start', 'end')]));
	await expect(runSimSwarm({ seeds: 1, base: { clients: 1 }, onResult: rejects })).rejects.toThrow('page the person on call');
});
