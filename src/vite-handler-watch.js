import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFileSync, statSync, watch } from 'node:fs';

const fileKey = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const revision = stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

function snapshot(file) {
	try {
		const before = statSync(file, { bigint: true });
		if (!before.isFile()) return undefined;
		const bytes = readFileSync(file);
		const after = statSync(file, { bigint: true });
		if (revision(before) !== revision(after) || BigInt(bytes.length) !== after.size) return undefined;
		return { revision: revision(after), bytes };
	} catch (error) {
		return error.code === 'ENOENT' || error.code === 'ENOTDIR' ? null : undefined;
	}
}

function same(left, right) {
	return left !== undefined && right !== undefined && (left === null || right === null
		? left === right
		: left.revision === right.revision && left.bytes.equals(right.bytes));
}

// Taken before configureServer hooks can preload an SSR module. No native
// watchers are allocated while Vite is only resolving its configuration.
export function snapshotHandlerFiles(files) {
	return new Map(files.filter(Boolean).map(file => [fileKey(file), { file, value: snapshot(file) }]));
}

// A custom resolver may choose a physical module outside the configured
// directory. Capture its revision through Vite's actual SSR pipeline, without
// resolving configured entries or retaining source text for unrelated files.
export function startupFileKey(id) {
	if (typeof id !== 'string' || !path.isAbsolute(id)) return;
	const file = id.split('?')[0];
	return fileKey(file) + id.slice(file.length);
}

function observedFile(id) {
	if (typeof id !== 'string' || !path.isAbsolute(id)) return;
	const file = id.split('?')[0];
	const key = startupFileKey(id);
	try {
		const stat = statSync(file, { bigint: true });
		if (stat.isFile()) return { file, key, revision: revision(stat) };
	} catch {}
}

// Chokidar's physical notification can precede its filtered change event. Keep
// evidence only for files whose first SSR load has started on this server.
export function observeStartupChanges(watcher, native) {
	function raw(event, name, details) {
		if (typeof name !== 'string' || (event !== 'change' && event !== 'rename')) return;
		const base = details?.watchedPath;
		const files = path.isAbsolute(name) ? [name] : typeof base === 'string'
			? [path.resolve(base, name), ...(path.basename(base) === name ? [base] : [])] : [];
		for (const file of files) {
			const key = fileKey(file);
			if (native.has(key)) native.set(key, observedFile(file)?.revision);
		}
	}
	watcher?.on?.('raw', raw);
	return () => watcher?.off?.('raw', raw);
}

export const changedStartupSource = Symbol('changed startup source');

export function observeStartupFile(revisions, native, id, code) {
	const current = observedFile(id);
	if (!current) return;
	if (code === undefined) {
		const key = fileKey(current.file);
		if (!native.has(key)) native.set(key, undefined);
		revisions.set(current.key, { before: current.revision });
		return;
	}
	const record = revisions.get(current.key);
	if (!record) return;
	const disk = snapshot(current.file);
	if (!disk) return;
	record.after = disk.revision;
	record.disk = hash(disk.bytes);
	record.source = hash(code);
}

function hash(code) {
	return createHash('sha256').update(code).digest('hex');
}

// A change after the first transform is independently observable even on a
// filesystem whose timestamps do not distinguish two writes. If the file
// changed inside an opaque loader, retain native Vite's namespace until
// the watcher reports this revision. A repeatable current result can then
// establish that the namespace already represents the change.
export async function startupRevision(revisions, native, id, load) {
	if (!revisions || !id) return;
	const current = observedFile(id);
	const record = current && revisions.get(current.key);
	if (!record?.disk) return record?.before;
	const disk = snapshot(current.file);
	if (!disk) return record.before;
	const digest = hash(disk.bytes);
	if (record.after !== disk.revision || record.disk !== digest) return changedStartupSource;
	if (native.get(fileKey(current.file)) !== disk.revision || record.source === digest) return disk.revision;
	try {
		const loaded = await load(id);
		const code = typeof loaded === 'string' ? loaded : loaded?.code;
		if (typeof code === 'string' && hash(code) === record.source) return disk.revision;
	} catch {}
	return changedStartupSource;
}

// Chokidar can announce ready before its native subscriptions cover a save.
// Parent-directory subscriptions start before the reconciliation read and
// also see atomic replacement of a handler's inode. Only these few handler
// files are read, on startup or a filesystem notification, never on requests.
export function watchHandlerFiles(watcher, snapshots, deferred) {
	if (typeof watcher?.emit !== 'function') {
		return { add() {}, activate() {}, close() {} };
	}
	const records = new Map([...snapshots].map(([key, entry]) => [key, { ...entry, synthetic: undefined }]));
	const parents = new Map();
	const originalEmit = watcher.emit;
	let closed = false;
	let active = false;
	let syntheticDispatch = null;
	let pending;
	let settling;
	let settlingDelay;

	function schedule() {
		if (closed || !active || pending) return;
		pending = setImmediate(reconcile); // determinism-allow: native development watcher notifications are outside runtime replay.
		pending.unref?.();
	}

	function retryAfter(delay) {
		if (settling && settlingDelay <= delay) return;
		clearTimeout(settling); // determinism-allow: development watcher policy timer.
		settlingDelay = delay;
		settling = setTimeout(() => { settling = undefined; reconcile(); }, delay); // determinism-allow: development watcher write/rename stability policy.
		settling.unref?.();
	}

	function subscribe() {
		const wanted = new Set();
		for (const { file } of records.values()) {
			let parent = path.dirname(file);
			for (;;) {
				try { if (statSync(parent).isDirectory()) break; } catch {}
				const next = path.dirname(parent);
				if (next === parent) break;
				parent = next;
			}
			wanted.add(parent);
			wanted.add(path.dirname(parent));
		}
		for (const parent of wanted) {
			if (parents.has(parent)) continue;
			try {
				const subscription = watch(parent, { persistent: false }, (_event, filename) => {
					if (!filename) { schedule(); return; }
					const changed = fileKey(path.join(parent, String(filename)));
					for (const key of records.keys()) {
						if (key === changed || key.startsWith(changed + path.sep)) { schedule(); break; }
					}
				});
				subscription.on('error', () => {
					subscription.close();
					if (parents.get(parent) === subscription) parents.delete(parent);
				});
				parents.set(parent, subscription);
			} catch {
				// Vite's watcher remains authoritative where native watching is unavailable.
			}
		}
		for (const [parent, subscription] of parents) if (!wanted.has(parent)) {
			subscription.close();
			parents.delete(parent);
		}
	}

	function ignored(file) {
		// Keep the same matcher's cwd, glob, function and stats semantics as
		// the installed Chokidar version, including explicit unwatch calls.
		if (typeof watcher._isIgnored !== 'function') return false;
		let stat;
		try { stat = statSync(file); } catch {}
		return watcher._isIgnored(file.replaceAll('\\', '/'), stat);
	}

	function reconcile() {
		pending = undefined;
		if (closed || !active) return;
		subscribe();
		for (const entry of records.values()) {
			if (deferred?.(entry.file) || ignored(entry.file)) continue;
			const current = snapshot(entry.file);
			if (current === undefined || same(entry.value, current)) { entry.waiting = undefined; continue; }
			const atomic = watcher.options?.atomic;
			if (current === null && atomic) {
				const now = Date.now(); // determinism-allow: honor the development watcher's atomic replacement delay.
				if (entry.waiting !== null) { entry.waiting = null; entry.waitingSince = now; }
				const remaining = (typeof atomic === 'number' ? atomic : 100) - (now - entry.waitingSince);
				if (remaining > 0) { retryAfter(remaining); continue; }
			}
			const finish = watcher.options?.awaitWriteFinish;
			if (current !== null && finish) {
				const now = Date.now(); // determinism-allow: honor the development watcher's wall-clock write stability policy.
				if (!same(entry.waiting, current)) { entry.waiting = current; entry.waitingSince = now; }
				if (now - entry.waitingSince < (finish.stabilityThreshold ?? 2000)) {
					retryAfter(finish.pollInterval ?? 100);
					continue;
				}
			}
			entry.waiting = undefined;
			const event = current === null ? 'unlink' : entry.value === null ? 'add' : 'change';
			const args = [watcher.options?.cwd ? path.relative(watcher.options.cwd, entry.file) : entry.file];
			if (current !== null && (watcher.options?.alwaysStat || finish)) {
				try { args.push(statSync(entry.file)); }
				catch { schedule(); continue; }
			}
			entry.value = current;
			entry.synthetic = current;
			// Vite owns invalidation. A delayed notification for this exact
			// revision must not invalidate the graph twice; a later save can.
			dispatch(event, args, current);
			dispatch('all', [event, ...args], current);
		}
	}

	function dispatch(event, args, value) {
		const previous = syntheticDispatch;
		syntheticDispatch = { event, args, value };
		try { watcher.emit(event, ...args); }
		finally { syntheticDispatch = previous; }
	}

	function emit(event, ...args) {
		const frame = syntheticDispatch;
		const own = frame !== null && frame.event === event && args.length === frame.args.length && args.every((arg, index) => arg === frame.args[index]);
		// Consume this call before invoking listeners. A listener's nested
		// backend notification is a different dispatch and must update state.
		if (own) syntheticDispatch = null;
		const type = event === 'all' ? args[0] : event;
		const file = event === 'all' ? args[1] : args[0];
		const entry = ['change', 'add', 'unlink'].includes(type) && typeof file === 'string' && records.get(fileKey(path.resolve(watcher.options?.cwd || '', file)));
		if (!closed && entry && !ignored(entry.file)) {
			const current = snapshot(entry.file);
			if (own) {
				// An outer emit wrapper can deliver a changed revision before it
				// forwards this call. Keep that observation without suppressing
				// either half of our own event/all pair.
				if (current !== undefined && !same(frame.value, current)) entry.value = current;
			} else {
				if (same(entry.synthetic, current)) return false;
				entry.value = current;
				entry.synthetic = undefined;
			}
		}
		return originalEmit.call(this, event, ...args);
	}
	// Filter an exact delayed notification before dispatch, so all listeners
	// see one event regardless of when their plugin registered them.
	watcher.emit = emit;
	subscribe();
	return {
		add(file, observed) {
			if (!file || closed) return;
			const existing = records.get(fileKey(file));
			if (existing) {
				if (observed === changedStartupSource && existing.value) existing.value.revision = observed;
				return;
			}
			records.set(fileKey(file), { file, value: undefined, synthetic: undefined });
			subscribe();
			// No earlier file-backed load was observed for this entry.
			const entry = records.get(fileKey(file));
			entry.value = snapshot(file);
			if (observed && entry.value) entry.value.revision = observed;
		},
		resume(file, observed) {
			const entry = records.get(fileKey(file));
			if (!entry || closed) return;
			if (observed) {
				const current = snapshot(file);
				if (current) entry.value = { ...current, revision: observed };
			}
			schedule();
		},
		activate() { if (!closed) { active = true; reconcile(); } },
		close() {
			if (closed) return;
			closed = true;
			clearImmediate(pending); // determinism-allow: release the development watcher's native immediate.
			clearTimeout(settling); // determinism-allow: release the development watcher's native timer.
			for (const subscription of parents.values()) subscription.close();
			parents.clear();
			if (watcher.emit === emit) watcher.emit = originalEmit;
			records.clear();
		}
	};
}
