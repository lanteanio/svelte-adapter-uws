import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;

it.skipIf(!hasUWS)('keeps one timer for all pending requests of 500 ms or more', async () => {
	const runtime = await startRealRuntime();
	onTestFinished(() => runtime.stop());
	const load = (file) => import(pathToFileURL(path.resolve('test/fixture', variantOut('default'), file)).href);
	const { platform } = await load('handler/platform.js');
	const { wsConnections } = await load('handler/state.js');
	const client = await connectRealClient(runtime.wsUrl);
	onTestFinished(() => client.close());
	const [socket] = wsConnections;
	const before = timers();
	const start = performance.now();
	const pending = Array.from({ length: 50 }, () => platform.request(socket, 'silent', null, { timeoutMs: 700 }));
	expect(timers() - before).toBeLessThanOrEqual(1);
	expect(new Set((await Promise.allSettled(pending)).map((result) => result.reason?.message.includes('request timed out')))).toEqual(new Set([true]));
	expect(performance.now() - start).toBeGreaterThanOrEqual(699);
}, 400000);
