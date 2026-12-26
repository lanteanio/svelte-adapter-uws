/**
 * Posture push-export: a local stream socket where an external process can
 * follow the adapter's live protection posture.
 *
 * An edge-defense daemon (an L3/L4 filter, a front proxy, a watchdog) wants
 * one thing from the app it protects: "how loaded are you, right now?" -
 * without speaking the app's protocol or scraping metrics over HTTP. This
 * module listens on a unix domain socket (or a Windows named pipe) and
 * pushes newline-delimited JSON:
 *
 *   {"v":1,"posture":"elevated","reason":"PSI","value":0.83,"psi":{...},"cpuThrottle":{...}}
 *
 * A line is pushed to every connected client immediately on connect, on
 * every posture/reason transition, and on every 1 Hz pressure sample. The
 * steady 1 Hz cadence is part of the contract: a consumer that stops
 * receiving lines knows the adapter is gone (killed, frozen, deadlocked)
 * without any extra liveness protocol.
 *
 * Local-only by design: a filesystem socket inherits filesystem
 * permissions, exposes nothing over the network, and carries no client
 * identity or payload data - posture, reason, and kernel pressure numbers
 * only. Consumers are read-only; inbound bytes are ignored.
 *
 * Failure philosophy: the export must never hurt the server it reports on.
 * A failed listen logs once and is tried again until the path is free, and
 * nothing at the path is removed except a socket whose owner is gone. A slow
 * or dead consumer with backed-up buffers is disconnected rather than buffered
 * without bound; serialization happens once per push regardless of client
 * count and not at all with zero clients.
 *
 * @module svelte-adapter-uws/runtime/utils/posture-export
 */

import { connect, createServer } from 'node:net';
import { linkSync, lstatSync, renameSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { ADAPTER_ERROR_IDS, adapterConsoleLine } from '../error-registry.js';
import { clearTimer, now, randomU32, setTimer } from '../runtime.js';

// A consumer that cannot drain this much pending posture JSON is not
// consuming; disconnect it rather than queue without bound.
const MAX_CLIENT_BUFFER = 64 * 1024;

const LISTEN_RETRY_MS = 2000;

// Binding and listening are two system calls, and between them a live server's
// socket refuses connections like a dead one. Nothing this young counts as dead.
const SETTLED_MS = 1000;

/** @param {string} path what is there itself, not what a link points at */
function look(path) {
	try { return lstatSync(path, { bigint: true }); } catch { return null; }
}

/**
 * File systems reuse inode numbers at once, so the time of creation is part of
 * the identity. Renaming a socket does not change it.
 *
 * @param {import('node:fs').BigIntStats | null} a
 * @param {import('node:fs').BigIntStats | null} b
 */
function same(a, b) {
	return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs;
}

/**
 * Take whatever is at `path` out of the way, let `act` decide about it, and put
 * it back unless `act` returned true. The rename is what makes the decision safe:
 * another server can bind the path between a look and an unlink, but nobody
 * replaces the entry under its temporary name.
 *
 * @param {string} path
 * @param {(aside: string) => boolean} act
 */
function withPathCleared(path, act) {
	const aside = path + '.' + randomU32().toString(36);
	renameSync(path, aside);
	if (act(aside)) return;
	// macOS would link the target of a symbolic link instead.
	if (!look(aside)?.isSymbolicLink()) {
		try {
			// A link never replaces what somebody put at the path meanwhile.
			linkSync(aside, path);
			unlinkSync(aside);
			return;
		} catch { /* taken, a folder, or a file system without links */ }
	}
	if (look(path) !== null) throw new Error('what was there is at ' + aside + ' now');
	renameSync(aside, path);
}

/**
 * Start the export server.
 *
 * @param {string} path unix socket path (or `\\\\.\\pipe\\...` on Windows)
 * @param {() => (Record<string, any> | null)} getLine builds the current posture
 *   line object, or returns null when there is nothing to report yet - a
 *   clustered export has no line until its first worker has reported one, and
 *   writing a placeholder would hand a connecting consumer a posture nothing is
 *   in. Silence is already what the contract means by "not serving".
 * @returns {{ broadcast: () => void, close: () => void, clientCount: () => number }}
 */
export function startPostureExport(path, getLine) {
	/** @type {Set<import('node:net').Socket>} */
	const clients = new Set();
	let closed = false;
	/** @type {import('node:fs').BigIntStats | null} the socket this process bound */
	let owned = null;
	/** @type {any} */
	let retry = null;
	let reported = '';

	const server = createServer((socket) => {
		clients.add(socket);
		socket.on('close', () => clients.delete(socket));
		socket.on('error', () => clients.delete(socket));
		// Consumers are read-only; drain and ignore anything they send.
		socket.on('data', () => {});
		try {
			const line = getLine();
			if (line !== null) socket.write(JSON.stringify(line) + '\n');
		} catch { /* raced a disconnect */ }
	});
	// The one failure line covers two shapes with opposite operator stories: a
	// listen that never bound (no reader ever connected) and a socket that
	// failed later (its readers are dropped below). Naming the shape on the
	// line is what lets the registry entry route the repair.
	let listening = false;
	/** @param {string} detail */
	function report(detail) {
		console.warn(adapterConsoleLine(ADAPTER_ERROR_IDS.POSTURE_EXPORT_DISABLED, detail));
	}

	function listen() {
		retry = null;
		server.listen(path);
		// The bind is synchronous. A failed one leaves no address behind and
		// arrives as an 'error' event.
		if (process.platform !== 'win32' && server.listening) owned = look(path);
	}

	/** @param {string} reason */
	function listenFailed(reason) {
		if (closed) return;
		// One line for each new reason, not one for each attempt.
		if (reason !== reported) report('listen on ' + path + ' failed: ' + reason);
		reported = reason;
		retry = setTimer(listen, LISTEN_RETRY_MS);
		retry?.unref?.();
	}

	/** The path is taken: replace it only when it is a socket nobody serves. */
	function pathTaken() {
		// A pipe is gone with its server, so a taken one is always live.
		if (process.platform === 'win32') return listenFailed('another process is listening there');
		const found = look(path);
		if (found === null) return listenFailed('the address is in use');
		if (!found.isSocket()) {
			const kind = found.isDirectory() ? 'folder' : found.isSymbolicLink() ? 'link' : 'file';
			return listenFailed('a ' + kind + ' is already there and is left alone');
		}
		if (Math.abs(now() - Number(found.mtimeMs)) < SETTLED_MS) return listenFailed('another process has just bound it');
		const probe = connect(path);
		probe.once('connect', () => {
			probe.destroy();
			listenFailed('another process is listening there');
		});
		probe.once('error', (/** @type {any} */ err) => {
			if (closed) return;
			if (err.code !== 'ECONNREFUSED') return listenFailed('a socket is already there and does not say whether it is served (' + err.message + ')');
			// Another server that found it dead can be here first.
			if (!same(look(path), found)) return listen();
			try {
				withPathCleared(path, (aside) => {
					if (!same(look(aside), found)) return false;
					unlinkSync(aside);
					return true;
				});
			} catch (failure) {
				return listenFailed('the socket of an earlier process cannot be removed (' + /** @type {Error} */ (failure).message + ')');
			}
			listen();
		});
	}

	function close() {
		if (closed) return;
		closed = true;
		if (retry !== null) clearTimer(retry);
		for (const socket of clients) socket.destroy();
		clients.clear();
		const current = owned === null ? null : look(path);
		if (current === null || same(current, owned)) {
			// Closing a listener also removes its path.
			try { server.close(); } catch { /* never bound */ }
			return;
		}
		// Somebody removed the socket and put something else there. The close
		// would delete that, so it gets out of the way for the moment.
		try {
			withPathCleared(path, () => {
				server.close();
				return false;
			});
		} catch {
			// The path cannot be changed, then the close cannot delete it either.
			try { server.close(); } catch { /* already closed */ }
		}
	}

	server.on('listening', () => {
		listening = true;
		if (reported !== '') console.log('[ws] posture export listening on ' + path);
	});
	server.on('error', (/** @type {any} */ err) => {
		if (!listening) {
			if (closed) return;
			if (err.code === 'EADDRINUSE') pathTaken();
			// The system reports a missing folder as a denied permission.
			else if (process.platform !== 'win32' && look(dirname(path)) === null) listenFailed('its folder does not exist');
			else listenFailed(err.message);
			return;
		}
		// Disabled must mean disabled: an error after a successful listen does
		// not close the listener by itself, and a surviving one would keep
		// accepting readers and hand each a single line with no cadence behind
		// it - a supervisor reconnect would read a live posture off a dead
		// export.
		report('socket error on ' + path + ': ' + err.message);
		close();
	});
	listen();

	return {
		broadcast() {
			if (closed || clients.size === 0) return;
			let line;
			try {
				const snapshot = getLine();
				if (snapshot === null) return;
				line = JSON.stringify(snapshot) + '\n';
			} catch {
				return; // a non-serializable snapshot must not break the sampler
			}
			for (const socket of clients) {
				if (socket.writableLength > MAX_CLIENT_BUFFER) {
					// Not consuming: cut it loose rather than buffer unboundedly.
					socket.destroy();
					clients.delete(socket);
					continue;
				}
				try { socket.write(line); } catch { clients.delete(socket); }
			}
		},
		close,
		clientCount() {
			return clients.size;
		}
	};
}
