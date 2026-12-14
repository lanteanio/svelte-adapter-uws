/**
 * Monomorphic per-request / per-connection platform clone factory.
 *
 * `Object.create(basePlatform)` creates a distinct V8 prototype Map on every
 * call when used as a prototype for downstream context objects, driving
 * megamorphic IC misses across connections. Caching one constructor per
 * `basePlatform` keeps every clone on one shared V8 hidden class while
 * preserving `Object.getPrototypeOf(clone) === basePlatform` (so live getters
 * such as `connections` and `pressure` stay dynamic) and owning `requestId`.
 *
 * `connectionTraceContext` is anchored once as a non-enumerable `null` property
 * on extensible base platforms so untraced connections skip per-socket
 * `Object.defineProperty` while remaining immune to `Object.prototype`
 * pollution. Traced connections shadow it via a non-enumerable own property.
 *
 * @module svelte-adapter-uws/src/runtime/utils/platform-clone
 */

/** @type {WeakMap<object, new (requestId: string) => any>} */
const constructors = new WeakMap();

/**
 * @param {object} base
 * @returns {new (requestId: string) => any}
 */
function getCloneConstructor(base) {
	let Ctor = constructors.get(base);
	if (Ctor === undefined) {
		if (!Object.hasOwn(base, 'connectionTraceContext') && Object.isExtensible(base)) {
			Object.defineProperty(base, 'connectionTraceContext', {
				value: null,
				writable: false,
				enumerable: false,
				configurable: true
			});
		}
		/** @this {{ requestId: string }} @param {string} requestId */
		const PlatformClone = function PlatformClone(requestId) {
			this.requestId = requestId;
		};
		PlatformClone.prototype = base;
		Ctor = /** @type {any} */ (PlatformClone);
		constructors.set(base, Ctor);
	}
	return Ctor;
}

/**
 * Create a monomorphic child clone of `base` carrying own `requestId` and an
 * optional non-enumerable `connectionTraceContext` when traced.
 *
 * @template {object} T
 * @param {T} base
 * @param {string} requestId
 * @param {unknown} [connectionTraceContext]
 * @returns {T & { requestId: string }}
 */
export function clonePlatform(base, requestId, connectionTraceContext = null) {
	const Ctor = getCloneConstructor(base);
	const clone = new Ctor(requestId);
	if (connectionTraceContext !== null && connectionTraceContext !== undefined) {
		Object.defineProperty(clone, 'connectionTraceContext', {
			value: connectionTraceContext
		});
	} else if (!Object.hasOwn(base, 'connectionTraceContext')) {
		Object.defineProperty(clone, 'connectionTraceContext', {
			value: null
		});
	}
	return clone;
}
