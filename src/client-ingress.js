import { SOCKET_OPEN } from './client-connection.js';
import { WIRE_FLAG_NO_SEQ, WIRE_SCHEMA_VERSION_MASK, buildBinaryFrame } from './runtime/wire.js';
import { formatDiagnostic } from './client-diagnostic.js';

const UNBOUND = 0;
const AWAITING_BIND = 1;
const BOUND = 2;

/**
 * Allocate ids for binary ingress bindings and announce them after the server
 * confirms support. Bindings keep their ids across reconnects, and fall back
 * to their JSON sends until acknowledged on each socket.
 * @param {() => WebSocket | null} socket
 * @param {boolean} debug
 * @param {boolean} supported
 * @param {() => boolean} [noSeq] whether the server accepts frames that omit their zero seq
 * @param {() => void} [flushHeld] sends the unsubscribes the topic plane holds
 *   for coalescing, so an ingress frame never overtakes an earlier release
 */
function createIngressPlane(socket, debug, supported, noSeq = () => false, flushHeld = () => {}) {
	let ingressSupported = supported;
	let ingressNextId = 1;
	/** @type {Map<number, { kind: string, target: any, state: number, reusable: boolean }>} */
	const ingressBindings = new Map();
	// Volatile drop threshold for ingress sends: above it a frame is dropped
	// (recovered by the consumer's own reconciliation) rather than growing the
	// socket buffer unbounded, matching the JSON volatile path.
	const INGRESS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

	function sendIngressAnnounce(id, binding) {
		const ws = socket();
		if (ws?.readyState !== SOCKET_OPEN || (binding.reusable && binding.state !== UNBOUND)) return;
		const announce = JSON.stringify({ type: 'ingress-bind', id, kind: binding.kind, target: binding.target });
		if (binding.reusable) binding.state = AWAITING_BIND;
		try {
			flushHeld();
			ws.send(announce);
		} catch (error) {
			binding.state = UNBOUND;
			throw error;
		}
	}

	// Reset ingress negotiation for a fresh socket. Re-announcing happens once
	// the server's `ingress-ok` confirms support on the new connection.
	function resetIngress() {
		ingressSupported = false;
		for (const b of ingressBindings.values()) b.state = UNBOUND;
	}

	// Server confirmed it speaks ingress on this connection: announce every
	// binding now.
	function onIngressOk() {
		ingressSupported = true;
		for (const [id, b] of ingressBindings) sendIngressAnnounce(id, b);
	}

	/** @param {number} id @param {boolean} bound */
	function settleIngress(id, bound) {
		const b = ingressBindings.get(id);
		if (b && (!b.reusable || b.state === AWAITING_BIND)) b.state = bound ? BOUND : UNBOUND;
		if (bound && debug) console.log(formatDiagnostic({
			source: 'svelte-adapter-uws',
			component: 'client.ingress',
			event: 'client.ingress.bound',
			severity: 'debug',
			message: 'The server bound a binary ingress destination.',
			attributes: { id }
		}));
	}

	/**
	 * Bind an ingress destination for a consumer. Returns a handle whose
	 * `send(schemaVersion, payload, options)` emits a `0x03` frame when the
	 * binding is live (returns true; a volatile drop under backpressure also
	 * returns true unless `options.volatile === false`), or returns false when
	 * the binding is not live so the caller uses its JSON fallback. `live()`
	 * reports the current state; `dispose()` drops it.
	 * @param {string} kind
	 * @param {any} target
	 * @param {boolean} [reusable] allow serial destination replacement on this id
	 */
	function bindIngressDest(kind, target, reusable = false) {
		const id = ingressNextId++;
		const binding = { kind, target, state: UNBOUND, reusable };
		ingressBindings.set(id, binding);
		if (ingressSupported) sendIngressAnnounce(id, binding);
		return {
			live() {
				return binding.state === BOUND && socket()?.readyState === SOCKET_OPEN;
			},
			// Re-send the announce if this binding is not yet live. The first
			// announce (on `ingress-ok`) can lose a race against the server's
			// lazy load of the destination's ingress handler; a consumer that
			// reaches a point where the server is known-ready (the smooth channel
			// after a sync reply) calls this to converge the binding to binary.
			// A no-op once bound, or before the server confirmed ingress support.
			reannounce() {
				if (binding.state !== BOUND && ingressSupported) sendIngressAnnounce(id, binding);
			},
			/**
			 * @param {number} schemaVersion
			 * @param {Uint8Array} payload
			 * @param {{ volatile?: boolean }} [options]
			 */
			send(schemaVersion, payload, options) {
				const ws = socket();
				if (binding.state !== BOUND || ws?.readyState !== SOCKET_OPEN) return false;
				if (options?.volatile !== false && (ws.bufferedAmount ?? 0) > INGRESS_BACKPRESSURE_BYTES) return true;
				flushHeld();
				// Only the negotiated layout may set the eighth bit.
				const version = schemaVersion & WIRE_SCHEMA_VERSION_MASK;
				ws.send(buildBinaryFrame(noSeq() ? version | WIRE_FLAG_NO_SEQ : version, id, 0, payload));
				return true;
			},
			// The server acknowledges only the id. Wait for the earlier response
			// before replacing the target so it cannot acknowledge this one.
			/** @param {any} nextTarget */
			replace(nextTarget) {
				if (!reusable || binding.state === AWAITING_BIND || !ingressBindings.has(id)) return false;
				binding.target = nextTarget;
				binding.state = UNBOUND;
				if (ingressSupported) sendIngressAnnounce(id, binding);
				return true;
			},
			dispose() {
				ingressBindings.delete(id);
			}
		};
	}

	return {
		bind: bindIngressDest,
		reset: resetIngress,
		available: onIngressOk,
		settle: settleIngress
	};
}

/** @param {{ _ingress: (factory: typeof createIngressPlane) => ReturnType<typeof createIngressPlane> }} connection */
export function withIngress(connection) {
	return connection._ingress(createIngressPlane);
}
