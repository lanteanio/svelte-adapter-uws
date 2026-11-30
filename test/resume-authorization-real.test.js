// The standalone resume frame with an app `subscribe` hook in force serves only
// topics the connection holds, on all three surfaces. The cases live in
// helpers/resume-authz-suite.js; this file owns the `resumeauthz` build (one
// variant per file, see helpers/real-runtime.js).

import { startRealRuntime } from './helpers/real-runtime.js';
import { resumeAuthorizationSuites } from './helpers/resume-authz-suite.js';
import * as handler from './fixture/src/hooks.ws.resume-authz.js';

resumeAuthorizationSuites({
	posture: 'hook',
	handler,
	startBuilt: () => startRealRuntime({
		variant: 'resumeauthz',
		env: { ORIGIN: undefined, TRUSTED_PROXIES: undefined, CLUSTER_WORKERS: undefined }
	})
});
