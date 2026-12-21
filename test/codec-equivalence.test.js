import assert from 'node:assert/strict';
import { it } from 'vitest';
import { createSeededRng } from '../src/runtime/sim-core.js';
import {
	SmoothEncodeDict, SmoothDecodeDict, encodeSmooth, decodeSmooth,
	OP_STATE, OP_XY, OP_STATE_DELTA, OP_STATE_DELTA_SAME
} from '../src/plugins/smooth/codec.js';
import {
	encodeCell, decodeCell, OP_CELL_STATE, OP_CELL_VALUE, OP_CELL_XY
} from '../src/plugins/smooth/cell-codec.js';
import {
	CursorStreamEncodeDict, CursorDecodeDict, encodeCursor, decodeCursor
} from '../src/plugins/cursor/codec.js';

const updatesByOpcode = {
	smooth: { [OP_STATE]: 'json', [OP_XY]: 'xy', [OP_STATE_DELTA]: 'delta', [OP_STATE_DELTA_SAME]: 'repeat' },
	cell: { [OP_CELL_STATE]: 'json', [OP_CELL_XY]: 'xy', [OP_CELL_VALUE]: 'value' }
};

function position(rng) {
	return { x: (rng.int(2000) - 1000) / 3, y: (rng.int(2000) - 1000) / 7 };
}

function value(rng, depth = 0) {
	const n = rng.int(2000) - 1000;
	switch (rng.int(depth < 2 ? 10 : 8)) {
		case 0: return n / 3;
		case 1: return Math.fround(n / 3);
		case 2: return ['', 'runner', '\u00e9', '\ufeffz', 'x\ud800'][rng.int(5)];
		case 3: return [true, false, null, undefined, -0, NaN, Infinity][rng.int(7)];
		case 4: return new Date(n % 2 ? n * 1000 : NaN);
		case 8: return [value(rng, depth + 1), value(rng, depth + 1)];
		case 9: return { a: value(rng, depth + 1), b: value(rng, depth + 1) };
		default: return n;
	}
}

function state(rng) {
	switch (rng.int(8)) {
		case 0: return position(rng);
		case 1: return { ...position(rng), hp: rng.int(100) };
		case 2: return [value(rng), position(rng)];
		case 3: return value(rng) ?? null;
		case 4:
		case 5: return { hp: rng.int(100) };
		default: {
			const data = {};
			for (const name of ['x', 'y', 'hp', 'mp', 'name', 'items']) {
				if (rng.int(3)) data[name] = value(rng);
			}
			return data;
		}
	}
}

// Only a whole position uses float32, including its sign of zero.
// Nested positions and states with extra fields keep JSON semantics.
function wireState(data) {
	if (typeof data?.x === 'number' && typeof data.y === 'number' &&
		Number.isFinite(Math.fround(data.x)) && Number.isFinite(Math.fround(data.y)) && Object.keys(data).length === 2) {
		return { x: Math.fround(data.x), y: Math.fround(data.y) };
	}
	return JSON.parse(JSON.stringify(data));
}

function wireRow(row) {
	return row.remove ? { key: row.key, remove: true } : { key: row.key, data: wireState(row.data) };
}

function channel(name, counts, encode, decode) {
	let declined = false;
	return (event, data, expected) => {
		const bytes = encode(event, data);
		if (expected === null) {
			assert.equal(bytes, null, name + ' should decline ' + event);
			counts.declined++;
			declined = true;
			return;
		}
		assert.ok(bytes, name + ' unexpectedly declined ' + event);
		assert.deepStrictEqual(decode(bytes), expected, name + ' ' + event);
		const form = event === 'update' && updatesByOpcode[name] ? updatesByOpcode[name][bytes[0]] : event;
		assert.ok(Object.hasOwn(counts, form), name + ' unexpected opcode ' + bytes[0]);
		counts[form]++;
		if (declined) counts.recovered++;
		declined = false;
	};
}

it('round trips seeded Smooth, cell and cursor sequences with JSON semantics', () => {
	const counts = {
		smooth: { json: 0, xy: 0, delta: 0, repeat: 0, 'update-batch': 0, ack: 0, remove: 0, declined: 0, recovered: 0 },
		cell: { json: 0, xy: 0, value: 0, 'update-batch': 0, remove: 0, declined: 0, recovered: 0 },
		cursor: { update: 0, bulk: 0, remove: 0, declined: 0, recovered: 0 }
	};
	let oversized = 0;
	for (let seed = 1; seed <= 512; seed++) {
		const rng = createSeededRng(seed);
		const capacity = [1, 2, 3, 4, 256][rng.int(5)];
		const keys = ['player', 'ally', 'mob', '\u00e9'].slice(0, 1 + rng.int(4));
		let t = 1000;
		const smoothEnc = new SmoothEncodeDict(() => t, capacity);
		const smoothDec = new SmoothDecodeDict(capacity);
		const smooth = channel('smooth', counts.smooth,
			(event, data) => encodeSmooth(event, data, smoothEnc), bytes => decodeSmooth(bytes, smoothDec));
		const cell = channel('cell', counts.cell, encodeCell, decodeCell);
		const cursorEnc = new CursorStreamEncodeDict(() => t, capacity);
		const cursorDec = new CursorDecodeDict(capacity);
		const cursor = channel('cursor', counts.cursor,
			(event, data) => encodeCursor(event, data, cursorEnc),
			bytes => decodeCursor(bytes, cursorDec, cursorEnc.schemaVersion));

		for (let step = 0; step < 40; step++) {
			t += 1 + rng.int(32);
			const key = keys[rng.int(keys.length)];
			const event = ['update', 'update', 'update-batch', 'ack', 'remove'][rng.int(5)];
			try {
				if (event === 'ack') {
					const data = { id: step, t, state: state(rng) };
					smooth(event, data, { event, data: { ...data, state: wireState(data.state) } });
				} else if (event === 'remove') {
					for (const send of [smooth, cell, cursor]) send(event, { key }, { event, data: { key } });
				} else if (event === 'update') {
					const data = { key, data: state(rng) };
					const point = { key, data: position(rng) };
					const expected = { event, data: wireRow(data), t };
					smooth(event, data, expected);
					cell(event, { ...data, t }, expected);
					cursor(event, point, { event, data: wireRow(point), t });
				} else {
					const group = keys.filter(k => k === key || rng.int(2));
					const updates = group.map(key => rng.int(5)
						? { key, data: state(rng) } : { key, remove: true });
					const points = group.map(key => ({ key, data: position(rng) }));
					const rows = updates.map(wireRow);
					const positions = points.map(wireRow);
					// A missing state in the last row must leave the next frame usable.
					if (rng.int(4) === 0) {
						const bad = [...updates, { key: 'missing' }];
						smooth(event, { updates: bad }, null);
						cell(event, { updates: bad, t }, null);
						cursor('bulk', [...points, { key: 'missing' }], null);
					}
					const fits = group.length <= capacity;
					smooth(event, { updates }, fits ? { event, data: { updates: rows }, t } : null);
					const entries = rows.map(row => row.remove
						? { event: 'remove', key: row.key } : { event: 'update', ...row });
					const expected = { event: 'cell-batch', data: { entries }, t };
					cell(event, { updates, t }, expected);
					const inputEntries = updates.map(row => row.remove
						? { key: row.key, remove: true } : { key: row.key, data: row.data });
					cell(event, { entries: inputEntries, t }, expected);
					cursor('bulk', points, fits ? { event: 'bulk', data: positions, t } : null);
					// Retry a group that cannot fit in the dictionary one entry at a time.
					if (!fits) {
						oversized++;
						for (const [i, row] of updates.entries()) {
							if (row.remove) smooth('remove', { key: row.key }, { event: 'remove', data: { key: rows[i].key } });
							else smooth('update', row, { event: 'update', data: rows[i], t });
							cursor('update', points[i], { event: 'update', data: positions[i], t });
						}
					}
				}
			} catch (error) {
				error.message = 'seed ' + seed + ', step ' + step + ', ' + event + ': ' + error.message;
				throw error;
			}
		}
	}
	process.stdout.write('Codec frames ' + JSON.stringify({ ...counts, oversized }) + '\n');
	assert.ok(oversized > 0, 'no group exceeded its dictionary capacity');
	for (const [codec, forms] of Object.entries(counts)) {
		for (const [form, count] of Object.entries(forms)) assert.ok(count > 0, codec + ' missed ' + form);
	}
});
