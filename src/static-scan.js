// Build-side mirror of the runtime's index-time dotfile exclusion: collect
// what serving will refuse so the build can say so while the file is still in
// front of the developer, instead of a bare 404 in production. Lives apart
// from build-config.js, which is deliberately filesystem-free.

import fs from 'node:fs';
import path from 'node:path';
import { excludedDotPath } from './runtime/utils/dot-path.js';

/**
 * Dot paths under `dir` that static serving will refuse, `/`-separated and
 * relative to `dir`. A refused DIRECTORY is reported once, as `name/`, and is
 * not descended into - an unpacked `.git` would otherwise enumerate thousands
 * of entries into a warning nobody can read.
 *
 * @param {string} dir
 * @param {boolean} [precompress=true]
 * @returns {string[]}
 */
export function listExcludedDotPaths(dir, precompress = true) {
	/** @type {string[]} */
	const refused = [];
	scan(dir, '', refused, precompress);
	return refused;
}

/**
 * @param {string} dir
 * @param {string} prefix
 * @param {string[]} refused
 * @param {boolean} precompress
 */
function scan(dir, prefix, refused, precompress) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	// Sorted so the warning lists offenders in a stable order across platforms.
	entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const entry of entries) {
		// Mirror serving's own skip: a `.br`/`.gz`/`.zst` file is treated as a
		// precompressed sibling only when precompression is enabled and its
		// uncompressed base file sits beside it, so standalone dot-named
		// archives like `.backup.tar.gz` are still reported.
		if (precompress && entry.isFile() && (
			((entry.name.endsWith('.br') || entry.name.endsWith('.gz')) &&
				fs.statSync(path.join(dir, entry.name.slice(0, -3)), { throwIfNoEntry: false })?.isFile()) ||
			(entry.name.endsWith('.zst') &&
				fs.statSync(path.join(dir, entry.name.slice(0, -4)), { throwIfNoEntry: false })?.isFile())
		)) continue;
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (excludedDotPath(rel)) {
			refused.push(entry.isDirectory() ? `${rel}/` : rel);
			continue;
		}
		if (entry.isDirectory()) scan(path.join(dir, entry.name), rel, refused, precompress);
	}
}
