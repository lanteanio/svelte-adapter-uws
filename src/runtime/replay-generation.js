/**
 * Per-frame replay generation helpers shared across the production handler,
 * the in-process test server, the Vite dev plugin, and the replay plugin.
 *
 * Numbered live frames carry their topic's uint32 generation, as `epoch` on
 * JSON data-events and as a varint on `0x04` binary frames.
 *
 * @module svelte-adapter-uws/src/runtime/replay-generation
 */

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
	if (platform != null) {
		const reader = platform.topicEpoch;
		if (reader === fallback) return fallback(topic);
		if (typeof reader === 'function') {
			try {
				const value = reader.call(platform, topic);
				if (isReplayGenerationEpoch(value)) return value;
			} catch { /* fall back to the surface's epoch authority */ }
		}
	}
	return fallback(topic);
}
