// TLS certificate hot-reload (on by default for a TLS server; SSL_WATCH=0 opts
// out). When a renewed cert lands on disk (certbot, cert-manager), a debounced
// directory watch re-reads it and swaps the served cert without re-binding the
// listen socket: the renewed cert is registered as uWS SNI server names for its
// host(s) (auto-discovered from the SAN), so new TLS handshakes matching the
// SNI get the fresh cert.
//
// WebSockets and the connections of clients without SNI live through every
// renewal. HTTP connections under a server name live through the first one, which
// only adds names. A later one has to remove them, and uWS frees the router of a
// name with it, so the caller ends the connections that use it right before that
// (named-connections.js).
//
// The SNI overlay is LAZY: nothing is registered at boot - the boot cert is
// served by the SSLApp default context alone, exactly as with SSL_WATCH=0.
// applyServerNames is gated on the cert's fingerprint256, so the overlay
// activates only when the cert on disk genuinely differs from the one being
// served. This matters because a uWS server name carries its OWN (empty) HTTP
// router: whoever activates the overlay MUST replay the app's routes onto each
// host's domain router (route-registry.js mirrorRoutes), and again after every
// swap - `changed: true` in the return value is that signal. The uWS default
// context is NOT hot-swappable, so a non-SNI or unmatched-SNI client keeps the
// boot-time cert until a restart (documented).
//
// Pure/injectable by construction: parseSniHosts, readCertIdentity and
// applyServerNames are pure over their inputs, and createCertWatcher takes its
// clock (setTimer/clearTimer) and fs (watchFs) as injected dependencies,
// defaulting to the runtime seam so the debounce stays deterministic under a
// seeded harness (check-determinism).

import { X509Certificate, createPrivateKey } from 'node:crypto';
import { constants, readFileSync, stat as fsStat, statSync as fsStatSync, watch as fsWatch, openSync as fsOpenSync, fstatSync as fsFstatSync, closeSync as fsCloseSync, writeSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { tlsOptions } from './tls-policy.js';
import { setTimer as seamSetTimer, clearTimer as seamClearTimer } from '../runtime.js';

/**
 * The text of a certificate or key that may have been replaced since the start.
 * Opening a named pipe waits for a writer and a device has no end, so both would
 * hold up the server. Asking the opened file leaves no gap for another change.
 * @param {string} path
 * @returns {string}
 */
export function readRenewedPem(path) {
	const fd = fsOpenSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	try {
		if (!fsFstatSync(fd).isFile()) throw new Error(`'${path}' is not a regular file`);
		return readFileSync(fd, 'utf8');
	} finally {
		fsCloseSync(fd);
	}
}

/**
 * Discover the hostnames a certificate serves. Prefers the SAN DNS entries and
 * falls back to the subject CN for legacy single-name certs. Wildcards
 * (`*.api.example.com`) are kept verbatim - uWS SNI matches them. Pure: PEM text
 * in, a sorted de-duplicated lower-case host list out.
 *
 * @param {string} certPem
 * @returns {string[]}
 */
export function parseSniHosts(certPem) {
	const cert = new X509Certificate(certPem);
	const hosts = new Set();
	// subjectAltName looks like: "DNS:a.example.com, DNS:*.api.example.com, IP Address:10.0.0.1"
	const san = cert.subjectAltName;
	if (san) {
		for (const entry of san.split(',')) {
			const trimmed = entry.trim();
			if (trimmed.startsWith('DNS:')) {
				const host = trimmed.slice(4).trim().toLowerCase();
				if (host) hosts.add(host);
			}
		}
	}
	// CN fallback only when the cert carries no SAN DNS names. node:crypto prints
	// the subject as newline-separated RDNs, so match CN only at an RDN boundary (a
	// line beginning with `CN=`); a literal "CN=" inside an earlier RDN value must
	// not be mistaken for the Common Name.
	if (hosts.size === 0 && cert.subject) {
		for (const line of cert.subject.split('\n')) {
			if (line.startsWith('CN=')) {
				const host = line.slice(3).trim().toLowerCase();
				if (host) hosts.add(host);
			}
		}
	}
	return [...hosts].sort();
}

/**
 * Read the identity of the certificate on disk without touching any app: its
 * fingerprint256 (the change-detection key for the fingerprint gate), the host
 * list it serves, and when it expires. Throws on an unreadable / unparseable
 * cert, so callers can disable hot-reload loudly at boot instead of failing on
 * the first renewal.
 *
 * The expiry is carried in both forms on purpose: `notAfterText` is the
 * certificate's own rendering (what an operator sees from `openssl x509`) and
 * goes into log lines verbatim, while `notAfter` is the epoch form the
 * remaining-validity arithmetic needs, and is null for a certificate whose date
 * this platform cannot parse.
 *
 * @param {string} certPath
 * @param {string[]} [overrideHosts] overrides SAN auto-discovery (SSL_SNI_HOSTS)
 * @returns {{ fingerprint: string, hosts: string[], notAfter: number | null, notAfterText: string }}
 */
export function readCertIdentity(certPath, overrideHosts) {
	const certPem = readRenewedPem(certPath);
	const cert = new X509Certificate(certPem);
	const hosts = (overrideHosts && overrideHosts.length > 0) ? overrideHosts : parseSniHosts(certPem);
	const notAfter = Date.parse(cert.validTo);
	return {
		fingerprint: cert.fingerprint256,
		hosts,
		notAfter: Number.isNaN(notAfter) ? null : notAfter,
		notAfterText: cert.validTo
	};
}

/**
 * How close to expiry a certificate has to be before a broken reload path is
 * worth waking someone over. Two weeks: longer than every automated renewal
 * cadence in use (certbot renews at 30 days, cert-manager at a third of the
 * lifetime), so reaching this window means renewal has already failed several
 * times over, and short enough that the line is not permanent background noise.
 */
const CERT_EXPIRY_ALERT_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Remaining validity in the form an operator reads at 3am.
 * @param {number} ms
 * @returns {string}
 */
function formatRemaining(ms) {
	if (ms <= 0) return 'ALREADY EXPIRED';
	const days = Math.floor(ms / 86400000);
	const hours = Math.floor((ms % 86400000) / 3600000);
	if (days > 0) return `${days}d ${hours}h left`;
	const minutes = Math.floor((ms % 3600000) / 60000);
	return `${hours}h ${minutes}m left`;
}

/**
 * The line an operator needs when certificate hot-reload is broken AND the
 * certificate still being served is running out - or null when there is nothing
 * to say.
 *
 * This is the reporting half of "a failed reload keeps the previous cert". That
 * choice protects availability, and it also hides the failure: every probe
 * stays green, the renewed certificate on disk is never served, and the first
 * symptom is every handshake failing at once. Nothing else in the process knows
 * both halves - that renewal is dead, and how long the served leaf has left -
 * so nothing else can raise this.
 *
 * Deliberately NOT wired to readiness: taking a fleet out of rotation because
 * its certificate is near expiry removes a service that is still serving fine,
 * at the exact moment it can least afford it. Report loudly, keep serving.
 *
 * Pure, so the rule (only while degraded, only inside the window) is testable
 * without a clock, a watcher or a certificate.
 *
 * @param {{ degraded?: string | null, notAfter?: number | null, notAfterText?: string | null }} state
 * @param {number} now wall-clock epoch ms
 * @param {number} [withinMs] alert window before expiry
 * @returns {string | null}
 */
export function certExpiryAlert(state, now, withinMs = CERT_EXPIRY_ALERT_MS) {
	if (!state || !state.degraded) return null;
	if (typeof state.notAfter !== 'number' || !Number.isFinite(state.notAfter)) return null;
	const remaining = state.notAfter - now;
	if (remaining > withinMs) return null;
	// The varying tail only: the invariant head lives in the error registry
	// (TLS_DEGRADED_EXPIRY) and callers print through adapterConsoleLine, so
	// the emitted line is searchable by its indexed prefix.
	return (
		`${state.degraded}) and the certificate being served expires ` +
		`${state.notAfterText || state.notAfter} (${formatRemaining(remaining)}). A failed reload keeps the PREVIOUS ` +
		'certificate. Check the certificate files: a valid pair is picked up within about a minute, without a restart.'
	);
}

/**
 * The degraded-state ledger for one process's certificate reload path. One
 * shared slot reports the CURRENT reason serving is degraded, but reasons
 * differ in what can clear them: a swap or validation failure is superseded
 * by the next reload that succeeds, while a dead directory watch cannot be -
 * no later swap resurrects the watcher, so after any recovery the ledger
 * falls back to the watch reason instead of clearing. The sentinel follows
 * the same rule: it stays armed as long as any reason, the sticky watch
 * reason included, remains. Kept separate from the lifecycle wiring so the
 * policy is executable without a server, a watcher, or a certificate.
 *
 * @param {{
 *   health: { degraded: string | null },
 *   onRecovered: (was: string, still: string | null) => void,
 *   armSentinel: () => void,
 *   disarmSentinel: () => void
 * }} options
 */
export function createTlsDegradedLedger({ health, onRecovered, armSentinel, disarmSentinel }) {
	let watchReason = null;
	return {
		/** The directory watch is dead for the process lifetime; sticky. */
		watchFailed(reason) {
			watchReason = reason;
			health.degraded = reason;
			armSentinel();
		},
		/** A reload-path failure; superseded by the next reload that succeeds. */
		failed(reason) {
			health.degraded = reason;
			armSentinel();
		},
		/** A reload succeeded: clear what a success can clear. */
		recovered() {
			if (watchReason !== null) {
				// The swap worked, the watcher is still dead: only the check of
				// the files is left to see the next renewal, so the degradation
				// and its expiry sentinel stay.
				if (health.degraded !== watchReason) {
					onRecovered(health.degraded, watchReason);
					health.degraded = watchReason;
				}
				return;
			}
			if (health.degraded !== null) {
				onRecovered(health.degraded, null);
				health.degraded = null;
			}
			disarmSentinel();
		}
	};
}

/**
 * Reconcile the uWS app's SNI server names with the certificate now on disk,
 * gated on the cert's fingerprint: when the disk cert is byte-identical to the
 * one already served (`prev.fingerprint`), the app is not touched and
 * `changed: false` is returned - watcher double-fires and unchanged-cert
 * broadcasts cost one file read, and the lazy overlay stays inactive until a
 * genuine renewal.
 *
 * On a change, the cert + key are read and VALIDATED (parse + pairing) before
 * the app is touched, so a half-written file throws here and the caller keeps
 * `prev` and the old context - TLS is never dropped on a partial write.
 * Existing hosts are reloaded (remove + add; uSockets refuses a duplicate
 * addServerName) so the fresh cert is served; new hosts are added; gone hosts
 * are removed. A swap REPLACES each host's SNI domain router with a fresh empty
 * one, so on `changed: true` the caller MUST replay the app's routes onto the
 * returned hosts (route-registry.js mirrorRoutes) before the next request.
 *
 * uWS frees the old router at once, also under a connection that still uses it.
 * `ready` is called after the validation and right before the app is touched: it
 * ends those connections, or puts the change off by returning false.
 *
 * @param {{ addServerName: (host: string, options: object) => void, removeServerName: (host: string) => void }} app
 * @param {{ certPath: string, keyPath: string, hosts?: string[], hostsSetting?: string, cipherPolicy?: string }} source
 *   `hosts` overrides SAN auto-discovery when provided (SSL_SNI_HOSTS).
 * @param {{ hosts: string[], fingerprint: string | null }} prev
 *   the hosts currently registered and the fingerprint of the cert they serve
 *   (boot state: `hosts: []` + the boot cert's fingerprint - nothing registered,
 *   default context serving).
 * @param {() => boolean} [ready]
 * @returns {{ hosts: string[], fingerprint: string | null, changed: boolean, waiting?: boolean }}
 */
export function applyServerNames(app, source, prev, ready) {
	const prevHosts = (prev && prev.hosts) || [];
	const prevFingerprint = (prev && prev.fingerprint) || null;
	const certPem = readRenewedPem(source.certPath);
	const cert = new X509Certificate(certPem);
	if (prevFingerprint !== null && cert.fingerprint256 === prevFingerprint) {
		// Same cert as last time - nothing to swap, app untouched.
		return { hosts: prevHosts, fingerprint: prevFingerprint, changed: false };
	}
	// Validate BEFORE mutating the app. A partial write makes one of these throw,
	// and the caller keeps the old registration + context (never drops TLS).
	const keyPem = readRenewedPem(source.keyPath);
	const key = createPrivateKey(keyPem);
	if (!cert.checkPrivateKey(key)) {
		throw new Error('tls-reload: certificate and private key do not match');
	}
	const hosts = (source.hosts && source.hosts.length > 0) ? source.hosts : parseSniHosts(certPem);
	if (hosts.length === 0) {
		throw new Error(`tls-reload: certificate has no SAN DNS names or CN, and no ${source.hostsSetting ?? 'SSL_SNI_HOSTS'} override`);
	}
	const options = tlsOptions(source.certPath, source.keyPath, source.cipherPolicy);
	const prevSet = new Set(prevHosts);
	const next = new Set(hosts);
	if (ready && !ready()) return { hosts: prevHosts, fingerprint: prevFingerprint, changed: false, waiting: true };
	// Everything below mutates the app. A throw from here on leaves it PARTIALLY
	// swapped (some hosts on the new cert, possibly with a fresh unmirrored
	// domain router), which the caller must treat differently from the
	// validation throws above (app untouched, previous cert fully intact) - so
	// mark the error before rethrowing.
	try {
		// Remove hosts this cert no longer serves.
		for (const host of prevSet) {
			if (!next.has(host)) app.removeServerName(host);
		}
		// Add new hosts; reload (remove + add) already-registered hosts so the swap
		// takes effect for a renewed cert on the same host.
		for (const host of next) {
			if (prevSet.has(host)) app.removeServerName(host);
			app.addServerName(host, options);
		}
	} catch (err) {
		// Normalize before marking: a non-Error throw (or a frozen Error, which
		// would reject the property write) must not dodge the marker - an
		// unmarked mutation-phase throw would make the caller claim the previous
		// cert was kept when the app is in fact partially swapped.
		const e = (err instanceof Error && !Object.isFrozen(err)) ? err : new Error(String(err && err.message ? err.message : err));
		e.tlsAppTouched = true;
		throw e;
	}
	return { hosts, fingerprint: cert.fingerprint256, changed: true };
}

/** How often the status of the certificate and key files is compared. */
const FILE_CHECK_MS = 60000;

/**
 * Watch the DIRECTORY containing the certificate and fire a debounced `onChange`.
 * Directory-watch (not file-watch) survives the atomic rename / symlink swap
 * certbot and cert-manager use, which a file-watch misses. Time and fs access are
 * injected (defaulting to the runtime seam + node:fs) so the debounce is
 * deterministic under test and routed through the injectable timer.
 *
 * `start()` throws what the platform throws when the watch cannot be
 * established at all; `onError` reports a watch that dies AFTER starting.
 * Both native watch errors and a directory that disappears close the watch,
 * notify the caller once, and leave it stopped. Where directories can be opened,
 * a retained descriptor prevents inode reuse from hiding replacement. A watch
 * on the parent directory observes removal even while that descriptor remains
 * open. Parent entry renames also detect movement on platforms whose directory
 * descriptors are unavailable. A replaced directory gets one final debounced
 * read; a removed one gets none. Ordinary certificate entry events still avoid
 * a directory stat.
 *
 * The watch does not see a key in another directory, a file behind a link or a
 * change made on a network share by another machine. The status of both files is
 * therefore compared once a minute as well, whatever state the watch is in,
 * until `stop()`. Nothing is read for that: a pipe would lose its bytes.
 *
 * @param {{ certPath: string, keyPath?: string, statFile?: typeof import('node:fs').stat, onChange: () => void, onError?: (err: any) => void, dir?: string, debounceMs?: number, watchFs?: typeof import('node:fs').watch, watchParentFs?: typeof import('node:fs').watch, statFs?: typeof import('node:fs').statSync, openFs?: typeof import('node:fs').openSync, fstatFs?: typeof import('node:fs').fstatSync, closeFs?: typeof import('node:fs').closeSync, setTimer?: Function, clearTimer?: Function }} config
 * @returns {{ start: () => void, stop: () => void }}
 */
export function createCertWatcher(config) {
	const dir = config.dir || dirname(config.certPath);
	const absoluteDir = resolve(dir);
	const base = basename(absoluteDir);
	const parent = dirname(absoluteDir);
	const debounceMs = typeof config.debounceMs === 'number' && config.debounceMs >= 0 ? config.debounceMs : 500;
	const watchFs = config.watchFs || fsWatch;
	const statFs = config.statFs || fsStatSync;
	const watchParentFs = config.watchParentFs || ((!config.watchFs && !config.statFs) ? fsWatch : null);
	// A fake watch/stat pair owns its own filesystem. Do not open a real path
	// behind those injected seams unless its descriptor seam is supplied too.
	const openFs = config.openFs || ((!config.watchFs && !config.statFs) ? fsOpenSync : null);
	const fstatFs = config.fstatFs || fsFstatSync;
	const closeFs = config.closeFs || fsCloseSync;
	const statFile = config.statFile || ((!config.watchFs && !config.statFs) ? fsStat : null);
	const setTimer = config.setTimer || seamSetTimer;
	const clearTimer = config.clearTimer || seamClearTimer;
	let watcher = null;
	let timer = null;
	let checkTimer = null;
	let generation = 0;
	const files = [config.certPath, config.keyPath].filter(Boolean);
	/** The status of the files when they were read last. The check does not report that change again. @type {string[] | null} */
	let read = null;

	/** @param {import('node:fs').BigIntStats} stat */
	const statusOf = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join();
	/** @param {string[]} left @param {string[] | null} right */
	const differ = (left, right) => right === null || left.some((status, i) => status !== right[i]);

	function noteRead() {
		if (statFile !== fsStat) return;
		read = files.map((file) => {
			try { return statusOf(fsStatSync(file, { bigint: true })); } catch (error) { return String(error.code); }
		});
	}

	function cancelTimer() {
		const pending = timer;
		timer = null;
		if (pending?.handle != null) { try { clearTimer(pending.handle); } catch { /* cleanup must release the directory too */ } }
	}

	function schedule(token) {
		if (generation !== token) return;
		cancelTimer();
		if (generation !== token) return;
		const pending = { handle: null };
		timer = pending;
		pending.handle = setTimer(() => {
			if (timer !== pending || generation !== token) return;
			timer = null;
			noteRead();
			config.onChange();
		}, debounceMs);
		// An injected timer can fire synchronously and stop or replace its owner.
		if (timer !== pending) { try { clearTimer(pending.handle); } catch { /* the callback already retired this timer */ } }
	}

	/**
	 * @param {number} token
	 * @param {string[] | null} previous the status of each file at the last check
	 */
	function checkFiles(token, previous) {
		if (generation !== token) return;
		// One file after the other, so a share that hangs holds one thread of the
		// pool. process.exit() waits for that thread, so end the process then.
		/** @type {string[]} */
		const current = [];
		let turns = 0;
		/** @type {any} */
		let turnTimer = null;
		const countTurn = () => {
			turnTimer = turns < 10 ? setTimer(() => { turns++; countTurn(); }, 100) : null;
			turnTimer?.unref?.();
		};
		const leave = () => {
			if (turns < 10) return;
			try { writeSync(2, `[tls] ending the process: the status of '${files[current.length]}' does not return\n`); } catch { /* no stderr */ }
			process.kill(process.pid, 'SIGKILL');
		};
		process.once('exit', leave);
		const next = () => {
			const at = current.length;
			if (at < files.length) {
				statFile(files[at], { bigint: true }, (error, stat) => {
					current.push(error ? String(error.code) : statusOf(stat));
					if (turnTimer !== null) clearTimer(turnTimer);
					turns = 0;
					next();
				});
				// The pool takes requests in order. Once this later one is answered the
				// first has been started, so it no longer waits behind other work, and
				// ten turns of the loop from there it hangs. A blocked loop makes none.
				statFile('/', { bigint: true }, () => { if (current.length === at) countTurn(); });
				return;
			}
			process.off('exit', leave);
			if (generation !== token) return;
			checkTimer = setTimer(() => checkFiles(token, current), FILE_CHECK_MS);
			checkTimer?.unref?.();
			if (previous !== null && differ(current, previous) && differ(current, read)) schedule(token);
		};
		next();
	}

	function identityFrom(st) {
		if (typeof st.ino !== 'bigint' || st.ino === 0n) return null;
		return { dev: st.dev, ino: st.ino };
	}

	function identityOf() {
		return identityFrom(statFs(dir, { bigint: true }));
	}

	function differs(left, right) {
		return left !== null && right !== null && (left.dev !== right.dev || left.ino !== right.ino);
	}

	function replaced() {
		return new Error(`the watched certificate directory was replaced by a different directory at the same path, watch '${dir}'`);
	}

	function closePin(fd) {
		try { closeFs(fd); } catch { /* already closed */ }
	}

	function closeOwned(started) {
		const handle = started.watch;
		const parentHandle = started.parentWatch;
		const fd = started.fd;
		started.watch = null;
		started.parentWatch = null;
		started.fd = null;
		started.events.length = 0;
		try { handle?.close(); } catch { /* already gone */ }
		try { parentHandle?.close(); } catch { /* already gone */ }
		if (fd !== null) closePin(fd);
	}

	function pinDirectory(started) {
		if (openFs === null) return;
		let fd;
		try {
			fd = openFs(dir, 'r');
		} catch (error) {
			// Windows does not expose a directory through openSync('r'). Keep
			// its native watch and path-identity behavior on that platform.
			if (error.code === 'EISDIR' || error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP' ||
				(process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EINVAL'))) return;
			throw error;
		}
		if (watcher !== started) { closePin(fd); return; }
		started.fd = fd;
		const stat = fstatFs(fd, { bigint: true });
		if (watcher === started) started.identity = identityFrom(stat);
	}

	function namesAnEntry(name) {
		if (typeof name !== 'string' || name.length === 0 || name === base) return false;
		for (let i = 0; i < name.length; i++) {
			const c = name.charCodeAt(i);
			if (c === 47 || c === 92) return false;
		}
		return true;
	}

	function lost(started, err) {
		if (watcher !== started) return;
		watcher = null;
		cancelTimer();
		closeOwned(started);
		try { config.onError?.(err); } catch { /* reporting must not kill the watch owner */ }
	}

	function onEvent(started, name, renamed = false) {
		if (watcher !== started) return;
		if (!renamed && namesAnEntry(name)) { schedule(started.generation); return; }
		let current;
		try { current = identityOf(); }
		catch (err) { lost(started, err); return; }
		if (watcher !== started) return;
		const changed = differs(started.identity, current);
		// Parent metadata can be reported as a rename. A retained descriptor
		// and equal known identities prove that this directory is still live.
		const samePinnedDirectory = started.fd !== null && started.identity !== null && current !== null && !changed;
		if (changed || (renamed && !samePinnedDirectory)) {
			lost(started, changed ? replaced() : new Error(`the watched certificate directory entry was moved or replaced, watch '${dir}'`));
			// A reporter may stop or replace the watch. Its decision owns any
			// later read; only an untouched generation gets this final reload.
			schedule(started.generation);
			return;
		}
		schedule(started.generation);
	}

	function onParentEvent(started, type, name) {
		if (watcher !== started) return;
		const named = typeof name === 'string' ? name : Buffer.isBuffer(name) ? name.toString() : '';
		const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
		const isTarget = named !== '' && key(resolve(parent, named)) === key(absoluteDir);
		// A self event on the parent can mean that an ancestor moved. Other
		// named siblings do not affect this certificate directory.
		if (!isTarget && named && namesAnEntry(named) && key(named) !== key(basename(parent))) return;
		onEvent(started, null, type === 'rename' && isTarget);
	}

	function installWatch(started, property, allocate, directory, isParent) {
		const handle = allocate(directory, { persistent: false }, (type, name) => {
			if (watcher !== started) return;
			if (started.initializing) started.events.push({ isParent, type, name });
			else if (isParent) onParentEvent(started, type, name);
			else onEvent(started, name);
		});
		if (watcher !== started) {
			try { handle?.close(); } catch { /* start was cancelled */ }
			return false;
		}
		started[property] = handle;
		if (handle && typeof handle.on === 'function') handle.on('error', err => lost(started, err));
		return watcher === started;
	}

	return {
		start() {
			if (watcher) return;
			const started = { watch: null, parentWatch: null, fd: null, identity: null, generation: ++generation, initializing: true, events: [] };
			watcher = started;
			if (statFile) checkFiles(started.generation, null);
			try {
				cancelTimer();
				if (watcher !== started) return;
				// Holding the old directory open prevents a removed inode from
				// being recycled for its replacement while this watch owns it.
				pinDirectory(started);
				if (watcher !== started) return;
				// Establish the parent before the target watch: an empty directory
				// can disappear without an entry event on its own pinned inode.
				if (watchParentFs && parent !== absoluteDir && !installWatch(started, 'parentWatch', watchParentFs, parent, true)) return;
				if (!installWatch(started, 'watch', watchFs, dir, false)) return;
				let observed = null;
				try { observed = identityOf(); } catch (error) {
					if (started.fd !== null || started.parentWatch !== null) throw error;
				}
				if (watcher !== started) return;
				if (differs(started.identity, observed)) throw replaced();
				started.identity ??= observed;
				started.initializing = false;
				for (const event of started.events) {
					if (event.isParent) onParentEvent(started, event.type, event.name);
					else onEvent(started, event.name);
				}
				started.events.length = 0;
			} catch (error) {
				const cancelled = watcher !== started;
				if (!cancelled) { watcher = null; cancelTimer(); }
				closeOwned(started);
				if (!cancelled) throw error;
			}
		},
		stop() {
			const started = watcher;
			watcher = null;
			generation++;
			cancelTimer();
			if (checkTimer !== null) clearTimer(checkTimer);
			checkTimer = null;
			if (started) closeOwned(started);
		}
	};
}

/**
 * The cluster-primary TLS reload action, fired by the primary's cert-directory
 * watcher on a renewed cert. The primary terminates no TLS in either cluster
 * mode - reuseport workers own their listen sockets outright, and an acceptor
 * primary only distributes accepted connections to the child worker apps, which
 * run the TLS handshakes on their own contexts - so the primary's whole job is
 * the broadcast: post `{ type: 'tls-reload' }` to every worker so each swaps
 * its OWN app's context. The broadcast is UNCONDITIONAL - each worker
 * fingerprint-gates its own apply (applyServerNames `changed: false`), so an
 * unchanged cert costs each worker one file read and a no-op.
 *
 * The primary also refreshes its own view of the cert's identity (fingerprint +
 * hosts) for observability; a cert that fails to parse is reported via
 * `onError` and the previous state is kept (workers validate independently and
 * keep serving the previous cert). The per-worker post is best-effort (a worker
 * mid-exit may throw).
 *
 * Pure over its inputs apart from the postMessage side effects and the cert
 * read, so a unit test drives it with mock workers.
 *
 * @param {{
 *   workers: Iterable<{ postMessage: (msg: any) => void }>,
 *   source?: { certPath: string, hosts?: string[] },
 *   state?: { hosts: string[], fingerprint: string | null, notAfter?: number | null, notAfterText?: string | null },
 *   onError?: (err: any) => void
 * }} args
 * @returns {{ hosts: string[], fingerprint: string | null, notAfter?: number | null, notAfterText?: string | null }}
 *   the refreshed cert identity, expiry included (the input `state` unchanged
 *   when there is no source or the read threw)
 */
export function reloadClusterTls({ workers, source, state, onError }) {
	let next = state || { hosts: [], fingerprint: null, notAfter: null, notAfterText: null };
	if (source) {
		try {
			next = readCertIdentity(source.certPath, source.hosts);
		} catch (err) {
			try { onError?.(err); } catch { /* reporting must not interrupt the worker broadcast */ }
		}
	}
	for (const worker of workers) {
		try { worker.postMessage({ type: 'tls-reload' }); } catch { /* worker exiting */ }
	}
	return next;
}
