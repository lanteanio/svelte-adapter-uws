import { describe, it, expect, afterEach, vi } from 'vitest';
import { createLanteanClient } from '../examples/minimal-client.mjs';
// The shared gate, not a local try/import: this suite is what backs the
// published promise that the example client is exercised against the reference
// server, and a skipped suite reports PASSED with zero assertions. Taking the
// helper's flag is what makes REQUIRE_UWS / CI turn a missing addon into a
// failure here too - a local import could only ever skip.
import { hasUWS } from './helpers/real-runtime.js';

// Keeps the Core client example honest: it must connect, subscribe,
// dispatch data events, and track the resume state (lastSeq + epoch) against the
// real reference server. Proves the "a JSON-only client is complete" claim by
// construction (PROTOCOL.md section 13).

const uWS = hasUWS ? (await import('uWebSockets.js')).default : null;
const describeUWS = hasUWS ? describe : describe.skip;

let server;
/** @type {any} */
let client;

describe('examples/minimal-client.mjs teardown', () => {
	afterEach(() => vi.useRealTimers());

	it('keeps the generation with the offset across resets, late traffic and a lost recovery ack', () => {
		vi.useFakeTimers();
		let peer;
		let request;
		class Socket {
			constructor() { peer = this; }
			send(text) { request = JSON.parse(text); }
			close() { this.onclose?.(); }
		}
		const seen = [];
		const local = createLanteanClient('ws://localhost/', { WebSocket: Socket, onEvent: (_topic, event) => seen.push(event) });
		const receive = frame => peer.onmessage({ data: JSON.stringify(frame) });
		const reconnect = () => {
			peer.close();
			vi.advanceTimersByTime(500);
			receive({ type: 'welcome' });
			return request.recover;
		};
		local.subscribe('room');
		receive({ type: 'welcome' });
		receive({ type: 'subscribed', topic: 'room', epoch: 5, ref: request.ref });
		receive({ topic: 'room', event: 'put', seq: 12, epoch: 5 });
		expect(reconnect()).toEqual({ offset: 12, epoch: 5 });
		receive({ topic: 'room', event: 'put', seq: 15, epoch: 5 });
		expect(reconnect()).toEqual({ offset: 12, epoch: 5 });
		receive({ topic: '__replay:room', event: 'rehydrate', data: { epoch: 0 } });
		receive({ type: 'subscribed', topic: 'room', epoch: 0, ref: request.ref });
		receive({ topic: 'room', event: 'put', seq: 1, epoch: 0 });
		receive({ topic: 'room', event: 'put', seq: 18, epoch: 5 });
		receive({ topic: 'room', event: 'put', seq: 19 });
		expect(reconnect()).toEqual({ offset: 1, epoch: 0 });
		seen.length = 0;
		receive({ topic: '__replay:room', event: 'msg', data: null });
		receive({ topic: '__replay:room', event: 'msg' });
		expect(seen).toEqual(['msg', 'msg']);
		expect(reconnect()).toEqual({ offset: 1, epoch: 0 });
		local.close();
	});

	it('cancels a pending reconnect and remains safe when closed twice', () => {
		vi.useFakeTimers();
		const sockets = [];
		class FakeWebSocket {
			constructor() {
				this.readyState = 0;
				this.closeCalls = 0;
				sockets.push(this);
			}
			send() {}
			close() {
				this.closeCalls++;
				this.readyState = 3;
				this.onclose?.();
			}
		}

		const localClient = createLanteanClient('ws://localhost:9/', { WebSocket: FakeWebSocket });
		const first = sockets[0];
		expect(first.onerror).toBeTypeOf('function');

		// Model the server disappearing: onclose arms the 500 ms reconnect.
		first.onclose();
		expect(vi.getTimerCount()).toBe(1);

		localClient.close();
		localClient.close();
		expect(first.closeCalls).toBe(1);
		expect(vi.getTimerCount()).toBe(0);

		vi.advanceTimersByTime(1000);
		expect(sockets, 'close() must prevent every later dial').toHaveLength(1);
	});
});

describeUWS('examples/minimal-client.mjs (Core class)', () => {
	afterEach(async () => {
		// The client FIRST, and this is not tidiness. The example reconnects
		// 500 ms after any close, so a client left running when the server goes
		// away retries into a dead port forever - and `ws` throws that connect
		// error uncaught into whichever test file the worker happens to be
		// running when the timer fires. That is where this suite's stray
		// ECONNREFUSED came from, attributed to a different innocent file every
		// run for as long as it went unnoticed.
		client?.close();
		client = null;
		await server?.close();
		server = null;
	});

	it('connects, subscribes, and dispatches a published data event', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let platform;
		server = await createTestServer({
			handler: { open(_ws, ctx) { platform = ctx.platform; } }
		});

		const { WebSocket } = await import('ws');
		const received = [];
		client = createLanteanClient(server.wsUrl, {
			WebSocket,
			onEvent: (topic, event, data) => received.push({ topic, event, data })
		});

		// Wait for welcome + sessionId.
		await new Promise((r) => setTimeout(r, 60));
		expect(client.sessionId).toBeTypeOf('string');

		client.subscribe('room:1');
		await new Promise((r) => setTimeout(r, 60));

		// Publish a sequenced event to the subscribed topic.
		platform.publish('room:1', 'update', { n: 1 }, { seq: 5 });
		await new Promise((r) => setTimeout(r, 60));

		expect(received).toContainEqual({ topic: 'room:1', event: 'update', data: { n: 1 } });
	});
});
