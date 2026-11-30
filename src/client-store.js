import { writable } from 'svelte/store';
import { formatDiagnostic } from './client-diagnostic.js';

// A throw inside a Svelte subscriber interrupts its process-wide notification
// queue. Isolate each callback where the library subscribes it to that queue.
let reportedFailure = false;
let reportedKey = false;

export function reportStoreFailure() {
	if (reportedFailure) return;
	reportedFailure = true;
	try {
		console.warn(formatDiagnostic({
			source: 'svelte-adapter-uws', component: 'client.store', event: 'client.store.subscriber.failed',
			severity: 'warn', message: 'A client store callback failed. Other subscribers will continue receiving updates.'
		}));
	} catch { /* an overridden console must not interrupt the notification queue */ }
}

export function reportInvalidKey() {
	if (reportedKey) return;
	reportedKey = true;
	try {
		console.debug(formatDiagnostic({
			source: 'svelte-adapter-uws', component: 'client.store', event: 'client.store.key.invalid',
			severity: 'debug', message: 'A live collection item was dropped because its key was neither a number nor a string.'
		}));
	} catch { /* diagnostics are best effort */ }
}

export function containSubscriber(callback) {
	return value => {
		try { callback(value); }
		catch { reportStoreFailure(); }
	};
}

/** Same store contract, including immediate delivery, invalidation and unsubscribe. */
export function clientWritable(value, start) {
	const store = writable(value, start);
	const subscribe = store.subscribe;
	store.subscribe = (run, invalidate) => subscribe(containSubscriber(run), invalidate && containSubscriber(invalidate));
	return store;
}
