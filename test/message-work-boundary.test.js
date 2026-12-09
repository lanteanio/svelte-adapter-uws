// The work the adapter runs for an admitted client frame (the relay publish
// behind a JSON game frame) is contained: a throw or a rejection closes that one
// connection with 1011 and reports ADAPTER-ERR-MESSAGE-WORK, instead of
// escaping a message callback the socket host never awaits, where it becomes
// an unhandled rejection that ends the worker.
//
// Driven twice: directly, with admission on and off and with sync and async
// work, and through createTestServer, where a game frame's publish is made to
// throw and the client must see a 1011 close while the server keeps serving.

import { bindIngress, dispatchIngressFrame, registerIngress } from '../src/runtime/handler/ingress.js';
import { registerGameIngress } from '../src/runtime/handler/game-ingress.js';
import { buildBinaryFrame } from '../src/runtime/wire.js';
import { encodeValue } from '../src/runtime/wire-value.js';
import { assert, WS_PUBLISH_GRANT } from '../src/runtime/utils.js';
import { describe, it, expect, afterEach } from 'vitest';
import { createMessageAdmission, runAdmittedMessageWork } from '../src/runtime/utils/message-admission.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../src/runtime/error-registry.js';

afterEach(() => { setOperationalEventSink(null); });

function fakeSocket() {
	const closes = [];
	return {
		closes,
		getUserData: () => ({}),
		end(code, reason) { closes.push([code, reason]); }
	};
}

function captureEvents() {
	const events = [];
	setOperationalEventSink((record) => { events.push(record); });
	return events;
}

const admissions = {
	'admission off': () => createMessageAdmission(undefined),
	'admission on': () => createMessageAdmission({ perConnectionRate: 100, rateWindowMs: 60_000 })
};

describe('admitted message work is contained', () => {
	for (const [label, make] of Object.entries(admissions)) {
		it(`${label}: a synchronous throw closes the connection 1011 and is reported`, () => {
			const events = captureEvents();
			const ws = fakeSocket();
			const admission = make();
			const outcome = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, () => { throw new Error('boom'); }, () => {});
			expect(outcome).toBeUndefined();
			expect(ws.closes).toEqual([[1011, 'Message handling error']]);
			const reported = events.filter((e) => e.event === 'ws.message-work.failed');
			expect(reported).toHaveLength(1);
			expect(reported[0].attributes.errorId).toBe(ADAPTER_ERROR_IDS.MESSAGE_WORK);
			expect(reported[0].attributes.error.message).toBe('boom');
		});

		it(`${label}: an async rejection closes the connection 1011 and is reported`, async () => {
			const events = captureEvents();
			const ws = fakeSocket();
			const admission = make();
			const outcome = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, async () => { throw new Error('later'); }, () => {});
			await expect(outcome).resolves.toBeUndefined();
			expect(ws.closes).toEqual([[1011, 'Message handling error']]);
			expect(events.filter((e) => e.event === 'ws.message-work.failed')).toHaveLength(1);
		});

		it(`${label}: work that succeeds is not reported and leaves the connection open`, () => {
			const events = captureEvents();
			const ws = fakeSocket();
			const admission = make();
			expect(runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, () => 7, () => {})).toBe(7);
			expect(ws.closes).toEqual([]);
			expect(events.filter((e) => e.event === 'ws.message-work.failed')).toEqual([]);
		});
	}
});

it('holds the binary game permit through a bounded asynchronous route rejection', async () => {
	const events = captureEvents();
	const ws = fakeSocket();
	const ud = { [WS_PUBLISH_GRANT]: 'arena' };
	ws.getUserData = () => ud;
	registerGameIngress();
	expect(bindIngress(ud, ws, 1, 'game:1')).toBe(true);
	const admission = createMessageAdmission({ perConnectionConcurrent: 1, maxQueue: 1 });
	const frame = buildBinaryFrame(1, 1, 1, encodeValue(['move', { x: 1 }, 5]));
	let rejectDelivery;
	const delivery = new Promise((_, reject) => { rejectDelivery = reject; });
	const work = runAdmittedMessageWork(admission, ws, { data: frame },
		() => dispatchIngressFrame(ws, ud, frame, { publishGame: () => delivery }, () => {}), () => {});
	let nextStarted = false;
	const next = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(1) }, () => { nextStarted = true; }, () => {});
	await Promise.resolve();
	expect(nextStarted).toBe(false);
	rejectDelivery(new Error('application delivery unavailable'));
	await Promise.all([work, next]);
	expect(nextStarted).toBe(true);
	expect(ws.closes.map(([code]) => code)).toEqual([1011]);
	expect(events.filter(e => e.event === 'ws.message-work.failed')).toHaveLength(1);
});

it('keeps a replacement ingress failure local to its registered route', async () => {
	const ws = fakeSocket(), ud = {};
	try {
		registerIngress('game:1', { decode: () => 1, route: async () => { throw new Error('route unavailable'); } });
		expect(bindIngress(ud, ws, 1, 'game:1')).toBe(true);
		await dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 1, 1, new Uint8Array(0)), {}, () => {});
		expect(ws.closes).toEqual([]);
	} finally { registerGameIngress(); }
});

it('preserves test-mode framework invariant failures and contains an unavailable socket close', async () => {
	const gate = createMessageAdmission(undefined);
	const events = captureEvents();
	const ws = fakeSocket();
	expect(() => runAdmittedMessageWork(gate, ws, {}, () => assert(false, 'test.game.work'), () => {})).toThrow('test.game.work');
	await expect(runAdmittedMessageWork(gate, ws, {}, async () => assert(false, 'test.game.work'), () => {})).rejects.toThrow('test.game.work');
	ws.end = () => { throw new Error('closed'); };
	expect(runAdmittedMessageWork(gate, ws, {}, () => { throw new Error('work unavailable'); }, () => {})).toBeUndefined();
	expect(events.filter(e => e.event === 'ws.message-work.failed')).toHaveLength(1);
});

let uWS = null;
try { uWS = (await import('uWebSockets.js')).default; } catch { uWS = null; }
if (!uWS && (process.env.REQUIRE_UWS === '1' || process.env.CI === 'true')) {
	throw new Error('uWebSockets.js is not installed; this suite would skip and report PASSED.');
}

describe.skipIf(!uWS)('a throwing game publish on createTestServer', () => {
	/** @type {any} */
	let server = null;
	const sockets = [];
	afterEach(async () => {
		for (const s of sockets.splice(0)) { try { s.terminate(); } catch { /* gone */ } }
		await server?.close();
		server = null;
	});

	it('closes only the sender 1011 and the server keeps serving', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const { WebSocket } = await import('ws');
		const events = captureEvents();
		server = await createTestServer({
			handler: {
				message(ws, { msg, platform }) {
					if (msg?.type === 'arm') platform.grantPublish(ws, 'arena:1');
				}
			}
		});
		const open = async () => {
			const ws = new WebSocket(server.wsUrl);
			sockets.push(ws);
			const frames = [];
			let closed = null;
			ws.on('message', (raw) => { try { frames.push(JSON.parse(raw.toString())); } catch { /* binary */ } });
			ws.on('close', (code) => { closed = code; });
			await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
			return { ws, frames, closed: () => closed };
		};
		const a = await open();
		a.ws.send(JSON.stringify({ type: 'arm' }));
		await new Promise((r) => setTimeout(r, 50));
		// Stands in for any defect in the relay publish.
		server.platform.publishGame = () => { throw new Error('publish failed'); };
		a.ws.send(JSON.stringify({ type: 'game', event: 'move', data: null, id: 1 }));
		const deadline = Date.now() + 2000;
		while (a.closed() === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		expect(a.closed()).toBe(1011);
		expect(events.filter((e) => e.event === 'ws.message-work.failed')).toHaveLength(1);
		// Another connection is still served.
		const b = await open();
		b.ws.send(JSON.stringify({ type: 'subscribe', topic: 'still-up', ref: 1 }));
		const until = Date.now() + 2000;
		while (!b.frames.some((f) => f?.type === 'subscribed') && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
		expect(b.frames.some((f) => f?.type === 'subscribed')).toBe(true);
	});
});
