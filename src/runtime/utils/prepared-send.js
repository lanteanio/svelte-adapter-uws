import { readPublishEpoch, resolveSendEpoch } from '../replay-generation.js';
import { resolveSendSeq, topicEpochValue } from './epoch.js';
import { validateSchemaVersion } from '../wire.js';

/**
 * Build `platform.prepareSend` from the surface's own `send` and `sendWire`,
 * so a prepared send differs from them in one thing: what its recipients have
 * in common is made for the first of them and kept in `shared`, their last
 * argument.
 *
 * @param {() => { platform: any, send: Function, sendWire: Function }} surface
 */
export function createPrepareSend(surface) {
	return function prepareSend(topic, event, data, wire, options) {
		if (wire != null) validateSchemaVersion(wire.schemaVersion);
		const { platform, send, sendWire } = surface();
		const seq = resolveSendSeq(options?.seq);
		const epoch = resolveSendEpoch(options?.epoch);
		const fixed = {
			seq: seq === null ? false : seq,
			epoch: seq === null ? null : epoch ?? readPublishEpoch(platform, topic, topicEpochValue),
			compress: options?.compress
		};
		/** @type {SharedSend} */
		const shared = { text: null, cache: null, encoded: false, payload: null, frames: null };
		return wire != null
			? (ws) => sendWire.call(platform, ws, topic, event, data, wire, fixed, shared)
			: (ws) => send.call(platform, ws, topic, event, data, fixed, shared);
	};
}

/**
 * `payload` and `frames` (by topic id, negated for the short layout) are those
 * of a codec without per-connection state.
 * @typedef {{ text: string | null, cache: object | null, encoded: boolean, payload: Uint8Array | null | undefined, frames: Map<number, Uint8Array> | null }} SharedSend
 */

/** @param {SharedSend | undefined} shared @param {string} text @param {object | null | undefined} cache - the parse cache of the delivery policy */
export function keepText(shared, text, cache) {
	if (shared) {
		shared.text = text;
		shared.cache = cache ?? null;
	}
	return text;
}

/** @param {SharedSend} shared @param {any} wire @param {string} event @param {unknown} data */
export function sharedPayload(shared, wire, event, data) {
	if (!shared.encoded) {
		const payload = wire.encode(event, data);
		// A copy, as a codec may fill the same buffer again for its next message.
		shared.payload = payload instanceof Uint8Array ? new Uint8Array(payload) : payload;
		shared.encoded = true;
	}
	return shared.payload;
}
