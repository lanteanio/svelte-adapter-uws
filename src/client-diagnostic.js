// Structured diagnostic lines for the browser client.
//
// The server formats diagnostics through runtime/diagnostic-format.js, which
// validates each field against the observability manifest - the declaration
// of every metric the runtime registers. None of that belongs in a browser
// bundle, and none of it is needed here: every client call site passes a fixed
// source, component, event, severity and message, and only the attributes vary.
// This module writes the same line the server formatter writes for those
// inputs. test/client-diagnostic.test.js holds the two byte-identical for every
// call site in the client, so a change to the envelope fails there first.

/**
 * Format one client diagnostic: the bracketed family tag, the package-owned
 * English message, then the record as ASCII-only JSON, so text from the
 * server or the page cannot reorder the console line around it.
 *
 * @param {{ source: string, component: string, event: string, severity: string, message: string, attributes?: unknown }} input
 * @returns {string}
 */
export function formatDiagnostic({ source, component, event, severity, message, attributes = null }) {
	const record = JSON.stringify({ schemaVersion: 1, occurredAt: null, source, component, event, severity, level: severity, dataClass: 'operational', message, attributes });
	return `[lantean/diagnostic source=${source} component=${component} event=${event} severity=${severity}] ${message} ` +
		record.replace(/[\u007f-\uffff]/g, (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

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
