// Fixture handler for the 101-handshake header-injection variant.
//
// Change the wrapper's headers after construction to exercise the runtime's
// independent check of the values it is about to write.
//
// The bytes come from the shared vector table rather than being copied here, so
// the production surface cannot end up testing stale bytes under a name the
// suites have since redefined. The client only NAMES a vector: the bytes cannot
// be carried in a request header, because uWS's request parser consumes or
// rejects CR, LF, obs-fold and NUL before a hook ever sees them, so a
// client-supplied value would arrive already sanitized.

import { upgradeResponse } from 'svelte-adapter-uws/upgrade-response';
import { VECTORS_BY_NAME, buildShapeHeaders } from './handshake-vectors.js';

export function upgrade({ headers }) {
	const name = headers['x-fixture-vector'];
	if (name === 'response') {
		return new Response('Use the login page', {
			status: 403,
			headers: [['x-reason', 'no-session'], ['sec-websocket-accept', 'forged'], ['set-cookie', 'a=1'], ['set-cookie', 'b=2']]
		});
	}
	if (name === 'response-bare') return new Response(null, { status: 401 });
	if (name === 'error-object') return new Error('lookup failed');
	if (name === 'thrown-response') throw new Response('Private message', { status: 401 });
	if (name === 'helper-status') return upgradeResponse({}, { 'x-fixture': 'upgrade' });
	// Shape vectors need a whole object built a particular way (a getter that
	// rewrites an already-read key, an own `__proto__` key), so they are built
	// rather than looked up.
	const shaped = buildShapeHeaders(name);
	if (shaped) return Object.assign(upgradeResponse({}), { headers: shaped });

	const value = VECTORS_BY_NAME.get(name);
	if (value === undefined) return {};
	return Object.assign(upgradeResponse({}), { headers: { 'set-cookie': value } });
}
