import { lt } from 'semver';
import { probeNativeVersion } from '../../src/internal/native-require.js';

// Consult the actual addon only in tests that run the native server.
/** @param {string} version */
export function nativeBefore(version) {
	return lt(probeNativeVersion(), version);
}

export function http10Status() {
	return nativeBefore('20.70.0') ? 505 : 400;
}
