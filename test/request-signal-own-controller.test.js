// `request.signal` of a served request, both ways it can be ended: through the
// controller that the Request constructor made, as in a server, and through a
// signal the request follows, where that controller cannot be reached.

import { describe, it, expect, beforeAll } from 'vitest';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { keepsController, names, runCases } from './helpers/request-signal-cases.mjs';

const file = fileURLToPath(new URL('./helpers/request-signal-cases.mjs', import.meta.url));
const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, args, { timeout: 30000 })).stdout);

describe.each([
	['a server', true, () => run('--expose-gc', file)],
	['a vm context', false, async () => ({ keeps: keepsController(), failures: await runCases() })]
])('the signal of a request served in %s', (_, keeps, collect) => {
	let result;
	beforeAll(async () => { result = await collect(); }, 40000);

	it(keeps ? 'ends through the controller of the Request' : 'follows a signal', () => {
		expect(result.keeps).toBe(keeps);
	});
	it.runIf(keeps)('still aborts when the app kept only the signal and the request is collected', () => {
		expect(result.outlives).toBe(true);
	});
	it.each(names)('%s', (name) => {
		expect(result.failures[name]).toBeNull();
	});
});

it('shows a Request class that was wrapped before the start the served requests only', async () => {
	const url = new URL('../src/runtime/utils/request-signal.js', import.meta.url).href;
	const result = await run('--input-type=module', '-e', `
		const urls = [];
		globalThis.Request = new Proxy(Request, {
			construct(target, args, newTarget) {
				urls.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			}
		});
		const { buildRequest, RequestAbort } = await import(${JSON.stringify(url)});
		const abort = new RequestAbort();
		const request = buildRequest('http://localhost/served', {}, abort);
		abort.abort();
		console.log(JSON.stringify({ urls, aborted: request.signal.aborted }));
	`);
	expect(result).toEqual({ urls: ['http://localhost/served'], aborted: true });
});
