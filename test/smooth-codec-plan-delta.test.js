import { describe, it, expect, vi } from 'vitest';
import {
	SmoothEncodeDict,
	SmoothDecodeDict,
	encodeSmooth,
	decodeSmooth
} from '../src/plugins/smooth/codec.js';

function makeClock(start = 1000, step = 16) {
	let t = start;
	return () => {
		const cur = t;
		t += step;
		return cur;
	};
}

function assertScratchClean(dict) {
	expect(dict._planning).toBe(false);
	expect(dict._numBuf.length).toBe(0);
	expect(dict._litBuf.length).toBe(0);
	expect(dict._remBuf.length).toBe(0);
	expect(dict._seen.size).toBe(0);
	expect(dict._singlePlan.litBytes).toBeNull();
	expect(dict._singlePlan.litOffsets).toBeNull();
	for (const slot of dict._planPool) {
		expect(slot.key).toBe('');
		expect(slot.state).toBeNull();
		expect(slot.litBytes).toBeNull();
		expect(slot.litOffsets).toBeNull();
		expect(slot.json).toBeNull();
	}
	for (const slot of [dict._singlePlan, ...dict._planPool]) {
		expect(slot.buffer).toBeNull();
		expect(slot.log).toBeUndefined();
	}
}

describe('smooth codec zero-allocation planDelta', () => {
	it.each(['ack', 'update', 'update-batch'])('shares the caller baseline and clears transient fields after %s', event => {
		const encoders = [new SmoothEncodeDict(makeClock()), new SmoothEncodeDict(makeClock())];
		const decoders = [new SmoothDecodeDict(), new SmoothDecodeDict()];
		let reads = 0;
		const state = { get hp() { return ++reads; }, get label() { return 'item-' + reads; } };
		function send(i, id, value) {
			const row = { key: 'p', data: value };
			const data = event === 'ack' ? { id, t: 10, state: value } : event === 'update' ? row : { updates: [row] };
			const frame = encodeSmooth(event, data, encoders[i]);
			assertScratchClean(encoders[i]);
			if (frame === null) return null;
			const out = decodeSmooth(frame, decoders[i], 1).data;
			return event === 'ack' ? out.state : event === 'update' ? out.data : out.updates[0].data;
		}
		for (const [i, enc] of encoders.entries()) {
			expect(send(i, 1, state)).toEqual({ hp: i + 1, label: 'item-' + (i + 1) });
			if (event !== 'ack') expect(enc.baseline.get('p').state).toBe(state);
		}
		for (const i of [0, 1]) {
			expect(send(i, 2, { get hp() { throw new Error('unavailable'); } })).toBeNull();
			expect(send(i, 3, { hp: 5 })).toEqual({ hp: 5 });
		}
		expect(reads).toBe(2);
	});

	it.each([2, 3])('uses each planned key and state once across both passes of a %i-row batch', (count) => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();
		const expected = [
			{ key: 'a', data: { x: 1, y: 2 } },
			{ key: 'b', data: { x: 3, y: 4, hp: 5 } },
			{ key: 'c', data: 6 }
		].slice(0, count);
		const updates = expected.map(({ key, data }) => {
			let keyReads = 0;
			let dataReads = 0;
			return {
				get key() { return ++keyReads === 1 ? key : 'b'; },
				get data() { return ++dataReads === 1 ? data : null; }
			};
		});
		const frame = encodeSmooth('update-batch', { updates }, enc);
		expect(frame).not.toBeNull();
		expect(decodeSmooth(frame, dec).data.updates).toEqual(expected);
		assertScratchClean(enc);
		const duplicate = [...expected, { key: 'a', remove: true }];
		expect(encodeSmooth('update-batch', { updates: duplicate }, enc)).toBeNull();
		assertScratchClean(enc);
		const retry = encodeSmooth('update-batch', { updates: expected }, enc);
		expect(decodeSmooth(retry, dec).data.updates).toEqual(expected);
		assertScratchClean(enc);
	});

	it('skips the baseline scan only when all visible fields survive', () => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();
		const update = data => decodeSmooth(encodeSmooth('update', { key: 'p', data }, enc), dec).data.data;
		let scans = 0;
		const initial = new Proxy({ health: 1, speed: 2, skipped: undefined }, {
			ownKeys(target) { scans++; return Reflect.ownKeys(target); }
		});
		expect(update(initial)).toEqual({ health: 1, speed: 2 });
		scans = 0;
		expect(update({ health: 2, speed: 2 })).toEqual({ health: 2, speed: 2 });
		expect(scans).toBe(0);
		expect(update({ health: 3, power: 5 })).toEqual({ health: 3, power: 5 });
		const next = { health: 4, extra: true };
		Object.defineProperty(next, 'power', { value: 5 });
		expect(update(next)).toEqual({ health: 4, extra: true });
	});

	it('round-trips added, changed, removed, numeric, literal, repeat-set, -0, non-finite, and special-value fields', () => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();

		const states = [
			// 1. First sight: numeric + literal + ignored undefined/function/symbol.
			{ x: 10, y: 20, hp: 100, tag: 'hero', flag: true, undef: undefined, fn: () => {}, sym: Symbol('s') },
			// 2. Steady motion: exact same numeric set -> OP_STATE_DELTA_SAME (opcode 6).
			{ x: 11.5, y: 21.25, hp: 99, tag: 'hero', flag: true },
			// 3. Another repeat-set with -0 normalized to 0.
			{ x: -0, y: 22.5, hp: 98, tag: 'hero', flag: true },
			// 4. Add numeric + add literal + change literal + remove flag + move hp from numeric to literal ('dead').
			{ x: 1, y: 23, hp: 'dead', tag: 'fallen', z: 5.5, extra: [1, 2, { nested: 'ok' }] },
			// 5. Move hp back from literal to numeric (slot must have been reset), remove z & extra, set NaN/Infinity (literals).
			{ x: 2, y: 24, hp: 50, tag: 'revived', badNum: Number.NaN, inf: Number.POSITIVE_INFINITY },
			// 6. Repeat-set over [x, y, hp] again (after badNum/inf become unchanged or removed -> first remove them).
			{ x: 3, y: 25, hp: 55, tag: 'revived' },
			// 7. True repeat-set over [x, y, hp].
			{ x: 4, y: 26, hp: 60, tag: 'revived' },
			// 8. No changes at all (empty delta: 0 numeric, 0 literal, 0 removed).
			{ x: 4, y: 26, hp: 60, tag: 'revived' }
		];

		const frames = [];
		for (const state of states) {
			const bytes = encodeSmooth('update', { key: 'p1', data: state }, enc);
			expect(bytes).toBeInstanceOf(Uint8Array);
			assertScratchClean(enc);
			frames.push(bytes);
			const decoded = decodeSmooth(bytes, dec);
			expect(decoded?.event).toBe('update');
			expect(decoded?.data.key).toBe('p1');
			// Expected JSON-faithful reconstruction.
			const expected = JSON.parse(JSON.stringify(state));
			expect(decoded?.data.data).toEqual(expected);
			// Verify -0 normalized to +0 on frame 3.
			if (Object.is(state.x, -0)) {
				expect(Object.is(decoded?.data.data.x, 0)).toBe(true);
			}
		}

		// Frame 0: OP_STATE_DELTA (5), Frame 1 & 2: OP_STATE_DELTA_SAME (6),
		// Frame 6: OP_STATE_DELTA_SAME (6), Frame 7: OP_STATE_DELTA (5, empty delta).
		expect(frames[0][0]).toBe(5);
		expect(frames[1][0]).toBe(6);
		expect(frames[2][0]).toBe(6);
		expect(frames[6][0]).toBe(6);
		expect(frames[7][0]).toBe(5);
	});

	it('handles Object.create(null), inherited prototype properties, non-enumerable keys, and __proto__ safely', () => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();

		// Null-prototype object with numeric + literal + integer-like keys.
		const n1 = Object.create(null);
		n1['10'] = 10;
		n1.b = 2;
		n1['2'] = 2;
		n1.a = 'alpha';
		const b1 = encodeSmooth('update', { key: 'nullobj', data: n1 }, enc);
		assertScratchClean(enc);
		const d1 = decodeSmooth(b1, dec);
		expect(d1?.data.data).toEqual({ '2': 2, '10': 10, b: 2, a: 'alpha' });
		// Numeric field planning order matches Object.keys (ascending integer indices then insertion order).
		expect(enc.lastNum.get('nullobj')).toEqual(['2', '10', 'b']);

		// Second null-prototype object: repeat-set over numeric keys in same order.
		const n2 = Object.create(null);
		n2['10'] = 11;
		n2.b = 3;
		n2['2'] = 4;
		n2.a = 'alpha';
		const b2 = encodeSmooth('update', { key: 'nullobj', data: n2 }, enc);
		assertScratchClean(enc);
		expect(b2[0]).toBe(6); // OP_STATE_DELTA_SAME
		expect(decodeSmooth(b2, dec)?.data.data).toEqual({ '2': 4, '10': 11, b: 3, a: 'alpha' });

		// Remove a field from a null-prototype object.
		const n3 = Object.create(null);
		n3['2'] = 4;
		n3.a = 'alpha';
		const b3 = encodeSmooth('update', { key: 'nullobj', data: n3 }, enc);
		assertScratchClean(enc);
		expect(decodeSmooth(b3, dec)?.data.data).toEqual({ '2': 4, a: 'alpha' });

		// Inherited enumerable & own non-enumerable properties must NOT be serialized.
		const proto = { inheritedNum: 999, inheritedStr: 'nope' };
		const withProto = Object.create(proto);
		withProto.x = 7;
		withProto.y = 8;
		withProto.label = 'own';
		Object.defineProperty(withProto, 'hidden', { value: 123, enumerable: false });
		const bp = encodeSmooth('update', { key: 'protoobj', data: withProto }, enc);
		assertScratchClean(enc);
		expect(decodeSmooth(bp, dec)?.data.data).toEqual({ x: 7, y: 8, label: 'own' });

		// Own '__proto__' field: add, repeat-set, and remove cleanly.
		const p1 = JSON.parse('{"__proto__":1,"x":2,"name":"k"}');
		const bp1 = encodeSmooth('update', { key: 'pp', data: p1 }, enc);
		const dp1 = decodeSmooth(bp1, dec);
		expect(Object.prototype.hasOwnProperty.call(dp1?.data.data, '__proto__')).toBe(true);
		expect(dp1?.data.data.__proto__).toBe(1);

		const p2 = JSON.parse('{"__proto__":2,"x":3,"name":"k"}');
		const bp2 = encodeSmooth('update', { key: 'pp', data: p2 }, enc);
		expect(bp2[0]).toBe(6); // OP_STATE_DELTA_SAME
		const dp2 = decodeSmooth(bp2, dec);
		expect(Object.prototype.hasOwnProperty.call(dp2?.data.data, '__proto__')).toBe(true);
		expect(dp2?.data.data.__proto__).toBe(2);

		// Remove own '__proto__' on a regular object.
		const p3 = { x: 3, name: 'k' };
		const bp3 = encodeSmooth('update', { key: 'pp', data: p3 }, enc);
		assertScratchClean(enc);
		const dp3 = decodeSmooth(bp3, dec);
		expect(Object.prototype.hasOwnProperty.call(dp3?.data.data, '__proto__')).toBe(false);
		expect(dp3?.data.data).toEqual({ x: 3, name: 'k' });
	});

	it('lists the fields of each sent state once and never those of a baseline', () => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();

		// Prime two entities (first sight + steady motion).
		const b1 = encodeSmooth('update-batch', {
			updates: [
				{ key: 'a', data: { x: 1, y: 2, z: 3, team: 'red' } },
				{ key: 'b', data: { x: 10, y: 20, z: 30, team: 'blue' } }
			]
		}, enc);
		expect(decodeSmooth(b1, dec)?.data.updates).toEqual([
			{ key: 'a', data: { x: 1, y: 2, z: 3, team: 'red' } },
			{ key: 'b', data: { x: 10, y: 20, z: 30, team: 'blue' } }
		]);

		const keysSpy = vi.spyOn(Object, 'keys');
		try {
			for (let tick = 1; tick <= 20; tick++) {
				const batch = encodeSmooth('update-batch', {
					updates: [
						{ key: 'a', data: { x: 1 + tick, y: 2 + tick, z: 3 + tick, team: 'red' } },
						{ key: 'b', data: { x: 10 + tick, y: 20 + tick, z: 30 + tick, team: 'blue' } }
					]
				}, enc);
				expect(batch).toBeInstanceOf(Uint8Array);
				assertScratchClean(enc);
				const decoded = decodeSmooth(batch, dec);
				expect(decoded?.data.updates).toEqual([
					{ key: 'a', data: { x: 1 + tick, y: 2 + tick, z: 3 + tick, team: 'red' } },
					{ key: 'b', data: { x: 10 + tick, y: 20 + tick, z: 30 + tick, team: 'blue' } }
				]);
			}

			// Single update delta too (including field addition & removal).
			const single1 = encodeSmooth('update', { key: 'a', data: { x: 50, y: 60, team: 'green', shield: 5 } }, enc);
			const single2 = encodeSmooth('update', { key: 'a', data: { x: 51, y: 61, team: 'green', shield: 4 } }, enc);
			// The engine keeps the key list with the object's shape, so this is
			// cheaper than enumerating into an array of our own.
			expect(keysSpy).toHaveBeenCalledTimes(20 * 2 + 2);
			expect(decodeSmooth(single1, dec)?.data.data).toEqual({ x: 50, y: 60, team: 'green', shield: 5 });
			expect(decodeSmooth(single2, dec)?.data.data).toEqual({ x: 51, y: 61, team: 'green', shield: 4 });
			assertScratchClean(enc);
		} finally {
			keysSpy.mockRestore();
		}
	});

	it('isolates dict.lastNum from scratch buffers across shape changes and multi-entity batches', () => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();

		const batch1 = encodeSmooth('update-batch', {
			updates: [
				{ key: 'e1', data: { x: 1, y: 2, z: 3, name: 'one' } },
				{ key: 'e2', data: { a: 10, b: 20, name: 'two' } },
				{ key: 'e3', data: { x: 5, y: 6 } }, // OP_XY
				{ key: 'e4', data: [1, 2, 3] } // OP_STATE
			]
		}, enc);
		expect(decodeSmooth(batch1, dec)?.data.updates).toEqual([
			{ key: 'e1', data: { x: 1, y: 2, z: 3, name: 'one' } },
			{ key: 'e2', data: { a: 10, b: 20, name: 'two' } },
			{ key: 'e3', data: { x: 5, y: 6 } },
			{ key: 'e4', data: [1, 2, 3] }
		]);
		assertScratchClean(enc);

		const e1LastNum = enc.lastNum.get('e1');
		const e2LastNum = enc.lastNum.get('e2');
		expect(e1LastNum).not.toBe(enc._numBuf);
		expect(e2LastNum).not.toBe(enc._numBuf);
		expect(e1LastNum).toEqual(['x', 'y', 'z']);
		expect(e2LastNum).toEqual(['a', 'b']);

		// Shape change on e1 ([x, y, z] -> [x, z]), repeat-set on e2 ([a, b]).
		const batch2 = encodeSmooth('update-batch', {
			updates: [
				{ key: 'e1', data: { x: 2, y: 2, z: 4, name: 'one' } },
				{ key: 'e2', data: { a: 11, b: 21, name: 'two' } }
			]
		}, enc);
		assertScratchClean(enc);
		expect(enc.lastNum.get('e1')).toEqual(['x', 'z']);
		expect(enc.lastNum.get('e2')).toEqual(['a', 'b']);
		expect(decodeSmooth(batch2, dec)?.data.updates).toEqual([
			{ key: 'e1', data: { x: 2, y: 2, z: 4, name: 'one' } },
			{ key: 'e2', data: { a: 11, b: 21, name: 'two' } }
		]);

		// Both repeat-set on tick 3.
		const batch3 = encodeSmooth('update-batch', {
			updates: [
				{ key: 'e1', data: { x: 3, y: 2, z: 5, name: 'one' } },
				{ key: 'e2', data: { a: 12, b: 22, name: 'two' } }
			]
		}, enc);
		assertScratchClean(enc);
		expect(decodeSmooth(batch3, dec)?.data.updates).toEqual([
			{ key: 'e1', data: { x: 3, y: 2, z: 5, name: 'one' } },
			{ key: 'e2', data: { a: 12, b: 22, name: 'two' } }
		]);
	});

	it('clears all scratch buffers and leaves dict untouched on single and batch encode errors', () => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();

		// Establish baseline first.
		const init = encodeSmooth('update', { key: 'k1', data: { x: 1, y: 2, tag: 'ok' } }, enc);
		expect(decodeSmooth(init, dec)?.data.data).toEqual({ x: 1, y: 2, tag: 'ok' });
		const lastTBefore = enc.lastT;
		const baselineBefore = enc.baseline.get('k1');
		const lastNumBefore = enc.lastNum.get('k1')?.slice();

		// 1. Single update with a cyclic literal that throws CompactValueLimitError in writeValue.
		const cyclicSingle = {};
		cyclicSingle.self = cyclicSingle;
		expect(encodeSmooth('update', { key: 'k1', data: { x: 9, y: 9, bad: cyclicSingle } }, enc)).toBeNull();
		assertScratchClean(enc);
		expect(enc.lastT).toBe(lastTBefore);
		expect(enc.baseline.get('k1')).toBe(baselineBefore);
		expect(enc.lastNum.get('k1')).toEqual(lastNumBefore);

		// 2. Single update with a throwing getter mid-iteration.
		const throwingObj = {
			x: 5,
			get boom() { throw new Error('getter failed'); }
		};
		expect(encodeSmooth('update', { key: 'k1', data: throwingObj }, enc)).toBeNull();
		assertScratchClean(enc);
		expect(enc.lastT).toBe(lastTBefore);

		// 3. Batch where entry 0 has literals, entry 1 is OP_STATE JSON, entry 2 throws in writeValue.
		const cyclic = {};
		cyclic.self = cyclic;
		expect(encodeSmooth('update-batch', {
			updates: [
				{ key: 'k1', data: { x: 2, y: 3, tag: 'changed' } },
				{ key: 'k2', data: [1, 2, 3] },
				{ key: 'k3', data: { x: 1, bad: cyclic } }
			]
		}, enc)).toBeNull();
		assertScratchClean(enc);
		expect(enc.lastT).toBe(lastTBefore);
		expect(enc.baseline.get('k1')).toBe(baselineBefore);
		expect(enc.baseline.has('k2')).toBe(false);
		expect(enc.baseline.has('k3')).toBe(false);

		// 4. Batch rejected early due to duplicate key after planning entry 0 with literals.
		expect(encodeSmooth('update-batch', {
			updates: [
				{ key: 'k1', data: { x: 2, y: 3, tag: 'dup' } },
				{ key: 'k1', data: { x: 3, y: 4, tag: 'dup2' } }
			]
		}, enc)).toBeNull();
		assertScratchClean(enc);
		expect(enc.lastT).toBe(lastTBefore);

		// 5. Subsequent valid encode still syncs cleanly with the mirror decoder.
		const next = encodeSmooth('update', { key: 'k1', data: { x: 2, y: 3, tag: 'ok' } }, enc);
		expect(next).toBeInstanceOf(Uint8Array);
		expect(next[0]).toBe(6); // OP_STATE_DELTA_SAME
		assertScratchClean(enc);
		expect(decodeSmooth(next, dec)?.data.data).toEqual({ x: 2, y: 3, tag: 'ok' });
	});

	it('remains safe if a getter triggers a re-entrant encodeSmooth call on the same dict', () => {
		const enc = new SmoothEncodeDict(makeClock());
		const dec = new SmoothDecodeDict();

		let nestedFrame = null;
		let ranNested = false;
		const reentrantState = {
			x: 10,
			get y() {
				if (!ranNested) {
					ranNested = true;
					nestedFrame = encodeSmooth('update', { key: 'inner', data: { a: 1, b: 2, label: 'nested' } }, enc);
				}
				return 20;
			},
			label: 'outer'
		};

		const outerFrame = encodeSmooth('update', { key: 'outer', data: reentrantState }, enc);
		assertScratchClean(enc);
		expect(nestedFrame).toBeInstanceOf(Uint8Array);
		expect(outerFrame).toBeInstanceOf(Uint8Array);
		// Decode in exact emission order: inner ran and committed before outer emitted.
		expect(decodeSmooth(nestedFrame, dec)?.data).toEqual({ key: 'inner', data: { a: 1, b: 2, label: 'nested' } });
		expect(decodeSmooth(outerFrame, dec)?.data).toEqual({ key: 'outer', data: { x: 10, y: 20, label: 'outer' } });
	});
});
