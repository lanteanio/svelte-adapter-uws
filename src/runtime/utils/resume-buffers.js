// The buffers that hold live frames while a resume hook runs, shared by the
// built server, createTestServer and vite dev. Each keeps its own index of them
// by topic for the publish path and its own flush.

/** @typedef {{ ws: any, frames: any[], overflow: boolean }} ResumeBuffer */
/** @typedef {Map<string, Set<ResumeBuffer>>} ResumeBufferIndex */

/** The same buffers by connection, to find recoveries of one topic that overlap. @type {WeakMap<any, ResumeBufferIndex>} */
const byConnection = new WeakMap();

/** @param {ResumeBufferIndex} index @param {string} topic @param {ResumeBuffer} buffer */
function remove(index, topic, buffer) {
	const set = index.get(topic);
	if (set?.delete(buffer) && set.size === 0) index.delete(topic);
}

/**
 * @param {ResumeBufferIndex} index @param {string} topic @param {any} ws
 * @returns {ResumeBuffer}
 */
export function openResumeBuffer(index, topic, ws) {
	const buffer = { ws, frames: [], overflow: false };
	let own = byConnection.get(ws);
	if (own === undefined) byConnection.set(ws, own = new Map());
	for (const target of [own, index]) {
		const set = target.get(topic);
		if (set === undefined) target.set(topic, new Set([buffer]));
		else set.add(buffer);
	}
	return buffer;
}

/** @param {ResumeBufferIndex} index @param {{ topic: string, buffer: ResumeBuffer }} entry */
export function closeResumeBuffer(index, { topic, buffer }) {
	remove(index, topic, buffer);
	const own = byConnection.get(buffer.ws);
	if (own !== undefined) remove(own, topic, buffer);
}

/**
 * Close a buffer whose frames went out, and take it from its handle, so another
 * flush or discard finds nothing. Other recoveries of the topic on the same
 * connection held the same frames, or older ones their own history covers, so
 * they are emptied: each frame goes out once.
 * @template {{ topic: string, buffer: ResumeBuffer }} T
 * @param {ResumeBufferIndex} index @param {{ entries: T[] }} handle @param {T} entry
 */
export function settleResumeBuffer(index, handle, entry) {
	closeResumeBuffer(index, entry);
	handle.entries.splice(handle.entries.indexOf(entry), 1);
	for (const other of byConnection.get(entry.buffer.ws)?.get(entry.topic) ?? []) {
		other.frames.length = 0;
		other.overflow = false;
	}
}
