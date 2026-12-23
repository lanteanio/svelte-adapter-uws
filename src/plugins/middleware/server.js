/**
 * Middleware plugin for svelte-adapter-uws.
 *
 * Composable message processing pipeline. Chain functions that run
 * on inbound WebSocket messages before your handler logic. Each
 * middleware receives a context and a `next` function - call `next()`
 * to pass control to the next middleware, or skip it to stop the chain.
 *
 * Zero impact on the adapter core - this is a standalone utility
 * you call from your `message` hook.
 *
 * @module svelte-adapter-uws/plugins/middleware
 */

/**
 * @typedef {Object} MiddlewareContext
 * @property {any} ws - The WebSocket connection.
 * @property {{ topic: string, event: string, data?: any }} message - The original parsed message.
 * @property {string} topic - Message topic (mutable).
 * @property {string} event - Message event (mutable).
 * @property {any} data - Message data (mutable).
 * @property {import('../../index.js').Platform} platform - Platform reference.
 * @property {Record<string, any>} locals - Scratch space for middleware to attach data.
 */

/**
 * @callback MiddlewareFn
 * @param {MiddlewareContext} ctx - Current context.
 * @param {() => Promise<void>} next - Call to pass control to the next middleware.
 * @returns {void | Promise<void>}
 */

/**
 * @typedef {Object} Middleware
 * @property {(ws: any, message: { topic: string, event: string, data?: any }, platform: import('../../index.js').Platform) => Promise<MiddlewareContext | null>} run -
 *   Execute the pipeline and wait for the whole chain. Returns the context if all
 *   middlewares called `next()`, or `null` if any middleware stopped the chain.
 * @property {(fn: MiddlewareFn) => void} use -
 *   Append a middleware function at runtime.
 */

const DONE = /* @__PURE__ */ Promise.resolve();

/**
 * What next() returns while later steps run: a promise that knows whether the
 * step used it. A step that did decides what a failure means. For one that did
 * not, run() waits and passes the failure on. A class of its own because
 * `await` takes a native promise without calling its then().
 */
class Rest {
	/** @param {Promise<{ error: unknown } | void>} steps - resolves also after a failure */
	constructor(steps) {
		this.steps = steps;
		this.used = false;
	}
	/** @param {any} [onDone] @param {any} [onError] */
	then(onDone, onError) {
		this.used = true;
		return this.steps.then((failure) => {
			if (failure === undefined) return typeof onDone === 'function' ? onDone() : undefined;
			if (typeof onError === 'function') return onError(failure.error);
			throw failure.error;
		});
	}
	/** @param {any} [onError] */
	catch(onError) { return this.then(undefined, onError); }
	/** @param {any} [onEnd] */
	finally(onEnd) { return Promise.resolve(this).finally(onEnd); }
	get [Symbol.toStringTag]() { return 'Promise'; }
}

/**
 * Wait for the later steps if the step left them alone. After a failure it can
 * still use the promise until all microtasks have run, as with a rejection that
 * Node reports as unhandled. Then the failure is its own.
 * @param {Rest} rest
 */
function stepsUnlessUsed(rest) {
	if (!rest.used) return rest.steps.then((failure) => failure === undefined ? undefined
		: new Promise((resolve) => process.nextTick(() => resolve(rest.used ? undefined : failure)))); // determinism-allow: orders microtasks, reads no clock
}

/**
 * Create a middleware pipeline.
 *
 * @param {...MiddlewareFn} fns - Middleware functions to run in order.
 * @returns {Middleware}
 *
 * @example
 * ```js
 * // src/lib/server/pipeline.js
 * import { createMiddleware } from 'svelte-adapter-uws/plugins/middleware';
 *
 * export const pipeline = createMiddleware(
 *   // logging
 *   async (ctx, next) => {
 *     console.log(`[${ctx.topic}] ${ctx.event}`);
 *     await next();
 *   },
 *   // auth check
 *   async (ctx, next) => {
 *     if (!ctx.ws.getUserData()?.userId) return; // stop chain
 *     ctx.locals.userId = ctx.ws.getUserData().userId;
 *     await next();
 *   }
 * );
 * ```
 *
 * @example
 * ```js
 * // src/hooks.ws.js
 * import { pipeline } from '#lib/server/pipeline.js';
 *
 * export async function message(ws, { data, platform }) {
 *   const msg = JSON.parse(Buffer.from(data).toString());
 *   const ctx = await pipeline.run(ws, msg, platform);
 *   if (!ctx) return; // chain was stopped
 *   // ... handle ctx.topic, ctx.event, ctx.data, ctx.locals
 * }
 * ```
 */
export function createMiddleware(...fns) {
	for (let i = 0; i < fns.length; i++) {
		if (typeof fns[i] !== 'function') {
			throw new Error('middleware: each argument must be a function');
		}
	}

	/** @type {MiddlewareFn[]} */
	const stack = [...fns];

	return {
		async run(ws, message, platform) {
			const ctx = {
				ws,
				message,
				topic: message.topic,
				event: message.event,
				data: message.data,
				platform,
				// Prototype-less so middleware that writes attacker-influenced
				// keys (e.g. `ctx.locals[msg.field] = value`) cannot shadow
				// Object.prototype keys via `__proto__` / `constructor` /
				// `prototype`. The keys still work as data; the prototype
				// chain just doesn't carry them.
				locals: Object.create(null)
			};

			let index = 0;
			let completed = false;

			/**
			 * Run the steps from the next one on. Not an async function: it runs
			 * per step and message, and a step without async work needs no wait.
			 * @returns {Promise<{ error: unknown } | void>}
			 */
			function dispatch() {
				const fn = stack[index++];
				let over = false;
				/** @type {Rest | undefined} */
				let rest;
				function next() {
					if (rest !== undefined) return rest;
					// Too late (the step ended without calling next() and stopped the
					// chain), or again behind the last step.
					if (over || completed) return DONE;
					if (index < stack.length) return rest = new Rest(dispatch());
					completed = true;
					return DONE;
				}
				let result;
				try {
					result = fn(ctx, next);
				} catch (error) {
					over = true;
					return Promise.resolve({ error });
				}
				if (result === undefined || result === rest || result === DONE) {
					over = true;
					if (rest === undefined) return DONE;
					if (result === rest) return rest.steps;
					// `await` and Promise.race() use a promise a microtask after they got it.
					return DONE.then(() => stepsUnlessUsed(rest));
				}
				return Promise.resolve(result).then(() => {
					over = true;
					if (rest !== undefined) return stepsUnlessUsed(rest);
				}, (error) => {
					over = true;
					return { error };
				});
			}

			if (stack.length === 0) return ctx;
			const failure = await dispatch();
			if (failure !== undefined) throw failure.error;
			return completed ? ctx : null;
		},

		use(fn) {
			if (typeof fn !== 'function') {
				throw new Error('middleware: use() argument must be a function');
			}
			stack.push(fn);
		}
	};
}
