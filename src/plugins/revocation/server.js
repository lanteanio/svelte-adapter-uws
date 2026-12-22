import { monotonicNow, processMonotonicNow } from '../../runtime/runtime.js';
import { upgradeStartedAt } from '../../connection.js';
import { REVOCATION_CLOSE_CODE, REVOCATION_REASONS, mayHoldAfterClose } from '../../runtime/utils/close-contract.js';

const DEFAULT_REASON = REVOCATION_REASONS[0];
const POLICY_REASON = REVOCATION_REASONS[4];

export const features = /* @__PURE__ */ Object.freeze({ identityRevocation: true });

/** A failure with a bounded code and no caller-supplied values. */
export class RevocationError extends Error {
	/** @param {string} code */
	constructor(code) {
		super('Identity revocation failed (' + code + ')');
		this.name = 'RevocationError';
		this.code = code;
	}
}

/** @param {unknown} identity */
function validIdentity(identity) {
	return typeof identity === 'string' && identity.length > 0 &&
		identity.length <= 256 && Buffer.byteLength(identity) <= 256;
}

/** @param {unknown} result */
function isAsync(result) {
	if (result == null || typeof result.then !== 'function') return false;
	Promise.resolve(result).catch(() => {});
	return true;
}

/**
 * Index sockets selected by the application's synchronous identity function.
 * Allocate this registry once per instance and call its open and close hooks.
 * @param {import('./server.js').RevocationOptions<any>} options
 * @returns {import('./server.js').RevocationRegistry<any>}
 */
export function createRevocation(options) {
	const { key, windowMs = 60_000, maxRecent = 10_000, releaseHeld } = options ?? {};
	if (typeof key !== 'function' || (releaseHeld !== undefined && typeof releaseHeld !== 'function') ||
		!Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > 2_147_483_647 ||
		!Number.isSafeInteger(maxRecent) || maxRecent < 1) throw new RevocationError('invalid_options');

	const socketsByIdentity = new Map();
	const indexedIdentity = new WeakMap();
	const revokedSockets = new WeakMap();
	const recent = new Map();
	// The latest revocation that did not fit into `recent`.
	let unrecorded = { reason: POLICY_REASON, at: 0, until: 0 };

	function expire(now) {
		// Deadlines follow insertion order. A refreshed identity moves to the end.
		for (const [identity, record] of recent) {
			if (record.until > now) break;
			recent.delete(identity);
		}
	}

	function release(identity) {
		if (!releaseHeld) return;
		try {
			if (isAsync(releaseHeld(identity))) throw new Error();
		} catch {
			throw new RevocationError('release_failed');
		}
	}

	function close(ws, ctx) {
		const identity = indexedIdentity.get(ws);
		if (identity !== undefined) {
			indexedIdentity.delete(ws);
			const sockets = socketsByIdentity.get(identity);
			if (sockets) {
				sockets.delete(ws);
				if (sockets.size === 0) socketsByIdentity.delete(identity);
			}
		}

		const revoked = revokedSockets.get(ws);
		if (revoked !== undefined) {
			revokedSockets.delete(ws);
			// A kept socket (or a peer lost during its close handshake) can
			// produce a recoverable close long after the fence expires.
			if (mayHoldAfterClose(ctx)) release(revoked);
		}
	}

	function index(ws, identity) {
		let sockets = socketsByIdentity.get(identity);
		if (!sockets) {
			sockets = new Set();
			socketsByIdentity.set(identity, sockets);
		}
		sockets.add(ws);
		indexedIdentity.set(ws, identity);
	}

	function open(ws) {
		if (revokedSockets.has(ws)) return false;
		if (indexedIdentity.has(ws)) return true;
		let identity;
		let refusal;
		try {
			identity = key(ws.getUserData());
			if (identity == null) return true;
			if (isAsync(identity) || !validIdentity(identity)) refusal = POLICY_REASON;
		} catch {
			refusal = POLICY_REASON;
		}
		if (!refusal) {
			const now = monotonicNow();
			expire(now);
			// The hook of an upgrade that started later could already see the
			// session was gone. One without the instant counts as in flight.
			const started = upgradeStartedAt(ws);
			const inFlight = (record) => record !== undefined && now < record.until && !(started > record.at);
			refusal = [recent.get(identity), unrecorded].find(inFlight)?.reason;
		}
		if (refusal) {
			try { ws.end(REVOCATION_CLOSE_CODE, refusal); }
			catch { /* The socket can already be closed by the time the refusal is sent. */ }
			return false;
		}

		index(ws, identity);
		return true;
	}

	return {
		hooks: { open, close },
		revoke(identity, { reason = DEFAULT_REASON, keep } = {}) {
			if (!validIdentity(identity)) throw new RevocationError('invalid_identity');
			if (!REVOCATION_REASONS.includes(reason)) throw new RevocationError('invalid_reason');
			const now = monotonicNow();
			expire(now);
			recent.delete(identity);
			const at = processMonotonicNow();
			if (recent.size < maxRecent) {
				recent.set(identity, { reason, at, until: now + windowMs });
			} else {
				// Every unrecorded revocation gets a full window without evicting
				// any unexpired identity or retaining another key.
				unrecorded = { reason: POLICY_REASON, at, until: now + windowMs };
			}

			let requested = 0;
			let closeFailed = false;
			const sockets = socketsByIdentity.get(identity);
			if (sockets) {
				for (const ws of [...sockets]) {
					if (!sockets.has(ws)) continue;
					revokedSockets.set(ws, identity);
					if (ws === keep) continue;
					sockets.delete(ws);
					try {
						ws.end(REVOCATION_CLOSE_CODE, reason);
						indexedIdentity.delete(ws);
						requested++;
					} catch {
						// A synchronous close hook may already have removed this socket.
						if (indexedIdentity.has(ws)) index(ws, identity);
						closeFailed = true;
					}
				}
				if (sockets.size === 0 && socketsByIdentity.get(identity) === sockets) socketsByIdentity.delete(identity);
			}
			release(identity);
			if (closeFailed) throw new RevocationError('close_failed');
			return requested;
		}
	};
}
