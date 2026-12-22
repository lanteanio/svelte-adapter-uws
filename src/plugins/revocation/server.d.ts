import type { WebSocket } from 'uWebSockets.js';
import type { CloseContext } from '../../index.js';
import type { RevocationReason } from '../../connection.js';

export const features: Readonly<{ identityRevocation: true }>;

export interface RevocationOptions<UserData> {
	/** Synchronous selector over authenticated upgrade data. Null or undefined opts out. */
	key: (userData: UserData) => string | null | undefined;
	/**
	 * How long to refuse connections whose upgrade was in flight at the revocation, in milliseconds, 1..2147483647.
	 * Default 60000. Keep at least as long as upgradeTimeout. A sign-in after the revocation connects at once.
	 */
	windowMs?: number;
	/** Positive safe integer bounding distinct cached identities. Default 10000. */
	maxRecent?: number;
	/** Synchronously release existing presence holds for this identity across the application's rooms. */
	releaseHeld?: (identity: string) => boolean | void;
}

export type RevocationErrorCode = 'invalid_options' | 'invalid_identity' | 'invalid_reason' | 'close_failed' | 'release_failed';
export class RevocationError extends Error {
	readonly code: RevocationErrorCode;
	constructor(code: RevocationErrorCode);
}

export interface RevocationRegistry<UserData> {
	hooks: {
		/** Call once on open. False means a terminal close was requested; skip further setup. */
		open(ws: WebSocket<UserData>): boolean;
		/** Call once after presence close to release any hold created by a recoverable disconnect. */
		close(ws: WebSocket<UserData>, ctx: CloseContext): void;
	};
	/**
	 * Request close code 4403 on matching sockets indexed in this worker's registry,
	 * refuse upgrades that were in flight on this worker for `windowMs`, and release local presence holds.
	 * End the session in its store first: an upgrade that starts afterwards is admitted if your hook admits it.
	 *
	 * Single-worker scope: under `CLUSTER_WORKERS > 1`, each worker evaluates its own
	 * registry, so `revoke()` closes and counts only the calling worker's sockets and
	 * fences late opens on that worker alone while other workers keep their sockets open.
	 * A previously held identity with no live sockets on this worker can return zero.
	 */
	revoke(identity: string, options?: { reason?: RevocationReason; keep?: WebSocket<UserData> }): number;
}

/**
 * Create a worker-local identity revocation registry.
 *
 * Under `CLUSTER_WORKERS > 1`, each worker thread evaluates its own registry:
 * `revoke()` closes and counts only the calling worker's sockets and fences late
 * opens on that worker alone while other workers keep their sockets open.
 */
export function createRevocation<UserData = unknown>(options: RevocationOptions<UserData>): RevocationRegistry<UserData>;
