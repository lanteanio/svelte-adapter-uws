// Substituted by the adapter's build step; free identifiers until then.
/* global PRECOMPRESS */
/* global STATIC_DOTFILES */
/* global STATIC_LAST_MODIFIED */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPath, prerendered, base } from '../manifest-bridge.js';
import { excludedDotPath } from '../utils/dot-path.js';
import { mimeLookup, mergeStaticHeaders, resolveStaticCacheControl, contentDispositionValue } from '../utils.js';
import { parseRange } from '../utils/byte-range.js';
import { parseHttpDate } from '../utils/http-date.js';
import { negotiateEncoding } from '../utils/content-coding.js';
import { locationTarget } from '../utils/location-target.js';
import { revalidationHeaders } from '../utils/revalidation-headers.js';
import { monotonicNow, now } from '../runtime.js';
import { staticCache, prerenderedDirStyle, decodeCache } from './state.js';
import { onHttpAborted, send400 } from './http-helpers.js';
import { onWritable } from '../utils/writable-wait.js';
import { staticLastModifiedTime } from './static-last-modified.js';

// File extensions that browsers cannot render inline. Serving these with
// Content-Disposition: attachment prompts a download dialog instead of
// showing a blank or error page.
const DOWNLOAD_EXTENSIONS = new Set([
	'.zip', '.tar', '.tgz', '.gz', '.br', '.zst', '.bz2', '.xz', '.7z', '.rar',
	'.exe', '.msi', '.dmg', '.pkg', '.deb', '.rpm', '.apk', '.ipa',
	'.iso', '.img', '.bin'
]);

// Every static representation varies on Accept-Encoding: the coding negotiated
// for one client must never be replayed from a shared cache to another. Also
// written on 304 responses, which update a stored entry and must not erase the
// dimension that entry is keyed on.
const VARY_ON = 'Accept-Encoding';

const NON_ASCII = /[^\x00-\x7f]/;

/** Per-file RAM ceiling for in-memory static caching (4 MiB). Larger assets stream from disk. */
export const MAX_STATIC_MEMORY_FILE_BYTES = 4 * 1024 * 1024;

/** Total RAM ceiling for in-memory static caching per worker (64 MiB). Overflow assets stream from disk. */
export const MAX_STATIC_MEMORY_TOTAL_BYTES = 64 * 1024 * 1024;

let cachedMemoryBytes = 0;

/** Current bytes held in the in-memory static cache. */
export function staticMemoryBytes() {
	return cachedMemoryBytes;
}

/** Reset the tracked in-memory static byte counter (for isolated tests). */
export function resetStaticMemoryBudget() {
	cachedMemoryBytes = 0;
}

/**
 * Compute a SHA-256 base64url digest of a file on disk using a fixed 64 KiB
 * scratch buffer so large disk-backed assets never ingest into heap RAM.
 * @param {string} filePath
 * @returns {string}
 */
function hashFileSync(filePath) {
	const hash = createHash('sha256');
	const scratch = Buffer.allocUnsafe(65536);
	const fd = fs.openSync(filePath, 'r');
	try {
		for (;;) {
			const n = fs.readSync(fd, scratch, 0, scratch.length, null);
			if (n === 0) break;
			hash.update(n === scratch.length ? scratch : scratch.subarray(0, n));
		}
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest('base64url');
}

/**
 * A cached asset. Beyond the identity representation, an entry carries each
 * available content-coding's own validator, response headers and the subset of
 * those headers a 304 repeats, all resolved at index time so the request path
 * only has to pick one of them. Assets that exceed the per-file or total RAM
 * budget leave `buffer` null and stream from `filePath` on demand.
 * @typedef {StaticEntry & {
 *   byteLength: number,
 *   filePath?: string,
 *   hasPercentInName?: boolean,
 *   lastModifiedMs?: number,
 *   lastModified?: string,
 *   revalidationHeaders: [string, string][],
 *   brEtag?: string,
 *   gzEtag?: string,
 *   zstEtag?: string,
 *   brHeaders?: [string, string][],
 *   gzHeaders?: [string, string][],
 *   zstHeaders?: [string, string][],
 *   brRevalidationHeaders?: [string, string][],
 *   gzRevalidationHeaders?: [string, string][],
 *   zstRevalidationHeaders?: [string, string][],
 *   brFilePath?: string,
 *   brByteLength?: number,
 *   gzFilePath?: string,
 *   gzByteLength?: number,
 *   zstBuffer?: Buffer,
 *   zstFilePath?: string,
 *   zstByteLength?: number
 * }} NegotiatedStaticEntry
 */

// This module sits one level below the runtime payload root (in handler/), but
// the client/ and prerendered/ asset directories the build emits live at that
// root next to the entry, so resolve up one level from this file's own location.
const __dirname = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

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
function resolveConfinedFile(filePath, rootReal) {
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
function walk(rootDir, fn) {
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
 * The validator for one content-coding of an asset.
 *
 * A content-coding produces a DISTINCT representation, and distinct
 * representations need distinct validators (RFC 9110 8.8). Sharing the identity
 * ETag across codings makes a compressed copy and an uncompressed copy claim to
 * be the same octets, so a client resuming its compressed download with
 * If-Range gets a match and is handed identity bytes at offsets it computed
 * against the compressed stream - a silently corrupt file. Suffixing the coding
 * keeps each representation independently cacheable and turns a
 * cross-representation If-Range into a mismatch, which is the safe outcome.
 * This is the validator half only: what makes the offsets themselves right is
 * serveStatic cutting the range out of the representation it negotiated.
 *
 * The identity tag is a digest of the bytes served, which makes it strong. A
 * coded tag names the same digest with the coding inside the closing quote and
 * stays weak: the next build's encoder may produce other bytes for it.
 * Immutable assets carry no validator at all.
 *
 * @param {string} baseEtag - the identity ETag, '' for immutable assets
 * @param {'zstd' | 'br' | 'gzip'} encoding
 * @returns {string}
 */
function representationEtag(baseEtag, encoding) {
	if (!baseEtag) return '';
	return `W/${baseEtag.slice(0, -1)}-${encoding}"`;
}

/**
 * Derive the response headers for one content-coding of an asset, once at index
 * time. Only the validator differs from the identity tuples, plus the
 * Content-Encoding that names the coding.
 *
 * `accept-ranges: bytes` is deliberately kept: a byte range is served from
 * whichever representation the request negotiated, so the coded copy really can
 * satisfy one, in its own coordinates.
 *
 * @param {[string, string][]} base - identity tuples, already merged with staticHeaders
 * @param {string} variantEtag - this coding's validator, '' for immutable assets
 * @param {'zstd' | 'br' | 'gzip'} encoding
 * @returns {[string, string][]}
 */
function variantHeaders(base, variantEtag, encoding) {
	/** @type {[string, string][]} */
	const out = [];
	for (let i = 0; i < base.length; i++) {
		if (base[i][0] === 'etag') {
			out.push(['etag', variantEtag]);
			continue;
		}
		out.push([base[i][0], base[i][1]]);
	}
	out.push(['content-encoding', encoding]);
	return out;
}

// Only generated clean-path aliases need ownership metadata. If a real name
// is indexed later, remove its alias and the alias's redirect style together;
// otherwise a decomposed directory could make a real composed file redirect.
/** @type {Map<string, { entry: NegotiatedStaticEntry, directory: boolean }>} */
const cleanAliases = new Map();

/** @param {string} name */
function removeCleanAlias(name) {
	const previous = cleanAliases.get(name);
	if (previous !== undefined) {
		const key = previous.directory ? name + '/' : name;
		if (staticCache.get(key) === previous.entry) {
			staticCache.delete(key);
			reclaimDisplacedMemory(key, previous.entry);
		}
		if (previous.directory) prerenderedDirStyle.delete(name);
		cleanAliases.delete(name);
	}
}

/**
 * Register a prerendered page's canonical clean path and optional NFC alias.
 * @param {string} name - bare directory path, or canonical file-style path
 * @param {NegotiatedStaticEntry} entry
 * @param {boolean} directory
 */
function cacheCleanPath(name, entry, directory) {
	removeCleanAlias(name);
	// A literal file from the client directory owns its path in either indexing order.
	if (staticCache.has(name) || staticCache.has(name + '/')) return;
	staticCache.set(directory ? name + '/' : name, entry);
	cleanAliases.set(name, { entry, directory });
	if (directory) prerenderedDirStyle.add(name);

	const composed = name.normalize('NFC');
	if (composed === name || !NON_ASCII.test(composed) ||
		staticCache.has(composed) || staticCache.has(composed + '/') ||
		prerenderedDirStyle.has(composed)) return;
	staticCache.set(directory ? composed + '/' : composed, entry);
	if (directory) prerenderedDirStyle.add(composed);
	cleanAliases.set(composed, { entry, directory });
}

/**
 * Total RAM bytes held directly by a static cache entry's in-memory buffers.
 * @param {NegotiatedStaticEntry} entry
 * @returns {number}
 */
function entryMemoryBytes(entry) {
	return (entry.buffer ? entry.buffer.byteLength : 0) +
		(entry.brBuffer ? entry.brBuffer.byteLength : 0) +
		(entry.gzBuffer ? entry.gzBuffer.byteLength : 0) +
		(entry.zstBuffer ? entry.zstBuffer.byteLength : 0);
}

/**
 * Release RAM budget accounted to `displaced` if no other key in `staticCache`
 * still references the same entry.
 * @param {string} key
 * @param {NegotiatedStaticEntry | undefined} displaced
 */
function reclaimDisplacedMemory(key, displaced) {
	if (displaced === undefined) return;
	for (const [k, v] of staticCache) {
		if (k !== key && v === displaced) return;
	}
	cachedMemoryBytes = Math.max(0, cachedMemoryBytes - entryMemoryBytes(displaced));
}

/**
 * Load a directory into the static cache.
 * @param {string} dir
 * @param {string} urlPrefix
 * @param {boolean} immutable
 * @param {Record<string, string> | null} [staticHeaders] - app-configured
 *   headers merged into every static (and prerendered) response. See
 *   `mergeStaticHeaders`; reserved transfer/caching headers are never
 *   overridden.
 * @param {{ pattern: string, cacheControl: string }[] | null} [staticCacheControl]
 *   prevalidated path-specific cache policies, resolved once per file.
 * @param {{ maxFileBytes?: number, maxTotalBytes?: number } | null} [memoryLimits]
 *   optional per-file and total RAM ceilings (defaults: 4 MiB / 64 MiB).
 */
export function cacheDir(dir, urlPrefix, immutable, staticHeaders = null, staticCacheControl = null, memoryLimits = null) {
	const maxFileBytes = memoryLimits?.maxFileBytes ?? MAX_STATIC_MEMORY_FILE_BYTES;
	const maxTotalBytes = memoryLimits?.maxTotalBytes ?? MAX_STATIC_MEMORY_TOTAL_BYTES;
	// The directory walker starts below base; appPath still includes it.
	const immutablePrefix = `${appPath.slice(base.length)}/immutable/`;
	walk(dir, (relPath, absPath, rootReal, resolvedPath, stat) => {
		if (PRECOMPRESS && (
			((relPath.endsWith('.br') || relPath.endsWith('.gz')) && resolveConfinedFile(absPath.slice(0, -3), rootReal) !== null) ||
			(relPath.endsWith('.zst') && resolveConfinedFile(absPath.slice(0, -4), rootReal) !== null)
		)) return;

		const urlPath = `${urlPrefix}/${relPath}`;
		reclaimDisplacedMemory(urlPath, staticCache.get(urlPath));
		const contentType = mimeLookup(relPath);
		const fitsMemory = stat.size <= maxFileBytes && cachedMemoryBytes + stat.size <= maxTotalBytes;
		/** @type {Buffer | null} */
		const buffer = fitsMemory ? fs.readFileSync(resolvedPath) : null;
		const byteLength = buffer !== null ? buffer.byteLength : stat.size;
		if (buffer !== null) cachedMemoryBytes += buffer.byteLength;

		/** @type {[string, string][]} */
		const headers = [
			['x-content-type-options', 'nosniff'],
			['vary', VARY_ON],
			['accept-ranges', 'bytes']
		];
		let etag = '';
		let lastModifiedMs;
		let lastModified;
		if (immutable && relPath.startsWith(immutablePrefix)) {
			headers.push(['cache-control', 'public, max-age=31536000, immutable']);
		} else {
			// Hash the indexed bytes once (streaming in 64 KiB chunks when disk-backed).
			etag = '"' + (buffer !== null
				? createHash('sha256').update(buffer).digest('base64url')
				: hashFileSync(resolvedPath)) + '"';
			// A future or pre-1900 file time cannot supply an HTTP date. Keep
			// the ETag, but omit Last-Modified and ignore date preconditions.
			if (STATIC_LAST_MODIFIED) lastModifiedMs = staticLastModifiedTime(stat.mtimeMs, now());
			if (lastModifiedMs !== undefined) {
				lastModified = new Date(lastModifiedMs).toUTCString(); // determinism-allow: formats a held file time
			}
			const configuredCacheControl = resolveStaticCacheControl(relPath, staticCacheControl);
			headers.push(
				['cache-control', configuredCacheControl || 'no-cache'],
				['etag', etag]
			);
			if (lastModified !== undefined) headers.push(['last-modified', lastModified]);
		}

		const ext = path.extname(relPath).toLowerCase();
		if (DOWNLOAD_EXTENSIONS.has(ext)) {
			headers.push(['content-disposition', contentDispositionValue(path.basename(relPath))]);
		}

		const merged = mergeStaticHeaders(headers, staticHeaders);
		/** @type {NegotiatedStaticEntry} */
		const entry = {
			buffer,
			byteLength,
			filePath: buffer === null ? resolvedPath : undefined,
			contentType,
			etag,
			hasPercentInName: urlPath.includes('%'),
			lastModifiedMs,
			lastModified,
			headers: merged,
			revalidationHeaders: revalidationHeaders(merged)
		};

		if (PRECOMPRESS) {
			const brPath = resolveConfinedFile(absPath + '.br', rootReal);
			const gzPath = resolveConfinedFile(absPath + '.gz', rootReal);
			const zstPath = resolveConfinedFile(absPath + '.zst', rootReal);
			if (brPath !== null) {
				const brSize = fs.statSync(brPath).size;
				if (brSize < byteLength) {
					if (brSize <= maxFileBytes && cachedMemoryBytes + brSize <= maxTotalBytes) {
						const brBuf = fs.readFileSync(brPath);
						if (brBuf.byteLength < byteLength) {
							entry.brBuffer = brBuf;
							cachedMemoryBytes += brBuf.byteLength;
						}
					} else {
						entry.brFilePath = brPath;
						entry.brByteLength = brSize;
					}
				}
			}
			if (gzPath !== null) {
				const gzSize = fs.statSync(gzPath).size;
				if (gzSize < byteLength) {
					if (gzSize <= maxFileBytes && cachedMemoryBytes + gzSize <= maxTotalBytes) {
						const gzBuf = fs.readFileSync(gzPath);
						if (gzBuf.byteLength < byteLength) {
							entry.gzBuffer = gzBuf;
							cachedMemoryBytes += gzBuf.byteLength;
						}
					} else {
						entry.gzFilePath = gzPath;
						entry.gzByteLength = gzSize;
					}
				}
			}
			if (zstPath !== null) {
				const zstSize = fs.statSync(zstPath).size;
				if (zstSize < byteLength) {
					if (zstSize <= maxFileBytes && cachedMemoryBytes + zstSize <= maxTotalBytes) {
						const zstBuf = fs.readFileSync(zstPath);
						if (zstBuf.byteLength < byteLength) {
							entry.zstBuffer = zstBuf;
							cachedMemoryBytes += zstBuf.byteLength;
						}
					} else {
						entry.zstFilePath = zstPath;
						entry.zstByteLength = zstSize;
					}
				}
			}
			// Bake each available coding's validator and headers now, beside the
			// buffer or disk path they belong to: serving a coded response then
			// costs the same single tuple loop identity costs, and a conditional
			// request compares against a string that already exists.
			if (entry.brBuffer || entry.brFilePath) {
				entry.brEtag = representationEtag(etag, 'br');
				entry.brHeaders = variantHeaders(entry.headers, entry.brEtag, 'br');
				entry.brRevalidationHeaders = revalidationHeaders(entry.brHeaders);
			}
			if (entry.gzBuffer || entry.gzFilePath) {
				entry.gzEtag = representationEtag(etag, 'gzip');
				entry.gzHeaders = variantHeaders(entry.headers, entry.gzEtag, 'gzip');
				entry.gzRevalidationHeaders = revalidationHeaders(entry.gzHeaders);
			}
			if (entry.zstBuffer || entry.zstFilePath) {
				entry.zstEtag = representationEtag(etag, 'zstd');
				entry.zstHeaders = variantHeaders(entry.headers, entry.zstEtag, 'zstd');
				entry.zstRevalidationHeaders = revalidationHeaders(entry.zstHeaders);
			}
		}

		removeCleanAlias(urlPath);
		staticCache.set(urlPath, entry);
		// Also under its composed form, as SvelteKit's Node adapter keys its
		// files: a name written decomposed, as some macOS tools write it, is found
		// for the composed spelling a browser sends. Never over a key a file
		// already holds, and a file's own name replaces such an alias, so a name
		// that normalizes onto another file's never shadows it. Only a composed
		// form that is still not ASCII: a target is ASCII, so such an alias is
		// reached through its encoded spelling alone, and a name that composes
		// to plain ASCII (a Kelvin sign) is not served for a target that is not
		// its name.
		const composed = urlPath.normalize('NFC');
		if (composed !== urlPath && NON_ASCII.test(composed) && !staticCache.has(composed)) staticCache.set(composed, entry);

		// Prerendered pages: register clean pathname aliases for the static fast
		// path and tryPrerendered().
		//
		// SvelteKit writes directory-style output (about/index.html) when
		// trailingSlash is 'always', and file-style (about.html) otherwise.
		// builder.prerendered.paths always lists "/about" (no trailing slash).
		//
		// For directory-style pages we register the trailing-slash form in
		// staticCache (served on the fast path) and track the bare path in
		// prerenderedDirStyle so tryPrerendered() can redirect /about -> /about/.
		// For file-style pages we register the bare path (no trailing slash).
		if (!immutable) {
			if (relPath === 'index.html') {
				if (urlPrefix) {
					// Base root with non-empty base: /base/ is canonical
					cacheCleanPath(urlPrefix, entry, true);
				} else {
					// Site root: / is already canonical
					cacheCleanPath('/', entry, false);
				}
			} else if (relPath.endsWith('/index.html')) {
				// Directory-style: trailing slash is canonical
				const cleanPath = `${urlPrefix}/${relPath.slice(0, -'/index.html'.length)}`;
				cacheCleanPath(cleanPath, entry, true);
			} else if (relPath.endsWith('.html')) {
				// File-style: bare path is canonical
				cacheCleanPath(`${urlPrefix}/${relPath.slice(0, -'.html'.length)}`, entry, false);
			}
		}
	});
}

export const clientDir = path.join(__dirname, 'client');

export const prerenderedDir = path.join(__dirname, 'prerendered');

export const _t_static = monotonicNow();

/**
 * Whether an ETag list header names `tag`, by OPAQUE EQUALITY. `*` matches any
 * existing representation. The coded validators are weak, and strict strong
 * comparison would answer 412 to a client echoing the exact validator the
 * server handed it. The weak spelling of a strong tag is accepted too: earlier
 * releases issued it for the same bytes, and a proxy that compresses a response
 * weakens the tag it passes on. The list splits on commas, which no issued
 * validator can contain.
 *
 * @param {string} header
 * @param {string} tag - a validator this lane issued, or empty for immutable assets
 * @returns {boolean}
 */
function etagListHas(header, tag) {
	if (header === '*') return true;
	if (!tag) return false;
	let start = 0;
	while (start < header.length) {
		let comma = header.indexOf(',', start);
		if (comma === -1) comma = header.length;
		const held = header.slice(start, comma).trim();
		if (held === tag || (tag[0] === '"' && held === 'W/' + tag)) return true;
		start = comma + 1;
	}
	return false;
}

/**
 * If-None-Match uses weak comparison: only the quoted opaque tag matters.
 * The common echoed validator avoids list parsing. Walk quoted members on the
 * list path because a different valid opaque tag can itself contain commas.
 * If-Match retains the independent exact-issued-validator policy above.
 * @param {string} header
 * @param {string} tag
 * @returns {boolean}
 */
function weakEtagListHas(header, tag) {
	if (header === '*') return true;
	if (!tag) return false;
	if (header === tag) return true;
	const opaque = tag.startsWith('W/') ? tag.slice(2) : tag;
	if (header === opaque) return true;
	let start = 0;
	while (start < header.length) {
		while (header[start] === ' ' || header[start] === '\t' || header[start] === ',') start++;
		if (header.startsWith('W/', start)) start += 2;
		if (header[start] !== '"') return false;
		const end = header.indexOf('"', start + 1);
		if (end === -1) return false;
		let next = end + 1;
		while (header[next] === ' ' || header[next] === '\t') next++;
		if (next < header.length && header[next] !== ',') return false;
		if (header.slice(start, end + 1) === opaque) return true;
		start = next + 1;
	}
	return false;
}

/**
 * Compare two validators with RFC 9110's STRONG comparison function: equal,
 * and neither one weak.
 *
 * `If-Range` is the one precondition that requires it. The client is asking to
 * splice bytes onto a prefix it already holds, so the question is not 'is this
 * the same resource' but 'is this the same OCTETS' - and a weak validator
 * answers only the first. Two representations that differ can legitimately
 * share one, which is what makes weak tags right for cache revalidation and
 * unusable here: splicing across a weak match produces a corrupt body under a
 * 206 that says it is fine.
 *
 * The identity validator is strong and resumes. A coded one is weak, and an
 * `If-Range` carrying it falls through to the full representation, as a
 * malformed or multi-range header does.
 * A plain `Range` with no `If-Range` is unaffected: it makes no consistency
 * claim to break, and it is what a resuming download manager actually sends.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function strongMatch(a, b) {
	if (!a || !b) return false;
	if (a.startsWith('W/') || b.startsWith('W/')) return false;
	return a === b;
}

/**
 * Evaluate the request's preconditions against an existing entry, in the RFC's
 * order (RFC 9110 13.2.2): If-Match first, If-Unmodified-Since only in its
 * absence, then If-None-Match, then If-Modified-Since only when no entity
 * validator was sent - so a failed If-Match is never converted into a 304 by
 * a validator later in the chain.
 *
 * If-Match compares against ANY validator the lane issued for this asset
 * (identity, br, gzip): the client may hold whichever representation an
 * earlier negotiation gave it, and which one this request would select is a
 * property of today's Accept-Encoding, not of what the client holds.
 * If-None-Match weakly compares the SELECTED representation's validator, as
 * the existing 304 did - a 304 updates a stored response, so it must validate
 * the representation this request would receive. Both take the list form and
 * `*`. An unparseable date is an ignored header, never a refusal, and dates
 * compare at the whole-second precision HTTP dates carry.
 *
 * Pure and exported for the case table. Immutable assets carry no ETag or
 * Last-Modified, but wildcard conditions still test their existence. A
 * specific entity-tag cannot match an entry that carries no validator.
 *
 * @param {NegotiatedStaticEntry} entry
 * @param {string} repEtag - the selected representation's validator
 * @param {string} ifMatch
 * @param {string} ifUnmodifiedSince
 * @param {string} ifNoneMatch
 * @param {string} ifModifiedSince
 * @returns {0 | 304 | 412} 0 = serve
 */
export function staticPreconditions(entry, repEtag, ifMatch, ifUnmodifiedSince, ifNoneMatch, ifModifiedSince) {
	if (ifMatch !== '') {
		const held = etagListHas(ifMatch, entry.etag) ||
			(entry.zstEtag !== undefined && etagListHas(ifMatch, entry.zstEtag)) ||
			(entry.brEtag !== undefined && etagListHas(ifMatch, entry.brEtag)) ||
			(entry.gzEtag !== undefined && etagListHas(ifMatch, entry.gzEtag));
		if (!held) return 412;
	} else if (ifUnmodifiedSince !== '' && entry.lastModifiedMs !== undefined) {
		const t = ifUnmodifiedSince === entry.lastModified ? entry.lastModifiedMs : parseHttpDate(ifUnmodifiedSince);
		if (!Number.isNaN(t) && entry.lastModifiedMs > t) return 412;
	}
	if (ifNoneMatch !== '') {
		if (weakEtagListHas(ifNoneMatch, repEtag)) return 304;
	} else if (ifModifiedSince !== '' && entry.lastModifiedMs !== undefined) {
		const t = ifModifiedSince === entry.lastModified ? entry.lastModifiedMs : parseHttpDate(ifModifiedSince);
		if (!Number.isNaN(t) && entry.lastModifiedMs <= t) return 304;
	}
	return 0;
}

// Small bodies keep the single-call path. Large bodies stay in the shared
// static cache while each socket advances its own write offset; tryEnd never
// copies the unsent remainder into a per-connection native buffer.
// Bounded memory takes precedence over HTTP/1.1 pipelining: if another request
// is parsed while tryEnd is pending, uWS closes the connection and may truncate
// this response. Non-pipelined clients retain complete delivery.
const STATIC_BACKPRESSURE_THRESHOLD = 64 * 1024;

/** @param {import('uWebSockets.js').HttpResponse} res @param {Buffer} body */
function endStaticBody(res, body) {
	if (body.byteLength <= STATIC_BACKPRESSURE_THRESHOLD) {
		res.end(body);
		return;
	}
	const total = body.byteLength;
	/** @type {Buffer | null} */
	let pending = body;
	onHttpAborted(res, () => { pending = null; });
	const [, done] = res.tryEnd(body, total);
	if (done || pending === null) {
		pending = null;
		return;
	}
	onWritable(res, (offset) => {
		if (pending === null) return true;
		let writable = false;
		res.cork(() => {
			if (pending === null) {
				writable = true;
				return;
			}
			const [ok, finished] = res.tryEnd(pending.subarray(offset), total);
			writable = ok || pending === null;
			if (finished) pending = null;
		});
		return writable;
	});
}

/**
 * Stream a disk-backed static asset (or byte range) in 64 KiB chunks with uWS
 * backpressure and abort-safe file descriptor cleanup.
 *
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {string} status
 * @param {string} contentType
 * @param {[string, string][]} headers
 * @param {string | null} contentRange
 * @param {string} filePath
 * @param {number} start
 * @param {number} end
 */
function streamDiskStatic(res, status, contentType, headers, contentRange, filePath, start, end) {
	const total = end >= start ? end - start + 1 : 0;
	if (total === 0) {
		res.cork(() => {
			res.writeStatus(status);
			res.writeHeader('content-type', contentType);
			if (contentRange !== null) res.writeHeader('content-range', contentRange);
			for (let i = 0; i < headers.length; i++) res.writeHeader(headers[i][0], headers[i][1]);
			res.end();
		});
		return;
	}

	/** @type {number | null} */
	let fd = null;
	const firstLen = Math.min(total, STATIC_BACKPRESSURE_THRESHOLD);
	const firstBuf = Buffer.allocUnsafe(firstLen);
	let firstRead = 0;
	try {
		fd = fs.openSync(filePath, 'r');
		firstRead = fs.readSync(fd, firstBuf, 0, firstLen, start);
	} catch {
		if (fd !== null) {
			try { fs.closeSync(fd); } catch {}
			fd = null;
		}
		res.cork(() => {
			res.writeStatus('500 Internal Server Error');
			res.end();
		});
		return;
	}
	if (firstRead <= 0) {
		try { fs.closeSync(fd); } catch {}
		fd = null;
		res.cork(() => {
			res.writeStatus('500 Internal Server Error');
			res.end();
		});
		return;
	}

	const firstSlice = firstRead < firstLen ? firstBuf.subarray(0, firstRead) : firstBuf;
	let aborted = false;
	let done = false;
	let ended = false;
	let written = 0;
	/** @type {Buffer | null} */
	let pending = null;
	let pendingStart = 0;
	/** @type {import('node:fs').ReadStream | null} */
	let stream = null;

	function closeFd() {
		if (fd !== null) {
			const toClose = fd;
			fd = null;
			try { fs.closeSync(toClose); } catch {}
		}
	}

	onHttpAborted(res, () => {
		aborted = true;
		pending = null;
		if (stream !== null) stream.destroy();
		else closeFd();
	});

	let firstOk = false;
	let firstFinished = false;
	res.cork(() => {
		if (aborted) return;
		res.writeStatus(status);
		res.writeHeader('content-type', contentType);
		if (contentRange !== null) res.writeHeader('content-range', contentRange);
		for (let i = 0; i < headers.length; i++) res.writeHeader(headers[i][0], headers[i][1]);
		const pair = res.tryEnd(firstSlice, total);
		firstOk = pair[0];
		firstFinished = pair[1];
	});

	if (aborted || firstFinished) {
		done = true;
		closeFd();
		return;
	}

	const moreOnDisk = firstRead < total;
	if (!moreOnDisk) closeFd();

	function installWritableHandler() {
		onWritable(res, (offset) => {
			if (aborted || done || pending === null) return true;
			let wOk = false;
			let wDone = false;
			res.cork(() => {
				if (aborted || pending === null) {
					wOk = true;
					return;
				}
				const delta = offset - pendingStart;
				const tail = delta > 0 ? pending.subarray(delta) : pending;
				const pair = res.tryEnd(tail, total);
				wOk = pair[0];
				wDone = pair[1];
			});
			if (aborted || wDone) {
				done = true;
				pending = null;
				if (stream !== null) stream.destroy();
				else closeFd();
				return true;
			}
			if (wOk) {
				written = pendingStart + pending.byteLength;
				pending = null;
				if (stream === null) {
					if (moreOnDisk && written < total) startTailStream();
					else if (written < total && !aborted) res.cork(() => { if (!aborted) res.close(); });
				} else if (ended) {
					if (written < total && !aborted) res.cork(() => { if (!aborted) res.close(); });
				} else {
					stream.resume();
				}
				return true;
			}
			return false;
		});
	}

	function startTailStream() {
		if (aborted || done || fd === null) return;
		const ownedFd = fd;
		fd = null;
		// Pieces of one size: uWS reports a last one under 16 KiB as sent even
		// when the socket is full, and then closes a slow client before it is out.
		const rest = total - firstRead;
		stream = fs.createReadStream(filePath, {
			fd: ownedFd,
			start: start + firstRead,
			end,
			autoClose: true,
			highWaterMark: Math.ceil(rest / Math.ceil(rest / STATIC_BACKPRESSURE_THRESHOLD))
		});

		stream.on('data', (chunk) => {
			if (aborted || done) {
				stream?.destroy();
				return;
			}
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			if (buf.byteLength === 0) return;
			const remaining = total - written;
			if (remaining <= 0) {
				done = true;
				stream?.destroy();
				return;
			}
			const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
			let ok = false;
			let finished = false;
			res.cork(() => {
				if (aborted) return;
				const pair = res.tryEnd(slice, total);
				ok = pair[0];
				finished = pair[1];
			});
			if (aborted || finished) {
				done = true;
				stream?.destroy();
				return;
			}
			if (ok) {
				written += slice.byteLength;
				return;
			}
			stream?.pause();
			pending = slice;
			pendingStart = written;
			installWritableHandler();
		});

		stream.on('end', () => {
			ended = true;
			if (aborted || done) return;
			if (pending === null && written < total) {
				res.cork(() => { if (!aborted) res.close(); });
			}
		});

		stream.on('error', () => {
			if (aborted || done) return;
			done = true;
			pending = null;
			res.cork(() => { if (!aborted) res.close(); });
		});
	}

	if (firstOk) {
		written = firstRead;
		if (moreOnDisk) startTailStream();
		else if (!aborted) res.cork(() => { if (!aborted) res.close(); });
		return;
	}

	pending = firstSlice;
	pendingStart = 0;
	installWritableHandler();
}

/**
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {NegotiatedStaticEntry} entry
 * @param {string} acceptEncoding
 * @param {string} ifNoneMatch
 * @param {boolean} headOnly
 * @param {string} [rangeHeader]
 * @param {string} [ifRangeHeader]
 * @param {string} [ifMatch]
 * @param {string} [ifUnmodifiedSince]
 * @param {string} [ifModifiedSince]
 */
export function serveStatic(res, entry, acceptEncoding, ifNoneMatch, headOnly = false, rangeHeader = '', ifRangeHeader = '', ifMatch = '', ifUnmodifiedSince = '', ifModifiedSince = '') {
	// Negotiation runs FIRST and everything downstream is expressed in the
	// chosen representation's own terms. A content-coding is a distinct
	// representation with its own octet sequence, so the validator compared, the
	// offsets a range names, the total length quoted in Content-Range and the
	// bytes written all have to come from the same one. Measuring a range
	// against the identity file while a coded body was negotiated - which is
	// what a resuming download manager asks for, usually without If-Range -
	// hands back a slice of a representation the client never held: no status
	// code reports it and nothing on the wire catches it, the saved file is just
	// wrong. The choice honours the header's weights (negotiateEncoding), so a
	// coding the client refused with `q=0` is never the one selected.
	let headers = entry.headers;
	let revalidation = entry.revalidationHeaders;
	/** @type {Buffer | null} */
	let body = entry.buffer;
	/** @type {string | undefined} */
	let repFilePath = entry.filePath;
	let repSize = body !== null ? body.byteLength : entry.byteLength;
	let repEtag = entry.etag;
	const encoding = negotiateEncoding(
		acceptEncoding,
		entry.brBuffer !== undefined || entry.brFilePath !== undefined,
		entry.gzBuffer !== undefined || entry.gzFilePath !== undefined,
		entry.zstBuffer !== undefined || entry.zstFilePath !== undefined
	);
	if (encoding === 'zstd') {
		headers = /** @type {[string, string][]} */ (entry.zstHeaders);
		revalidation = /** @type {[string, string][]} */ (entry.zstRevalidationHeaders);
		body = entry.zstBuffer ?? null;
		repFilePath = entry.zstFilePath;
		repSize = body !== null ? body.byteLength : /** @type {number} */ (entry.zstByteLength);
		repEtag = /** @type {string} */ (entry.zstEtag);
	} else if (encoding === 'br') {
		headers = /** @type {[string, string][]} */ (entry.brHeaders);
		revalidation = /** @type {[string, string][]} */ (entry.brRevalidationHeaders);
		body = entry.brBuffer ?? null;
		repFilePath = entry.brFilePath;
		repSize = body !== null ? body.byteLength : /** @type {number} */ (entry.brByteLength);
		repEtag = /** @type {string} */ (entry.brEtag);
	} else if (encoding === 'gzip') {
		headers = /** @type {[string, string][]} */ (entry.gzHeaders);
		revalidation = /** @type {[string, string][]} */ (entry.gzRevalidationHeaders);
		body = entry.gzBuffer ?? null;
		repFilePath = entry.gzFilePath;
		repSize = body !== null ? body.byteLength : /** @type {number} */ (entry.gzByteLength);
		repEtag = /** @type {string} */ (entry.gzEtag);
	}

	// Preconditions are evaluated before Range (RFC 9110 13.2.1), in the
	// RFC's own order and against the validator of the representation this
	// request would actually receive - matching the identity ETag for a
	// client that negotiated brotli would answer 304 for bytes that client
	// never held. Immutable assets carry no validator, but a wildcard still
	// tests their existence and must run through the same precedence rules.
	if (ifNoneMatch !== '' || ifMatch !== '' || ifUnmodifiedSince !== '' || ifModifiedSince !== '') {
		const verdict = staticPreconditions(entry, repEtag, ifMatch, ifUnmodifiedSince, ifNoneMatch, ifModifiedSince);
		if (verdict === 412) {
			// The precondition the caller staked the request on does not hold.
			// Minimal on purpose: a 412 updates no stored response.
			res.cork(() => {
				res.writeStatus('412 Precondition Failed');
				res.end();
			});
			return;
		}
		if (verdict === 304) {
			res.cork(() => {
				res.writeStatus('304 Not Modified');
				// A 304 repeats the header set the 200 would have carried, less the
				// fields that describe the body it does not have (RFC 9110 15.4.5),
				// baked per representation at index time. The validator and Vary
				// name WHICH stored representation was validated - without them a
				// shared cache can attach the 304 to the wrong variant and hand a
				// coded body to a client that asked for identity - Cache-Control
				// names the policy it is stored under, and the app-configured
				// headers ride along, since a client that revalidates on every
				// navigation would otherwise see its transport-security and
				// content-security policy only once.
				for (let i = 0; i < revalidation.length; i++) {
					res.writeHeader(revalidation[i][0], revalidation[i][1]);
				}
				// No length: Content-Length on a 304 may only name the 200's
				// content length (RFC 9110 8.6), and `end()` would write a zero.
				res.endWithoutBody();
			});
			return;
		}
	}

	// An immutable asset (_app/immutable/*) has no validator and needs none: its
	// URL names its content, so every range of it belongs to the same file. Media
	// imported through Vite lives there, and a player can only seek when its
	// ranges are honoured. An If-Range has nothing to compare with there and gets
	// the whole file, as does a range the file cannot satisfy. Multi-range (bytes=0-499,600-700) is not supported - RFC 9110
	// lets a server ignore multiple ranges and respond with the full content. A
	// Range header that cannot be honoured (malformed, multi-range, stale
	// If-Range) falls through to a normal negotiated 200 rather than costing the
	// client its compression.
	/** @type {{ start: number, end: number } | null | false} */
	let range = false;
	if (rangeHeader && (!ifRangeHeader || strongMatch(ifRangeHeader, repEtag)) && !rangeHeader.includes(',')) {
		range = parseRange(rangeHeader, repSize);
		if (range === null && !repEtag) range = false;
	}

	if (range === null) {
		// Syntactically valid but unsatisfiable against the representation this
		// request selected - a start past its end, or a zero-length suffix
		// (`bytes=-0`) - so that representation's length is the one to quote.
		res.cork(() => {
			res.writeStatus('416 Range Not Satisfiable');
			res.writeHeader('content-range', `bytes */${repSize}`);
			res.end();
		});
		return;
	}

	if (range !== false) {
		// Valid range - partial content cut from the selected representation, in
		// that representation's coordinates. `headers` already carries its
		// validator and, for a coded one, its content-encoding, so the client can
		// see which octet sequence these offsets belong to.
		const { start, end } = range;
		const sliceLength = end - start + 1;
		const contentRange = `bytes ${start}-${end}/${repSize}`;
		if (body === null) {
			if (headOnly) {
				res.cork(() => {
					res.writeStatus('206 Partial Content');
					res.writeHeader('content-type', entry.contentType);
					res.writeHeader('content-range', contentRange);
					for (let i = 0; i < headers.length; i++) res.writeHeader(headers[i][0], headers[i][1]);
					res.endWithoutBody(sliceLength);
				});
				return;
			}
			streamDiskStatic(res, '206 Partial Content', entry.contentType, headers, contentRange, /** @type {string} */ (repFilePath), start, end);
			return;
		}
		const slice = body.subarray(start, end + 1);
		res.cork(() => {
			res.writeStatus('206 Partial Content');
			res.writeHeader('content-type', entry.contentType);
			res.writeHeader('content-range', contentRange);
			for (let i = 0; i < headers.length; i++) {
				res.writeHeader(headers[i][0], headers[i][1]);
			}
			if (headOnly) res.endWithoutBody(slice.byteLength);
			else endStaticBody(res, slice);
		});
		return;
	}

	if (body === null) {
		if (headOnly) {
			res.cork(() => {
				res.writeStatus('200 OK');
				res.writeHeader('content-type', entry.contentType);
				for (let i = 0; i < headers.length; i++) res.writeHeader(headers[i][0], headers[i][1]);
				res.endWithoutBody(repSize);
			});
			return;
		}
		streamDiskStatic(res, '200 OK', entry.contentType, headers, null, /** @type {string} */ (repFilePath), 0, repSize - 1);
		return;
	}

	res.cork(() => {
		res.writeStatus('200 OK');
		res.writeHeader('content-type', entry.contentType);
		// Pre-computed [key, value] tuples for the representation being served -
		// no Object.entries() allocation and no content-encoding branch per
		// request, and the validator written here is that representation's own.
		for (let i = 0; i < headers.length; i++) {
			res.writeHeader(headers[i][0], headers[i][1]);
		}
		if (headOnly) {
			res.endWithoutBody(body.byteLength);
		} else {
			endStaticBody(res, body);
		}
	});
}

// Bounded cache for decoded URI pathnames. Avoids repeated decoding
// calls for the same encoded path. Evicts the oldest insertion (FIFO); a cache hit does not refresh it.
export const DECODE_CACHE_MAX = 256;

/**
 * Decode a URI-encoded pathname, returning a cached result when available.
 * Returns null if the pathname is malformed (invalid percent-encoding).
 * @param {string} pathname
 * @returns {string | null}
 */
function decodePath(pathname) {
	if (!pathname.includes('%')) return pathname;
	let result = decodeCache.get(pathname);
	if (result !== undefined) return result;
	try {
		// A quoted slash must remain inside its segment. Other quoted
		// characters belong to the decoded filename.
		result = decodeURIComponent(pathname.replace(/%(2f)/gi, '%25$1'));
	} catch {
		result = null;
	}
	if (decodeCache.size >= DECODE_CACHE_MAX) {
		decodeCache.delete(decodeCache.keys().next().value);
	}
	decodeCache.set(pathname, result);
	return result;
}

/**
 * Whether tryPrerendered() answers this target: a page, its redirect or a 400.
 * Its span has to begin before it does.
 * @param {string} pathname
 */
export function answersPrerendered(pathname) {
	const decoded = decodePath(pathname);
	const target = decoded ?? pathname;
	return (prerendered.has(target) && (prerenderedDirStyle.has(target) || staticCache.has(target)))
		|| prerendered.has(target.endsWith('/') ? target.slice(0, -1) : target + '/')
		|| (decoded === null && !staticCache.has(pathname));
}

/**
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {string} pathname
 * @param {string} search
 * @param {string} acceptEncoding
 * @param {string} ifNoneMatch
 * @param {boolean} headOnly
 * @param {string} [rangeHeader]
 * @param {string} [ifRangeHeader]
 * @param {string} [ifMatch]
 * @param {string} [ifUnmodifiedSince]
 * @param {string} [ifModifiedSince]
 * @returns {boolean}
 */
export function tryPrerendered(res, pathname, search, acceptEncoding, ifNoneMatch, headOnly = false, rangeHeader = '', ifRangeHeader = '', ifMatch = '', ifUnmodifiedSince = '', ifModifiedSince = '') {
	const decoded = decodePath(pathname);
	const target = decoded ?? pathname;

	if (prerendered.has(target)) {
		// Directory-style page: bare path is not canonical, redirect to trailing slash
		if (prerenderedDirStyle.has(target)) {
			const location = locationTarget(target + '/', search);
			res.cork(() => {
				res.writeStatus('308 Permanent Redirect');
				res.writeHeader('location', location);
				res.end();
			});
			return true;
		}
		const entry = staticCache.get(target);
		if (entry) {
			serveStatic(res, entry, acceptEncoding, ifNoneMatch, headOnly, rangeHeader, ifRangeHeader, ifMatch, ifUnmodifiedSince, ifModifiedSince);
			return true;
		}
	}

	// Check the alternate trailing-slash form
	const alt = target.endsWith('/') ? target.slice(0, -1) : target + '/';
	if (prerendered.has(alt)) {
		// Request has trailing slash, prerendered path doesn't - if the prerendered
		// path is directory-style, the trailing-slash form is canonical: serve it
		if (prerenderedDirStyle.has(alt) && target.endsWith('/')) {
			const entry = staticCache.get(target);
			if (entry) {
				serveStatic(res, entry, acceptEncoding, ifNoneMatch, headOnly, rangeHeader, ifRangeHeader, ifMatch, ifUnmodifiedSince, ifModifiedSince);
				return true;
			}
		}
		// Otherwise redirect to the prerendered path (the canonical form),
		// percent-encoded: the lookup matched on the decoded spelling, and a
		// header carries the string's raw UTF-8 bytes.
		const location = locationTarget(alt, search);
		res.cork(() => {
			res.writeStatus('308 Permanent Redirect');
			res.writeHeader('location', location);
			res.end();
		});
		return true;
	}

	if (decoded === null) {
		// A literal static file with a bare `%` (for example `50%off.png`)
		// is served on the static lane below rather than rejected as a bad escape.
		if (staticCache.has(pathname)) return false;
		send400(res, headOnly);
		return true;
	}

	return false;
}

/**
 * The static file a percent-encoded target names, for a file whose name a
 * browser encodes - a space, a non-ASCII letter. The fast path matches the
 * target as sent against the file's own name, which the encoded spelling
 * never is, and the raw bytes of a non-ASCII name are refused as a target.
 *
 * Use the same single decode as prerendered pages. A quoted slash stays
 * inside its original segment.
 *
 * @param {string} pathname  a target carrying a `%`
 * @returns {NegotiatedStaticEntry | undefined}
 */
export function encodedStaticEntry(pathname) {
	const name = decodePath(pathname);
	return name === null || name === pathname ? undefined : staticCache.get(name);
}
