// `onCommit` of a single event hands back the JSON text of the data, so a bus
// can send it on without serializing the data a second time.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const codec = { capability: 'commit:1', schemaVersion: 1, encode: () => Uint8Array.of(7) };
const stateful = { ...codec, capability: 'commit.state:1', state: { onAttach: () => ({}) } };
const unread = { ...codec, capability: 'commit.unread:1' };
const readers = [[], ['batch'], ['batch', codec.capability], ['batch', stateful.capability]];

const lanes = [
	['publish', (p, m) => p.publish(m.topic, m.event, m.data, m.options)],
	['batch', (p, m) => p.batch([m])],
	['publishBatched', (p, m) => p.publishBatched([m, { topic: m.topic, event: 'more' }])],
	['publishBatched to a mixed audience', (p, m) => p.publishBatched([m, { topic: 'commit.other', event: 'more' }])],
	['publishWire', (p, m) => p.publishWire(m.topic, m.event, m.data, codec, m.options)],
	['publishWire that skips a socket', (p, m) => p.publishWire(m.topic, m.event, m.data, codec, { ...m.options, excludeWs: {} })],
	['publishWire of a shared codec', (p, m) => p.publishWire(m.topic, m.event, m.data, { ...codec, shared: true }, m.options)],
	['publishWire with a stateful codec', (p, m) => p.publishWire(m.topic, m.event, m.data, stateful, m.options)],
	['publishWire without a reader of the codec', (p, m) => p.publishWire(m.topic, m.event, m.data, unread, m.options)]
];

describe.each(serverSurfaces)('the JSON text of a commit on %s', (_surface, boot) => {
	const clients = [];
	let server, platform, rooms = 0;

	beforeAll(async () => {
		server = await boot({});
		platform = server.platform;
	}, REAL_BOOT_BUDGET_MS);
	afterEach(() => { for (const client of clients.splice(0)) client.close(); });
	afterAll(() => server?.stop());

	async function reader(topic, caps) {
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, ...caps] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		client.send({ type: 'subscribe', topic, ref: 1 });
		expect(await client.waitFor((frame) => frame?.type === 'subscribed', 3000)).not.toBeNull();
	}

	it.each(lanes)('is the text %s sent, whoever reads the topic', async (_name, publish) => {
		for (const caps of [null, ...readers]) {
			const topic = 'commit.' + (caps ? '' : '\u00fc') + ++rooms;
			if (caps) await reader(topic, caps);
			for (const options of [{}, { seq: false }, { seq: 7, epoch: 3 }, { jitterMs: 5 }]) {
				// Serialized a second time, the text would name another call.
				const toJSON = vi.fn(() => ({ call: toJSON.mock.calls.length, text: ',"seq":1}' }));
				const commits = [];
				publish(platform, { topic, event: 'x\u00fc', data: { toJSON }, options: { ...options, onCommit: (commit) => commits.push(commit, commit.json) } });
				expect(commits).toHaveLength(2);
				const json = JSON.stringify({ call: 1, text: ',"seq":1}' });
				expect(commits[1]).toBe(json);
				expect(commits[0].json).toBe(json);
				expect(toJSON).toHaveBeenCalledTimes(1);
				// The rest of the commit is what it was without the text.
				expect(commits[0]).toEqual({ relayed: false, seq: commits[0].seq });
			}
		}
	});

	it('is null for no data, and of what a wrapper below the caller made of the data', () => {
		const seen = [];
		const onCommit = (commit) => { seen.push(commit.json); };
		platform.publish('commit.none', 'x', undefined, { onCommit });
		const wrapped = { publish: (topic, event, data, options) => platform.publish(topic, event, { ...data, secret: undefined }, options) };
		wrapped.publish('commit.none', 'x', { id: 1, secret: 'x' }, { onCommit });
		expect(seen).toEqual(['null', '{"id":1}']);
	});

	// A policy stays for the rest of the server's life, so this runs last.
	it('is the text at the call when a delivery policy holds the publish back', async () => {
		const topic = 'commit.held' + ++rooms;
		await reader(topic, []);
		const seen = [];
		const data = { v: 1 };
		platform.authorizeDelivery(() => {
			if (data.v === 1) for (const [, publish] of lanes) {
				publish(platform, { topic: 'commit.held', event: 'y', data, options: { onCommit: (commit) => { seen.push(commit.json); } } });
			}
			data.v = 2;
			return true;
		});
		platform.publish(topic, 'x', 1);
		expect(seen).toEqual(lanes.map(() => '{"v":1}'));
	});
});
