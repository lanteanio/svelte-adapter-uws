// Cursor positions in space: the two ops that cursor.protocol:6 adds, and what
// connections with and without that token get from a real server.

import { once } from 'node:events';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
	CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT, CURSOR_CAPABILITY_SPACE, CURSOR_CAPABILITY_STREAM, CURSOR_CAPABILITY_TIME,
	CURSOR_SCHEMA_VERSION_DICT, CURSOR_SCHEMA_VERSION_STREAM, CursorDecodeDict, CursorEncodeDict, CursorStreamEncodeDict, decodeCursor, encodeCursor
} from '../src/plugins/cursor/codec.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { hasUWS } from './helpers/real-runtime.js';

const LADDER = [CURSOR_CAPABILITY, CURSOR_CAPABILITY_DICT, CURSOR_CAPABILITY_TIME, CURSOR_CAPABILITY_STREAM];
const row = (key, data) => ({ key, data });

function pair(space = true) {
	let t = 1000;
	const enc = new CursorStreamEncodeDict(() => (t += 16));
	enc.space = space;
	const dec = new CursorDecodeDict();
	return {
		enc, dec,
		encode: (event, data) => encodeCursor(event, data, enc),
		decode: (frame) => decodeCursor(frame, dec, CURSOR_SCHEMA_VERSION_STREAM)
	};
}

describe('positions in space on the wire', () => {
	it.each([
		{ z: 7.5 }, { yaw: -1.5 }, { pitch: 0.25 }, { z: -2, pitch: 1 }, { z: 1, yaw: 2, pitch: 3 }
	])('carries x, y and %j', (fields) => {
		const p = pair();
		const data = { x: 1.5, y: -2.25, ...fields };
		expect(p.decode(p.encode('update', row('a', data)))).toEqual({ event: 'update', data: row('a', data), t: 1016 });
		const rows = [row('a', data), row('b', { x: 3, y: 4 }), row('a', { ...data, x: 9 })];
		expect(p.decode(p.encode('bulk', rows))).toEqual({ event: 'bulk', data: rows, t: 1032 });
	});

	it('leaves frames in the plane as they are, before and after one in space', () => {
		const events = [
			['update', row('a', { x: 1, y: 2 })], ['update', row('a', { x: 2, y: 2, z: 5 })], ['bulk', [row('a', { x: 3.5, y: 2 }), row('b', { x: 1, y: 1 })]],
			['remove', { key: 'a' }], ['update', row('a', { x: 4, y: 2 })]
		];
		const withSpace = pair(), without = pair(false);
		for (const [event, data] of events) {
			const frame = withSpace.encode(event, data);
			expect(withSpace.decode(frame)).toMatchObject({ event, data });
			if (event === 'update' && data.data.z === 5) {
				expect(without.encode(event, data)).toBe(null);
				// The JSON frame takes no part in the stamps, so step over this one.
				without.enc.lastT = withSpace.enc.lastT;
				without.enc.timeSource();
			} else expect(frame).toEqual(without.encode(event, data));
		}
	});

	it.each([
		['another field', { x: 1, y: 2, z: 3, tool: 'pen' }], ['a value that is no number', { x: 1, y: 2, z: '3' }],
		['a value beyond float32', { x: 1, y: 2, z: 1e300 }], ['no y', { x: 1, z: 3 }], ['nothing', null]
	])('leaves %s to JSON without a trace in the dictionary', (_name, data) => {
		const p = pair();
		expect(p.encode('update', row('a', data))).toBe(null);
		expect(p.encode('bulk', [row('b', { x: 1, y: 1, z: 1 }), row('a', data)])).toBe(null);
		expect(p.enc.byKey.size).toBe(0);
		expect(p.enc.lastT).toBe(-1);
	});

	it('drops a damaged frame and keeps its state', () => {
		const p = pair();
		const good = p.encode('bulk', [row('a', { x: 1, y: 2, z: 3 }), row('b', { x: 1, y: 2, yaw: 1 })]);
		for (let n = 0; n < good.length; n++) expect(p.decode(good.subarray(0, n))).toBe(null);
		expect(p.decode(Uint8Array.of(...good, 0))).toBe(null);
		// A bit without a meaning beside the one for yaw, so the length still fits.
		const fields = good.slice();
		fields[fields.length - 13] |= 8;
		expect(p.decode(fields)).toBe(null);
		const infinite = good.slice();
		infinite.set([0x7f, 0x80, 0, 0], infinite.length - 4);
		expect(p.decode(infinite)).toBe(null);
		expect(p.dec.byId.size).toBe(0);
		expect(decodeCursor(good, p.dec, CURSOR_SCHEMA_VERSION_DICT)).toBe(null);
		expect(p.decode(good).data).toHaveLength(2);
	});

	it('is not written for a connection on a lower step', () => {
		const dict = /** @type {any} */ (new CursorEncodeDict());
		dict.space = true;
		expect(encodeCursor('update', row('a', { x: 1, y: 2, z: 3 }), dict)).toBe(null);
	});
});

(hasUWS ? describe : describe.skip)('positions in space from a real server', () => {
	let server;
	const sockets = [];
	afterEach(async () => {
		for (const ws of sockets.splice(0)) ws.terminate();
		await server?.close();
	});

	async function page(caps) {
		const ws = new WebSocket(server.wsUrl);
		sockets.push(ws);
		const dict = new CursorDecodeDict();
		const seen = [];
		ws.on('message', (raw, binary) => {
			if (!binary) {
				const frame = JSON.parse(raw.toString());
				if (frame.topic === '__cursor:scene') seen.push({ form: 'json', event: frame.event, data: frame.data });
				return;
			}
			const frame = parseBinaryFrame(new Uint8Array(raw));
			const op = frame.payload[0];
			seen.push({ form: op >= 6 ? 'space' : 'plane', ...decodeCursor(frame.payload, dict, frame.schemaVersion) });
		});
		await once(ws, 'open');
		ws.send(JSON.stringify({ type: 'hello', caps }));
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'scene', ref: 1 }));
		ws.send(JSON.stringify({ type: 'cursor-snapshot', topic: 'scene' }));
		const positions = () => seen.flatMap((f) => (f.event === 'bulk' ? f.data : f.event === 'update' ? [f.data] : []).map((r) => ({ form: f.form, ...r.data })));
		return { positions, move: (data) => ws.send(JSON.stringify({ type: 'cursor', topic: 'scene', data })) };
	}

	it('go out in the form that each page can read, in both directions', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const cursors = createCursor({ throttle: 0, topicThrottle: 0 });
		server = await createTestServer({ handler: cursors.hooks });
		const space = await page([...LADDER, CURSOR_CAPABILITY_SPACE]);
		const older = await page(LADDER);
		const text = await page([]);
		const there = { x: 1.5, y: 2.5, z: 3.5, yaw: 0.5 };
		await expect.poll(() => { space.move(there); return [space, older, text].every((p) => p.positions().length > 0); }).toBe(true);
		expect(space.positions().at(-1)).toEqual({ form: 'space', ...there });
		expect(older.positions().at(-1)).toEqual({ form: 'json', ...there });
		expect(text.positions().at(-1)).toEqual({ form: 'json', ...there });
		older.move({ x: 7, y: 8 });
		await expect.poll(() => [space, older, text].map((p) => p.positions().at(-1).x)).toEqual([7, 7, 7]);
		expect([space, older, text].map((p) => p.positions().at(-1).form)).toEqual(['plane', 'plane', 'json']);
	});

	it('go out with minMove when they only move in depth or turn, and any change once it rests', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const cursors = createCursor({ throttle: 0, topicThrottle: 0, minMove: 1, position: (data) => data.at });
		server = await createTestServer({ handler: cursors.hooks });
		const viewer = await page([]), mover = await page([]);
		const at = (more) => ({ at: { x: 5, y: 5, ...more } });
		const steps = [at(), at({ z: 1 }), at({ z: 2 }), at({ z: 2, yaw: 0.1 }), at({ z: 2, yaw: 0.1, pitch: -0.1 })];
		await expect.poll(() => { mover.move(steps[0]); return viewer.positions().length; }).toBe(1);
		for (const step of steps.slice(1)) mover.move(step);
		await expect.poll(() => viewer.positions()).toEqual(steps.map((data) => ({ form: 'json', ...data })));
		// Less than a move, but the last one before the pointer rests.
		for (const last of [at({ z: 2.5, yaw: 0.1, pitch: -0.1 }), at({ z: 2.5, yaw: 0.105, pitch: -0.1 }), { ...at({ z: 2.5, yaw: 0.105, pitch: -0.1 }), pressed: true }]) {
			mover.move(last);
			await expect.poll(() => viewer.positions().at(-1)).toEqual({ form: 'json', ...last });
		}
		expect(cursors.stats().jitterDropped).toBeGreaterThanOrEqual(3);
		// A frame without coordinates, for which position() answers undefined.
		mover.move({ tool: 'pen' });
		await expect.poll(() => viewer.positions().at(-1)).toEqual({ form: 'json', tool: 'pen' });
		mover.move(at({ z: 9 }));
		await expect.poll(() => viewer.positions().at(-1)).toEqual({ form: 'json', ...at({ z: 9 }) });
	});
});
