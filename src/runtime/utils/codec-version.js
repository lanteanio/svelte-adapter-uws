import { emitOperationalEvent } from '../diagnostic.js';
import { ADAPTER_ERROR_IDS } from '../error-registry.js';
import { WIRE_FLAG_NO_SEQ, WIRE_SCHEMA_VERSION_MASK } from '../wire.js';

let reported = false;

/**
 * The schema version byte of a frame. It carries seven bits of a codec's
 * version. The eighth tells the receiver that a zero sequence is left out, so
 * only the caller can set it, for a peer that reads such a frame. A codec
 * without a version uses zero. A version that does not fit is reported once
 * per thread.
 * @param {unknown} version
 * @param {boolean} [noSeq] the receiver accepts a frame without its zero sequence
 * @returns {number}
 */
export function versionByte(version, noSeq = false) {
	const carried = /** @type {any} */ (version) & WIRE_SCHEMA_VERSION_MASK;
	if (carried !== version && !reported && version !== undefined && version !== null) reportVersion(carried);
	return noSeq ? carried | WIRE_FLAG_NO_SEQ : carried;
}

/** @param {number} carried */
function reportVersion(carried) {
	reported = true;
	emitOperationalEvent({
		source: 'svelte-adapter-uws',
		component: 'runtime.wire',
		event: 'wire.schema-version.truncated',
		severity: 'warn',
		dataClass: 'operational',
		message: 'A wire codec has a schema version outside 0 to 127; its frames carry only the low seven bits.',
		attributes: { errorId: ADAPTER_ERROR_IDS.WIRE_SCHEMA_VERSION, carriedVersion: carried }
	});
}
