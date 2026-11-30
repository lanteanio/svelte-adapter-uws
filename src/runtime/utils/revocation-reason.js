// A development-time warning for a 4403 close whose reason is not one of the
// registered revocation tokens (PROTOCOL.md section 3.7, `x-close-reasons` in
// protocol.schema.json; the list itself is in close-contract.js).
//
// A close reason is logged by browsers, proxies and the server alike and
// cannot be withdrawn, which is why a revocation carries one token and nothing
// about the user. The rule lives in the protocol text; this makes it visible
// where the application writes the close.

import { REVOCATION_CLOSE_CODE, REVOCATION_REASONS } from './close-contract.js';

const REGISTERED = new Set(REVOCATION_REASONS);
let warned = false;

/**
 * Warn once per process, outside production, when an application closes with
 * 4403 and a reason that is not a registered token. The reason itself is not
 * printed: it may be exactly the text the warning is about.
 *
 * Takes the reason closeFrameReason returned - the text or bytes that will
 * actually go on the wire, already checked as UTF-8 - so every view type and
 * shared buffer the close rule accepts reads here exactly as it is sent.
 * @param {unknown} code
 * @param {string | Uint8Array | undefined} reason
 */
export function noteRevocationReason(code, reason) {
	if (code !== REVOCATION_CLOSE_CODE || warned || reason === undefined || reason === null) return;
	if (process.env.NODE_ENV === 'production') return;
	let text;
	if (typeof reason === 'string') text = reason;
	else if (reason instanceof Uint8Array) text = Buffer.from(reason.buffer, reason.byteOffset, reason.byteLength).toString('utf8');
	else return;
	if (text === '' || REGISTERED.has(text)) return;
	warned = true;
	console.warn(
		'[svelte-adapter-uws] ws.end(4403, reason): the reason is not a registered revocation token. The bundled ' +
		'client still reports a token-shaped reason (a lowercase letter, then lowercase letters, digits or ' +
		'underscores, 64 characters at most) through `revoked` exactly as sent, and reads any other text as a plain ' +
		'refusal; either way the reason travels in a close frame that browsers and proxies log. Close with one of ' +
		REVOCATION_REASONS.join(', ') + ' and serve any detail for the user over HTTP.'
	);
}
