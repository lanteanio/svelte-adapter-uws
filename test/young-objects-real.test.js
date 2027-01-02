// V8 reports each time it judges which objects to allocate in the old
// generation. A server under load has to do without that.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { variantOut } from './fixture/variants.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { freePort, hasUWS } from './helpers/real-runtime.js';

/** @type {import('node:child_process').ChildProcess | undefined} */
let child;
afterEach(() => { child?.kill('SIGKILL'); });

/** What V8 says about old objects while 32 visitors load 1,500 pages. @param {string[]} options @param {Record<string, string>} [settings] */
async function judgedUnderLoad(options, settings = {}) {
	expect(buildFixtureOnce()).toBe(true);
	const port = await freePort();
	const entry = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('default'), 'index.js');
	child = spawn(process.execPath, ['--trace-pretenuring-statistics', ...options, entry], {
		env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), ORIGIN: `http://127.0.0.1:${port}`, ...settings }, stdio: ['ignore', 'pipe', 'inherit']
	});
	let output = '';
	const stdout = /** @type {import('node:stream').Readable} */ (child.stdout);
	stdout.on('data', (chunk) => { output += chunk; });
	// A worker that gets its connections from the first thread, as on Windows, says that it is registered.
	while ((output.match(/Ready for traffic|Worker thread \d+ registered/g) ?? []).length < Number(settings.CLUSTER_WORKERS ?? 1)) await once(stdout, 'data');
	await new Promise((resolve) => setTimeout(resolve, 200));
	const before = output.length;
	const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
	let left = 1500;
	const load = async () => {
		while (left-- > 0) await new Promise((resolve, reject) => {
			http.get({ port, host: '127.0.0.1', path: '/?n=' + left, agent, headers: { cookie: 'a=' + left } }, (answer) => { answer.resume().on('end', resolve); }).on('error', reject);
		});
	};
	await Promise.all(Array.from({ length: 32 }, load));
	agent.destroy();
	return (output.slice(before).match(/pretenuring: threshold/g) ?? []).length;
}

it.runIf(hasUWS).each([
	['one process', {}],
	['two workers', { CLUSTER_WORKERS: '2' }]
])('the built server leaves the objects of a request in the young generation, %s', async (_name, settings) => {
	expect(await judgedUnderLoad([], settings)).toBe(0);
}, 400000);

it.runIf(hasUWS)('a server started with the option keeps what V8 does by itself', async () => {
	expect(await judgedUnderLoad(['--allocation-site-pretenuring'])).toBeGreaterThan(0);
}, 400000);
