/**
 * Server-side binary ingress: the client->server counterpart of the `0x03`
 * topic frame. A client that advertised `wire.ingress:1` announces one or more
 * `id -> destination` bindings via `{type:'ingress-bind'}` control frames; each
 * later `0x03` frame it sends carries only that numeric id (plus a schema
 * version and seq) and a codec payload, which this module decodes and routes to
 * the destination's handler. It removes the per-frame `JSON.parse` a JSON
 * volatile-RPC envelope costs on a hot input path (the smooth 60Hz command
 * flush is the first consumer).
 *
 * The transport is generic: a consumer registers an ingress handler for a
 * `kind` (a decode + route pair), and a binding names that kind plus an opaque
 * `target` the handler interprets. For the smooth command channel the kind is
 * `smooth.command:1`, the target is `{ path, room }` (the volatile-RPC path and
 * its room args), decode turns the bytes back into the `Array<{id,cmd}>` batch,
 * and route replays it through the same volatile-RPC executor the JSON path
 * uses - so the decoded batch reaches `authority.enqueue(key, batch)`
 * identically, guards, unpack, ownership and cross-node relay included.
 *
 * The kind registry is a process-global keyed via `Symbol.for` on `globalThis`,
 * NOT a plain module-level Map: a consumer registers from the dynamically
 * imported `plugins/smooth` server module while the `0x03` demux reads from the
 * bundled runtime handler, and a bundler (vite SSR) can hand those two a
 * duplicate module instance. A plain module Map would then split registration
 * from lookup and the binding would never resolve; the global keeps one
 * registry regardless of how the graph was bundled.
 *
 * @module svelte-adapter-uws/src/runtime/handler/ingress
 */

import { CONTROL_FRAME_LIMIT, parseBinaryFrame } from '../wire.js';
import { MAX_INGRESS_BINDINGS_PER_CONNECTION, MAX_INGRESS_TARGET_BYTES } from '../utils/caps.js';
import { WS_INGRESS_BINDINGS, WS_PLATFORM, defineSlot } from '../utils/ws-symbols.js';

/** The `0x03` ingress control token a client advertises in `hello.caps`. */
export const WIRE_INGRESS_CAP = 'wire.ingress:1';

// Kinds whose registered route never reads the binding `target` - `game:1`
// derives its destination from the connection's publish grant instead (see
// ./game-ingress.js routeGameFrame), so a retained target would be pure
// attacker-controlled garbage pinned in the binding map for the connection's
// lifetime. Their target is dropped at bind time, never stored.
const TARGETLESS_INGRESS_KINDS = new Set(['game:1']);

// Process-global kind registry. See the module doc for why this is not a plain
// module-level Map.
const REGISTRY_KEY = Symbol.for('svelte-adapter-uws.ingress-registry');
/** @returns {Map<string, { decode: Function, route: Function, bind?: Function, state?: { onAttach?: (ws: any) => any } }>} */
function registry() {
	let m = /** @type {any} */ (globalThis)[REGISTRY_KEY];
	if (m === undefined) {
		m = new Map();
		// Published without a [[Set]]: an accessor on this key would swallow the
		// write, and each module copy would then build its own registry - the
		// split this global key exists to prevent.
		defineSlot(globalThis, REGISTRY_KEY, m);
	}
	return m;
}

/**
 * Register the server-side handler for an ingress `kind`. Idempotent; the last
 * registration for a kind wins (an HMR re-init simply replaces it). A consumer
 * (e.g. the smooth command channel) calls this once at setup.
 *
 * @param {string} kind - the binding kind (e.g. `'smooth.command:1'`)
 * @param {{
 *   decode: (payload: Uint8Array, schemaVersion: number, seq: number, state: any) => any,
 *   route: (ws: any, target: any, value: any, platform: any, seq: number, sendControl: (ws: any, payload: string) => unknown) => unknown | Promise<unknown>,
 *   bind?: (ws: any, target: any, platform: any) => boolean,
 *   state?: { onAttach?: (ws: any) => any }
 * }} handler
 *   `decode` turns a frame payload into the routed value (return null/undefined
 *   to drop the frame); `route` delivers it; the optional `state` factory makes
 *   one per-binding decoder state (stateless codecs omit it). A route that
 *   answers the client with a control frame of its own (a denial) sends it
 *   through `sendControl`, the calling surface's budgeted control sender,
 *   never through `ws.send` - a denial is an answer the client bought with a
 *   few bytes, and the control-egress budget limits such answers.
 */
export function registerIngress(kind, handler) {
	if (typeof kind === 'string' && handler && typeof handler.decode === 'function' && typeof handler.route === 'function') {
		registry().set(kind, handler);
	}
}

// A replacement registration owns its own error policy. Only the exact
// adapter game route delegates failures to the admitted-work boundary.
const coreGameRoute = Symbol.for('svelte-adapter-uws.ingress-core-game-route');

export function registerCoreGameIngress(handler) {
	/** @type {any} */ (registry())[coreGameRoute] = handler.route;
	return registerIngress('game:1', handler);
}

/**
 * Look up the handler for an ingress kind, or null.
 * @param {string} kind
 * @returns {{ decode: Function, route: Function, bind?: Function, state?: { onAttach?: (ws: any) => any } } | null}
 */
export function getIngress(kind) {
	return (typeof kind === 'string' && registry().get(kind)) || null;
}

/** Test seam: clear the global ingress registry. @internal */
export function _resetIngressRegistry() {
	registry().clear();
}

const NATIVE_FUNCTION_BIND = (() => {}).bind;

/**
 * Resolve an ingress handler's optional `bind` policy without mistaking the
 * native bind method on callable handlers for a user policy, while preserving
 * own methods, prototype/class methods, and inherited static `bind()` methods.
 *
 * @param {any} handler
 * @returns {any}
 */
function ingressBindPolicy(handler) {
	const decide = handler.bind;
	return decide === NATIVE_FUNCTION_BIND ? undefined : decide;
}

/**
 * Bind a client-allocated ingress id to a destination for one connection, in
 * response to an `{type:'ingress-bind'}` control frame. Resolves the kind to a
 * registered handler and stores `id -> binding` in the connection's
 * `WS_INGRESS_BINDINGS` slot (created lazily). Returns true when the binding
 * was stored - the caller then acks with `ingress-bound` so the client
 * promotes the binding to binary. Returns false - no binding, no ack, and the
 * client keeps that destination on its JSON fallback, never a silent drop -
 * when the kind is unregistered (an old/mismatched consumer), when the
 * connection already holds MAX_INGRESS_BINDINGS_PER_CONNECTION bindings
 * (rebinding an existing id still works), or when the retained target would
 * exceed MAX_INGRESS_TARGET_BYTES serialized.
 *
 * Retention is bounded because the map lives as long as the connection: the
 * entry count is capped, kinds whose route never reads `target`
 * (TARGETLESS_INGRESS_KINDS) store none at all, and every other kind's target
 * is size-bounded - an `ingress-bind` frame can never pin attacker bytes ~1:1
 * for the connection's lifetime.
 *
 * @param {any} ud - ws.getUserData()
 * @param {any} ws
 * @param {number} id - the client-allocated ingress id
 * @param {string} kind
 * @param {any} target - opaque destination the handler interprets
 * @returns {boolean | null} null when the registered owner refuses the binding
 */
export function bindIngress(ud, ws, id, kind, target) {
	if (!Number.isSafeInteger(id) || id < 1) return false;
	const handler = getIngress(kind);
	if (!handler) return false;
	let map = ud[WS_INGRESS_BINDINGS];
	if (map && !map.has(id) && map.size >= MAX_INGRESS_BINDINGS_PER_CONNECTION) return false;
	let serialized;
	if (!TARGETLESS_INGRESS_KINDS.has(kind) && target !== undefined) {
		// `target` arrives JSON-parsed, so re-serializing measures exactly what
		// the binding would retain. Measured in BYTES (not String.length,
		// which counts UTF-16 code units and would let a multi-byte target
		// retain ~3x the cap). An unserializable target (never produced by the
		// JSON demux; possible from a direct caller) is refused outright.
		let size = 0;
		try {
			serialized = JSON.stringify(target);
			size = serialized === undefined ? 0 : Buffer.byteLength(serialized);
		} catch { return false; }
		if (size > MAX_INGRESS_TARGET_BYTES) return false;
	}
	let allowed = false;
	try {
		const decide = ingressBindPolicy(handler);
		if (decide === undefined) allowed = true;
		else {
			// Give the policy its own reparsed copy so mutations inside the
			// callback cannot alter the stored target and both bind() and
			// route() observe identical JSON-normalized values.
			const view = serialized === undefined ? undefined : JSON.parse(serialized);
			const verdict = decide.call(handler, ws, view, ud[WS_PLATFORM]);
			allowed = verdict === true;
			if (verdict && typeof verdict.then === 'function') Promise.resolve(verdict).catch(() => {});
		}
	} catch { /* a failed owner decision refuses this binding */ }
	if (!allowed) {
		map?.delete(id);
		return null;
	}
	if (!map) {
		map = new Map();
		ud[WS_INGRESS_BINDINGS] = map;
	}
	let state = null;
	if (handler.state && typeof handler.state.onAttach === 'function') {
		try { state = handler.state.onAttach(ws); } catch { state = null; }
	}
	const retained = serialized === undefined ? undefined : JSON.parse(serialized);
	const route = handler.route;
	const admittedRoute = route === /** @type {any} */ (registry())[coreGameRoute];
	map.set(id, { kind, target: retained, decode: handler.decode, route, state, admittedRoute });
	return true;
}

/**
 * Decode and route one inbound `0x03` ingress frame. Called from the message
 * demux only for a connection that advertised `wire.ingress:1` and a frame
 * whose leading byte is `0x03`. Always consumes the frame (returns nothing);
 * a malformed frame, an unbound id, or a declined/throwing decode drops it
 * silently rather than falling through to the app message hook.
 *
 * @param {any} ws
 * @param {any} ud - ws.getUserData()
 * @param {ArrayBuffer | Uint8Array} message
 * @param {any} platform
 * @param {(ws: any, payload: string) => unknown} sendControl - the calling
 *   surface's budgeted control sender, handed to the route for its denials
 */
export function dispatchIngressFrame(ws, ud, message, platform, sendControl) {
	const map = ud[WS_INGRESS_BINDINGS];
	if (!map) return;
	const bytes = message instanceof Uint8Array ? message : new Uint8Array(message);
	const parsed = parseBinaryFrame(bytes);
	if (!parsed || parsed.epoch !== undefined) return;
	const binding = map.get(parsed.topicId);
	if (binding === undefined) return;
	let value;
	try {
		// A decode/route that throws drops just this one frame; the consumer owns
		// any logging inside its own decode/route (this module stays free of the
		// env/config chain so it is importable + unit-testable in isolation).
		// A game frame may be as large as its JSON form and no larger. The route
		// answers the empty value like any frame without a valid event name.
		value = binding.admittedRoute && bytes.byteLength >= CONTROL_FRAME_LIMIT
			? {}
			: binding.decode(parsed.payload, parsed.schemaVersion, parsed.seq, binding.state);
	} catch {
		return;
	}
	if (value === null || value === undefined) return;
	// The core game route reports internal delivery failures through the
	// socket's admitted-work boundary. Third-party ingress kinds retain
	// their per-frame error containment.
	if (binding.admittedRoute) return binding.route(ws, binding.target, value, platform, parsed.seq, sendControl);
	try {
		const routed = binding.route(ws, binding.target, value, platform, parsed.seq, sendControl);
		if (routed && typeof routed.then === 'function') {
			return Promise.resolve(routed).catch(() => undefined);
		}
		return routed;
	} catch {
		/* one bad frame never crashes the demux */
	}
}

/**
 * The `{type:'ingress-ok'}` s->c frame: "this server understands binary
 * ingress; you may announce bindings". Emitted from the hello block when the
 * client advertised `wire.ingress:1`. Mirror of `lease-ok`.
 * @returns {string}
 */
export function ingressOkFrame() {
	return '{"type":"ingress-ok"}';
}

/**
 * The `{type:'ingress-bound','id':<id>}` s->c per-binding ack: the server
 * registered the binding, so the client may send `0x03` frames for this id.
 * @param {number} id
 * @returns {string}
 */
export function ingressBoundFrame(id) {
	return '{"type":"ingress-bound","id":' + id + '}';
}

/** An owner declined a binding. The destination remains on the client's JSON transport. */
export function ingressRefusedFrame(id) {
	return JSON.stringify({ type: 'ingress-refused', id });
}
