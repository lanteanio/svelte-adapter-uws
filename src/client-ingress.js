import { SOCKET_OPEN } from './client-connection.js';
import { buildBinaryFrame } from './runtime/wire.js';
import { formatDiagnostic } from './client-diagnostic.js';

/**
 * Allocate ids for binary ingress bindings and announce them after the server
 * confirms support. Bindings keep their ids across reconnects, and fall back
 * to their JSON sends until acknowledged on each socket.
 * @param {() => WebSocket | null} socket
 * @param {boolean} debug
 * @param {boolean} supported
 */
function createIngressPlane(socket, debug, supported) {
	let ingressSupported = supported;
	let ingressNextId = 1;
	/** @type {Map<number, { kind: string, target: any, bound: boolean, seq: number }>} */
	const ingressBindings = new Map();
	// Volatile drop threshold for ingress sends: above it a frame is dropped
	// (recovered by the consumer's own reconciliation) rather than growing the
	// socket buffer unbounded, matching the JSON volatile path.
	const INGRESS_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

	function sendIngressAnnounce(id, binding) {
		const ws = socket();
		if (ws?.readyState !== SOCKET_OPEN) return;
		ws.send(JSON.stringify({ type: 'ingress-bind', id, kind: binding.kind, target: binding.target }));
	}

	// Reset ingress negotiation for a fresh socket. Re-announcing happens once
	// the server's `ingress-ok` confirms support on the new connection.
	function resetIngress() {
		ingressSupported = false;
		for (const b of ingressBindings.values()) { b.bound = false; b.seq = 0; }
	}

	// Server confirmed it speaks ingress on this connection: announce every
	// binding now.
	function onIngressOk() {
		ingressSupported = true;
		for (const [id, b] of ingressBindings) sendIngressAnnounce(id, b);
	}

	// Server acked one binding: the consumer may now send 0x03 frames on it.
	/** @param {number} id */
	function onIngressBound(id) {
		const b = ingressBindings.get(id);
		if (b) b.bound = true;
		if (debug) console.log(formatDiagnostic({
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
	 * `send(schemaVersion, payload)` emits a `0x03` frame when the binding is
	 * live (returns true; a volatile drop under backpressure also returns true),
	 * or returns false when the binding is not live so the caller uses its JSON
	 * fallback. `live()` reports the current state; `dispose()` drops it.
	 * @param {string} kind
	 * @param {any} target
	 */
	function bindIngressDest(kind, target) {
		const id = ingressNextId++;
		/** @type {{ kind: string, target: any, bound: boolean, seq: number }} */
		const binding = { kind, target, bound: false, seq: 0 };
		ingressBindings.set(id, binding);
		if (ingressSupported) sendIngressAnnounce(id, binding);
		return {
			live() {
				return binding.bound && socket()?.readyState === SOCKET_OPEN;
			},
			// Re-send the announce if this binding is not yet live. The first
			// announce (on `ingress-ok`) can lose a race against the server's
			// lazy load of the destination's ingress handler; a consumer that
			// reaches a point where the server is known-ready (the smooth channel
			// after a sync reply) calls this to converge the binding to binary.
			// A no-op once bound, or before the server confirmed ingress support.
			reannounce() {
				if (!binding.bound && ingressSupported) sendIngressAnnounce(id, binding);
			},
			/** @param {number} schemaVersion @param {Uint8Array} payload */
			send(schemaVersion, payload) {
				const ws = socket();
				if (!binding.bound || ws?.readyState !== SOCKET_OPEN) return false;
				if ((ws.bufferedAmount ?? 0) > INGRESS_BACKPRESSURE_BYTES) return true;
				binding.seq++;
				ws.send(buildBinaryFrame(schemaVersion, id, binding.seq, payload));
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
		bound: onIngressBound,
		/** @param {number} id */
		refused(id) {
			const binding = ingressBindings.get(id);
			if (binding) binding.bound = false;
		}
	};
}

/** @param {{ _ingress: (factory: typeof createIngressPlane) => ReturnType<typeof createIngressPlane> }} connection */
export function withIngress(connection) {
	return connection._ingress(createIngressPlane);
}
