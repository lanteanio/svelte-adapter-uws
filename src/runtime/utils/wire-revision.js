// Increment only for incompatible changes to the protocol, across all transports.
export const WIRE_REVISION = 1;

/** Read only a bounded initial control frame, never a data event.
 * @param {unknown} data
 */
export function parseWireWelcome(data) {
	if (typeof data !== 'string' || data.length > 1048576) return;
	if (data.length * 3 > 1048576 && new TextEncoder().encode(data).length > 1048576) return;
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
