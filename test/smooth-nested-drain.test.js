import { it, expect } from 'vitest';
import { createSharedRandom, createSmoothAuthority } from '../src/plugins/smooth/server.js';

it('acknowledges each command once when apply drains the same entity', () => {
	const ids = [];
	let nested;
	const authority = createSmoothAuthority({
		apply(state, id) {
			ids.push(id);
			if (ids.length === 1) nested = authority.drain();
			return { x: state.x + 1 };
		}
	});
	authority.ensure('player', {}, { x: 0 });
	authority.enqueue('player', [{ id: 1, cmd: 1 }, { id: 2, cmd: 2 }]);
	const result = authority.drain();
	expect(ids).toEqual([1, 2]);
	expect(nested.acks).toEqual([]);
	expect(result.acks).toEqual([expect.objectContaining({ id: 2, state: { x: 2 } })]);
	expect(authority.drain().acks).toEqual([]);
});

it.each([{}, { maxCommandsPerTick: 4 }])('nested drains leave every suspended command and its random stream alone (%j)', options => {
	const applied = [];
	const inner = [];
	const authority = createSmoothAuthority({
		...options,
		apply(state, id, ctx) {
			applied.push(id);
			const first = ctx.rng.u32();
			if (id > 1 && applied.length < 4) {
				authority.enqueue(String(id - 1), [{ id: id - 1, cmd: id - 1 }]);
				inner.push(authority.drain({ reuse: true }));
			}
			return [first, ctx.rng.u32()];
		}
	});
	for (const key of ['1', '2', '3']) authority.ensure(key, {}, []);
	authority.enqueue('3', [{ id: 3, cmd: 3 }]);
	const outer = authority.drain();
	expect(applied).toEqual([3, 2, 1]);
	expect(inner).toHaveLength(2);
	for (const [index, result] of [...inner, outer].entries()) {
		const id = index + 1;
		const stream = createSharedRandom(id);
		expect(result.acks).toEqual([expect.objectContaining({ id, state: [stream.u32(), stream.u32()] })]);
	}
	expect(authority.drain().acks).toEqual([]);
});

it('restores a pending command and its random stream after a nested failure', () => {
	let failed;
	const authority = createSmoothAuthority({
		apply(state, id, ctx) {
			if (id === 1) throw new Error('nested');
			const first = ctx.rng.u32();
			authority.enqueue('child', [{ id: 1, cmd: 1 }]);
			try { authority.drain(); } catch (error) { failed = error; }
			authority.remove('child');
			return [first, ctx.rng.u32()];
		}
	});
	authority.ensure('child', {}, []);
	authority.ensure('caller', {}, []);
	authority.enqueue('caller', [{ id: 2, cmd: 2 }]);
	const stream = createSharedRandom(2);
	expect(authority.drain().acks).toEqual([expect.objectContaining({ id: 2, state: [stream.u32(), stream.u32()] })]);
	expect(failed?.cause?.message).toBe('nested');
});
