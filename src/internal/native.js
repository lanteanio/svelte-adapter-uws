import { readAdapterPackageJson, uwsLoadErrorMessage } from '../uws-load-hint.js';
import { loadNative } from './native-require.js';

// Shared by adapt() and the generated server. A deployment may run on a
// different platform or Node ABI from the build machine.
let native;
try {
	native = loadNative();
} catch (cause) {
	throw new Error(uwsLoadErrorMessage(readAdapterPackageJson(), cause), { cause });
}

export default native;
