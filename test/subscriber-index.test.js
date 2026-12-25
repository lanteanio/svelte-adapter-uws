import { expect, it } from 'vitest';
import { createSubscriberIndex } from '../src/runtime/handler/subscriber-index.js';

it('lists a direct join once, beside a subscription, through removal and detach', () => {
	const a = {}, b = {};
	const connections = new Set([a, b]);
	const index = createSubscriberIndex(connections);
	const first = index.createRegistry();
	const second = index.createRegistry();
	index.attach(a, first);
	index.attach(b, second);
	expect(first.addDirect('main')).toBe(true);
	expect(first.addDirect('main')).toBe(false);
	second.addDirect('main');
	first.add('main');
	expect([...index.members('main')]).toEqual([a, b]);
	expect(index.count('main')).toBe(2);
	// The subscription ends, the direct join stays listed.
	expect(first.deleteLogical('main')).toBe(true);
	first.add('main').add('other').clear();
	expect([[...first], [...index.members('main')], index.count('other')]).toEqual([[], [a, b], 0]);
	first.add('main');
	expect(first.delete('main')).toBe(true);
	expect([...index.members('main')]).toEqual([b]);
	connections.delete(b);
	index.detach(b);
	expect(first.addDirect('main')).toBe(true);
	expect(first.delete('main')).toBe(false);
	expect(index.size).toBe(0);
});

it('keeps the active walk stable across leave and rejoin without holding retired rooms', () => {
	const a = {}, b = {};
	const connections = new Set([a, b]);
	const index = createSubscriberIndex(connections);
	const first = index.createRegistry();
	const second = index.createRegistry();
	index.attach(a, first);
	index.attach(b, second);
	first.add('main').add('other');
	second.add('main').add('main');
	const walk = index.members('main');
	expect(index.members('main')).toBe(walk);
	first.delete('main');
	first.add('main');
	expect([...walk]).toEqual([a, b]);
	expect([...index.members('main')]).toEqual([b, a]);
	expect([...index.any(['main', 'other'])]).toEqual([b, a]);
	first.clear();
	expect(index.size).toBe(1);
	connections.delete(b);
	index.detach(b);
	index.detach(b);
	expect(second.has('main')).toBe(true);
	second.add('late');
	expect(index.size).toBe(0);
	for (let i = 0; i < 50000; i++) {
		const topic = 'room.' + i;
		first.add(topic);
		index.members(topic);
		first.delete(topic);
	}
	expect(index.size).toBe(0);
	expect([...index.members('late')]).toEqual([]);
});
