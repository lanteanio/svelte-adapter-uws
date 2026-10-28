import { isMainThread } from 'node:worker_threads';
export function init() {
	if (isMainThread && process.env.CLUSTER_WORKERS) throw new Error('The coordinator must not initialize the application');
	globalThis.__kit3ApplicationStarts = (globalThis.__kit3ApplicationStarts ?? 0) + 1;
}
