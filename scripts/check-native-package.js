import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { MAX_NATIVE_ARCHIVE_BYTES, nativePackageArchiveEntries } from './native-package-archive.js';

const accepted = JSON.parse(readFileSync(new URL('./uws-accepted.json', import.meta.url), 'utf8'));
const NATIVE_ROOT = 'package/node_modules/uWebSockets.js';

/**
 * Verify the native payload inside the exact archive selected for publication.
 * @param {Buffer} tgz
 * @param {{ files: Record<string, string> }} [record]
 */
export function verifyNativePackage(tgz, record = accepted) {
	const entries = nativePackageArchiveEntries(tgz);
	const native = new Map();
	let manifest;
	let metadata;
	for (const entry of entries) {
		if (entry.path === 'package/package.json' && !entry.directory) manifest = JSON.parse(entry.body.toString('utf8'));
		if (entry.path === 'package/scripts/uws-accepted.json' && !entry.directory) metadata = JSON.parse(entry.body.toString('utf8'));
		if (entry.path.toLowerCase() === 'package/npm-shrinkwrap.json') throw new Error('The library archive must not freeze its dependency tree.');
		const lower = entry.path.toLowerCase();
		if (lower === 'package/node_modules') {
			if (!entry.directory || entry.path !== 'package/node_modules') throw new Error('Invalid bundled node_modules directory.');
			continue;
		}
		if (lower === NATIVE_ROOT.toLowerCase()) {
			if (!entry.directory || entry.path !== NATIVE_ROOT) throw new Error('Invalid native payload directory.');
			continue;
		}
		if (lower.startsWith('package/node_modules/') && !lower.startsWith(NATIVE_ROOT.toLowerCase() + '/')) {
			throw new Error('Unexpected bundled dependency entry: ' + entry.path);
		}
		if (!lower.startsWith(NATIVE_ROOT.toLowerCase() + '/')) continue;
		const name = entry.path.slice(NATIVE_ROOT.length + 1);
		if (entry.directory || entry.path !== NATIVE_ROOT + '/' + name || name.includes('/') || !Object.hasOwn(record.files, name)) throw new Error('Unexpected bundled native entry: ' + name);
		const digest = createHash('sha256').update(entry.body).digest('hex');
		if (digest !== record.files[name]) throw new Error('Bundled native bytes differ: ' + name);
		native.set(name, digest);
	}
	if (JSON.stringify(manifest?.bundleDependencies) !== JSON.stringify(['uWebSockets.js']) || manifest?.bundledDependencies !== undefined) throw new Error('The native bundle declaration differs.');
	// The packed manifest declares the accepted version; the bundle is its only payload source.
	if (manifest?.optionalDependencies?.['uWebSockets.js'] !== String(record.ref).replace(/^v/, '')) throw new Error('The native acquisition identity differs.');
	if (JSON.stringify(metadata) !== JSON.stringify(record)) throw new Error('The packed native acceptance metadata differs.');
	if (native.size !== Object.keys(record.files).length) throw new Error('The complete accepted native payload is missing.');
	return { files: native.size };
}

function main() {
	if (!process.argv[2]) throw new Error('Pass the exact publication tarball.');
	const path = resolve(process.argv[2]);
	const info = statSync(path);
	if (!info.isFile() || info.size > MAX_NATIVE_ARCHIVE_BYTES) throw new Error('Publication archive is not a bounded regular file.');
	const result = verifyNativePackage(readFileSync(path));
	console.log('check-native-package: verified ' + result.files + ' accepted native files.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { main(); } catch (error) {
		console.error('check-native-package FAILED: ' + error.message);
		process.exitCode = 1;
	}
}
