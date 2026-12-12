import { isProxy } from 'node:util/types';
import { assertStampableSeq, readCommitHook } from './epoch.js';
import { resolvePublishEpoch } from '../replay-generation.js';

/** Check unregistered receivers without running a send getter ahead of delivery. */
export function assertSendSocket(ws) {
	if (ws !== null && (typeof ws === 'object' || typeof ws === 'function')) {
		for (let source = ws; source !== null; source = Object.getPrototypeOf(source)) {
			// A proxy may synthesize send or be revoked after a close.
			if (isProxy(source)) return;
			const send = Object.getOwnPropertyDescriptor(source, 'send');
			if (!send) continue;
			// A getter can throw for a closed socket. Leave it to the guarded write.
			if (typeof send.value === 'function' || typeof send.get === 'function') return;
			break;
		}
	}
	throw new TypeError('platform.send requires ws to be a WebSocket with a send method. Pass the socket received by your open or message hook.');
}

export function assertSendFilter(filter) {
	if (typeof filter !== 'function') {
		throw new TypeError('platform.sendTo requires filter to be a synchronous function. Pass a function that returns true for each userData value that should receive the message.');
	}
}

function snapshotOptions(o, method, assertAuthority) {
	const snap = o == null
		? o
		: { seq: o.seq, epoch: resolvePublishEpoch(o.epoch), relay: o.relay, compress: o.compress, jitterMs: o.jitterMs, onCommit: readCommitHook(o, method) };
	assertAuthority?.(snap);
	assertStampableSeq(snap?.seq);
	return snap;
}

/**
 * Check every destination before publishing a prefix. Read the array and names
 * once, but leave data on the original entry for the delivery loop so an
 * invalid sequence still rejects the batch before reading any payload.
 * @param {any[]} messages
 * @param {any} options
 * @param {Function} [assertAuthority]
 */
export function snapshotBatchEntries(messages, options, assertAuthority) {
	if (!Array.isArray(messages)) {
		throw new TypeError('platform.batch requires messages to be an array. Wrap even one message in [{ topic, event, data }].');
	}
	const entries = new Array(messages.length);
	for (let i = 0; i < entries.length; i++) {
		const message = messages[i];
		const topic = message?.topic;
		const event = message?.event;
		if (typeof topic !== 'string' || typeof event !== 'string') {
			throw new TypeError('platform.batch requires messages[' + i + '] to have string topic and event fields. Pass an object such as { topic, event, data } at that index.');
		}
		entries[i] = { topic, event, message, options: undefined };
	}
	const onCommit = readCommitHook(options, 'batch');
	for (const entry of entries) entry.options = snapshotOptions(entry.message.options, 'batch', assertAuthority);
	return { entries, onCommit };
}

/**
 * Capture each entry's options before serialization, policy callbacks or delivery
 * can change a later entry. Read inherited option getters exactly once.
 * @param {Array<{ options?: { seq?: any, epoch?: number | null, relay?: boolean, compress?: boolean, jitterMs?: number, onCommit?: Function } }>} messages
 */
export function snapshotBatchOptions(messages, method = 'batch') {
	const snapshots = new Array(messages.length);
	for (let i = 0; i < messages.length; i++) {
		snapshots[i] = snapshotOptions(messages[i].options, method, undefined);
	}
	return snapshots;
}
