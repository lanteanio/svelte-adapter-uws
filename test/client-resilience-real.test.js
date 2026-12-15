// Client resilience, end to end: application-level liveness and the page
// lifecycle. Application-level liveness first. The transport's own ping/pong never
// reaches page script, so the only way a browser client can tell a quiet
// healthy socket from a half-open one is a frame the server answers. These
// cases drive the three server surfaces over real sockets, and the bundled
// client through a TCP relay that can stop forwarding without closing either
// side - the shape of a dead path that never delivers a FIN.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/client-runtime.js';
import * as client from '../src/client.js';
import { createReplay } from '../src/plugins/replay/server.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

async function rawClient(wsUrl, wsOptions) {
	const ws = new WebSocket(wsUrl, wsOptions);
	const frames = [];
	ws.on('message', (raw) => frames.push(raw.toString()));
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return {
		frames,
		send: (text) => ws.send(text),
		liveness: () => frames.filter((f) => f === '{"type":"liveness"}').length,
		close: () => new Promise((resolve) => {
			if (ws.readyState === WebSocket.CLOSED) return resolve(undefined);
			ws.once('close', resolve);
			ws.terminate();
		})
	};
}

// What reaches the application is read back off the wire on every surface:
// the built fixture's message hook and the handler below both answer a frame
// of type `liveness` with a `probe` / `liveness-hook` event carrying its size.
const HOOK_EVENT = '"event":"liveness-hook"';

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('liveness frames on the ' + surface + ' server', () => {
		let server;
		const handler = {
			message(ws, ctx) {
				const text = Buffer.from(ctx.data).toString();
				if (JSON.parse(text).type === 'liveness') ctx.platform.send(ws, 'probe', 'liveness-hook', { bytes: ctx.data.byteLength });
			}
		};
		beforeAll(async () => {
			if (surface === 'built') server = await startRealRuntime();
			else if (surface === 'vite') {
				const dev = await bootViteDev({ handler });
				server = { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', wsOptions: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
			} else {
				const { createTestServer } = await import('../src/testing.js');
				const test = await createTestServer({ handler });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
			}
		}, 400000);
		afterAll(async () => { await server?.stop(); });

		const hookCount = (c) => c.frames.filter((f) => f.includes(HOOK_EVENT)).length;

		it('confirms the token after hello and answers every control-prefixed probe in kind, never through the hook', async () => {
			const c = await rawClient(server.wsUrl, server.wsOptions);
			try {
				c.send(JSON.stringify({ type: 'hello', caps: ['liveness:1'] }));
				await waitFor(() => c.liveness() === 1, 'confirmation');
				c.send('{"type":"liveness"}');
				c.send('{"type":"liveness"}');
				await waitFor(() => c.liveness() === 3, 'answers');
				// A marker frame without the section 1.1 `{"type":` prefix that the
				// hook does see, so the absence above is read after everything sent
				// before it was handled.
				c.send('{ "type":"liveness"}');
				await waitFor(() => hookCount(c) === 1, 'marker');
				expect(c.frames.find((f) => f.includes(HOOK_EVENT))).toContain('"bytes":20');
				expect(c.liveness()).toBe(3);
			} finally {
				await c.close();
			}
		});

		it('accepts additive fields on a negotiated connection and answers with bare liveness', async () => {
			const c = await rawClient(server.wsUrl, server.wsOptions);
			try {
				c.send(JSON.stringify({ type: 'hello', caps: ['liveness:1'] }));
				await waitFor(() => c.liveness() === 1, 'confirmation');
				c.send('{"type":"liveness","x":1}');
				c.send('{"type":"liveness","payload":{"x":1}}');
				c.send('{"type":"liveness" }');
				await waitFor(() => c.liveness() === 4, 'additive answers');
				// A leading space before `"type":` fails section 1.1's byte-prefix
				// rule and still reaches the application message hook.
				c.send('{ "type":"liveness"}');
				await waitFor(() => hookCount(c) === 1, 'prefix pass-through');
				expect(c.liveness(), 'non-prefixed frame is not answered').toBe(4);
			} finally {
				await c.close();
			}
		});

		it('leaves the exact frame to the application on a connection that never negotiated it', async () => {
			const c = await rawClient(server.wsUrl, server.wsOptions);
			try {
				c.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
				c.send('{"type":"liveness"}');
				await waitFor(() => hookCount(c) === 1, 'pass-through');
				expect(c.frames.find((f) => f.includes(HOOK_EVENT))).toContain('"bytes":19');
				expect(c.liveness()).toBe(0);
			} finally {
				await c.close();
			}
		});

		it('stops answering after a re-sent hello drops the token', async () => {
			const c = await rawClient(server.wsUrl, server.wsOptions);
			try {
				c.send(JSON.stringify({ type: 'hello', caps: ['liveness:1'] }));
				await waitFor(() => c.liveness() === 1, 'confirmation');
				c.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
				c.send('{"type":"liveness"}');
				await waitFor(() => hookCount(c) === 1, 'pass-through');
				expect(c.liveness()).toBe(1);
			} finally {
				await c.close();
			}
		});
	});
}

// A relay in front of the runtime. `blackhole()` keeps both TCP sockets of every
// current pair open but stops moving bytes in either direction, so neither end
// ever sees a FIN or a reset. New connections are forwarded normally.
function startRelay(targetPort) {
	const pairs = new Set();
	let accepted = 0;
	let answers = 0;
	const server = net.createServer((down) => {
		accepted++;
		const up = net.connect(targetPort, '127.0.0.1');
		const pair = { down, up, dead: false };
		pairs.add(pair);
		down.on('data', (d) => { if (!pair.dead) up.write(d); });
		up.on('data', (d) => {
			if (pair.dead) return;
			// Server-to-client frames are unmasked, so the answers can be
			// counted on the wire itself.
			answers += d.toString('latin1').split('{"type":"liveness"}').length - 1;
			down.write(d);
		});
		const end = () => { pairs.delete(pair); down.destroy(); up.destroy(); };
		down.on('error', end); up.on('error', end); down.on('close', end); up.on('close', end);
	});
	return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
		port: /** @type {import('node:net').AddressInfo} */ (server.address()).port,
		accepted: () => accepted,
		answers: () => answers,
		blackhole() { for (const pair of pairs) pair.dead = true; },
		close() {
			for (const pair of pairs) { pair.down.destroy(); pair.up.destroy(); }
			return new Promise((r) => server.close(() => r(undefined)));
		}
	})));
}

// The client's clock and timers run SCALE times faster than real time, so the
// production idle window and answer budget elapse in well under a second
// without changing a constant in the code under test.
const SCALE = 40;
function installFastTime() {
	const wall0 = Date.now();
	const perf0 = performance.now();
	const virtual = () => wall0 + (performance.now() - perf0) * SCALE;
	setRuntimeEnv({
		clock: { now: virtual, monotonic: virtual, wallEpoch: virtual },
		// The per-connection spread of the idle window at its floor, so the
		// timing bounds below are the production constants.
		rng: { float: () => 0 },
		timers: {
			set: (cb, ms, ...a) => setTimeout(cb, ms / SCALE, ...a),
			setInterval: (cb, ms, ...a) => setInterval(cb, ms / SCALE, ...a)
		}
	});
}
// The production constants, spelled here so a change to them is a test change.
const IDLE_MS = 30000;
const BUDGET_MS = 15000;

(hasUWS ? describe : describe.skip)('the bundled client over a path that dies without a close', () => {
	let server, relay, platform, wsConnections, connection;
	beforeAll(async () => {
		expect(typeof globalThis.WebSocket).toBe('function');
		server = await startRealRuntime();
		({ platform } = await import('./fixture/build/handler/platform.js'));
		({ wsConnections } = await import('./fixture/build/handler/state.js'));
	}, 400000);
	afterEach(async () => {
		connection?.close();
		connection = undefined;
		delete globalThis.window;
		delete globalThis.document;
		resetRuntimeEnv();
		await relay?.close();
		relay = undefined;
	});
	afterAll(async () => { await server?.stop(); });

	async function connectThroughRelay() {
		relay = await startRelay(server.port);
		installFastTime();
		connection = client.connect({ url: 'ws://127.0.0.1:' + relay.port + '/ws', reconnectInterval: 50 });
		const states = [];
		connection.status.subscribe((s) => states.push(s));
		const live = [];
		connection.on('liveness-topic').subscribe((e) => { if (e) live.push(e.data); });
		await waitFor(() => states.at(-1) === 'open' && platform.subscribers('liveness-topic') >= 1, 'open');
		await waitFor(() => relay.answers() === 1, 'confirmation');
		return { states, live };
	}

	it('keeps a quiet healthy socket: every idle window is a probe the server answers', async () => {
		const { states } = await connectThroughRelay();
		// Four idle windows of real silence from the application.
		await pause((4 * IDLE_MS) / SCALE);
		expect(relay.answers(), 'one confirmation plus an answer per idle window').toBeGreaterThanOrEqual(4);
		expect(relay.accepted(), 'the same TCP connection the whole time').toBe(1);
		expect(states.filter((s) => s !== 'open' && s !== 'connecting' && s !== 'disconnected'), 'no failure').toEqual([]);
		expect(states.at(-1)).toBe('open');
		expect(states.filter((s) => s === 'open')).toHaveLength(1);
	}, 30000);

	it('drops a half-open socket within one idle window plus the answer budget and resumes delivery', async () => {
		const { states, live } = await connectThroughRelay();
		const previous = new Set(wsConnections);
		relay.blackhole();
		const deadAt = performance.now();
		await waitFor(() => states.includes('disconnected'), 'drop', 10000);
		const detectedAfter = (performance.now() - deadAt) * SCALE;
		// Nothing can be condemned before a probe had its whole budget...
		expect(detectedAfter).toBeGreaterThanOrEqual(BUDGET_MS * 0.9);
		// ...and the drop does not wait for any close handshake or idle timeout.
		expect(detectedAfter).toBeLessThan(IDLE_MS + BUDGET_MS + 10000);
		await waitFor(() => states.at(-1) === 'open' && relay.accepted() === 2, 'reconnect', 10000);
		// The blackholed connection can remain subscribed on the server.
		// Wait for the replacement socket itself before publishing to it.
		await waitFor(() => [...wsConnections].some((ws) => !previous.has(ws) && ws.isSubscribed('liveness-topic')), 'resubscribe');
		platform.publish('liveness-topic', 'update', 'after-reconnect', { seq: false, relay: false });
		await waitFor(() => live.includes('after-reconnect'), 'delivery on the new socket');
	}, 30000);

	// A page whose window and document are event targets, installed before the
	// client connects so it attaches its lifecycle listeners to them.
	function installPage() {
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		const doc = Object.assign(new EventTarget(), { hidden: false });
		globalThis.window = win;
		globalThis.document = doc;
		return { win, doc };
	}

	it('closes the socket when the page enters the back/forward cache and reconnects when it is restored', async () => {
		const page = installPage();
		const { states, live } = await connectThroughRelay();
		page.win.dispatchEvent(new Event('pagehide'));
		await waitFor(() => platform.subscribers('liveness-topic') === 0, 'the server sees the close');
		expect(states.at(-1)).toBe('disconnected');
		// Many reconnect intervals pass while the page sits in the cache, and
		// nothing dials.
		await pause(20000 / SCALE);
		expect(relay.accepted(), 'no reconnect while cached').toBe(1);
		page.win.dispatchEvent(new Event('pageshow'));
		await waitFor(() => states.at(-1) === 'open' && relay.accepted() === 2, 'restore');
		await waitFor(() => platform.subscribers('liveness-topic') >= 1, 'resubscribe');
		platform.publish('liveness-topic', 'update', 'after-restore', { seq: false, relay: false });
		await waitFor(() => live.includes('after-restore'), 'delivery on the restored socket');
		// The page lifecycle listeners leave with the connection.
		connection.close();
		connection = undefined;
		page.win.dispatchEvent(new Event('pageshow'));
		await pause(2000 / SCALE);
		expect(relay.accepted()).toBe(2);
	}, 30000);

	it('probes as soon as a hidden page is visible again instead of waiting out the idle window', async () => {
		const page = installPage();
		const { states } = await connectThroughRelay();
		page.doc.hidden = true;
		page.doc.dispatchEvent(new Event('visibilitychange'));
		relay.blackhole();
		// Ten seconds of silence in the background: well short of the idle
		// window, long enough that the socket is no longer proven.
		await pause(10000 / SCALE);
		page.doc.hidden = false;
		const wakeAt = performance.now();
		page.doc.dispatchEvent(new Event('visibilitychange'));
		await waitFor(() => states.includes('disconnected'), 'drop', 10000);
		const detectedAfter = (performance.now() - wakeAt) * SCALE;
		expect(detectedAfter).toBeGreaterThanOrEqual(BUDGET_MS * 0.9);
		// The idle tick alone would probe twenty seconds after the wake and
		// condemn the socket at thirty-five.
		expect(detectedAfter, 'probed at the wake').toBeLessThan(BUDGET_MS + 10000);
		await waitFor(() => states.at(-1) === 'open' && relay.accepted() === 2, 'reconnect', 10000);
	}, 30000);
});

// The page lifecycle as the server sees it: the close code a navigation
// produces, and the events published while the page sat in the back/forward
// cache, replayed by the server's resume hook when the page comes back.
(hasUWS ? describe : describe.skip)('the back/forward cache against a server with a resume hook', () => {
	let test, connection;
	afterEach(async () => {
		connection?.close();
		connection = undefined;
		delete globalThis.window;
		delete globalThis.document;
		await test?.close();
	});

	it.each([['pagehide', 'pageshow'], ['freeze', 'resume']])('closes normally on %s and replays missed events on %s', async (hide, show) => {
		const closes = [];
		const replay = createReplay({ size: 100 });
		const { createTestServer } = await import('../src/testing.js');
		test = await createTestServer({
			handler: {
				resume(ws, { lastSeenSeqs, platform }) {
					for (const [topic, since] of Object.entries(lastSeenSeqs)) replay.replay(ws, topic, since, platform);
				},
				close(_ws, ctx) { closes.push(ctx.code); }
			}
		});
		// A fresh replay buffer starts a new epoch. Keep the two histories separate.
		const topic = 'cached-' + hide;
		const win = Object.assign(new EventTarget(), { location: { protocol: 'http:', host: '127.0.0.1' } });
		globalThis.window = win;
		globalThis.document = Object.assign(new EventTarget(), { hidden: false });
		const target = hide === 'freeze' ? globalThis.document : win;
		connection = client.connect({ url: test.wsUrl, reconnectInterval: 50 });
		const live = [];
		const replayed = [];
		connection.on(topic).subscribe((e) => { if (e) live.push(e.data); });
		connection.on('__replay:' + topic).subscribe((e) => { if (e?.event === 'msg') replayed.push(e.data.data); });
		await waitFor(() => test.platform.subscribers(topic) === 1, 'subscribed');
		replay.publish(test.platform, topic, 'update', 'before');
		await waitFor(() => live.includes('before'), 'live before');

		target.dispatchEvent(new Event(hide));
		await waitFor(() => closes.length === 1, 'server close');
		expect(closes).toEqual([1000]);
		replay.publish(test.platform, topic, 'update', 'while-cached-1');
		replay.publish(test.platform, topic, 'update', 'while-cached-2');

		target.dispatchEvent(new Event(show));
		await waitFor(() => replayed.length === 2, 'replay');
		expect(replayed).toEqual(['while-cached-1', 'while-cached-2']);
		replay.publish(test.platform, topic, 'update', 'after');
		await waitFor(() => live.includes('after'), 'live after');
		expect(live).toEqual(['before', 'after']);
	}, 30000);
});
