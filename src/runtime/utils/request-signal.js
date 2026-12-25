/** The controller that the Request under construction made for itself. @type {AbortController | null} */
let made = null;

class OwnController extends AbortController {
	constructor() {
		super();
		made = this;
	}
}

/**
 * Ends the `request.signal` of one served request.
 *
 * `new Request(input, { signal })` follows a signal from outside, which takes a
 * WeakRef, a FinalizationRegistry entry and a listener per request and costs
 * more than the rest of the constructor. A Request makes an AbortController of
 * its own in any case, and `request.signal` is that controller's signal. The
 * runtime keeps this controller and aborts it: the app reads the same native
 * signal, and `fetch(request)`, `new Request(request)` and `AbortSignal.any()`
 * follow it.
 */
export class RequestAbort {
	aborted = false;
	/** @type {any} */
	reason = undefined;
	/** @type {AbortController | null} */
	controller = null;

	/** @param {any} [reason] The default is the AbortError of `AbortController.abort()`. */
	abort(reason) {
		if (this.aborted) return;
		this.aborted = true;
		this.reason = reason;
		this.controller?.abort(reason);
	}

	/** @param {AbortController} controller */
	adopt(controller) {
		this.controller = controller;
		if (this.aborted) controller.abort(this.reason);
	}
}

/**
 * `new Request()`, or `clone()` when a source is given, with the controller it
 * makes left in `made`. Nothing else runs while the stand-in is installed: the
 * class is read, and so loaded, before. A global that cannot be written, or
 * that is an accessor, is left alone.
 *
 * @param {Request | null} source
 * @param {string | URL} [input]
 * @param {RequestInit} [init]
 * @returns {Request}
 */
function build(source, input, init) {
	const RequestClass = globalThis.Request;
	const installed = Object.getOwnPropertyDescriptor(globalThis, 'AbortController');
	const replace = installed?.writable === true;
	made = null;
	if (replace) globalThis.AbortController = OwnController;
	try {
		return source === null ? new RequestClass(/** @type {string | URL} */ (input), init) : Object.getPrototypeOf(source).clone.call(source);
	} finally {
		if (replace) globalThis.AbortController = installed.value;
	}
}

/**
 * Whether the constructor takes its controller from this global. A Request of
 * another make and one from outside a `vm` context do not. The first served
 * request tells and not a trial, because an app or a monitoring tool that wraps
 * `Request` would see a request nobody made.
 */
let usable = true;
/** A Request class whose signal is not the one of the last controller it makes. @type {typeof Request | null} */
let refused = null;

/**
 * `request.clone()`. Node 22 and 24 link a clone only to a signal that was
 * passed to the constructor. A controller that belongs to a tool which wraps
 * the method is not the clone's and stays alone.
 * @this {Request}
 */
function clone() {
	const copy = build(this);
	const own = made;
	made = null;
	if (own !== null && own.signal === copy.signal) {
		if (this.signal.aborted) own.abort(this.signal.reason);
		else this.signal.addEventListener('abort', () => own.abort(this.signal.reason), { once: true });
	}
	return Object.defineProperty(copy, 'clone', ownClone);
}
const ownClone = { value: clone, writable: true, configurable: true };

/**
 * `new Request(input, init)` whose signal `abort` ends. Where the controller of
 * the constructor cannot be kept, the request follows a signal instead.
 *
 * @param {string | URL} input
 * @param {RequestInit} init
 * @param {RequestAbort | null} [abort]
 * @returns {Request}
 */
export function buildRequest(input, init, abort) {
	if (!abort) return new Request(input, init);
	if (usable && globalThis.Request !== refused) {
		const request = build(null, input, init);
		const own = made;
		made = null;
		if (own !== null && own.signal === request.signal) {
			abort.adopt(own);
			return Object.defineProperty(request, 'clone', ownClone);
		}
		if (own === null) usable = false;
		else refused = globalThis.Request;
	}
	const controller = new AbortController();
	abort.adopt(controller);
	return new Request(input, { ...init, signal: controller.signal });
}
