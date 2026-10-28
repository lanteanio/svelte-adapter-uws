import { isMainThread, threadId } from 'node:worker_threads';
import { state } from './shared.js';

export function capabilities() {
	return { isMainThread, threadId, entries: state.entries, instrumentation: globalThis.__kit3Instrumentation, applicationStarts: globalThis.__kit3ApplicationStarts };
}
