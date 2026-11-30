import type { WebSocket } from 'uWebSockets.js';
import type { CloseContext } from '../../index.js';
import type { RevocationReason } from '../../connection.js';

export const features: Readonly<{ identityRevocation: true }>;

export interface RevocationOptions<UserData> {
	/** Synchronous selector over authenticated upgrade data. Null or undefined opts out. */
	key: (userData: UserData) => string | null | undefined;
	/** Monotonic refusal window in milliseconds, 1..2147483647. Default 60000. */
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
	/** Return the number of local sockets whose close was requested. A previously held identity can return zero. */
	revoke(identity: string, options?: { reason?: RevocationReason; keep?: WebSocket<UserData> }): number;
}

export function createRevocation<UserData = unknown>(options: RevocationOptions<UserData>): RevocationRegistry<UserData>;
