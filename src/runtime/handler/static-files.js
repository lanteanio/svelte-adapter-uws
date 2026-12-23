// The files under client/ and prerendered/, and the one copy of their bytes that
// all workers of a cluster read. The primary imports this module too, so it must
// not pull in the handler or the app.

// Substituted by the adapter's build step; a free identifier until then.
/* global STATIC_DOTFILES */
import fs from 'node:fs';
import path from 'node:path';
import { workerData } from 'node:worker_threads';
import { excludedDotPath } from '../utils/dot-path.js';

/** Per-file RAM ceiling for in-memory static caching (4 MiB). Larger assets stream from disk. */
export const MAX_STATIC_MEMORY_FILE_BYTES = 4 * 1024 * 1024;

/** Total RAM ceiling for in-memory static caching (64 MiB). Overflow assets stream from disk. */
export const MAX_STATIC_MEMORY_TOTAL_BYTES = 64 * 1024 * 1024;

/**
 * Normalize a canonical directory path for `visitedDirs` membership checks.
 * Windows filesystems are case-insensitive, so junctions pointing at the same
 * directory with different drive or segment casing collapse to one key.
 * @param {string} p
 * @returns {string}
 */
function dirVisitKey(p) {
	return process.platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Return the POSIX-style relative path of `targetReal` within `rootReal` when
 * `targetReal` is confined to `rootReal` and allowed under `STATIC_DOTFILES`,
 * or `null` if it escapes `rootReal` or targets a dot-excluded path.
 * @param {string} rootReal
 * @param {string} targetReal
 * @returns {string | null}
 */
function confinedRelative(rootReal, targetReal) {
	const rel = path.relative(rootReal, targetReal);
	if (rel !== '' && (rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel))) {
		return null;
	}
	const posixRel = rel.replace(/\\/g, '/');
	if (!STATIC_DOTFILES && posixRel !== '' && excludedDotPath(posixRel)) {
		return null;
	}
	return posixRel;
}

/**
 * Resolve `filePath` to a regular file confined within `rootReal`, or null if
 * missing, a directory/non-file, a broken symlink, pointing outside `rootReal`,
 * or targeting a dot-excluded path when `STATIC_DOTFILES` is disabled.
 * @param {string} filePath
 * @param {string} rootReal
 * @returns {string | null}
 */
export function resolveConfinedFile(filePath, rootReal) {
	let lstat;
	try {
		lstat = fs.lstatSync(filePath);
	} catch {
		return null;
	}
	if (lstat.isSymbolicLink()) {
		let targetReal;
		try {
			targetReal = fs.realpathSync(filePath);
		} catch {
			return null;
		}
		if (confinedRelative(rootReal, targetReal) === null) return null;
		try {
			return fs.statSync(targetReal).isFile() ? targetReal : null;
		} catch {
			return null;
		}
	}
	return lstat.isFile() ? filePath : null;
}

/**
 * Recursively walk a directory and call fn for each confined regular file.
 * Resolves the root once, skips broken, out-of-root, or dot-excluded symlink
 * targets, and tracks every visited real directory globally so symlink cycles,
 * dense cliques, and diamond DAGs run in O(V + E). Real directories are always
 * walked before deferred symlinked directories so a symlink cannot shadow a
 * canonical directory path.
 * @param {string} rootDir
 * @param {(relPath: string, absPath: string, rootReal: string, resolvedPath: string, stat: import('node:fs').Stats) => void} fn
 */
export function walk(rootDir, fn) {
	let rootReal;
	try {
		rootReal = fs.realpathSync(rootDir);
	} catch {
		return;
	}
	let rootStat;
	try {
		rootStat = fs.statSync(rootReal);
	} catch {
		return;
	}
	if (!rootStat.isDirectory()) return;

	/** @type {Set<string>} */
	const visitedDirs = new Set([dirVisitKey(rootReal)]);
	/** @type {{ targetReal: string, rel: string }[]} */
	const deferredSymlinkDirs = [];

	/**
	 * @param {string} dir
	 * @param {string} prefix
	 */
	function visit(dir, prefix) {
		let entries;
		try {
			entries = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const entry of entries) {
			const rel = prefix ? `${prefix}/${entry}` : entry;
			// Dot-segment paths never enter the index, so the request path has
			// nothing to bypass - the cache simply has no entry, and an encoded
			// traversal decodes to a key that is not there. A refused directory is
			// not descended into either, so an unpacked .git is never even read.
			// `.well-known` stays served; excludedDotPath carries the exact rule,
			// and the build warns about every path this skips.
			if (!STATIC_DOTFILES && excludedDotPath(rel)) continue;
			const abs = path.join(dir, entry);
			let lstat;
			try {
				lstat = fs.lstatSync(abs);
			} catch {
				continue;
			}
			if (lstat.isSymbolicLink()) {
				let targetReal;
				try {
					targetReal = fs.realpathSync(abs);
				} catch {
					continue;
				}
				if (confinedRelative(rootReal, targetReal) === null) continue;
				let targetStat;
				try {
					targetStat = fs.statSync(targetReal);
				} catch {
					continue;
				}
				if (targetStat.isDirectory()) {
					deferredSymlinkDirs.push({ targetReal, rel });
				} else if (targetStat.isFile()) {
					fn(rel, abs, rootReal, targetReal, targetStat);
				}
			} else if (lstat.isDirectory()) {
				let dirReal;
				try {
					dirReal = fs.realpathSync(abs);
				} catch {
					continue;
				}
				if (confinedRelative(rootReal, dirReal) === null) continue;
				const key = dirVisitKey(dirReal);
				if (visitedDirs.has(key)) continue;
				visitedDirs.add(key);
				visit(dirReal, rel);
			} else if (lstat.isFile()) {
				fn(rel, abs, rootReal, abs, lstat);
			}
		}
	}

	visit(rootReal, '');
	for (let i = 0; i < deferredSymlinkDirs.length; i++) {
		const { targetReal, rel } = deferredSymlinkDirs[i];
		const key = dirVisitKey(targetReal);
		if (visitedDirs.has(key)) continue;
		visitedDirs.add(key);
		visit(targetReal, rel);
	}
}

/**
 * Read the files a worker holds in memory into one SharedArrayBuffer, within the
 * same limits. The primary calls this before it starts workers and hands them the
 * result; it only saves reads, each worker still decides itself what it serves.
 * @param {string[]} dirs
 * @returns {{ bytes: SharedArrayBuffer, files: Map<string, { offset: number, size: number, mtimeMs: number }> }}
 */
export function shareStaticFiles(dirs) {
	/** @type {Map<string, { offset: number, size: number, mtimeMs: number }>} */
	const files = new Map();
	let total = 0;
	for (const dir of dirs) {
		walk(dir, (_relPath, _absPath, _rootReal, resolvedPath, { size, mtimeMs }) => {
			if (size > MAX_STATIC_MEMORY_FILE_BYTES || total + size > MAX_STATIC_MEMORY_TOTAL_BYTES || files.has(resolvedPath)) return;
			files.set(resolvedPath, { offset: total, size, mtimeMs });
			total += size;
		});
	}
	const bytes = new SharedArrayBuffer(total);
	for (const [file, { offset, size }] of files) {
		let fd = null;
		try {
			fd = fs.openSync(file, 'r');
			// Straight into the shared bytes: a copy each would stay around as garbage.
			if (fs.readSync(fd, Buffer.from(bytes, offset, size), 0, size, 0) !== size) files.delete(file);
		} catch {
			files.delete(file); // left to the workers
		} finally {
			if (fd !== null) fs.closeSync(fd);
		}
	}
	return { bytes, files };
}

/**
 * The content of an indexed file: the copy the workers share, or an own one when
 * there is none or the file changed after the primary read it.
 * @param {string} file
 * @param {import('node:fs').Stats} stat
 * @returns {Buffer}
 */
export function readStaticFile(file, stat) {
	/** @type {ReturnType<typeof shareStaticFiles> | undefined} */
	const shared = workerData?.staticFiles;
	const held = shared?.files.get(file);
	return held !== undefined && held.size === stat.size && held.mtimeMs === stat.mtimeMs
		? Buffer.from(shared.bytes, held.offset, held.size)
		: fs.readFileSync(file);
}
