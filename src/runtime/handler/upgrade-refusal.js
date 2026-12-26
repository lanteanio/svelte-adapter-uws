import { assertResponseStatus, endBodyless } from './http-helpers.js';
import { readResponseBytes } from './response-body.js';
import { responseConnectionHeaders, responseContentLength, isResponseHopHeader, responseHeaderBytes } from '../utils/response-headers.js';
import { HANDSHAKE_OWNED_HEADER_NAMES, isUpgradeResponse } from '../utils/upgrade-headers.js';

const handshakeOwned = /* @__PURE__ */ new Set(HANDSHAKE_OWNED_HEADER_NAMES);
const tagOf = (/** @type {unknown} */ value) => Object.prototype.toString.call(value);

/**
 * The Response an upgrade hook answered with instead of accepting, or null
 * when the result is user data. Neither a Response nor an Error describes a
 * user, so admitting one would open a socket for a client the hook meant to
 * turn away. A returned Error takes the path of a thrown one.
 *
 * The tag is compared beside `instanceof` because a polyfilled fetch or
 * another realm brings its own classes.
 *
 * @param {unknown} result
 * @returns {Response | null}
 */
export function upgradeRefusalResponse(result) {
	const value = isUpgradeResponse(result) ? /** @type {any} */ (result).userData : result;
	if (value === null || typeof value !== 'object') return null;
	if (value instanceof Error || tagOf(value) === '[object Error]') throw value;
	return value instanceof Response || tagOf(value) === '[object Response]' ? value : null;
}

/** Release the body of a refusal nobody will read. @param {unknown} result */
export function discardUpgradeRefusal(result) {
	try {
		const body = upgradeRefusalResponse(result)?.body;
		if (body && !body.locked) body.cancel().catch(() => {});
	} catch { /* a returned Error holds nothing open */ }
}

/**
 * @typedef {{ status: number, headers: Array<[string, string]>, body: Buffer | null, declaredLength: string | null }} UpgradeRefusal
 */

/**
 * Read a refusal completely, so a body that fails leaves the handshake
 * unanswered and the caller can still send its 500. `holder.cancelResponse`
 * stops the read, as in readResponseBytes.
 *
 * @param {Response} response
 * @param {{ cancelResponse?: (() => void) | null }} holder
 * @returns {Promise<UpgradeRefusal>}
 */
export async function readUpgradeRefusal(response, holder) {
	const { status, headers: source } = response;
	try {
		assertResponseStatus(status);
		if ((status === 204 || status === 205 || status === 304) && response.body != null) {
			throw new TypeError(`Status ${status} must not include a response body`);
		}
	} catch (error) {
		discardUpgradeRefusal(response);
		throw error;
	}
	const body = response.body ? await readResponseBytes(response.body, holder) : null;
	const nominated = responseConnectionHeaders(source);
	const hasGetSetCookie = typeof source.getSetCookie === 'function';
	/** @type {Array<[string, string]>} */
	const headers = [];
	for (const [name, value] of source) {
		if ((name === 'set-cookie' && hasGetSetCookie) || name === 'content-length' || handshakeOwned.has(name) || isResponseHopHeader(name, nominated)) continue;
		headers.push([name, value]);
	}
	if (hasGetSetCookie && !nominated?.has('set-cookie')) {
		for (const cookie of source.getSetCookie()) headers.push(['set-cookie', cookie]);
	}
	return { status, headers, body, declaredLength: responseContentLength(source) };
}

/**
 * The connection is closed with the answer. Only one that says nothing about its
 * length cannot carry that, see endBodyless.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {UpgradeRefusal} refusal
 */
export function writeUpgradeRefusal(res, refusal) {
	res.cork(() => {
		res.writeStatus(String(refusal.status));
		for (const [name, value] of refusal.headers) res.writeHeader(name, responseHeaderBytes(value));
		if (refusal.body !== null) res.end(refusal.body, true);
		else endBodyless(res, refusal.status, refusal.declaredLength, false, true);
	});
}
