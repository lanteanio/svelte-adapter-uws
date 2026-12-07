/**
 * Per-frame replay generation helpers shared across the production handler,
 * the in-process test server, the Vite dev plugin, and the replay plugin.
 *
 * A connection that advertises `seq.epoch:1` in `hello.caps` receives the
 * topic's uint32 sequence-space generation on every numbered live frame
 * (`epoch` on JSON data-events, and the `0x04` binary topic frame when
 * `seq > 0`). Peers that did not advertise `seq.epoch:1` keep the legacy
 * envelope and `0x03` binary frame unchanged.
 *
 * @module svelte-adapter-uws/src/runtime/replay-generation
 */

/** Capability token opting a connection into generation-stamped live frames. */
export const REPLAY_GENERATION_CAP = 'seq.epoch:1';

/**
 * Whether `value` is an unsigned 32-bit integer generation token.
 * @param {unknown} value
 * @returns {value is number}
 */
export function isReplayGenerationEpoch(value) {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

/**
 * Validate an optional publish/deliverReceived `epoch` option. Absent or null
 * resolves to `null` (meaning: read the topic's current epoch when sequenced).
 * Any other value must be an unsigned 32-bit integer.
 *
 * @param {unknown} opt
 * @returns {number | null}
 */
export function resolvePublishEpoch(opt) {
	if (opt === undefined || opt === null) return null;
	if (isReplayGenerationEpoch(opt)) return opt;
	throw new TypeError(
		`publish epoch must be an unsigned 32-bit integer (0..4294967295), or null/absent; received ${typeof opt === 'string' ? JSON.stringify(opt) : String(opt)}`
	);
}

/**
 * Validate an optional `send` / `sendWire` `epoch` option. Absent or null
 * resolves to `null`. Any other value must be an unsigned 32-bit integer.
 *
 * @param {unknown} opt
 * @returns {number | null}
 */
export function resolveSendEpoch(opt) {
	if (opt === undefined || opt === null) return null;
	if (isReplayGenerationEpoch(opt)) return opt;
	throw new TypeError(
		`send epoch must be an unsigned 32-bit integer (0..4294967295), or null/absent; received ${typeof opt === 'string' ? JSON.stringify(opt) : String(opt)}`
	);
}

/**
 * Read the topic's current generation from `platform.topicEpoch(topic)` so
 * per-platform overrides (such as simulation nodes or external stores) remain
 * the single authority. Falls back to `fallback(topic)` if the delegate is
 * missing, throws, or returns a non-uint32 value.
 *
 * @param {any} platform
 * @param {string} topic
 * @param {(topic: string) => number} fallback
 * @returns {number}
 */
export function readPublishEpoch(platform, topic, fallback) {
	if (platform != null && typeof platform.topicEpoch === 'function') {
		try {
			const value = platform.topicEpoch(topic);
			if (isReplayGenerationEpoch(value)) return value;
		} catch { /* fall back to the surface's epoch authority */ }
	}
	return fallback(topic);
}

/**
 * Append `"epoch":<uint32>` to a complete JSON data-event envelope produced
 * without an epoch field. Uses a single slice and concat with zero JSON parse.
 *
 * @param {string} legacyEnvelope
 * @param {number} epoch
 * @returns {string}
 */
export function withEnvelopeEpoch(legacyEnvelope, epoch) {
	return legacyEnvelope.slice(0, -1) + ',"epoch":' + epoch + '}';
}
