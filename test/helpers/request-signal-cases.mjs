// What a served request and everything an app builds from it owe to the abort of
// that request. The vitest pool runs in a `vm` context, where the Request
// constructor does not see a replaced AbortController, so there the request
// follows a signal. Run by plain node, as a server is, this file goes through
// the kept controller and prints one line of JSON: the failure of each case.

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { buildRequest, RequestAbort } from '../../src/runtime/utils/request-signal.js';

const NativeRequest = globalThis.Request;
const NativeController = globalThis.AbortController;
const define = (name, descriptor) => Object.defineProperty(globalThis, name, { configurable: true, ...descriptor });
const restore = () => {
	define('Request', { value: NativeRequest, writable: true });
	define('AbortController', { value: NativeController, writable: true });
};

/** @param {RequestInit} [init] @returns {[RequestAbort, Request]} */
const served = (init) => {
	const abort = new RequestAbort();
	return [abort, buildRequest('http://localhost/path?q=1', { method: 'GET', headers: { accept: 'text/html' }, ...init }, abort)];
};

/** @param {Request} request */
const derived = (request) => [
	request, request.clone(), request.clone().clone(), new Request(request), new Request(request.clone()), new Request(request).clone(),
	{ signal: AbortSignal.any([request.signal, new AbortController().signal]) }
].map(({ signal }) => signal);

/** @param {AbortSignal[]} signals @param {boolean} value */
const all = (signals, value) => assert.deepEqual(signals.map((signal) => signal.aborted), signals.map(() => value));

export const keepsController = () => served()[0].controller?.constructor !== NativeController;

const cases = {
	'is a native signal that everything built from the request follows'() {
		const [abort, request] = served();
		const other = served()[1];
		const signals = derived(request);
		let events = 0;
		request.signal.addEventListener('abort', () => events++);
		assert.ok(request.signal instanceof AbortSignal);
		all(signals, false);
		abort.abort();
		all(signals, true);
		for (const { reason } of signals) assert.equal(reason.name, 'AbortError');
		assert.throws(() => request.signal.throwIfAborted());
		abort.abort();
		assert.equal(events, 1);
		assert.equal(other.signal.aborted, false);
	},
	'carries the reason of the abort'() {
		const [abort, request] = served();
		const signals = derived(request);
		const reason = new DOMException('The server shut down', 'AbortError');
		abort.abort(reason);
		for (const signal of [...signals, request.clone().signal]) assert.equal(signal.reason, reason);
	},
	'is aborted from the start when the client left before the request was built'() {
		const abort = new RequestAbort();
		abort.abort();
		const signals = derived(buildRequest('http://localhost/', { headers: {} }, abort));
		all(signals, true);
		assert.equal(signals[0].reason.name, 'AbortError');
	},
	async 'ends a fetch of the request'() {
		const abort = new RequestAbort();
		const request = buildRequest('http://127.0.0.1:9/', { headers: {} }, abort);
		abort.abort();
		await assert.rejects(fetch(request), { name: 'AbortError' });
	},
	async 'leaves the request and its clone as they were'() {
		const [, request] = served({ method: 'POST', body: 'a=1' });
		const copy = request.clone();
		assert.ok(copy instanceof Request);
		assert.deepEqual(Object.keys(request), []);
		assert.deepEqual([await request.text(), await copy.text(), copy.method, copy.url], ['a=1', 'a=1', 'POST', request.url]);
		assert.throws(() => request.clone(), { name: 'TypeError' });
	},
	'puts AbortController back, also when the constructor refuses its input'() {
		served()[1].clone();
		assert.equal(globalThis.AbortController, NativeController);
		assert.throws(() => served({ method: 'CONNECT' }), /CONNECT/);
		assert.equal(globalThis.AbortController, NativeController);
	},
	'follows a Request class that makes a second controller'() {
		globalThis.Request = class extends NativeRequest {
			constructor(input, init) {
				super(input, init);
				this.extra = new AbortController();
			}
		};
		const [abort, request] = served();
		assert.ok(request instanceof globalThis.Request);
		abort.abort();
		assert.equal(request.signal.aborted, true);
		assert.equal(request.extra.signal.aborted, false);
	},
	'constructs a request once when an app wraps the class'() {
		const urls = [];
		globalThis.Request = new Proxy(NativeRequest, {
			construct(target, args, newTarget) {
				urls.push(args[0]);
				return Reflect.construct(target, args, newTarget);
			}
		});
		const [abort, request] = served();
		abort.abort();
		assert.deepEqual(urls, ['http://localhost/path?q=1']);
		assert.equal(request.signal.aborted, true);
	},
	'leaves the controller alone that a wrapped clone method makes'() {
		const native = NativeRequest.prototype.clone;
		let other;
		NativeRequest.prototype.clone = function () {
			const copy = native.call(this);
			other = new AbortController();
			return copy;
		};
		try {
			const [abort, request] = served();
			assert.ok(request.clone() instanceof NativeRequest);
			abort.abort();
			assert.equal(request.signal.aborted, true);
			assert.equal(other.signal.aborted, false);
		} finally {
			NativeRequest.prototype.clone = native;
		}
	},
	'clones an open request after the global Request was replaced'() {
		const [abort, request] = served();
		globalThis.Request = class { clone() { throw new Error('foreign'); } };
		const copy = request.clone();
		abort.abort();
		assert.equal(copy.signal.aborted, true);
	},
	// Last: the runtime does not try the controller again after this.
	'works on once the global AbortController cannot be replaced'() {
		const [early, before] = served();
		define('AbortController', { value: NativeController, writable: false });
		const [late, after] = served({ method: 'POST', body: new ReadableStream(), duplex: 'half' });
		const copy = after.clone();
		assert.ok(before.clone() instanceof NativeRequest);
		early.abort();
		late.abort();
		all([before.signal, after.signal, copy.signal], true);
	}
};

/** The failure of each case, null when it holds. @returns {Promise<Record<string, string | null>>} */
export async function runCases() {
	/** @type {Record<string, string | null>} */
	const failures = {};
	for (const [name, run] of Object.entries(cases)) {
		try {
			await run();
			failures[name] = null;
		} catch (error) {
			failures[name] = String(error?.stack ?? error);
		} finally {
			restore();
		}
	}
	return failures;
}
export const names = Object.keys(cases);

/** Whether a signal the app kept still aborts once its request is collected. Needs --expose-gc. */
async function outlivesRequest() {
	const [abort, signals] = (() => {
		const [end, request] = served();
		return [end, [request.signal, request.clone().signal, request.clone().clone().signal]];
	})();
	for (let i = 0; i < 5; i++) {
		globalThis.gc();
		await new Promise((resolve) => setImmediate(resolve));
	}
	abort.abort();
	return signals.every((signal) => signal.aborted);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	console.log(JSON.stringify({ keeps: keepsController(), outlives: await outlivesRequest(), failures: await runCases() }));
}
