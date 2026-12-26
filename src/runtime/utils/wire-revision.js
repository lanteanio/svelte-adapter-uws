// Increment only for incompatible changes to the protocol, across all transports.
export const WIRE_REVISION = 1;

// The largest message a client reads (PROTOCOL.md section 1.3). A larger one
// would block the main thread while it is parsed.
export const MESSAGE_LIMIT = 1048576;

/**
 * UTF-8 byte length of a string, allocation-free (no TextEncoder buffer).
 * A lone surrogate counts as the three bytes its replacement character would
 * encode to, matching what any encoder would have produced for it.
 * @param {string} text
 * @returns {number}
 */
export function utf8ByteLength(text) {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const point = /** @type {number} */ (text.codePointAt(i));
		if (point > 0xffff) i++;
		bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point > 0xffff ? 4 : 3;
	}
	return bytes;
}

/**
 * The byte length of a text above the limit, 0 for any other. The limit is
 * BYTES, and a JS string's length is UTF-16 code units, which understates
 * UTF-8 by up to 3x on non-ASCII text - a ~1M-code-unit CJK payload is ~3 MB.
 * No code unit takes more than three bytes, so a text at or under a third of
 * the limit cannot exceed it: the common small message pays one compare.
 * @param {string} text
 */
export function oversizedBytes(text) {
	const bytes = text.length * 3 > MESSAGE_LIMIT ? utf8ByteLength(text) : 0;
	return bytes > MESSAGE_LIMIT ? bytes : 0;
}

/** Read only a bounded initial control frame, never a data event.
 * @param {unknown} data
 */
export function parseWireWelcome(data) {
	if (typeof data !== 'string' || oversizedBytes(data)) return;
	try {
		const value = JSON.parse(data);
		if (value?.type === 'welcome' && !(value.topic && value.event !== undefined) && typeof value.sessionId === 'string') return value;
	} catch { /* A malformed first frame cannot establish compatibility. */ }
}

// Codecs whose frames changed under an unchanged token before this revision.
const RESHAPED = ['presence.protocol:1', 'smooth.protocol:1', 'cellsnap.protocol:1'];

/**
 * Whether a hello comes from a build that reads another wire. Plain clients omit
 * hello or the revision, and the base JSON protocol works for them. Bundled
 * clients without a revision give themselves away: the newest always sent
 * `seq.epoch:1`, older ones sent `lease` next to the codecs they had loaded.
 * @param {{wireRevision?: unknown, caps: unknown[]}} hello
 */
export function incompatibleHello({ wireRevision, caps }) {
	if (wireRevision !== undefined) return wireRevision !== WIRE_REVISION;
	return caps.includes('seq.epoch:1') || (caps.includes('lease') && RESHAPED.some((token) => caps.includes(token)));
}
