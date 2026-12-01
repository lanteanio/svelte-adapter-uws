// A truthy non-function `subscribe` export must count as authorization in force
// on the standalone resume lane on all three surfaces, never falling back to
// open access. The cases live in helpers/resume-authz-suite.js; this file owns
// the `resumebadsub` build (one variant per file, see helpers/real-runtime.js).

import { startRealRuntime } from './helpers/real-runtime.js';
import { resumeAuthorizationSuites } from './helpers/resume-authz-suite.js';
import * as handler from './fixture/src/hooks.ws.resume-bad-subscribe.js';

resumeAuthorizationSuites({
	posture: 'bad-subscribe',
	handler,
	startBuilt: () => startRealRuntime({
		variant: 'resumebadsub',
		env: { ORIGIN: undefined, TRUSTED_PROXIES: undefined, CLUSTER_WORKERS: undefined }
	})
});
