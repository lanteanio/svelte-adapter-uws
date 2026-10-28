import { isMainThread } from 'node:worker_threads';
import { KIT3_MODULE_TOKEN } from '$app/env/private';
import { state } from './shared.js';

if (isMainThread && process.env.CLUSTER_WORKERS) throw new Error('The coordinator must not load application entries');
if (globalThis.__kit3ApplicationStarts !== 1) throw new Error('Extra entries need completed application initialization');
if (KIT3_MODULE_TOKEN !== 'fixture-secret') throw new Error('Extra entries need initialized environment');
state.entries.push('start');
await new Promise((resolve, reject) => {
	const deadline = setTimeout(() => reject(new Error('Static sibling did not release the entry')), 5000);
	state.releaseEntry = () => { clearTimeout(deadline); resolve(); };
});
state.entries.push('ready');
