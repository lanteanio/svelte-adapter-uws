// What is registered for the length of a request must be garbage once the
// request is over. In a plain Map or Set that lives as long as the server it is
// not: see src/runtime/utils/turnover-map.js.

import { getHeapStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { requestSignals } from '../src/runtime/handler/state.js';
import { RequestAbort, RequestSignals } from '../src/runtime/utils/request-signal.js';
import { TurnoverMap } from '../src/runtime/utils/turnover-map.js';

const ROUNDS = 20_000;

/* global gc */

/**
 * Megabytes that stay behind until a full collection, of 20 MB that `turnOver` makes.
 * @param {(round: number) => void} turnOver lets one request in and the tenth before it out
 */
function leftBehind(turnOver) {
	for (let i = 0; i < 100; i++) turnOver(i);
	// Puts the table that is current now into the old generation.
	for (let i = 0; i < 3; i++) gc();
	const before = getHeapStatistics().used_heap_size;
	for (let i = 0; i < ROUNDS; i++) {
		turnOver(i);
		// Twice: what is alive in the first one stays in the young generation.
		if (i % 5000 === 4999) for (let j = 0; j < 2; j++) gc({ type: 'minor' });
	}
	return (getHeapStatistics().used_heap_size - before) / 1e6;
}
const kilobyte = () => Array(120).fill(0.5);

describe('what a finished request leaves behind', () => {
	it('is everything when a Map holds it', () => {
		const map = new Map();
		expect(leftBehind((i) => { map.set('GET /' + i, kilobyte()); map.delete('GET /' + (i - 10)); })).toBeGreaterThan(5);
	});

	it('is nothing when a TurnoverMap holds it', () => {
		const map = new TurnoverMap();
		expect(leftBehind((i) => { map.set('GET /' + i, kilobyte()); map.delete('GET /' + (i - 10)); })).toBeLessThan(1);
	});

	it('is nothing for its signal', () => {
		const open = Array.from({ length: 10 }, () => new RequestAbort());
		expect(leftBehind((i) => {
			const signal = new RequestAbort();
			signal.reason = kilobyte();
			requestSignals.add(signal);
			requestSignals.delete(open[i % 10]);
			open[i % 10] = signal;
		})).toBeLessThan(1);
	});
});

describe('TurnoverMap', () => {
	it('keeps what is still there', () => {
		const map = new TurnoverMap(), control = new Map();
		for (let i = 0; i < 5000; i++) {
			map.set(i, 'value ' + i);
			control.set(i, 'value ' + i);
			// Grows to 300 entries and shrinks to a few, more than once.
			const gone = i % 600 < 300 ? -1 : i - 300;
			expect(map.delete(gone)).toBe(control.delete(gone));
			expect(map.delete(gone)).toBe(false);
			expect(map.size).toBe(control.size);
			expect(map.get(gone)).toBeUndefined();
		}
		for (const [key, value] of control) expect(map.get(key)).toBe(value);
	});
});

describe('RequestSignals', () => {
	const make = (/** @type {number} */ count) => {
		const signals = new RequestSignals(), ended = /** @type {[number, any][]} */ ([]);
		const all = Array.from({ length: count }, (_, i) => {
			const signal = new RequestAbort(), controller = new AbortController();
			signal.adopt(controller);
			controller.signal.addEventListener('abort', () => ended.push([i, controller.signal.reason]));
			signals.add(signal);
			return signal;
		});
		return { signals, all, ended };
	};

	it('ends the requests that are still open, in the order they came', () => {
		const { signals, all, ended } = make(5);
		for (const i of [0, 2, 4, 2]) signals.delete(all[i]);
		expect(signals.size).toBe(2);
		signals.abortAll('over');
		expect(ended).toEqual([[1, 'over'], [3, 'over']]);
		expect(signals.size).toBe(0);
		signals.abortAll('again');
		expect(ended).toHaveLength(2);
	});

	it('leaves out a request that another one finished while it ended', () => {
		const { signals, all, ended } = make(3);
		/** @type {AbortController} */ (all[0].controller).signal.addEventListener('abort', () => signals.delete(all[1]));
		signals.abortAll('over');
		expect(ended.map(([i]) => i)).toEqual([0, 2]);
		expect(signals.size).toBe(0);
	});

	it('takes a request once and can take it again', () => {
		const { signals, all } = make(1);
		signals.add(all[0]);
		expect(signals.size).toBe(1);
		signals.delete(all[0]);
		signals.add(all[0]);
		signals.delete(new RequestAbort());
		expect(signals.size).toBe(1);
	});
});
