import type * as native from 'uWebSockets.js';

/** Native runtime used by generated servers after package-local integrity checks. */
declare const verifiedNative: typeof native;
export default verifiedNative;
