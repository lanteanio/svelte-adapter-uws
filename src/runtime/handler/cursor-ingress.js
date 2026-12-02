/**
 * Compact binary cursor-move uplink (`cursor.move:1`) on the shared `0x03`
 * binary ingress transport (./ingress.js).
 *
 * A client that negotiated `wire.ingress:1` binds a per-connection numeric
 * ingress id to kind `cursor.move:1` with target `{ topic }`, then transmits
 * plain finite `{ x, y }` moves as 16-byte big-endian IEEE 754 float64
 * payloads (`[0x03][schema=1][id:varint][seq:varint][x:f64][y:f64]`).
 *
 * Every decoded move is re-entered into the calling server surface's
 * application `message` hook with the exact logical envelope
 * `{ type: 'cursor', topic, data: { x, y } }`, preserving application
 * authorization, rate limiting, confirmed tap membership, multiple cursor
 * trackers, and exception containment identically to the JSON `cursor` frame.
 *
 * @module svelte-adapter-uws/src/runtime/handler/cursor-ingress
 */

import { registerIngress } from './ingress.js';
import { isValidWireTopic } from '../utils/topic.js';
import { runMessageHook } from '../utils/hook-boundary.js';

/** Ingress kind for compact binary client->server cursor moves (`0x03`). */
export const CURSOR_MOVE_INGRESS_KIND = 'cursor.move:1';

/** 1-byte in-frame schema version for the `cursor.move:1` payload layout. */
export const CURSOR_MOVE_SCHEMA_VERSION = 1;

const CURSOR_MOVE_PAYLOAD_BYTES = 16;

/**
 * Decode a `cursor.move:1` 16-byte big-endian IEEE 754 float64 payload back
 * into `{ x, y }`. Kept local to `src/runtime/` because the adapter copies
 * `src/runtime/` into the production build output verbatim.
 *
 * @param {Uint8Array} payload
 * @param {number} [schemaVersion]
 * @returns {{ x: number, y: number } | null}
 */
export function decodeCursorMovePayload(payload, schemaVersion = CURSOR_MOVE_SCHEMA_VERSION) {
	if (schemaVersion !== CURSOR_MOVE_SCHEMA_VERSION) return null;
	if (!(payload instanceof Uint8Array) || payload.byteLength !== CURSOR_MOVE_PAYLOAD_BYTES) return null;
	const view = new DataView(payload.buffer, payload.byteOffset, CURSOR_MOVE_PAYLOAD_BYTES);
	const x = view.getFloat64(0, false);
	const y = view.getFloat64(8, false);
	if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
	return { x, y };
}

/**
 * Per-platform dispatch hook for decoded `cursor.move:1` frames. Installed on
 * each server surface's platform (production handler, test server, Vite dev)
 * so concurrent servers and dev reloads in one process stay strictly isolated
 * while sharing one stateless process-global ingress registration.
 */
export const WS_CURSOR_MOVE_DISPATCH = Symbol.for('svelte-adapter-uws.platform.cursor-move-dispatch');

const TEXT_ENCODER = new TextEncoder();

/**
 * Validate a `cursor.move:1` binding target. Must be a plain `{ topic }`
 * object carrying a single non-empty, safe, non-system topic string of at most
 * 256 UTF-16 code units.
 *
 * @param {unknown} target
 * @returns {target is { topic: string }}
 */
export function isValidCursorMoveTarget(target) {
	if (target === null || typeof target !== 'object' || Array.isArray(target)) return false;
	const proto = Object.getPrototypeOf(target);
	if (proto !== Object.prototype && proto !== null) return false;
	const keys = Object.keys(target);
	if (keys.length !== 1 || keys[0] !== 'topic') return false;
	const topic = /** @type {{ topic: unknown }} */ (target).topic;
	if (typeof topic !== 'string' || topic.startsWith('__')) return false;
	return isValidWireTopic(topic, true);
}

/**
 * Build the logical `message` hook context for a decoded `cursor.move:1` frame.
 *
 * `msg` carries the exact `{ type: 'cursor', topic, data: { x, y } }` object so
 * `cursors.hooks.message` (and any hook reading `ctx.msg`) runs with zero JSON
 * serialization or parsing. `data` is a lazy getter that materializes the UTF-8
 * JSON `ArrayBuffer` only if a custom `message` hook reads `ctx.data`.
 *
 * @param {{ type: 'cursor', topic: string, data: { x: number, y: number } }} msg
 * @param {any} platform
 */
export function createCursorMoveMessageContext(msg, platform) {
	/** @type {any} */
	let cachedData = null;
	let hasData = false;
	const context = {
		isBinary: false,
		msg,
		platform
	};
	Object.defineProperty(context, 'data', {
		enumerable: true,
		configurable: true,
		get() {
			if (!hasData) {
				const encoded = TEXT_ENCODER.encode(JSON.stringify(msg));
				cachedData = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
				hasData = true;
			}
			return cachedData;
		},
		set(value) {
			cachedData = value;
			hasData = true;
		}
	});
	return context;
}

/**
 * Invoke a surface's application `message` hook for a decoded binary cursor
 * move inside the runtime's standard message-hook exception and trace boundary.
 *
 * @param {unknown} hook
 * @param {any} ws
 * @param {{ type: 'cursor', topic: string, data: { x: number, y: number } }} msg
 * @param {any} platform
 */
export function dispatchCursorMoveToMessageHook(hook, ws, msg, platform) {
	return runMessageHook(hook, ws, createCursorMoveMessageContext(msg, platform));
}

/**
 * Route a decoded `cursor.move:1` frame into the calling surface's application
 * `message` hook via the per-platform dispatch slot.
 *
 * @param {any} ws
 * @param {unknown} target
 * @param {{ x: number, y: number }} coords
 * @param {any} platform
 */
export function routeCursorMoveFrame(ws, target, coords, platform) {
	if (!isValidCursorMoveTarget(target)) return;
	const dispatch = platform?.[WS_CURSOR_MOVE_DISPATCH];
	if (typeof dispatch !== 'function') return;
	return dispatch(ws, { type: 'cursor', topic: target.topic, data: coords }, platform);
}

/**
 * Register the `cursor.move:1` ingress kind. Idempotent (last registration wins)
 * so every server surface calls it at setup alongside `registerGameIngress()`.
 */
export function registerCursorMoveIngress() {
	registerIngress(CURSOR_MOVE_INGRESS_KIND, {
		bind: (_ws, target) => isValidCursorMoveTarget(target),
		decode: (payload, schemaVersion) => decodeCursorMovePayload(payload, schemaVersion),
		route: routeCursorMoveFrame
	});
}
