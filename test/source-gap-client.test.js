// The browser client recognises an external-source gap notice (PROTOCOL.md
// section 4.1) on the frame as it arrives and marks the dispatched event
// `sourceGap: true`. The dispatched event omits `type` and malformed fields,
// so the mark distinguishes a notice from same-name events. The first block
// runs the real client over a real server socket, with the protocol schema
// deciding each hand-written frame independently of the client code. The last
// block covers frames that arrive before the topic plane attaches, through a
// fake socket the way test/client-late-plane.test.js does.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { readable } from 'svelte/store';
import { WebSocket } from 'ws';
import { hasUWS } from './helpers/real-runtime.js';
import * as client from '../src/client.js';
import { onReplay } from '../src/plugins/replay/client.js';
import { createReplay } from '../src/plugins/replay/server.js';
import { buildBinaryFrame } from '../src/runtime/wire.js';
import { encodeValue } from '../src/runtime/wire-value.js';
import { GAME_FANOUT_SCHEMA_VERSION } from '../src/runtime/handler/game-ingress.js';

const schema = JSON.parse(readFileSync(new URL('../protocol.schema.json', import.meta.url), 'utf8'));
const isNotice = new Ajv2020({ strict: false }).compile(schema.$defs['source-gap-event']);

const GAP = '__realtime.gap';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

const notice = { topic: 'todos', event: GAP, data: { source: 'database-notify' } };
const json = (change) => JSON.stringify({ ...notice, ...change });

// [label, frame text, whether it is a notice]
const FRAMES = [
	['canonical', json({}), true],
	['reason, extra data field, j at the ceiling', json({ data: { source: 'database-notify', reason: 'reconnected', extra: true }, j: 60000 }), true],
	['j zero', json({ j: 0 }), true],
	['fractional j', json({ j: 2.5 }), true],
	['empty reason', json({ data: { source: 'database-notify', reason: '' } }), true],
	['source with surrounding blanks', json({ data: { source: ' db ' } }), true],
	['single-underscore topic', json({ topic: '_todos' }), true],
	['a false sourceGap on the wire', json({ sourceGap: false }), true],
	['type', json({ type: 'application' }), false],
	['type with a sourceGap on the wire', json({ type: 'application', sourceGap: true }), false],
	['null type', json({ type: null }), false],
	['numeric seq', json({ seq: 1 }), false],
	['null seq', json({ seq: null }), false],
	['string seq', json({ seq: '1' }), false],
	['string id', json({ id: 'input' }), false],
	['numeric id', json({ id: 3 }), false],
	['null id', json({ id: null }), false],
	['string j', json({ j: 'bad' }), false],
	['null j', json({ j: null }), false],
	['negative j', json({ j: -1 }), false],
	['j over the ceiling', json({ j: 60001 }), false],
	['j that parses to Infinity', json({}).replace(/}$/, ',"j":1e400}'), false],
	['no data', JSON.stringify({ topic: 'todos', event: GAP }), false],
	['null data', json({ data: null }), false],
	['array data', json({ data: ['database-notify'] }), false],
	['string data', json({ data: 'database-notify' }), false],
	['no source', json({ data: {} }), false],
	['empty source', json({ data: { source: '' } }), false],
	['blank source', json({ data: { source: ' \t' } }), false],
	['numeric source', json({ data: { source: 1 } }), false],
	['numeric reason', json({ data: { source: 'database-notify', reason: 1 } }), false],
	['null reason', json({ data: { source: 'database-notify', reason: null } }), false],
	['system topic', json({ topic: '__presence:todos' }), false],
	['other event name', json({ event: GAP + 'x' }), false]
];

(hasUWS ? describe : describe.skip)('source-gap notices through the real client', () => {
	let test, connection, clientSocket;
	const opened = [];
	/** @type {any[]} every event the client dispatched, barriers aside */
	const events = [];
	/** @type {any[]} every value of the per-event store for the notice name on `todos` */
	const perEvent = [];
	let barrierSent = 0;
	let barrierSeen = 0;
	const replay = createReplay({ size: 50 });
	/** @type {{ ws: any, msg: any }[]} replay requests the test answers when it chooses */
	const heldReplays = [];

	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		test = await createTestServer({
			handler: {
				open(ws) { opened.push(ws); },
				message(ws, { msg, platform }) {
					if (msg?.type === 'arm') platform.grantPublish(ws, 'todos');
					if (msg?.type === 'replay') heldReplays.push({ ws, msg });
				}
			}
		});
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 50 });
		connection.events.subscribe((e) => { if (e && e.event !== 'barrier') events.push(e); });
		client.on('todos', GAP).subscribe((value) => { if (value) perEvent.push(value); });
		client.on('todos', 'barrier').subscribe((value) => { if (value) barrierSeen = value.data; });
		await waitFor(() => test.platform.subscribers('todos') === 1, 'subscribed');
		expect(opened).toHaveLength(1);
		clientSocket = opened[0];
	});
	afterAll(async () => {
		connection?.close();
		await test?.close();
	});

	/**
	 * Run `send`, then wait for a barrier the server publishes after it on the
	 * client's own socket, so everything `send` wrote has been dispatched.
	 * `ready` holds the barrier back until frames that reach the client another
	 * way have arrived. Asserts the per-event store saw the same events with
	 * the same marks, and returns the events.
	 * @param {() => void} send
	 * @param {(fresh: any[]) => boolean} [ready]
	 */
	async function received(send, ready) {
		const from = events.length;
		const fromPerEvent = perEvent.length;
		send();
		if (ready) await waitFor(() => ready(events.slice(from)), 'frames');
		const id = ++barrierSent;
		test.platform.publish('todos', 'barrier', id);
		await waitFor(() => barrierSeen === id, 'barrier ' + id);
		const got = events.slice(from);
		const sameName = got.filter((e) => e.topic === 'todos' && e.event === GAP);
		const values = perEvent.slice(fromPerEvent);
		expect(values.map((v) => v.data)).toEqual(sameName.map((e) => e.data));
		expect(values.map((v) => v.sourceGap === true)).toEqual(sameName.map((e) => e.sourceGap === true));
		for (const value of values) expect(Object.keys(value).sort()).toEqual(value.sourceGap ? ['data', 'sourceGap'] : ['data']);
		return got;
	}

	it('marks exactly the frames the schema calls a notice, and still delivers the rest', async () => {
		// The capability flag a library detects this behaviour by.
		expect(client.features.sourceGap).toBe(true);
		const got = await received(() => { for (const [, text] of FRAMES) clientSocket.send(text, false); });
		expect(got).toHaveLength(FRAMES.length);
		FRAMES.forEach(([label, text, expected], i) => {
			const sent = JSON.parse(text);
			if (typeof sent.id === 'number' || typeof sent.id === 'string') expect(got[i].id).toBe(sent.id);
			else expect(got[i]).not.toHaveProperty('id');
			expect(isNotice(sent), label + ' (schema)').toBe(expected);
			expect(got[i].sourceGap === true, label).toBe(expected);
			if (!expected) expect(got[i], label).not.toHaveProperty('sourceGap');
			expect({ topic: got[i].topic, event: got[i].event, data: got[i].data }, label)
				.toEqual({ topic: sent.topic, event: sent.event, data: sent.data });
		});
	});

	it('judges each event of a batch frame on its own', async () => {
		const got = await received(() => clientSocket.send(JSON.stringify({
			type: 'batch',
			events: [{ ...notice, j: 10 }, { ...notice, id: 'input' }, { ...notice, data: {} }, { ...notice, topic: '' }, notice]
		}), false));
		expect(got.map((e) => e.sourceGap === true)).toEqual([true, false, false, false, true]);
		expect(got[0]).toEqual({ ...notice, j: 10, sourceGap: true });
	});

	it('marks the reference publish and not a sequenced one, single and batched', async () => {
		const got = await received(() => {
			test.platform.publish('todos', GAP, { source: 'database-notify', reason: 'reconnected' }, { seq: false, jitterMs: 5000 });
			test.platform.publish('todos', GAP, { source: 'database-notify' });
			test.platform.publishBatched([
				{ topic: 'todos', event: GAP, data: { source: 'batched' }, options: { seq: false } },
				{ topic: 'todos', event: GAP, data: { source: 'batched' } }
			]);
		});
		expect(got).toEqual([
			{ topic: 'todos', event: GAP, data: { source: 'database-notify', reason: 'reconnected' }, j: 5000, sourceGap: true },
			{ topic: 'todos', event: GAP, data: { source: 'database-notify' }, seq: expect.any(Number), epoch: expect.any(Number) },
			{ topic: 'todos', event: GAP, data: { source: 'batched' }, sourceGap: true },
			{ topic: 'todos', event: GAP, data: { source: 'batched' }, seq: expect.any(Number), epoch: expect.any(Number) }
		]);
	});

	it('never marks game fan-out that reuses the name, compact or JSON', async () => {
		/** @param {string[]} [texts] collects the text frames the socket receives */
		async function rawSocket(texts) {
			const ws = new WebSocket(test.wsUrl);
			if (texts) ws.on('message', (bytes, isBinary) => { if (!isBinary) texts.push(bytes.toString()); });
			await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
			return ws;
		}
		// A subscriber that never advertises game.fanout:1 gets the JSON game
		// envelope; the bundled client advertises it and gets the compact frame.
		const jsonTexts = [];
		const jsonSubscriber = await rawSocket(jsonTexts);
		const sender = await rawSocket();
		try {
			jsonSubscriber.send(JSON.stringify({ type: 'subscribe', topic: 'todos' }));
			await waitFor(() => test.platform.subscribers('todos') === 2, 'JSON subscriber');
			sender.send(JSON.stringify({ type: 'arm' }));
			await waitFor(() => opened.length === 3 && test.platform.publishGrant(opened[2]) === 'todos', 'granted');
			const compact = await received(() => {
				sender.send(JSON.stringify({ type: 'game', event: GAP, data: { source: 'database-notify' }, id: 'input-1' }));
				sender.send(JSON.stringify({ type: 'game', event: GAP, data: { source: 'database-notify' } }));
			}, (fresh) => fresh.length >= 2);
			expect(compact).toEqual([
				{ topic: 'todos', event: GAP, data: { source: 'database-notify' }, seq: expect.any(Number), epoch: expect.any(Number), id: 'input-1' },
				{ topic: 'todos', event: GAP, data: { source: 'database-notify' }, seq: expect.any(Number), epoch: expect.any(Number) }
			]);

			// The server's own JSON game envelopes, delivered to the bundled client.
			const gameTexts = () => jsonTexts.filter((text) => JSON.parse(text).event === GAP);
			await waitFor(() => gameTexts().length === 2, 'JSON fan-out');
			expect(gameTexts().map((text) => JSON.parse(text))).toEqual([
				{ topic: 'todos', event: GAP, data: { source: 'database-notify' }, seq: compact[0].seq, epoch: compact[0].epoch, id: 'input-1' },
				{ topic: 'todos', event: GAP, data: { source: 'database-notify' }, seq: compact[1].seq, epoch: compact[1].epoch }
			]);
			const json = await received(() => { for (const text of gameTexts()) clientSocket.send(text, false); });
			expect(json).toEqual(compact);
		} finally {
			sender.terminate();
			jsonSubscriber.terminate();
		}
	});

	it('delivers a notice from the onReplay window right after the replayed messages', async () => {
		/** @type {any[]} */
		const seen = [];
		const stop = onReplay('history', { since: 0 }).subscribe((value) => { if (value) seen.push(value); });
		try {
			await waitFor(() => heldReplays.length === 1, 'replay requested');
			replay.publish(test.platform, 'history', 'changed', 1);
			await received(() => {
				test.platform.publish('history', GAP, { source: 'first' }, { seq: false });
				test.platform.publish('history', GAP, { source: 'database-notify' }, { seq: false });
			});
			// The last same-name event of the window is sequenced application
			// data: the replay carries it, and it is not a notice to hold.
			replay.publish(test.platform, 'history', GAP, { source: 'sequenced' });
			await received(() => {});
			// Nothing reaches the store before the replay ends.
			expect(seen).toEqual([]);

			const { ws, msg } = heldReplays.shift();
			replay.replay(ws, msg.topic, msg.since, test.platform, msg.reqId);
			await waitFor(() => seen.length === 3, 'replayed');
			replay.publish(test.platform, 'history', 'changed', 2);
			await waitFor(() => seen.length === 4, 'live after the replay');
			// Every replayed message, then the latest notice, so a reload it asks
			// for supersedes the history, then live.
			expect(seen.map((e) => [e.event, e.data, e.sourceGap === true])).toEqual([
				['changed', 1, false],
				[GAP, { source: 'sequenced' }, false],
				[GAP, { source: 'database-notify' }, true],
				['changed', 2, false]
			]);
		} finally {
			stop();
		}
	});

	it('also holds a notice the topic store already had when onReplay subscribed', async () => {
		// Another subscriber kept the topic live, so its store's value is an
		// earlier notice. onReplay cannot tell whether it came after this view's
		// snapshot, so it delivers it after the replayed messages: one extra
		// reload at worst, never a missed one.
		const earlier = client.on('held').subscribe(() => {});
		await waitFor(() => test.platform.subscribers('held') === 1, 'held subscribed');
		await received(() => { test.platform.publish('held', GAP, { source: 'earlier' }, { seq: false }); });
		/** @type {any[]} */
		const seen = [];
		const stop = onReplay('held', { since: 0 }).subscribe((value) => { if (value) seen.push(value); });
		try {
			await waitFor(() => heldReplays.length === 1, 'replay requested');
			replay.publish(test.platform, 'held', 'changed', 1);
			const { ws, msg } = heldReplays.shift();
			replay.replay(ws, msg.topic, msg.since, test.platform, msg.reqId);
			await waitFor(() => seen.length >= 1, 'replayed');
			// Everything the server wrote after the end marker has been dispatched.
			await received(() => {});
			expect(seen.map((e) => [e.event, e.data, e.sourceGap === true])).toEqual([
				['changed', 1, false],
				[GAP, { source: 'earlier' }, true]
			]);
		} finally {
			stop();
			earlier();
		}
	});

	it('keeps a notice out of the stores that build up state, and gives it to those that ask for it', async () => {
		const list = (/** @type {any[]} */ acc, /** @type {any} */ value) => [...acc, value.data];
		const names = (/** @type {any[]} */ values) => values.map((value) => [value.event, value.data]);
		/** @type {Record<string, any>} the last value, and every value of the stores that hold one event */
		const value = {}, all = { on: [], derived: [], replay: [] };
		const stops = [client.on('stores').subscribe((event) => { if (event) all.on.push(event); })];
		const read = (/** @type {string} */ name, /** @type {any} */ store) => stops.push(store.subscribe((/** @type {any} */ next) => { value[name] = next; if (next) all[name]?.push(next); }));
		const gap = (/** @type {string} */ source) => test.platform.publish('stores', GAP, { source }, { seq: false });
		try {
			await waitFor(() => test.platform.subscribers('stores') === 1, 'subscribed');
			await received(() => gap('before the first read'));
			read('latest', client.latest('stores', 2));
			read('scan', client.on('stores').scan([], list));
			read('named', client.on('stores', GAP).scan([], list));
			read('derived', client.onDerived(() => 'stores', readable('stores')));
			read('replay', onReplay('stores', { since: 0 }));
			read('replayScan', onReplay('stores', { since: 0 }).scan([], list));
			await waitFor(() => heldReplays.length === 2, 'replays requested');
			for (const { ws, msg } of heldReplays.splice(0)) replay.replay(ws, msg.topic, msg.since, test.platform, msg.reqId);
			await received(() => {});
			expect(value.latest).toEqual([]);

			const next = client.once('stores'), nextNotice = client.once('stores', GAP);
			await received(() => {
				gap('second');
				test.platform.publish('stores', 'message', 'hello');
				// The name alone does not make a notice.
				test.platform.publish('stores', GAP, { source: 'sequenced' });
				gap('third');
			});
			expect(await next).toMatchObject({ event: 'message', data: 'hello' });
			expect(await nextNotice).toEqual({ data: { source: 'second' }, sourceGap: true });
			const app = [['message', 'hello'], [GAP, { source: 'sequenced' }]];
			expect(names(value.latest)).toEqual(app);
			expect(value.scan).toEqual(app.map(([, data]) => data));
			expect(value.replayScan).toEqual(value.scan);
			expect(value.named.map((/** @type {any} */ data) => data.source)).toEqual(['second', 'sequenced', 'third']);
			for (const name of ['on', 'derived', 'replay']) {
				expect(all[name].filter((/** @type {any} */ e) => e.sourceGap === true).map((/** @type {any} */ e) => e.data.source), name)
					.toEqual(['before the first read', 'second', 'third']);
			}
		} finally {
			for (const stop of stops) stop();
		}
	});

	it('never marks a binary frame, even an unsequenced one', async () => {
		const got = await received(() => {
			clientSocket.send(JSON.stringify({ type: 'wire-id', topic: 'todos', id: 61 }), false);
			for (const value of [[GAP, { source: 'database-notify' }], [GAP, { source: 'database-notify' }, 'input-2']]) {
				clientSocket.send(buildBinaryFrame(GAME_FANOUT_SCHEMA_VERSION, 61, 0, encodeValue(value)), true);
			}
		});
		expect(got).toEqual([
			{ topic: 'todos', event: GAP, data: { source: 'database-notify' } },
			{ topic: 'todos', event: GAP, data: { source: 'database-notify' }, id: 'input-2' }
		]);
	});

});

// A connection can take frames before the topic plane attaches; the plane then
// starts from the latest event the connection kept. That copy of the envelope
// carries the mark too.
const SCENARIO = String.raw`
const [last, src] = process.argv.slice(1);
globalThis.WebSocket = class FakeSocket {
	static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
	constructor(target) { this.url = target; this.readyState = 0; globalThis.sock = this; }
	send() {}
	close() { this.readyState = 3; }
};
const listeners = { addEventListener() {}, removeEventListener() {} };
globalThis.window = { ...listeners, location: { protocol: 'http:', host: 'app.test', origin: 'http://app.test' } };
globalThis.document = { ...listeners, hidden: false };
const { clientConnection } = await import(new URL('client-connection.js', src).href);
clientConnection.get();
sock.readyState = 1; sock.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
const notice = { topic: 'todos', event: '__realtime.gap', data: { source: 'database-notify' } };
const frames = {
	notice,
	typed: { ...notice, type: 'application' },
	batched: { type: 'batch', events: [{ ...notice, id: 'input' }, notice] }
};
if (last === 'binary') {
	// An unsequenced compact frame with the notice's name and payload.
	const { buildBinaryFrame } = await import(new URL('runtime/wire.js', src).href);
	const { encodeValue } = await import(new URL('runtime/wire-value.js', src).href);
	sock.onmessage({ data: JSON.stringify({ type: 'wire-id', topic: 'todos', id: 5 }) });
	const bytes = buildBinaryFrame(1, 5, 0, encodeValue([notice.event, notice.data, 0]));
	sock.onmessage({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
} else {
	sock.onmessage({ data: JSON.stringify(frames[last]) });
}
const client = await import(new URL('client.js', src).href);
let latest;
client.connect().events.subscribe((value) => { if (latest === undefined) latest = value; })();
console.log(JSON.stringify(latest));
process.exit(0);
`;

describe('a topic plane that attaches after the notice arrived', () => {
	const src = pathToFileURL(fileURLToPath(new URL('../src/', import.meta.url))).href;
	const latest = (last) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', SCENARIO, last, src], {
		encoding: 'utf8',
		timeout: 20000
	}).trim().split('\n').pop());

	it('starts from the marked notice', () => {
		expect(latest('notice')).toEqual({ topic: 'todos', event: GAP, data: { source: 'database-notify' }, sourceGap: true });
		expect(latest('batched')).toEqual({ topic: 'todos', event: GAP, data: { source: 'database-notify' }, sourceGap: true });
	});

	it('starts from an unmarked same-name event', () => {
		expect(latest('typed')).toEqual({ topic: 'todos', event: GAP, data: { source: 'database-notify' } });
		expect(latest('binary')).toEqual({ topic: 'todos', event: GAP, data: { source: 'database-notify' }, id: 0 });
	});
});
