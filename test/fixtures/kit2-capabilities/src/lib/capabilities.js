import { isMainThread, threadId } from 'node:worker_threads';
import { FIXTURE_MODULE_TOKEN } from '$env/static/private';
export function capabilities() {
	return { isMainThread, threadId, token: FIXTURE_MODULE_TOKEN, instrumentation: globalThis.__kit2Instrumentation, applicationStarts: globalThis.__kit2ApplicationStarts };
}
