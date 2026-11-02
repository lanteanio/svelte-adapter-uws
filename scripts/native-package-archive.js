import { gunzipSync } from 'node:zlib';

export const MAX_NATIVE_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_ENTRY_BYTES = 128 * 1024 * 1024;
const MAX_ENTRIES = 20000;

function octal(bytes, allowEmpty = false) {
	// npm omits portable ownership fields and treats empty device fields as zero.
	if (allowEmpty && bytes.every(byte => byte === 0)) return 0;
	if (bytes.some(byte => byte >= 128)) throw new Error('Unsupported tar numeric encoding.');
	const match = /^ *([0-7]+)[\0 ]*$/.exec(bytes.toString('ascii'));
	if (match === null) throw new Error('Invalid tar numeric field.');
	const number = parseInt(match[1], 8);
	if (!Number.isSafeInteger(number)) throw new Error('Oversized tar numeric field.');
	return number;
}

function entryPath(bytes) {
	const end = bytes.indexOf(0);
	if (end < 1 || bytes.subarray(end).some(byte => byte !== 0) || bytes.subarray(0, end).some(byte => byte < 32 || byte > 126)) {
		throw new Error('Noncanonical tar entry path.');
	}
	const value = bytes.subarray(0, end).toString('ascii');
	if (/[\\:|<>?*"]/.test(value) || value.endsWith('/')) throw new Error('Unsafe tar entry path.');
	const parts = value.split('/');
	if (parts[0] !== 'package' || parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) || /~[0-9]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
		throw new Error('Unsafe tar entry path.');
	}
	return value;
}

/**
 * Read the bounded, regular-file USTAR format emitted for this npm package.
 * Extended headers, prefixes, links, directories and alternate encodings are
 * refused throughout the archive rather than interpreted independently of npm.
 *
 * @param {Buffer} tgz
 * @returns {{ path: string, body: Buffer, directory: false }[]}
 */
export function nativePackageArchiveEntries(tgz) {
	if (tgz.length > MAX_NATIVE_ARCHIVE_BYTES) throw new Error('Oversized compressed native archive.');
	const tar = gunzipSync(tgz, { maxOutputLength: MAX_NATIVE_ARCHIVE_BYTES });
	if (tar.length % 512 !== 0) throw new Error('Truncated tar block.');
	const entries = [];
	const seen = new Set();
	const ancestors = new Set();
	let count = 0;
	let ended = false;
	for (let offset = 0; offset + 512 <= tar.length;) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every(byte => byte === 0)) {
			if (tar.length - offset < 1024 || tar.subarray(offset).some(byte => byte !== 0)) throw new Error('Unexpected data after tar end.');
			ended = true;
			break;
		}
		if (++count > MAX_ENTRIES) throw new Error('Too many tar entries.');
		const checksumBytes = header.subarray(148, 156);
		const checksum = octal(checksumBytes);
		if (!/^[0-7]{6}(?:\0 | \0)$/.test(checksumBytes.toString('ascii'))) throw new Error('Noncanonical tar checksum field.');
		let actualChecksum = 0;
		for (let index = 0; index < 512; index++) actualChecksum += index >= 148 && index < 156 ? 32 : header[index];
		if (checksum !== actualChecksum) throw new Error('Invalid tar header checksum.');
		if (!header.subarray(257, 265).equals(Buffer.from('ustar\x0000', 'ascii')) || header.subarray(345).some(byte => byte !== 0)) {
			throw new Error('Noncanonical USTAR header or prefix.');
		}
		if (header[156] !== 48 || header.subarray(157, 257).some(byte => byte !== 0)) {
			throw new Error('Only regular-file tar entries without links or extended headers are permitted.');
		}
		for (const [offset, width] of [[100, 8], [108, 8], [116, 8], [136, 12], [329, 8], [337, 8]]) {
			octal(header.subarray(offset, offset + width), true);
		}
		const path = entryPath(header.subarray(0, 100));
		const size = octal(header.subarray(124, 136));
		if (size > MAX_ENTRY_BYTES) throw new Error('Oversized tar entry.');
		const end = offset + 512 + size;
		const next = offset + 512 + Math.ceil(size / 512) * 512;
		if (end > tar.length || next > tar.length || tar.subarray(end, next).some(byte => byte !== 0)) throw new Error('Truncated or ambiguous tar entry.');
		const key = path.toLowerCase();
		if (seen.has(key) || ancestors.has(key)) throw new Error('Duplicate or conflicting tar entry path.');
		const parts = key.split('/');
		for (let index = 1; index < parts.length; index++) {
			const ancestor = parts.slice(0, index).join('/');
			if (seen.has(ancestor)) throw new Error('A tar file is used as a directory.');
			ancestors.add(ancestor);
		}
		seen.add(key);
		entries.push({ path, body: tar.subarray(offset + 512, end), directory: false });
		offset = next;
	}
	if (!ended) throw new Error('Missing tar end marker.');
	return entries;
}
