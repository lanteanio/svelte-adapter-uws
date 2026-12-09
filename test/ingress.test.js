// Coverage for binary ingress (client->server 0x03): the generic server-side
// registry + binding + route seam (src/runtime/handler/ingress.js) and the
// smooth command payload codec that is its first consumer. The load-bearing
// property is the route-target invariant: a decoded ingress batch equals the
// Array<{id,cmd}> the JSON volatile-RPC path would have delivered.

import { describe, it, expect, afterEach } from 'vitest';
import {
	registerIngress,
	getIngress,
	_resetIngressRegistry,
	bindIngress,
	dispatchIngressFrame,
	ingressOkFrame,
	ingressBoundFrame,
	WIRE_INGRESS_CAP
} from '../src/runtime/handler/ingress.js';
import { buildBinaryFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { registerGameIngress, GAME_INGRESS_KIND } from '../src/runtime/handler/game-ingress.js';
import {
	encodeSmoothCommandBatch,
	decodeSmoothCommandBatch,
	SMOOTH_COMMAND_CAPABILITY,
	SMOOTH_COMMAND_SCHEMA_VERSION
} from '../src/plugins/smooth/codec.js';
import { WS_INGRESS_BINDINGS, MAX_INGRESS_BINDINGS_PER_CONNECTION, MAX_INGRESS_TARGET_BYTES } from '../src/runtime/utils.js';
import { mockWs } from './_helpers.js';

let uWS;
try {
	uWS = (await import('uWebSockets.js')).default;
} catch {
	uWS = null;
}
const describeUWS = uWS ? describe : describe.skip;
const { createTestServer } = uWS ? await import('../src/testing.js') : {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, timeout = 1500) {
	const start = Date.now();
	while (!pred()) {
		if (Date.now() - start > timeout) throw new Error('waitUntil timed out');
		await sleep(10);
	}
}

async function connectClient(url, caps) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const frames = [];
	const waiters = [];
	ws.on('message', (raw, isBinary) => {
		const frame = isBinary
			? { binary: true, parsed: null }
			: { binary: false, parsed: (() => { try { return JSON.parse(raw.toString()); } catch { return null; } })() };
		frames.push(frame);
		for (let i = waiters.length - 1; i >= 0; i--) {
			if (waiters[i].pred(frame)) { waiters[i].resolve(frame); waiters.splice(i, 1); }
		}
	});
	await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
	if (caps) ws.send(JSON.stringify({ type: 'hello', caps }));
	return {
		ws,
		frames,
		send: (obj) => ws.send(JSON.stringify(obj)),
		sendBinary: (bytes) => ws.send(bytes),
		waitFor(pred, timeout = 1500) {
			const existing = frames.find(pred);
			if (existing) return Promise.resolve(existing);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('waitFor timed out')), timeout);
				waiters.push({ pred, resolve: (f) => { clearTimeout(timer); resolve(f); } });
			});
		}
	};
}

afterEach(() => {
	_resetIngressRegistry();
});

describe('ingress constants + control frames', () => {
	it('pins the capability token', () => {
		expect(WIRE_INGRESS_CAP).toBe('wire.ingress:1');
	});
	it('builds the ack frames', () => {
		expect(ingressOkFrame()).toBe('{"type":"ingress-ok"}');
		expect(JSON.parse(ingressBoundFrame(2 ** 32 + 3)).id).toBe(2 ** 32 + 3);
		expect(ingressBoundFrame(7)).toBe('{"type":"ingress-bound","id":7}');
		expect(JSON.parse(ingressBoundFrame(42))).toEqual({ type: 'ingress-bound', id: 42 });
	});
});

describe('ingress kind registry', () => {
	it('registers and resolves a handler by kind', () => {
		const handler = { decode: () => 1, route: () => {} };
		registerIngress('k:1', handler);
		expect(getIngress('k:1')).toBe(handler);
	});
	it('ignores an incomplete handler', () => {
		registerIngress('bad:1', { decode: () => 1 }); // no route
		expect(getIngress('bad:1')).toBe(null);
	});
	it('last registration for a kind wins', () => {
		const a = { decode: () => 'a', route: () => {} };
		const b = { decode: () => 'b', route: () => {} };
		registerIngress('k:1', a);
		registerIngress('k:1', b);
		expect(getIngress('k:1')).toBe(b);
	});
	it('resolves null for an unknown kind', () => {
		expect(getIngress('nope:1')).toBe(null);
	});
});

describe('bindIngress', () => {
	it('runs owner policy before attaching state, drops a refused rebind, and isolates the policy view', () => {
		const ud = {};
		const ws = mockWs(ud);
		let attached = 0;
		const handler = { decode: () => 1, route() {}, state: { onAttach() { attached++; } } };
		registerIngress('policy:1', { ...handler, bind(socket, target) {
			expect(socket).toBe(ws);
			const allowed = target.room === 'lobby';
			target.room = 'overwritten';
			return allowed;
		} });
		expect(bindIngress(ud, ws, 1, 'policy:1', { room: 'lobby' })).toBe(true);
		expect(ud[WS_INGRESS_BINDINGS].get(1).target).toEqual({ room: 'lobby' });
		expect(bindIngress(ud, ws, 1, 'policy:1', { room: 'closed' })).toBeNull();
		expect(ud[WS_INGRESS_BINDINGS].has(1)).toBe(false);
		for (const bind of [() => { throw Error('unavailable'); }, async () => { throw Error('unavailable'); }]) {
			registerIngress('policy:1', { ...handler, bind });
			expect(bindIngress(ud, ws, 2, 'policy:1', {})).toBeNull();
		}
		expect(attached).toBe(1);
	});
	it('stores the JSON-reparsed target so bind() and route() see identical normalized values and isolated copies', () => {
		const ud = {};
		const ws = mockWs(ud);
		const seenByBind = [];
		const seenByRoute = [];
		registerIngress('norm:1', {
			decode: (p) => p,
			bind(_ws, target) {
				seenByBind.push(structuredClone(target));
				if (target && typeof target === 'object') {
					target.limit = 123;
					if (target.nested) target.nested.tag = 'mutated-in-bind';
				}
				return true;
			},
			route(_ws, target) {
				seenByRoute.push(target);
			}
		});
		const overflowTarget = { limit: 1e999, nested: { tag: 'orig' } };
		expect(bindIngress(ud, ws, 1, 'norm:1', overflowTarget)).toBe(true);
		overflowTarget.nested.tag = 'mutated-by-caller';
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 1, 1, new Uint8Array([1])), null);
		expect(seenByBind[0]).toEqual({ limit: null, nested: { tag: 'orig' } });
		expect(seenByRoute[0]).toEqual({ limit: null, nested: { tag: 'orig' } });

		expect(bindIngress(ud, ws, 2, 'norm:1', -0)).toBe(true);
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 2, 2, new Uint8Array([1])), null);
		expect(Object.is(seenByBind[1], 0)).toBe(true);
		expect(Object.is(seenByRoute[1], 0)).toBe(true);

		expect(bindIngress(ud, ws, 3, 'norm:1', { offset: -0 })).toBe(true);
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 3, 3, new Uint8Array([1])), null);
		expect(Object.is(seenByBind[2].offset, 0)).toBe(true);
		expect(Object.is(seenByRoute[2].offset, 0)).toBe(true);
	});
	it('ignores native callable bind while keeping own, prototype, and inherited static bind policies', () => {
		const ud = {};
		const ws = mockWs(ud);
		const routed = [];
		function fnHandler() {}
		fnHandler.decode = (p) => p;
		fnHandler.route = (_ws, target) => routed.push(target);
		registerIngress('fn:1', fnHandler);
		expect(bindIngress(ud, ws, 1, 'fn:1', { room: 'a' })).toBe(true);
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 1, 1, new Uint8Array([1])), null);
		expect(routed).toEqual([{ room: 'a' }]);

		async function asyncFnHandler() {}
		asyncFnHandler.decode = (p) => p;
		asyncFnHandler.route = (_ws, target) => routed.push(target);
		registerIngress('asyncfn:1', asyncFnHandler);
		expect(bindIngress(ud, ws, 2, 'asyncfn:1', { room: 'b' })).toBe(true);
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 2, 2, new Uint8Array([1])), null);
		expect(routed[1]).toEqual({ room: 'b' });

		class PolicyHandler {
			decode(p) { return p; }
			route(_ws, target) { routed.push(target); }
			bind(_ws, target) { return target?.room === 'allowed'; }
		}
		registerIngress('cls:1', new PolicyHandler());
		expect(bindIngress(ud, ws, 3, 'cls:1', { room: 'denied' })).toBeNull();
		expect(bindIngress(ud, ws, 3, 'cls:1', { room: 'allowed' })).toBe(true);

		class BaseStaticHandler {
			static decode(p) { return p; }
			static route(_ws, target) { routed.push(target); }
			static bind(_ws, target) { return target?.ok === true; }
		}
		class SubStaticHandler extends BaseStaticHandler {}
		registerIngress('static-base:1', BaseStaticHandler);
		expect(bindIngress(ud, ws, 4, 'static-base:1', { ok: false })).toBeNull();
		expect(bindIngress(ud, ws, 4, 'static-base:1', { ok: true })).toBe(true);

		registerIngress('static-sub:1', SubStaticHandler);
		expect(bindIngress(ud, ws, 5, 'static-sub:1', { ok: false })).toBeNull();
		expect(bindIngress(ud, ws, 5, 'static-sub:1', { ok: true })).toBe(true);
	});
	it('passes undefined consistently to bind() and route() for omitted, targetless, and JSON-undefined targets', () => {
		const ud = {};
		const ws = mockWs(ud);
		const seenByBind = [];
		const seenByRoute = [];
		registerIngress('undef:1', {
			decode: (p) => p,
			bind(_ws, target) { seenByBind.push(target); return true; },
			route(_ws, target) { seenByRoute.push(target); }
		});
		expect(bindIngress(ud, ws, 1, 'undef:1', undefined)).toBe(true);
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 1, 1, new Uint8Array([1])), null);
		expect(seenByBind[0]).toBeUndefined();
		expect(seenByRoute[0]).toBeUndefined();

		expect(bindIngress(ud, ws, 2, 'undef:1', Symbol('x'))).toBe(true);
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 2, 2, new Uint8Array([1])), null);
		expect(seenByBind[1]).toBeUndefined();
		expect(seenByRoute[1]).toBeUndefined();

		expect(bindIngress(ud, ws, 3, 'undef:1', () => {})).toBe(true);
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 3, 3, new Uint8Array([1])), null);
		expect(seenByBind[2]).toBeUndefined();
		expect(seenByRoute[2]).toBeUndefined();

		let gameBindTarget = 'unset';
		let allowGame = false;
		registerIngress(GAME_INGRESS_KIND, {
			decode: (p) => p,
			bind(_ws, target) { gameBindTarget = target; return allowGame; },
			route(_ws, target) { seenByRoute.push(target); }
		});
		expect(bindIngress(ud, ws, 4, GAME_INGRESS_KIND, { blob: 'x'.repeat(6000) })).toBeNull();
		expect(gameBindTarget).toBeUndefined();
		allowGame = true;
		expect(bindIngress(ud, ws, 4, GAME_INGRESS_KIND, { blob: 'x'.repeat(6000) })).toBe(true);
		expect(gameBindTarget).toBeUndefined();
		expect(ud[WS_INGRESS_BINDINGS].get(4).target).toBeUndefined();
	});
	it('rejects id 0 and non-positive or non-safe integer ids', () => {
		registerIngress('k:1', { decode: (p) => p, route: () => {} });
		const ud = {};
		const ws = mockWs(ud);
		for (const badId of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1']) {
			expect(bindIngress(ud, ws, badId, 'k:1', {})).toBe(false);
		}
		expect(ud[WS_INGRESS_BINDINGS]).toBeUndefined();
		expect(bindIngress(ud, ws, 1, 'k:1', {})).toBe(true);
	});
	it('stores a binding for a known kind and returns true', () => {
		registerIngress('k:1', { decode: (p) => p, route: () => {} });
		const ud = {};
		const ws = mockWs(ud);
		expect(bindIngress(ud, ws, 5, 'k:1', { any: 'target' })).toBe(true);
		const map = ud[WS_INGRESS_BINDINGS];
		expect(map.has(5)).toBe(true);
		expect(map.get(5).target).toEqual({ any: 'target' });
	});
	it('refuses an unknown kind (no binding, no ack) so the client keeps JSON', () => {
		const ud = {};
		expect(bindIngress(ud, mockWs(ud), 5, 'unknown:1', {})).toBe(false);
		expect(ud[WS_INGRESS_BINDINGS]).toBeUndefined();
	});
	it('runs an optional per-binding state factory', () => {
		let attached = 0;
		registerIngress('stateful:1', {
			decode: () => 1,
			route: () => {},
			state: { onAttach: () => { attached++; return { dict: true }; } }
		});
		const ud = {};
		bindIngress(ud, mockWs(ud), 1, 'stateful:1', {});
		expect(attached).toBe(1);
		expect(ud[WS_INGRESS_BINDINGS].get(1).state).toEqual({ dict: true });
	});
	it('refuses binds past the per-connection cap; earlier bindings still bind and route', () => {
		const routed = [];
		registerIngress('k:1', { decode: (p) => p, route: () => routed.push(1) });
		const ud = {};
		const ws = mockWs(ud);
		for (let i = 1; i <= MAX_INGRESS_BINDINGS_PER_CONNECTION; i++) {
			expect(bindIngress(ud, ws, i, 'k:1', {})).toBe(true);
		}
		// The cap+1th bind gets no binding and no ack (false) - the caller keeps
		// that id on its JSON fallback, exactly like an unknown kind.
		expect(bindIngress(ud, ws, MAX_INGRESS_BINDINGS_PER_CONNECTION + 1, 'k:1', {})).toBe(false);
		const map = ud[WS_INGRESS_BINDINGS];
		expect(map.size).toBe(MAX_INGRESS_BINDINGS_PER_CONNECTION);
		expect(map.has(MAX_INGRESS_BINDINGS_PER_CONNECTION + 1)).toBe(false);
		// Rebinding an already-bound id still works at the cap...
		expect(bindIngress(ud, ws, 1, 'k:1', {})).toBe(true);
		// ...and the earlier bindings still route.
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 2, 1, new Uint8Array([1])), null);
		expect(routed).toHaveLength(1);
	});
	it('refuses a binding whose retained target exceeds the serialized-size bound', () => {
		registerIngress('k:1', { decode: (p) => p, route: () => {} });
		const ud = {};
		const oversized = { blob: 'x'.repeat(MAX_INGRESS_TARGET_BYTES) };
		expect(bindIngress(ud, mockWs(ud), 1, 'k:1', oversized)).toBe(false);
		expect(ud[WS_INGRESS_BINDINGS]).toBeUndefined();
		// A target within the bound still binds and is retained.
		expect(bindIngress(ud, mockWs(ud), 1, 'k:1', { path: 'p', room: ['r'] })).toBe(true);
		expect(ud[WS_INGRESS_BINDINGS].get(1).target).toEqual({ path: 'p', room: ['r'] });
	});
	it('does not retain the target for a kind whose route never reads it (game:1)', () => {
		registerGameIngress();
		const ud = {};
		// Even a huge attacker target binds (nothing needs refusing) yet the
		// binding retains no target - the route derives the topic from the
		// connection's publish grant.
		expect(bindIngress(ud, mockWs(ud), 1, GAME_INGRESS_KIND, { blob: 'x'.repeat(6000) })).toBe(true);
		expect(ud[WS_INGRESS_BINDINGS].get(1).target).toBeUndefined();
	});
});

describe('dispatchIngressFrame', () => {
	it('decodes and routes a 0x03 frame to the bound destination', () => {
		const routed = [];
		registerIngress('echo:1', {
			decode: (payload, schemaVersion) => ({ schemaVersion, text: new TextDecoder().decode(payload) }),
			route: (ws, target, value, platform, seq) => routed.push({ target, value, platform, seq })
		});
		const ud = { platformMarker: 1 };
		const ws = mockWs(ud);
		bindIngress(ud, ws, 9, 'echo:1', { room: 'r1' });

		const payload = new TextEncoder().encode('hello');
		const frame = buildBinaryFrame(3 /* schemaVersion */, 9 /* ingress id */, 1 /* seq */, payload);
		dispatchIngressFrame(ws, ud, frame, { p: 'platform' });

		expect(routed).toHaveLength(1);
		expect(routed[0].target).toEqual({ room: 'r1' });
		expect(routed[0].value).toEqual({ schemaVersion: 3, text: 'hello' });
		expect(routed[0].seq).toBe(1);
		expect(routed[0].platform).toEqual({ p: 'platform' });
	});

	it('drops a frame for an unbound id without routing', () => {
		const routed = [];
		registerIngress('echo:1', { decode: (p) => p, route: () => routed.push(1) });
		const ud = {};
		const ws = mockWs(ud);
		bindIngress(ud, ws, 9, 'echo:1', {});
		// id 4 was never bound.
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 4, 1, new Uint8Array([1])), null);
		expect(routed).toHaveLength(0);
	});

	it('drops a frame whose decode declines (returns null)', () => {
		const routed = [];
		registerIngress('decline:1', { decode: () => null, route: () => routed.push(1) });
		const ud = {};
		const ws = mockWs(ud);
		bindIngress(ud, ws, 1, 'decline:1', {});
		dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 1, 1, new Uint8Array([1])), null);
		expect(routed).toHaveLength(0);
	});

	it('swallows a throwing route (one bad frame never crashes the demux)', () => {
		registerIngress('boom:1', { decode: (p) => p, route: () => { throw new Error('boom'); } });
		const ud = {};
		const ws = mockWs(ud);
		bindIngress(ud, ws, 1, 'boom:1', {});
		expect(() => dispatchIngressFrame(ws, ud, buildBinaryFrame(1, 1, 1, new Uint8Array([1])), null)).not.toThrow();
	});

	it('is a no-op when the connection has no bindings', () => {
		const ud = {};
		expect(() => dispatchIngressFrame(mockWs(ud), ud, buildBinaryFrame(1, 1, 1, new Uint8Array([1])), null)).not.toThrow();
	});
});

describe('smooth command payload codec', () => {
	it('pins the ingress kind + schema', () => {
		expect(SMOOTH_COMMAND_CAPABILITY).toBe('smooth.command:1');
		expect(SMOOTH_COMMAND_SCHEMA_VERSION).toBe(1);
	});

	it('round-trips a single-command batch', () => {
		const batch = [{ id: 1, cmd: { dx: 1, dy: -1 } }];
		const decoded = decodeSmoothCommandBatch(encodeSmoothCommandBatch(batch), SMOOTH_COMMAND_SCHEMA_VERSION);
		expect(decoded).toEqual(batch);
	});

	it('round-trips a multi-command batch with delta-coded ids', () => {
		const batch = [
			{ id: 100, cmd: [1, 2, 3] },
			{ id: 101, cmd: [4, 5, 6] },
			{ id: 105, cmd: 'jump' }
		];
		const decoded = decodeSmoothCommandBatch(encodeSmoothCommandBatch(batch));
		expect(decoded).toEqual(batch);
	});

	it('equals the JSON path exactly (the route-target invariant)', () => {
		// The batch the JSON volatile-RPC path delivers is JSON.parse(JSON.stringify(batch)).
		const batch = [{ id: 7, cmd: { keys: 0b1010, aim: [12.5, -3.25], jump: true, note: 'grüße' } }];
		const viaJson = JSON.parse(JSON.stringify(batch));
		const viaIngress = decodeSmoothCommandBatch(encodeSmoothCommandBatch(batch));
		expect(viaIngress).toEqual(viaJson);
	});

	it('encodes an empty batch and decodes back to []', () => {
		expect(decodeSmoothCommandBatch(encodeSmoothCommandBatch([]))).toEqual([]);
	});

	it('drops invalid / non-monotonic entries during encode', () => {
		const batch = [
			{ id: 5, cmd: 'a' },
			{ id: 3, cmd: 'b' }, // out of order -> dropped
			null,                // invalid -> dropped
			{ id: 6, cmd: 'c' }
		];
		const decoded = decodeSmoothCommandBatch(encodeSmoothCommandBatch(batch));
		expect(decoded).toEqual([{ id: 5, cmd: 'a' }, { id: 6, cmd: 'c' }]);
	});

	it('drops a crafted duplicate-id entry during decode, keeping the entries around it', () => {
		// The encoder never emits a zero id-delta past the first entry, so the
		// frame is spliced from legal single-entry encodes: count 3, then
		// entries at id 5, id +0 (the duplicate - the only wire spelling of a
		// non-monotonic id, since a negative delta is unrepresentable), and
		// id +2. The entry AFTER the duplicate decoding correctly is the
		// alignment proof: the dropped entry's value was still consumed.
		const splice = (count, batches) => {
			const parts = batches.map((b) => encodeSmoothCommandBatch(b).subarray(1));
			const out = new Uint8Array(1 + parts.reduce((n, p) => n + p.length, 0));
			out[0] = count;
			let offset = 1;
			for (const p of parts) { out.set(p, offset); offset += p.length; }
			return out;
		};
		const crafted = splice(3, [
			[{ id: 5, cmd: 'a' }],
			[{ id: 0, cmd: 'dup' }],
			[{ id: 2, cmd: 'c' }]
		]);
		expect(decodeSmoothCommandBatch(crafted)).toEqual([{ id: 5, cmd: 'a' }, { id: 7, cmd: 'c' }]);
		// Positive control: the same splice with a non-zero second delta
		// decodes whole, so the case cannot pass by dropping everything.
		const clean = splice(2, [[{ id: 5, cmd: 'a' }], [{ id: 1, cmd: 'b' }]]);
		expect(decodeSmoothCommandBatch(clean)).toEqual([{ id: 5, cmd: 'a' }, { id: 6, cmd: 'b' }]);
	});

	it('rejects command id deltas that cross the safe integer boundary or overflow varint', () => {
		// Past 2^53 - 1, integer precision is lost so `prev + delta` can collapse
		// onto the previous id or produce NaN / Infinity. Reject any frame whose
		// delta or accumulated id leaves the safe integer range.
		const single = (batch) => encodeSmoothCommandBatch(batch);
		const valueBytes = single([{ id: 0, cmd: 'a' }]).subarray(2);
		const tail = single([{ id: 1, cmd: 'c' }]).subarray(1);
		const crafted = new Uint8Array(1 + 8 + valueBytes.length + tail.length);
		crafted[0] = 2;
		crafted.set([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10], 1); // 2^53
		crafted.set(valueBytes, 9);
		crafted.set(tail, 9 + valueBytes.length);
		expect(decodeSmoothCommandBatch(crafted)).toBe(null);

		// Safe first id (MAX_SAFE_INTEGER) + delta 1 overflows MAX_SAFE_INTEGER.
		const atMax = new Uint8Array(1 + 8 + valueBytes.length + tail.length);
		atMax[0] = 2;
		atMax.set([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f], 1); // 2^53 - 1
		atMax.set(valueBytes, 9);
		atMax.set(tail, 9 + valueBytes.length);
		expect(decodeSmoothCommandBatch(atMax)).toBe(null);

		// Overflowing varints that previously decoded to NaN or Infinity.
		expect(decodeSmoothCommandBatch(Uint8Array.of(1, ...Array(200).fill(0x80), 1, 0))).toBe(null);
		expect(decodeSmoothCommandBatch(Uint8Array.of(1, ...Array(160).fill(0xff), 1, 0))).toBe(null);
	});

	it('rejects an unknown schema version', () => {
		expect(decodeSmoothCommandBatch(encodeSmoothCommandBatch([{ id: 1, cmd: 1 }]), 99)).toBe(null);
	});

	it('drops a truncated payload (returns null, never throws)', () => {
		const full = encodeSmoothCommandBatch([{ id: 1, cmd: [1, 2, 3, 4] }]);
		expect(decodeSmoothCommandBatch(full.subarray(0, 2))).toBe(null);
	});

	it('produces a 0x03-framable payload the frame header round-trips', () => {
		const batch = [{ id: 1, cmd: { x: 1 } }];
		const payload = encodeSmoothCommandBatch(batch);
		const frame = buildBinaryFrame(SMOOTH_COMMAND_SCHEMA_VERSION, 3, 0, payload);
		const parsed = parseBinaryFrame(frame);
		expect(parsed.schemaVersion).toBe(SMOOTH_COMMAND_SCHEMA_VERSION);
		expect(parsed.topicId).toBe(3);
		expect(decodeSmoothCommandBatch(parsed.payload, parsed.schemaVersion)).toEqual(batch);
	});
});

describe('end-to-end: smooth command through the ingress seam', () => {
	it('decodes a 0x03 command frame and routes the exact batch', () => {
		const enqueued = [];
		// The smooth ingress handler: decode the command batch, route it as the
		// volatile RPC the JSON path would run (here captured instead of executed).
		registerIngress(SMOOTH_COMMAND_CAPABILITY, {
			decode: (payload, schemaVersion) => decodeSmoothCommandBatch(payload, schemaVersion),
			route: (ws, target, batch) => enqueued.push({ target, batch })
		});
		const ud = {};
		const ws = mockWs(ud);
		// Client would announce this bind; here we bind directly.
		bindIngress(ud, ws, 1, SMOOTH_COMMAND_CAPABILITY, { path: 'game/player/__smooth/command', room: ['lobby'] });

		const batch = [{ id: 41, cmd: { mv: 1 } }, { id: 42, cmd: { mv: 0, fire: true } }];
		const frame = buildBinaryFrame(SMOOTH_COMMAND_SCHEMA_VERSION, 1, 3, encodeSmoothCommandBatch(batch));
		dispatchIngressFrame(ws, ud, frame, { platform: true });

		expect(enqueued).toHaveLength(1);
		expect(enqueued[0].target).toEqual({ path: 'game/player/__smooth/command', room: ['lobby'] });
		expect(enqueued[0].batch).toEqual(batch);
	});
});

describeUWS('binary ingress over the wire', () => {
	let server;
	const routed = [];

	afterEach(async () => {
		routed.length = 0;
		await server?.close();
		server = null;
	});

	it('reports the owner decision over a real connection and permits a later approved bind', async () => {
		let platformId;
		registerIngress('lobby:1', {
			bind(ws, target, platform) { platformId = platform.requestId; return target.room === 'lobby'; },
			decode: () => 1, route() {}
		});
		server = await createTestServer({ handler: {} });
		const a = await connectClient(server.wsUrl);
		try {
			a.send({ type: 'ingress-bind', id: 1, kind: 'lobby:1', target: { room: 'lobby' } });
			a.send({ type: 'hello', caps: ['wire.ingress:1'] });
			await a.waitFor(f => f.parsed?.type === 'ingress-ok');
			expect(platformId).toBeUndefined();
			expect(a.frames.some(f => f.parsed?.type === 'ingress-bound')).toBe(false);
			a.send({ type: 'ingress-bind', id: 2, kind: 'lobby:1', target: { room: 'closed' } });
			await a.waitFor(f => f.parsed?.type === 'ingress-refused' && f.parsed.id === 2);
			a.send({ type: 'ingress-bind', id: 2, kind: 'lobby:1', target: { room: 'lobby' } });
			await a.waitFor(f => f.parsed?.type === 'ingress-bound' && f.parsed.id === 2);
			expect(typeof platformId).toBe('string');
		} finally { a.ws.close(); }
	});

	it('negotiates ingress and routes a 0x03 command frame to the registered kind', async () => {
		registerIngress(SMOOTH_COMMAND_CAPABILITY, {
			decode: (payload, schemaVersion) => decodeSmoothCommandBatch(payload, schemaVersion),
			route: (ws, target, batch, platform, seq) => routed.push({ target, batch, seq })
		});
		server = await createTestServer({ handler: { message() {} } });

		const a = await connectClient(server.wsUrl, ['wire.ingress:1']);
		// The server confirms it speaks ingress...
		await a.waitFor((f) => f.parsed?.type === 'ingress-ok');
		// ...the client announces a binding...
		a.send({ type: 'ingress-bind', id: 1, kind: SMOOTH_COMMAND_CAPABILITY, target: { path: 'p', room: ['r'] } });
		await a.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);
		// ...then sends a 0x03 command frame on that id.
		const batch = [{ id: 10, cmd: { mv: 1 } }, { id: 11, cmd: { fire: true } }];
		a.sendBinary(buildBinaryFrame(SMOOTH_COMMAND_SCHEMA_VERSION, 1, 4, encodeSmoothCommandBatch(batch)));

		await waitUntil(() => routed.length > 0);
		expect(routed).toHaveLength(1);
		expect(routed[0].target).toEqual({ path: 'p', room: ['r'] });
		expect(routed[0].batch).toEqual(batch);
		expect(routed[0].seq).toBe(4);
	});

	it('a crafted duplicate-id command never reaches the route over a real connection', async () => {
		// The observed half of the decode filter: the exact spliced frame the
		// unit case builds, travelling the real 0x03 ingress path end to end.
		// The route receives the surviving entries and never the duplicate,
		// and the entry AFTER the duplicate arrives intact - so a crafted
		// frame can neither double-apply a command id nor shift the ones
		// behind it.
		registerIngress(SMOOTH_COMMAND_CAPABILITY, {
			decode: (payload, schemaVersion) => decodeSmoothCommandBatch(payload, schemaVersion),
			route: (ws, target, batch, platform, seq) => routed.push({ target, batch, seq })
		});
		server = await createTestServer({ handler: { message() {} } });

		const a = await connectClient(server.wsUrl, ['wire.ingress:1']);
		await a.waitFor((f) => f.parsed?.type === 'ingress-ok');
		a.send({ type: 'ingress-bind', id: 1, kind: SMOOTH_COMMAND_CAPABILITY, target: { path: 'p', room: ['r'] } });
		await a.waitFor((f) => f.parsed?.type === 'ingress-bound' && f.parsed.id === 1);

		const part = (batch) => encodeSmoothCommandBatch(batch).subarray(1);
		const parts = [part([{ id: 5, cmd: 'a' }]), part([{ id: 0, cmd: 'dup' }]), part([{ id: 2, cmd: 'c' }])];
		const crafted = new Uint8Array(1 + parts.reduce((n, p) => n + p.length, 0));
		crafted[0] = 3;
		let offset = 1;
		for (const p of parts) { crafted.set(p, offset); offset += p.length; }
		a.sendBinary(buildBinaryFrame(SMOOTH_COMMAND_SCHEMA_VERSION, 1, 4, crafted));

		await waitUntil(() => routed.length > 0);
		expect(routed).toHaveLength(1);
		expect(routed[0].batch).toEqual([{ id: 5, cmd: 'a' }, { id: 7, cmd: 'c' }]);
	});

	it('does not send ingress-ok to a client that never advertised the cap', async () => {
		server = await createTestServer({ handler: { message() {} } });
		const a = await connectClient(server.wsUrl, ['batch']); // no wire.ingress:1
		await sleep(150);
		expect(a.frames.some((f) => f.parsed?.type === 'ingress-ok')).toBe(false);
	});

	it('does not ack (ingress-bound) an unregistered kind, so the client keeps JSON', async () => {
		server = await createTestServer({ handler: { message() {} } });
		const a = await connectClient(server.wsUrl, ['wire.ingress:1']);
		await a.waitFor((f) => f.parsed?.type === 'ingress-ok');
		a.send({ type: 'ingress-bind', id: 1, kind: 'never.registered:1', target: {} });
		await sleep(150);
		expect(a.frames.some((f) => f.parsed?.type === 'ingress-bound')).toBe(false);
	});

	it('acks only up to the per-connection bind cap - further binds keep their JSON fallback', async () => {
		registerIngress('k:1', { decode: (p) => p, route: () => {} });
		server = await createTestServer({ handler: { message() {} } });
		const a = await connectClient(server.wsUrl, ['wire.ingress:1']);
		await a.waitFor((f) => f.parsed?.type === 'ingress-ok');
		for (let i = 1; i <= MAX_INGRESS_BINDINGS_PER_CONNECTION + 1; i++) {
			a.send({ type: 'ingress-bind', id: i, kind: 'k:1', target: {} });
		}
		await sleep(300);
		// Exactly the capped binds got an ack; the cap+1th got none, so the
		// client keeps that destination on its JSON fallback.
		const acks = a.frames.filter((f) => f.parsed?.type === 'ingress-bound');
		expect(acks).toHaveLength(MAX_INGRESS_BINDINGS_PER_CONNECTION);
	});
});
