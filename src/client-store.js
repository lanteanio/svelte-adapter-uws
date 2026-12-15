import { writable } from 'svelte/store';
import { reportStoreFailure } from './client-diagnostic.js';

export function containSubscriber(callback) {
	return value => {
		try { callback(value); }
		catch { reportStoreFailure(); }
	};
}

// Svelte calls an invalidator with no arguments, before delivering the value.
export function subscribeContained(store, run, invalidate) {
	return store.subscribe(containSubscriber(run), invalidate && (() => {
		try { invalidate(); } catch { reportStoreFailure(); }
	}));
}

/** Same store contract, including immediate delivery, invalidation and unsubscribe. */
export function clientWritable(value, start) {
	const store = writable(value, start);
	return { ...store, subscribe: (run, invalidate) => subscribeContained(store, run, invalidate) };
}

/**
 * Pair one store subscription with exactly one release of its owner.
 * @template T
 * @param {import('svelte/store').Readable<T>} store
 * @param {(value: T) => void} run
 * @param {() => void} release
 */
export function subscribeWithCleanup(store, run, release) {
	const unsubscribe = store.subscribe(run);
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		unsubscribe();
		release();
	};
}
