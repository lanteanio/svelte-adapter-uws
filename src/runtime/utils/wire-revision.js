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
		if (value?.type === 'welcome' && !value.topic && typeof value.sessionId === 'string') return value;
	} catch { /* A malformed first frame cannot establish compatibility. */ }
}

/** A raw client can omit hello. The last published client always sent seq.epoch:1.
 * @param {{wireRevision?: unknown, caps: unknown[]}} hello
 */
export function incompatibleHello(hello) {
	return hello.wireRevision === undefined
		? hello.caps.includes('seq.epoch:1')
		: hello.wireRevision !== WIRE_REVISION;
}
