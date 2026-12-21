import { execFileSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import {
	ByteWriter,
	ByteReader,
	borrowFrameWriter,
	acquireScratchWriter,
	releaseScratchWriter
} from '../src/runtime/wire.js';
import { BitWriter, BitReader } from '../src/runtime/wire-bits.js';
import { decodeValue, writeValue, TAG_ARRAY, TAG_OBJECT } from '../src/runtime/wire-value.js';
import {
	SmoothEncodeDict,
	SmoothDecodeDict,
	OP_REMOVE,
	OP_STATE_BINARY,
	OP_UPDATE_BATCH,
	encodeSmooth,
	encodeSmoothInto,
	decodeSmooth
} from '../src/plugins/smooth/codec.js';
import { createEntityIdRegistry, encodeCell } from '../src/plugins/smooth/cell-codec.js';
import { decodeCell, OP_CELL_BATCH } from '../src/plugins/smooth/cell-decode.js';
import { readXY } from '../src/plugins/smooth/coordinates.js';
import {
	CursorStreamEncodeDict,
	CursorDecodeDict,
	encodeCursorInto,
	decodeCursor
} from '../src/plugins/cursor/codec.js';

describe('wire, smooth, and cursor V8 shape and scratch-pool hardening', () => {
	it('keeps fast properties on repeated wide cell states, including grouped entries', () => {
		const probe = `
			import { encodeCell, decodeCell } from './src/plugins/smooth/cell-codec.js';
			for (const grouped of [false, true]) {
				// Avoid seeding ordinary object transitions on the sending side.
				const data = Object.create(null);
				for (let i = 0; i < 60; i++) data[(grouped ? 'group' : 'single') + i] = i;
				const row = { key: 'p', data, t: 1 };
				const frame = grouped ? encodeCell('cell-batch', { entries: [row], t: 1 }) : encodeCell('update', row);
				const read = () => {
					const payload = decodeCell(frame).data;
					return grouped ? payload.entries[0].data : payload.data;
				};
				read();
				read();
				const a = read(), b = read();
				if (a === b || !%HasFastProperties(b) || !%HaveSameMap(a, b)) throw new Error('unstable cell shape');
			}
		`;
		execFileSync(process.execPath, ['--allow-natives-syntax', '--input-type=module', '-e', probe], {
			cwd: new URL('..', import.meta.url)
		});
	});

	it('learns a changed layout and backs off after a malformed one', () => {
		const probe = `
			import inspector from 'node:inspector';
			import { encodeCell, decodeCell } from './src/plugins/smooth/cell-codec.js';
			const data = Object.create(null);
			for (let i = 0; i < 96; i++) data['field' + i] = i;
			const warm = encodeCell('update', { key: 'p', data, t: 1 });
			for (let i = 0; i < 3; i++) decodeCell(warm);
			const renamed = Object.fromEntries(Object.entries(data).map(([key, value], i) => [i === 95 ? 'renamed' : key, value]));
			const changed = encodeCell('update', { key: 'p', data: renamed, t: 2 });
			const truncated = changed.subarray(0, -1);
			const session = new inspector.Session();
			session.connect();
			const post = (method, params) => new Promise((resolve, reject) => session.post(method, params,
				(error, result) => error ? reject(error) : resolve(result)));
			await post('Profiler.enable');
			async function countClones(times, read) {
				await post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
				for (let i = 0; i < times; i++) read();
				const { result } = await post('Profiler.takePreciseCoverage');
				await post('Profiler.stopPreciseCoverage');
				let clones = 0;
				for (const script of result) for (const fn of script.functions) {
					if (script.url.includes('wire-value') && fn.functionName === 'cloneTemplate') clones += fn.ranges[0].count;
				}
				return clones;
			}
			// 36 fields share a template slot with 96 fields of the same first name.
			const narrow = encodeCell('update', { key: 'p', data: Object.fromEntries(Object.entries(data).slice(0, 36)), t: 3 });
			if (await countClones(40, () => decodeCell(narrow)) === 0) throw new Error('changed layout was never learned');
			if (await countClones(40, () => decodeCell(warm)) === 0) throw new Error('first layout was never learned again');
			const clones = await countClones(32, () => {
				if (decodeCell(truncated) !== null) throw new Error('truncated frame decoded');
			});
			session.disconnect();
			if (clones !== 1) throw new Error('changed malformed layout cloned ' + clones + ' times');
		`;
		execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
			cwd: new URL('..', import.meta.url)
		});
	});

	it('maintains monomorphic V8 maps and fast properties across ByteWriter, StreamSlot, SampleRing, and delta objects', () => {
		const probe = `
			import {
				ByteWriter,
				borrowFrameWriter,
				acquireScratchWriter,
				releaseScratchWriter
			} from './src/runtime/wire.js';
			import { createStreamSlot, cloneStreamSlot, writeSmoothValue } from './src/runtime/wire-stream.js';
			import { BitWriter } from './src/runtime/wire-bits.js';
			import {
				SmoothEncodeDict,
				SmoothDecodeDict,
				encodeSmooth,
				decodeSmooth
			} from './src/plugins/smooth/codec.js';
			import { createSmoother } from './src/plugins/smooth/interpolate.js';

			const direct = new ByteWriter(64);
			const framed = borrowFrameWriter();
			if (!framed || !%HaveSameMap(direct, framed) || !%HasFastProperties(framed)) process.exit(2);
			framed.bits = new BitWriter();
			direct.bits = new BitWriter();
			if (!%HaveSameMap(direct, framed)) process.exit(3);
			framed.release();

			const scratch = acquireScratchWriter(64);
			if (!%HaveSameMap(new ByteWriter(64), scratch)) process.exit(4);
			releaseScratchWriter(scratch);

			const s1 = createStreamSlot();
			const s2 = createStreamSlot();
			if (!%HaveSameMap(s1, s2) || !%HasFastProperties(s1)) process.exit(5);
			const bw = new BitWriter();
			writeSmoothValue(bw, s1, -12.75);
			writeSmoothValue(bw, s1, -11.25);
			const s3 = cloneStreamSlot(s1);
			if (!%HaveSameMap(s1, s2) || !%HaveSameMap(s1, s3) || !%HasFastProperties(s3)) process.exit(6);

			const smoother = createSmoother({ delayMs: 32, extrapolateMs: 100, snapGapMs: 500 });
			smoother.ingest({ event: 'update', data: { key: 'a', data: { x: 1.5, y: -2.25 } }, t: 100 }, 1000);
			smoother.ingest({ event: 'update', data: { key: 'a', data: { x: 3.75, y: -0.5 } }, t: 116 }, 1016);
			smoother.ingest({ event: 'update', data: { key: 'b', data: { x: 0, y: 0 } }, t: 100 }, 1000);
			const out = { x: 0, y: 0, fresh: 0 };
			const renderTime = smoother.beginFrame(1040);
			smoother.sampleInto('a', renderTime, out);
			smoother.sampleInto('b', renderTime, out);
			if (!Number.isFinite(out.x) || !Number.isFinite(out.y)) process.exit(7);

			const enc = new SmoothEncodeDict(() => 1000);
			const dec = new SmoothDecodeDict();
			const f1 = encodeSmooth('update', { key: 'hero', data: { x: 1, y: 2, tag: 'a', extra: 'drop' } }, enc);
			const d1 = decodeSmooth(f1, dec);
			const f2 = encodeSmooth('update', { key: 'hero', data: { x: 2, y: 3, tag: 'b' } }, enc);
			const d2 = decodeSmooth(f2, dec);
			if (!d1 || !d2 || !%HasFastProperties(d2.data.data)) process.exit(8);
			if ('extra' in d2.data.data || d2.data.data.x !== 2 || d2.data.data.tag !== 'b') process.exit(9);

			const batchDict = new SmoothDecodeDict();
			batchDict.byId.set(0, 'a');
			batchDict.byId.set(1, 'b');
			const batch = decodeSmooth(Uint8Array.of(7, 9, 2, 4, 2, 4, 3), batchDict);
			if (!batch || %HasHoleyElements(batch.data.updates)) process.exit(10);
		`;
		execFileSync(process.execPath, ['--allow-natives-syntax', '--input-type=module', '-e', probe], {
			cwd: new URL('..', import.meta.url),
			stdio: 'pipe'
		});
	});

	it('preserves own-data __proto__ during delta removal and enforces remFields precedence over litPairs', () => {
		const enc = new SmoothEncodeDict(() => 1000);
		const dec = new SmoothDecodeDict();

		const baseState = Object.defineProperty({ x: 1, dropMe: 'bye' }, '__proto__', {
			value: { safe: true },
			enumerable: true,
			writable: true,
			configurable: true
		});
		const f1 = encodeSmooth('update', { key: 'p1', data: baseState }, enc);
		const d1 = decodeSmooth(f1, dec);
		expect(d1?.data.data.x).toBe(1);
		expect(Object.getPrototypeOf(d1?.data.data)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(d1?.data.data, '__proto__')?.value).toEqual({ safe: true });

		// Drop dropMe while keeping own-data __proto__.
		const nextState = Object.defineProperty({ x: 2 }, '__proto__', {
			value: { safe: true },
			enumerable: true,
			writable: true,
			configurable: true
		});
		const f2 = encodeSmooth('update', { key: 'p1', data: nextState }, enc);
		const d2 = decodeSmooth(f2, dec);
		expect(d2?.data.data.x).toBe(2);
		expect('dropMe' in d2.data.data).toBe(false);
		expect(Object.getPrototypeOf(d2?.data.data)).toBe(Object.prototype);
		expect(Object.getOwnPropertyDescriptor(d2?.data.data, '__proto__')?.value).toEqual({ safe: true });

		// Drop own-data __proto__ itself without affecting Object.prototype.
		const f3 = encodeSmooth('update', { key: 'p1', data: { x: 3 } }, enc);
		const d3 = decodeSmooth(f3, dec);
		expect(d3?.data.data).toEqual({ x: 3 });
		expect(Object.hasOwn(d3?.data.data, '__proto__')).toBe(false);
		expect(Object.getPrototypeOf(d3?.data.data)).toBe(Object.prototype);

		// Hand-crafted OP_STATE_DELTA listing the same field in both litPairs and remFields:
		// remFields must win over litPairs (matching literal-apply then remove order).
		const dec2 = new SmoothDecodeDict();
		const w = new ByteWriter(64);
		w.u8(5); // OP_STATE_DELTA
		w.varint(1000); // delta stamp
		w.u8(0); // KEY_ASSIGN for entity key
		w.varint(1);
		w.str('e1');
		w.varint(0); // 0 numeric fields
		w.varint(1); // 1 literal field: 'gone' = 'val'
		w.u8(0); // KEY_ASSIGN for field 'gone'
		w.varint(1);
		w.str('gone');
		writeValue(w, 'val');
		w.varint(1); // 1 removed field: 'gone' (id 1 -> KEY_REF = 1 + 2 = 3)
		w.varint(3);
		const dCrafted = decodeSmooth(w.take(), dec2);
		expect(dCrafted?.data.data).toEqual({});
		expect(Object.hasOwn(dCrafted?.data.data, 'gone')).toBe(false);
	});

	it('isolates re-entrant scratch writers and handles null scratch and oversized release safely', () => {
		const encOuter = new SmoothEncodeDict(() => 1000);
		const encInner = new SmoothEncodeDict(() => 1000);
		const decOuter = new SmoothDecodeDict();
		const decInner = new SmoothDecodeDict();
		let innerFrame = null;
		const reentrantState = {
			x: 10,
			get label() {
				innerFrame = encodeSmooth('update', { key: 'inner', data: { y: 42, tag: 'nested' } }, encInner);
				return 'outer';
			}
		};
		const outerFrame = encodeSmoothInto('update', { key: 'outer', data: reentrantState }, encOuter, null);
		expect(outerFrame).toBeInstanceOf(Uint8Array);
		expect(innerFrame).toBeInstanceOf(Uint8Array);
		expect(decodeSmooth(outerFrame, decOuter)?.data.data).toEqual({ x: 10, label: 'outer' });
		expect(decodeSmooth(innerFrame, decInner)?.data.data).toEqual({ y: 42, tag: 'nested' });

		// Cursor null scratch safety
		const cEnc = new CursorStreamEncodeDict(() => 1000);
		const cDec = new CursorDecodeDict();
		const cFrame = encodeCursorInto('update', { key: 'u1', data: { x: 10, y: 20 } }, cEnc, null);
		expect(cFrame).toBeInstanceOf(Uint8Array);
		expect(decodeCursor(cFrame, cDec, 4)).toMatchObject({ event: 'update', data: { key: 'u1', data: { x: 10, y: 20 } } });

		// Cell codec scratch isolation + entity id registry churn
		const ids = createEntityIdRegistry();
		const aId = ids.getOrAssign('a');
		const bId = ids.getOrAssign('b');
		expect(aId).not.toBe(bId);
		ids.release('a');
		expect(ids.getId('a')).toBeUndefined();
		const cellFrame = encodeCell('update', { key: 'b', t: 1000, data: { x: 1, y: 2 } });
		expect(cellFrame).toBeInstanceOf(Uint8Array);
		const decodedCell = decodeCell(cellFrame);
		expect(decodedCell?.event).toBe('update');
		expect(decodedCell?.data).toEqual({ key: 'b', data: { x: 1, y: 2 } });

		// Busy borrowFrameWriter returns null; non-framed/stale release() cannot unlock active borrower
		const borrowed = borrowFrameWriter();
		expect(borrowed).not.toBeNull();
		expect(borrowFrameWriter()).toBeNull();
		new ByteWriter(16).release();
		expect(borrowFrameWriter()).toBeNull();
		borrowed.release();

		// Double-release of scratch writer must not duplicate it in the pool
		const sA = acquireScratchWriter(128);
		releaseScratchWriter(sA);
		releaseScratchWriter(sA);
		const s1 = acquireScratchWriter(128);
		const s2 = acquireScratchWriter(128);
		expect(s1).not.toBe(s2);
		releaseScratchWriter(s2);
		releaseScratchWriter(s1);

		const big = acquireScratchWriter(128);
		big.bytes(new Uint8Array(70000));
		releaseScratchWriter(big);
		const fresh = acquireScratchWriter(128);
		expect(fresh._buf.length).toBeLessThanOrEqual(65536);
		releaseScratchWriter(fresh);
	});

	it('round-trips short ASCII, 127-char 3-byte UTF-8, long strings, and 53-bit varints in ByteWriter', () => {
		const cases = [
			'',
			'a',
			'x'.repeat(127),
			'y'.repeat(128),
			'\u20ac'.repeat(127), // 127 code units -> 381 UTF-8 bytes -> 2-byte varint length
			'hello \u{1F680} world',
			'\u20ac'.repeat(300)
		];
		const w = new ByteWriter(16);
		for (const s of cases) w.str(s);
		const varints = [0, 1, 127, 128, 16383, 16384, 0x7fffffff, 0x80000000, 2 ** 32, 2 ** 40 + 12345, Number.MAX_SAFE_INTEGER];
		for (const n of varints) w.varint(n);

		const r = new ByteReader(w.take());
		for (const s of cases) expect(r.str()).toBe(s);
		for (const n of varints) expect(r.varint()).toBe(n);
		expect(r.remaining).toBe(0);
	});

	it('round-trips unaligned 0..32-bit values in BitWriter and BitReader', () => {
		const entries = [
			[0, 0],
			[1, 1],
			[2, 3],
			[3, 5],
			[5, 29],
			[7, 99],
			[8, 0xa5],
			[9, 0x155],
			[13, 0x1abc],
			[16, 0xdead],
			[17, 0x15555],
			[24, 0xabcdef],
			[31, 0x7fffffff],
			[32, 0xf0e1d2c3],
			[1, 0],
			[32, 0xffffffff],
			[3, 6]
		];
		const bw = new BitWriter();
		for (const [bits, val] of entries) bw.writeBits(val, bits);
		const bytes = bw.finish();
		const br = new BitReader(bytes);
		for (const [bits, val] of entries) {
			expect(br.readBits(bits)).toBe(val >>> 0);
		}
	});

	it('checks the two-byte minimum for update entries without a fractional length', () => {
		const decoded = [];
		const dict = new SmoothDecodeDict({ decodeBinary(bytes) {
			decoded.push(...bytes);
			return bytes[0];
		} });
		dict.byId.set(0, 'a');
		dict.byId.set(1, 'b');
		dict.baseline.set('a', { x: 1 });
		// One complete binary entry, but too few bytes for three entries.
		const binary = Uint8Array.of(OP_UPDATE_BATCH, 0, 3, OP_STATE_BINARY, 2, 1, 42);
		expect(decodeSmooth(binary, dict)).toBeNull();
		expect(decoded).toEqual([]);
		const frame = Uint8Array.of(OP_UPDATE_BATCH, 9, 2, OP_REMOVE, 2, OP_REMOVE, 3);
		expect(decodeSmooth(frame.subarray(0, -1), dict)).toBeNull();
		expect(dict.lastT).toBe(-1);
		expect(dict.baseline.get('a')).toEqual({ x: 1 });
		expect(decodeSmooth(frame, dict)).toEqual({
			event: 'update-batch', t: 9,
			data: { updates: [{ key: 'a', remove: true }, { key: 'b', remove: true }] }
		});
		expect(dict.baseline.has('a')).toBe(false);
		binary[2] = 1;
		expect(decodeSmooth(binary, dict)?.data.updates).toEqual([{ key: 'a', data: 42 }]);
		expect(decoded).toEqual([42]);

		// Dividing an odd byte count by two forces a fractional intermediate.
		const code = execFileSync(process.execPath, [
			'--print-bytecode', '--print-bytecode-filter=decodeSmooth', '--input-type=module', '-e',
			`import { decodeSmooth, SmoothDecodeDict } from './src/plugins/smooth/codec.js';
			decodeSmooth(Uint8Array.of(${frame}), new SmoothDecodeDict());`
		], { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
		expect(code).toContain('function: decodeSmooth');
		expect(code.match(/\bDivSmi\s+\[2\]/g)).toBeNull();
	});

	it('rejects huge varint element counts safely without oversized allocations', () => {
		// Wire-value array tag with huge count
		const wArr = new ByteWriter(16);
		wArr.u8(TAG_ARRAY);
		wArr.varint(Number.MAX_SAFE_INTEGER);
		expect(() => decodeValue(wArr.take())).toThrow(RangeError);

		// Wire-value object tag with huge count
		const wObj = new ByteWriter(16);
		wObj.u8(TAG_OBJECT);
		wObj.varint(0x7fffffff);
		expect(() => decodeValue(wObj.take())).toThrow(RangeError);

		// Cell batch with huge entry count
		const wCell = new ByteWriter(16);
		wCell.u8(OP_CELL_BATCH);
		wCell.u8(0x02); // full timestamp
		wCell.varint(1000);
		wCell.varint(0x7fffffff);
		expect(decodeCell(wCell.take())).toBeNull();
	});

	it('fast-paths plain x/y objects in readXY while respecting non-plain prototypes and toJSON', () => {
		expect(readXY({ x: 3.5, y: -4.25 })).toEqual({ x: 3.5, y: -4.25 });
		const withToJson = { x: 1, y: 2 };
		Object.defineProperty(withToJson, 'toJSON', {
			value() { return { custom: true }; },
			enumerable: false
		});
		expect(readXY(withToJson)).toBeNull();

		class Point {
			constructor(x, y) { this.x = x; this.y = y; }
			toJSON() { return { p: [this.x, this.y] }; }
		}
		expect(readXY(new Point(1, 2))).toBeNull();
	});
});
