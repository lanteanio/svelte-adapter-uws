// The bundled client coalesces the releases of one tick into one
// unsubscribe-batch frame, but never moves them behind a frame the application
// or the topic plane sends later in that tick. A message that makes the server
// subscribe the socket again (as a server-managed stream attach does) must
// arrive after the release it follows, or the late unsubscribe undoes it, and
// at the subscription cap a freed slot has to reach the server before the
// subscribe that uses it.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';
import { connectCore } from '../src/client.js';
import { withTopics } from '../src/client-topics.js';
import { withIngress } from '../src/client-ingress.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';

async function until(predicate, what, ms = 3000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe('the bundled client keeps coalesced unsubscribes in wire order', () => {
	let server;
	let conn;
	let previous;
	afterEach(async () => {
		try { conn?.close(); } catch { /* closed */ }
		conn = null;
		if (previous !== undefined) globalThis.WebSocket = previous;
		previous = undefined;
		await server?.close();
		server = null;
	});

	/** Boot a server whose `rejoin` message subscribes the socket, and a recording client. */
	async function boot() {
		server = await createTestServer({
			handler: {
				message(ws, { data, platform }) {
					const msg = JSON.parse(Buffer.from(data).toString());
					if (msg.type === 'rejoin') platform.subscribe(ws, msg.topic);
				}
			}
		});
		const sent = [];
		previous = globalThis.WebSocket;
		globalThis.WebSocket = class extends WebSocket {
			constructor(url) {
				super(url);
				const send = this.send.bind(this);
				this.send = (data) => {
					if (typeof data === 'string') sent.push(JSON.parse(data));
					return send(data);
				};
			}
		};
		conn = withTopics(connectCore({ url: server.wsUrl }));
		await until(() => conn.baseEpochMs !== null, 'hello-ok');
		return sent;
	}

	const types = (sent) => sent.filter((f) => f.type !== 'hello').map((f) => f.type + ':' + (f.topic ?? f.topics?.join(',')));

	it('sends a held release before a message sent later in the same tick', async () => {
		const sent = await boot();
		const off = conn.on('room').subscribe(() => {});
		await until(() => server.platform.subscribers('room') === 1, 'the subscription');
		const before = sent.length;
		off();
		conn.send({ type: 'rejoin', topic: 'room' });
		await until(() => sent.length >= before + 2, 'both frames');
		expect(types(sent.slice(before))).toEqual(['unsubscribe:room', 'rejoin:room']);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(server.platform.subscribers('room')).toBe(1);
	});

	it('sends a release made in the same tick before the coalesced subscribe', async () => {
		const sent = await boot();
		const offA = conn.on('a').subscribe(() => {});
		await until(() => server.platform.subscribers('a') === 1, 'the first subscription');
		const before = sent.length;
		// The subscribe is queued first; the release still reaches the server first.
		const offB = conn.on('b').subscribe(() => {});
		offA();
		await until(() => server.platform.subscribers('b') === 1, 'the second subscription');
		expect(types(sent.slice(before))).toEqual(['unsubscribe:a', 'subscribe:b']);
		offB();
	});

	it('still coalesces releases with nothing sent between them', async () => {
		const sent = await boot();
		const offs = ['x', 'y', 'z'].map((topic) => conn.on(topic).subscribe(() => {}));
		await until(() => ['x', 'y', 'z'].every((topic) => server.platform.subscribers(topic) === 1), 'the subscriptions');
		const before = sent.length;
		for (const off of offs) off();
		await until(() => sent.length > before, 'the release');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(types(sent.slice(before))).toEqual(['unsubscribe-batch:x,y,z']);
	});
});

// The frames the plane and the ingress lane send on their own, driven through a
// socket the test controls so a timer or a send can land in the same tick as a
// release.
class ControlledSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	static last = null;
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.bufferedAmount = 0;
		this.sent = [];
		ControlledSocket.last = this;
	}
	send(value) { this.sent.push(value); }
	close() { this.readyState = 3; }
	open() { this.readyState = 1; this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' }); }
	receive(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
	/** The frames from index `from` on, binary ones as `binary:<id>`. */
	since(from) {
		return this.sent.slice(from).map((value) => {
			if (typeof value !== 'string') return 'binary:' + value[2];
			const frame = JSON.parse(value);
			return frame.type + ':' + (frame.topic ?? frame.topics?.join(',') ?? frame.kind);
		});
	}
}

describe('the plane and the ingress lane flush held unsubscribes first', () => {
	const original = { WebSocket: globalThis.WebSocket, window: globalThis.window, document: globalThis.document };
	/** @type {Array<{ cb: () => void, ms: number }>} */
	let timers;
	let conn;
	const microtasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

	beforeEach(() => {
		timers = [];
		setRuntimeEnv({ timers: { set: (cb, ms) => { timers.push({ cb, ms }); return timers.length; }, clear() {} } });
		globalThis.WebSocket = /** @type {any} */ (ControlledSocket);
		const events = { addEventListener() {}, removeEventListener() {} };
		globalThis.window = /** @type {any} */ ({ ...events, location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' } });
		globalThis.document = /** @type {any} */ ({ ...events, hidden: false });
	});
	afterEach(() => {
		try { conn?.close(); } catch { /* closed */ }
		conn = null;
		resetRuntimeEnv();
		Object.assign(globalThis, original);
	});

	/** Open a client whose server confirmed unsubscribe batching (and ingress). */
	async function open() {
		conn = withTopics(connectCore({ url: 'ws://localhost/ws' }));
		const sock = ControlledSocket.last;
		sock.open();
		sock.receive({ type: 'hello-ok', t: 1, unsubscribeBatch: true, ingress: true });
		return sock;
	}

	it('sends a held release before the retry of a rate-limited subscribe', async () => {
		const sock = await open();
		const offA = conn.on('a').subscribe(() => {});
		conn.on('b').subscribe(() => {});
		await microtasks();
		const batch = sock.sent.map((v) => JSON.parse(v)).find((f) => f.type === 'subscribe-batch');
		expect(batch.topics).toEqual(['a', 'b']);
		sock.receive({ type: 'subscribed', topic: 'a', ref: batch.ref });
		sock.receive({ type: 'subscribe-denied', topic: 'b', ref: batch.ref, reason: 'RATE_LIMITED' });
		const retry = timers.at(-1);
		expect(retry.ms).toBeGreaterThanOrEqual(250);
		const before = sock.sent.length;
		// The release and the retry timer land in the same tick.
		offA();
		retry.cb();
		await microtasks();
		expect(sock.since(before)).toEqual(['unsubscribe:a', 'subscribe-batch:b']);
	});

	it('sends a held release before an ingress bind announce', async () => {
		const sock = await open();
		const off = conn.on('x').subscribe(() => {});
		await microtasks();
		const ingress = withIngress(conn);
		const before = sock.sent.length;
		off();
		ingress.bind('cursor.move:1', { topic: 'board' });
		await microtasks();
		expect(sock.since(before)).toEqual(['unsubscribe:x', 'ingress-bind:cursor.move:1']);
	});

	it('sends a held release before a binary ingress frame', async () => {
		const sock = await open();
		const off = conn.on('y').subscribe(() => {});
		await microtasks();
		const binding = withIngress(conn).bind('cursor.move:1', { topic: 'board' });
		const id = JSON.parse(sock.sent.at(-1)).id;
		sock.receive({ type: 'ingress-bound', id });
		expect(binding.live()).toBe(true);
		const before = sock.sent.length;
		off();
		expect(binding.send(1, new Uint8Array(16))).toBe(true);
		await microtasks();
		expect(sock.since(before)).toEqual(['unsubscribe:y', 'binary:' + id]);
	});
});
