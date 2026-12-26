// Dropping the entry queued first has to cost the same however many were dropped
// before, or a client that stops reading holds up the server. V8 keeps the place of
// a deleted entry until the table is rebuilt, and a new iterator walks over all.

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { CoalescedQueue } from '../src/runtime/utils/backpressure.js';

const SIZE = 32_768;
const filled = () => {
	const queue = new CoalescedQueue();
	for (let i = 0; i < SIZE; i++) queue.set(i, i);
	return queue;
};

it('drops in the order of insertion, across overwrites, refills and flushes', () => {
	const queue = new CoalescedQueue([[undefined, 0], ['a', 0], ['b', 0]]);
	queue.set(undefined, 1);
	queue.dropOldest();
	queue.set('c', 0).set(undefined, 2);
	queue.dropOldest();
	expect([...queue.keys()]).toEqual(['b', 'c', undefined]);
	queue.awaitingDrain = true;
	queue.startFlush();
	expect(queue.awaitingDrain).toBe(false);
	queue.delete('b');
	queue.set('d', 0);
	queue.dropOldest();
	expect([...queue.keys()]).toEqual([undefined, 'd']);
});

it('drops at a constant cost', () => {
	const time = (work) => { const start = performance.now(); work(); return performance.now() - start; };
	let fill = Infinity, churn = Infinity;
	for (let round = 0; round < 3; round++) {
		let queue;
		fill = Math.min(fill, time(() => { queue = filled(); }));
		churn = Math.min(churn, time(() => {
			for (let i = SIZE; i < SIZE * 3; i++) { queue.dropOldest(); queue.set(i, i); }
		}));
		expect(queue.size).toBe(SIZE);
		expect(queue.keys().next().value).toBe(SIZE * 2);
	}
	// Twice the entries. With a walk over the dropped ones it was some hundred times the fill.
	expect(churn).toBeLessThan(fill * 20);
});

it('keeps none of the tables it has left behind after a flush', () => {
	setFlagsFromString('--expose-gc');
	const gc = runInNewContext('gc');
	const held = () => { gc(); return process.memoryUsage().heapUsed / 1024 / 1024; };
	const queue = filled();
	queue.dropOldest();
	const before = held();
	queue.startFlush();
	for (let cycle = 0; cycle < 50; cycle++) {
		for (const key of queue.keys()) queue.delete(key);
		for (let i = 0; i < SIZE; i++) queue.set(i, i);
	}
	expect(held() - before).toBeLessThan(20);
	// Still in use, or all of it could have been collected by now.
	expect(queue.size).toBe(SIZE);
});
