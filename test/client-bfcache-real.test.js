// The back/forward cache against the built runtime: the bundled client closes
// on pagehide, the server reads that close as a normal one, and once the page
// is restored the resume hook gap-fills the events published while it sat in
// the cache. The `pagecache` fixture variant supplies the replaying hook and
// records close codes.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import * as client from '../src/client.js';
import { createLanteanClient } from '../examples/minimal-client.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

(hasUWS ? describe : describe.skip)('the back/forward cache on the built runtime', () => {
	let server, control, connection;
	const probes = [];
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'pagecache' });
		// A second, plain connection drives publishes and reads server state.
		control = new WebSocket(server.wsUrl);
		control.on('message', (raw) => {
			const frame = JSON.parse(raw.toString());
			if (frame.topic === 'probe') probes.push(frame);
		});
		await new Promise((resolve, reject) => { control.once('open', resolve); control.once('error', reject); });
	}, 400000);
	afterEach(() => {
		connection?.close();
		connection = undefined;
		delete globalThis.window;
		delete globalThis.document;
	});
	afterAll(async () => {
		control?.terminate();
		await server?.stop();
	});

	async function ask(type, extra) {
		const before = probes.length;
		control.send(JSON.stringify({ type, topic: 'cached-topic', ...extra }));
		await waitFor(() => probes.length > before, type);
		return probes.at(-1).data;
	}

	async function waitForSubscribers(topic, count) {
		const deadline = Date.now() + 5000;
		while ((await ask('cache-state', { topic })).subscribers !== count) {
			if (Date.now() > deadline) throw new Error('waiting for ' + count + ' subscribers on ' + topic);
			await pause(10);
		}
	}

	it('closes normally on pagehide and replays what was missed once the page is restored', async () => {
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });
		connection = client.connect({ url: server.wsUrl, reconnectInterval: 50 });
		const live = [];
		const replayed = [];
		connection.on('cached-topic').subscribe((e) => { if (e) live.push(e.data); });
		connection.on('__replay:cached-topic').subscribe((e) => { if (e?.event === 'msg') replayed.push(e.data.data); });
		const until = Date.now() + 5000;
		while ((await ask('cache-state')).subscribers < 1) {
			if (Date.now() > until) throw new Error('subscribe deadline');
			await pause(10);
		}
		await ask('cache-publish', { data: 'before' });
		await waitFor(() => live.includes('before'), 'live before');

		win.dispatchEvent(new Event('pagehide'));
		const deadline = Date.now() + 5000;
		let state;
		while ((state = await ask('cache-state')).subscribers !== 0) {
			if (Date.now() > deadline) throw new Error('close deadline');
			await pause(10);
		}
		expect(state.closeCodes, 'a navigation reads as a normal close').toEqual([1000]);
		await ask('cache-publish', { data: 'while-cached-1' });
		await ask('cache-publish', { data: 'while-cached-2' });

		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => replayed.length === 2, 'replay');
		expect(replayed).toEqual(['while-cached-1', 'while-cached-2']);
		await ask('cache-publish', { data: 'after' });
		await waitFor(() => live.includes('after'), 'live after');
		expect(live).toEqual(['before', 'after']);
	}, 30000);

	// The buffer of the fixture holds 100 messages.
	it.each([[5, 2], [9, 20]])('delivers each message once over %i interruptions without a live message, %i missed each time', async (rounds, missed) => {
		const topic = 'quiet-' + rounds;
		const seen = { bundled: [], minimal: [] };
		connection = client.connect({ url: server.wsUrl, reconnectInterval: 5, maxReconnectInterval: 5 });
		connection.on(topic).subscribe((e) => { if (e) seen.bundled.push(e.data); });
		connection.on('__replay:' + topic).subscribe((e) => { if (e) seen.bundled.push(e.event === 'msg' ? e.data.data : e.event); });
		const minimal = createLanteanClient(server.wsUrl, {
			WebSocket,
			onEvent: (name, event, data) => {
				if (name === topic) seen.minimal.push(data);
				else if (name === '__replay:' + topic) seen.minimal.push(event === 'msg' ? data.data : event);
			}
		});
		try {
			minimal.subscribe(topic);
			await waitForSubscribers(topic, 2);
			await ask('cache-publish', { topic, data: 0 });
			const expected = [0];
			await waitFor(() => seen.bundled.length === 1 && seen.minimal.length === 1, 'live message');
			for (let round = 0; round < rounds; round++) {
				const batch = Array.from({ length: missed }, (_, i) => expected.length + i);
				await ask('cache-drop', { topic, missed: batch });
				expected.push(...batch);
				await waitForSubscribers(topic, 2);
				await waitFor(() => seen.bundled.filter((e) => e === 'end').length > round && seen.minimal.filter((e) => e === 'end').length > round, 'replay');
			}
			for (const events of Object.values(seen)) expect(events.filter((e) => e !== 'end')).toEqual(expected);
		} finally {
			minimal.close();
		}
	}, 30000);

	it('recovers topics read while empty on either side of subscribe and rehydrates a reset', async () => {
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });
		connection = client.connect({ url: server.wsUrl, reconnectInterval: 50 });
		const topics = [];
		for (const method of ['since', 'read', 'currentEpoch', 'cachedEpoch']) {
			for (const before of [true, false]) {
				const topic = method + (before ? '-before' : '-after');
				const read = () => ask('cache-read', { topic, method });
				const live = [], replay = [];
				let cursor;
				if (before) cursor = await read();
				connection.on(topic).subscribe((e) => { if (e) live.push(e); });
				connection.on('__replay:' + topic).subscribe((e) => { if (e) replay.push(e); });
				await waitForSubscribers(topic, 1);
				if (!before) cursor = await read();
				expect(cursor.seq).toBe(0);
				expect(cursor.readEpoch).toBe(cursor.epoch);
				for (const data of ['first', 'second']) await ask('cache-publish', { topic, data });
				await waitFor(() => live.length === 2, 'two live frames on ' + topic);
				expect(live.map(e => [e.seq, e.epoch]), topic).toEqual([[1, cursor.epoch], [2, cursor.epoch]]);
				topics.push({ topic, live, replay });
			}
		}

		win.dispatchEvent(new Event('pagehide'));
		await waitForSubscribers(topics[0].topic, 0);
		for (const { topic } of topics) {
			for (const data of ['third', 'fourth']) await ask('cache-publish', { topic, data });
		}
		win.dispatchEvent(new Event('pageshow'));
		for (const { topic, replay } of topics) {
			await waitFor(() => replay.some(e => e.event === 'end'), 'resume on ' + topic);
			expect(replay.map(e => e.event)).toEqual(['msg', 'msg', 'end']);
			expect(replay.slice(0, 2).map(e => e.data.data)).toEqual(['third', 'fourth']);
		}

		const { topic, live, replay } = topics[0];
		await ask('cache-publish', { topic, data: 'fifth' });
		await waitFor(() => live.some(e => e.data === 'fifth'), 'live frame after recovery');
		win.dispatchEvent(new Event('pagehide'));
		await waitForSubscribers(topic, 0);
		const reset = await ask('cache-clear', { topic });
		win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => replay.some(e => e.event === 'rehydrate'), 'outdated cursor');
		expect(replay.at(-1)).toMatchObject({ event: 'rehydrate', data: reset });
	}, 30000);
});
