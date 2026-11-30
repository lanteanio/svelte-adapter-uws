// The standalone resume frame under open access (no subscribe hook, gate off)
// serves any valid topic, except a plugin channel the connection is not in, on
// all three surfaces. The cases live in helpers/resume-authz-suite.js; this file
// owns the `resumeopen` build (one variant per file, see helpers/real-runtime.js).

import { startRealRuntime } from './helpers/real-runtime.js';
import { resumeAuthorizationSuites } from './helpers/resume-authz-suite.js';
import * as handler from './fixture/src/hooks.ws.resume-open.js';

resumeAuthorizationSuites({
	posture: 'open',
	handler,
	startBuilt: () => startRealRuntime({
		variant: 'resumeopen',
		env: { ORIGIN: undefined, TRUSTED_PROXIES: undefined, CLUSTER_WORKERS: undefined }
	})
});
