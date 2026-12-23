// An application that reads its topic out of a text frame with `slice` passes a
// string that shares the memory of the whole frame. What the adapter keeps under
// that name must not keep the frame, or short names from a client fill the heap.

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRelayOrdinalStreams } from '../src/runtime/utils/relay-streams.js';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createDedup } from '../src/plugins/dedup/server.js';
import { createLock } from '../src/plugins/lock/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { createQueue } from '../src/plugins/queue/server.js';
import { createRateLimit } from '../src/plugins/ratelimit/server.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { createSession } from '../src/plugins/session/server.js';
import { createSmoothAuthority } from '../src/plugins/smooth/server.js';
import { debounce, throttle } from '../src/plugins/throttle/server.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');
const FRAMES = 40;
let cuts = 0;
const used = [];
const frame = Buffer.alloc(1024 * 1024, 'x');

/**
 * MiB that stay on the heap after `use` got a name out of each of 40 frames of
 * 1 MiB, and `again` the same name out of another frame.
 */
async function keptBy(use, again, frames = FRAMES) {
	used.push(use);
	const held = () => { gc(); const { heapUsed, external } = process.memoryUsage(); return (heapUsed + external) / 1024 / 1024; };
	let text = '';
	const before = held();
	for (let i = 0; i < frames; i++) {
		frame.write('conversation-' + ++cuts + ':');
		for (const call of again ? [use, again] : [use]) {
			text = frame.toString();
			await call(text.slice(0, text.indexOf(':')));
		}
	}
	text = '';
	return held() - before;
}

const codec = { capability: 'names:1', schemaVersion: 1, encode: () => new Uint8Array([1]) };
const shared = { ...codec, shared: true };
const presence = createPresence();
const uses = {
	'publish': (platform, _ws, name) => platform.publish(name, 'said', 1),
	'publish without a sequence': (platform, _ws, name) => platform.publish(name, 'said', 1, { seq: false }),
	'publish, as the event': (platform, _ws, name) => platform.publish('room', name, 1),
	'publishBatched': (platform, _ws, name) => platform.publishBatched([{ topic: name, event: 'said', data: 1 }]),
	'publishWire': (platform, _ws, name) => platform.publishWire(name, 'said', 1, codec),
	'publishWireBatch': (platform, _ws, name) => platform.publishWireBatch(name, 'said', [{ data: 1 }], codec),
	'publishGame': (platform, ws, name) => platform.publishGame(ws, name, 'said', 1),
	'deliverReceived': (platform, _ws, name) => platform.deliverReceived(name, 'said', 1, { seq: 5 }),
	'send': (platform, ws, name) => platform.send(ws, name, 'said', 1),
	'sendWire': (platform, ws, name) => platform.sendWire(ws, name, 'said', 1, codec),
	'subscribe': (platform, ws, name) => platform.subscribe(ws, name),
	'ws.subscribe': (_platform, ws, name) => ws.subscribe(name),
	'publishWire to a shared reader': async (platform, ws, name) => { await platform.subscribe(ws, name); platform.publishWire(name, 'said', 1, shared); },
	'presence.join': async (platform, ws, name) => { await presence.join(ws, name, platform); expect(presence.count(name)).toBe(1); },
	'topic': (platform, _ws, name) => platform.topic(name)
};

describe.runIf(hasUWS)('names cut out of large frames on the built server', () => {
	let server, client, ws;
	beforeAll(async () => {
		const [, boot] = serverSurfaces[0];
		server = await boot({}, 'default', { windowMs: 600_000, topic: { messages: 1e6 } });
		client = await connectRealClient(server.wsUrl);
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, codec.capability] });
		expect(await client.waitFor((f) => f?.type === 'hello-ok', 3000)).not.toBeNull();
		[ws] = (await import(new URL('./fixture/' + variantOut('default') + '/handler/state.js', import.meta.url).href)).wsConnections;
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { client?.close(); await server?.stop(); });

	it.each(Object.keys(uses))('%s', async (name) => {
		expect(await keptBy((cut) => uses[name](server.platform, ws, cut))).toBeLessThan(10);
	});

	// The first name may be known to some tables and new to others.
	it('any two calls with the same name', async () => {
		const kept = {};
		for (const [first, use] of Object.entries(uses)) {
			for (const [second, again] of Object.entries(uses)) {
				const mib = await keptBy((cut) => use(server.platform, ws, cut), (cut) => again(server.platform, ws, cut), 12);
				for (const topic of ws.getTopics()) ws.unsubscribe(topic);
				await presence.leave(ws, server.platform);
				if (mib > 5) kept[first + ', then ' + second] = Math.round(mib);
			}
		}
		expect(kept).toEqual({});
	}, 180_000);
});

it('names cut out of large frames in the numbering of relayed topics', async () => {
	const streams = createRelayOrdinalStreams();
	expect(await keptBy((name) => streams.next(name))).toBeLessThan(10);
	expect(await keptBy((name) => streams.beginBatch([name]).commit())).toBeLessThan(10);
});

describe('names cut out of large frames in a plugin', () => {
	const platform = { publish: () => true, publishWire: () => true, send: () => 1, topicEpoch: () => 1 };
	const socket = { data: { id: 'u' }, subscribe: () => true, isSubscribed: () => true, unsubscribe: () => true, getUserData() { return this.data; } };
	const plugins = {
		crdt: () => { const crdt = createCrdtAuthority(); return (name) => crdt.acquire(name); },
		cursor: () => { const cursor = createCursor(); return (name) => cursor.update(socket, name, { x: 1, y: 1 }, platform); },
		debounce: () => { const calls = debounce(60_000); return (name) => calls.publish(platform, name, 'said', 1); },
		dedup: () => { const dedup = createDedup({ ttl: 60_000 }); return (name) => dedup.claim(name); },
		lock: () => { const lock = createLock(); return (name) => { lock.withLock(name, () => new Promise(() => {})); }; },
		queue: () => { const queue = createQueue(); return (name) => { queue.push(name, () => new Promise(() => {})); }; },
		ratelimit: () => { const limit = createRateLimit({ points: 5, interval: 60_000 }); return (name) => limit.ban(name, 60_000); },
		replay: () => { const replay = createReplay(); return (name) => replay.publish(platform, name, 'said', 1); },
		'replay, as the event': () => { const replay = createReplay(); return (name) => replay.publish(platform, 'room', name, 1); },
		session: () => { const session = createSession({ ttl: 60_000 }); return (name) => session.set(name, 1); },
		smooth: () => { const smooth = createSmoothAuthority({ topic: 'arena', apply: (state) => state }); return (name) => smooth.ensure(name, socket, { x: 0, y: 0 }); },
		throttle: () => { const calls = throttle(60_000); return (name) => calls.publish(platform, name, 'said', 1); }
	};
	it.each(Object.keys(plugins))('%s', async (name) => {
		expect(await keptBy(plugins[name]())).toBeLessThan(10);
		const use = plugins[name]();
		expect(await keptBy(use, use)).toBeLessThan(10);
	});
});
