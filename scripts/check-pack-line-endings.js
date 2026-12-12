#!/usr/bin/env node
/**
 * Refuse to pack a text file whose bytes contain CRLF line endings.
 *
 * The index holds LF (`.gitattributes`: `* text=auto eol=lf`), but npm packs
 * the working copy. A file checked out before that rule existed, or saved by a
 * Windows tool that writes CRLF, keeps CRLF on disk while git reports a clean
 * tree, because git compares the normalized content. The tarball then no
 * longer matches its commit byte for byte.
 *
 *   node scripts/check-pack-line-endings.js            the files `npm pack` would include
 *   node scripts/check-pack-line-endings.js <x.tgz>    the files inside a packed tarball
 *
 * A file counts as text when it contains no NUL byte, the same test git uses.
 * The check reads content only, so a clean LF checkout passes on any OS.
 *
 * @module scripts/check-pack-line-endings
 */
import { isScriptEntry } from './script-entry.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { gunzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @param {Buffer} bytes */
function hasCrlf(bytes) {
	if (bytes.includes(0)) return false;
	return bytes.includes('\r\n');
}

/**
 * The paths `npm pack` would include for the package in `cwd`, without running
 * any lifecycle script.
 *
 * @param {string} cwd
 * @returns {string[]}
 */
export function packFileList(cwd) {
	const args = ['pack', '--dry-run', '--json', '--ignore-scripts'];
	const exec = process.env.npm_execpath;
	const useExec = typeof exec === 'string' && exec.endsWith('.js') && existsSync(exec);
	const result = useExec
		? spawnSync(process.execPath, [exec, ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 })
		// The arguments are fixed literals, so one command string through the
		// shell is safe and resolves npm.cmd on Windows.
		: spawnSync(`npm ${args.join(' ')}`, { cwd, encoding: 'utf8', maxBuffer: 1 << 26, shell: true });
	if (result.error) throw new Error(`could not run npm pack: ${result.error.message}`);
	if (result.status !== 0) throw new Error(`npm pack --dry-run exited ${result.status}: ${result.stderr.trim()}`);
	const records = JSON.parse(result.stdout);
	if (!Array.isArray(records) || records.length !== 1) throw new Error('npm pack --dry-run did not describe exactly one package');
	return records[0].files.map((file) => file.path);
}

/**
 * Packed paths under `cwd` whose content has CRLF line endings.
 *
 * @param {string} cwd
 * @param {string[]} files
 * @returns {string[]}
 */
export function crlfFiles(cwd, files) {
	return files.filter((file) => hasCrlf(readFileSync(join(cwd, file)))).sort();
}

/**
 * Paths inside a gzipped npm tarball whose content has CRLF line endings,
 * reported relative to the `package/` directory npm packs into.
 *
 * @param {Buffer} tgz
 * @returns {string[]}
 */
export function crlfTarballFiles(tgz) {
	const tar = gunzipSync(tgz);
	const found = [];
	let paxPath = null;
	for (let offset = 0; offset + 512 <= tar.length;) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const field = (start, length) => {
			const raw = header.subarray(start, start + length);
			const end = raw.indexOf(0);
			return raw.subarray(0, end < 0 ? length : end).toString('utf8');
		};
		const size = parseInt(field(124, 12).trim() || '0', 8);
		const type = field(156, 1);
		const prefix = field(345, 155);
		const body = tar.subarray(offset + 512, offset + 512 + size);
		if (type === 'x') {
			const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
			paxPath = match === null ? null : match[1];
		} else {
			const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
			paxPath = null;
			if ((type === '0' || type === '') && hasCrlf(body)) found.push(name.replace(/^package\//, ''));
		}
		offset += 512 + Math.ceil(size / 512) * 512;
	}
	return found.sort();
}

function main() {
	const tarball = process.argv[2];
	let found;
	try {
		found = tarball === undefined
			? crlfFiles(root, packFileList(root))
			: crlfTarballFiles(readFileSync(resolve(tarball)));
	} catch (err) {
		console.error(`check-pack-line-endings FAILED: ${err.message}`);
		process.exit(1);
	}
	if (found.length > 0) {
		console.error(`check-pack-line-endings FAILED: ${found.length} packed text file(s) have CRLF line endings:`);
		for (const file of found) console.error(`  ${file}`);
		console.error(
			'Git reports these clean because it compares normalized content, so a plain checkout does not rewrite them.\n' +
			'For each tracked file, delete it and run `git checkout -- <file>` to write it from the LF index;\n' +
			'convert an untracked file to LF. Then pack again.'
		);
		process.exit(1);
	}
	console.log(`check-pack-line-endings: no CRLF in the ${tarball === undefined ? 'files npm would pack' : tarball}`);
}

// Importable for its own test suite; only the CLI invocation runs the check.
if (isScriptEntry(import.meta.url)) main();
