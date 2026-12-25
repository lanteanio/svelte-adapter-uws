import { isMainThread } from 'node:worker_threads';
import { readAdapterPackageJson, uwsLoadErrorMessage } from '../uws-load-hint.js';
import { loadNative, oldNativeNotice, probeNativeVersion } from './native-require.js';

// The library reads this limit once, when it is loaded, and takes 4,096 bytes
// without it. A session split over several cookies does not fit into that, so
// the default is the one of Node. Workers get the value of the primary.
const HEAD_LIMIT = 'UWS_HTTP_MAX_HEADERS_SIZE';
const limit = process.env[HEAD_LIMIT] ||= '16384';
// It reads leading digits only: with 16k it would refuse every request.
if (!/^[0-9]+$/.test(limit) || Number(limit) < 1 || Number(limit) > 0x7fffffff) {
	throw new Error(`${HEAD_LIMIT} must be a positive whole number of bytes, for example 16384. It limits the request line and headers of a request.`);
}

// Shared by adapt() and the generated server. A deployment may run on a
// different platform or Node ABI from the build machine.
let native;
try {
	native = loadNative();
} catch (cause) {
	throw new Error(uwsLoadErrorMessage(readAdapterPackageJson(), cause), { cause });
}

if (isMainThread) {
	try {
		const notice = oldNativeNotice(probeNativeVersion());
		if (notice) console.warn('[svelte-adapter-uws] uWebSockets.js ' + notice);
	} catch { /* A self-built copy without a readable version runs all the same. */ }
}

export default native;
