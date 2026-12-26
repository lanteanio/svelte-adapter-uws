// The auth request and the URL provider of connect() get an abort signal where
// the platform has AbortController. Where it does not, they work without one.

import { afterEach, expect, it, vi } from 'vitest';

let connection;
afterEach(() => {
	connection?.close();
	vi.unstubAllGlobals();
});

/** @param {any} options @param {() => any} [fetch] */
async function open(options, fetch = async () => ({ ok: true, status: 200, statusText: '' })) {
	vi.resetModules();
	const opened = [], failures = [];
	vi.stubGlobal('fetch', fetch);
	vi.stubGlobal('window', { location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' } });
	vi.stubGlobal('WebSocket', class {
		constructor(url) {
			this.readyState = 0;
			opened.push(url);
		}
		send() {}
		close() {}
	});
	const { connect } = await import('../src/client.js');
	connection = connect(options);
	connection.failure.subscribe((value) => failures.push(value));
	return { opened, failures, first: failures[0] };
}

it.each([
	['auth', { auth: true }],
	['resolveUrl', { resolveUrl: async () => 'ws://localhost/ws' }]
])('connects with %s where AbortController does not exist', async (_, options) => {
	vi.stubGlobal('AbortController', undefined);
	const { opened } = await open(options);
	await vi.waitFor(() => expect(opened).toEqual(['ws://localhost/ws']));
});

it('reports a fetch that throws at once after connect() has returned', async () => {
	const { failures, first } = await open({ auth: true, reconnectInterval: 60000 }, () => { throw new TypeError('blocked'); });
	expect(first).toBeNull();
	await vi.waitFor(() => expect(failures.at(-1)).toMatchObject({ kind: 'auth-preflight', class: 'AUTH', status: 0 }));
});
