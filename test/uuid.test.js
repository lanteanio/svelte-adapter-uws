import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { randomUuid } from '../src/runtime/runtime.js';

describe('the ids of connections and requests', () => {
	it('are version 4 UUIDs that do not repeat', () => {
		const ids = Array.from({ length: 5000 }, () => randomUuid());
		for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(new Set(ids).size).toBe(ids.length);
		// Every random digit takes every value, and the variant its four.
		for (let at = 0; at < 36; at++) {
			const seen = new Set(ids.map((id) => id[at])).size;
			expect([at, seen]).toEqual([at, [8, 13, 14, 18, 23].includes(at) ? 1 : at === 19 ? 4 : 16]);
		}
	});

	it('are kept as one string, not as the pieces they are made of', () => {
		setFlagsFromString('--expose-gc');
		const gc = runInNewContext('gc');
		const kept = new Array(20_000).fill('');
		gc();
		const before = process.memoryUsage().heapUsed;
		for (let i = 0; i < kept.length; i++) kept[i] = randomUuid();
		gc();
		expect((process.memoryUsage().heapUsed - before) / kept.length).toBeLessThan(150);
	});
});
