import { assertStampableSeq, readCommitHook } from './epoch.js';
import { resolvePublishEpoch } from '../replay-generation.js';

/**
 * Capture each entry's options before serialization, policy callbacks or delivery
 * can change a later entry. Read inherited option getters exactly once.
 * @param {Array<{ options?: { seq?: any, epoch?: number | null, relay?: boolean, compress?: boolean, jitterMs?: number, onCommit?: Function } }>} messages
 */
export function snapshotBatchOptions(messages, method = 'batch') {
	const snapshots = new Array(messages.length);
	for (let i = 0; i < messages.length; i++) {
		const o = messages[i].options;
		const snap = o == null
			? o
			: { seq: o.seq, epoch: resolvePublishEpoch(o.epoch), relay: o.relay, compress: o.compress, jitterMs: o.jitterMs, onCommit: readCommitHook(o, method) };
		assertStampableSeq(/** @type {any} */ (snap != null ? snap.seq : undefined));
		snapshots[i] = snap;
	}
	return snapshots;
}
