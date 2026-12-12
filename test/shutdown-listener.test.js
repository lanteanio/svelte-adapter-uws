import { expect, it } from 'vitest';
import { onShutdown } from 'svelte-adapter-uws/shutdown';

it('disposes only the requested registration even when the callback is shared', () => {
	const listeners = () => process.listeners('sveltekit:shutdown');
	const before = listeners();
	const cleanup = () => {};
	const first = onShutdown(cleanup);
	const second = onShutdown(cleanup);
	try {
		const remaining = listeners().at(-1);
		first();
		first();
		expect(listeners()).toEqual([...before, remaining]);
	} finally {
		first();
		second();
	}
	expect(listeners()).toEqual(before);
	expect(() => onShutdown(null)).toThrow(TypeError);
});
