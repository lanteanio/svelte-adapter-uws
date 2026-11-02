import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { verifyNativePackage } from '../scripts/check-native-package.js';
import { nativePackageArchiveEntries } from '../scripts/native-package-archive.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const native = { 'package.json': '{"name":"uWebSockets.js","version":"20.69.0"}\n', 'uws.js': 'module.exports = {};\n' };
const accepted = { package: 'https://example.test/', ref: 'native', integrity: 'sha512-accepted', files: Object.fromEntries(Object.entries(native).map(([name, value]) => [name, hash(value)])) };

function checksum(header) { header.fill(32, 148, 156); header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii'); }
function tar(entries) {
	const chunks = [];
	for (const entry of entries) {
		const body = Buffer.from(entry.body ?? ''); const header = Buffer.alloc(512);
		header.write(entry.path, 0, 100); header.write('0000644\0', 100, 8); header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
		header.write((entry.size ?? body.length).toString(8).padStart(11, '0') + '\0', 124, 12); header.write('00000000000\0', 136, 12); header[156] = (entry.type ?? '0').charCodeAt(0); header.write('ustar\0', 257, 6); header.write('00', 263, 2);
		checksum(header); entry.mutate?.(header); chunks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
	}
	return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}
function files() {
	return [
		{ path: 'package/package.json', body: JSON.stringify({ bundleDependencies: ['uWebSockets.js'], optionalDependencies: { 'uWebSockets.js': 'https://example.test/native.tar.gz' } }) },
		{ path: 'package/scripts/uws-accepted.json', body: JSON.stringify(accepted) },
		...Object.entries(native).map(([name, body]) => ({ path: 'package/node_modules/uWebSockets.js/' + name, body }))
	];
}
function pax(key, value) { const payload = key + '=' + value + '\n'; let length = Buffer.byteLength(payload) + 2; while (String(length).length + 1 + Buffer.byteLength(payload) !== length) length = String(length).length + 1 + Buffer.byteLength(payload); return length + ' ' + payload; }
const archive = entries => gzipSync(tar(entries));

describe('native publication archive', () => {
	it('judges the exact packed bytes and refuses changed, missing or added native files', () => {
		expect(verifyNativePackage(archive(files()), accepted)).toEqual({ files: 2 });
		const changed = files(); changed[3].body = 'changed'; expect(() => verifyNativePackage(archive(changed), accepted)).toThrow(/bytes differ/);
		expect(() => verifyNativePackage(archive(files().slice(0, -1)), accepted)).toThrow(/complete accepted/);
		expect(() => verifyNativePackage(archive([...files(), { path: 'package/node_modules/uWebSockets.js/extra', body: 'extra' }]), accepted)).toThrow(/Unexpected bundled/);
		expect(() => verifyNativePackage(archive([...files(), { path: 'package/node_modules/other/index.js', body: 'module.exports = {};' }]), accepted)).toThrow(/Unexpected bundled dependency/);
	});
	it('requires the declaration and matching accepted metadata in the archive', () => {
		const declaration = files(); declaration[0].body = '{}'; expect(() => verifyNativePackage(archive(declaration), accepted)).toThrow(/declaration/);
		const aliasDeclaration = files();
		aliasDeclaration[0].body = JSON.stringify({ bundleDependencies: ['uWebSockets.js'], bundledDependencies: ['other'], optionalDependencies: { 'uWebSockets.js': 'https://example.test/native.tar.gz' } });
		expect(() => verifyNativePackage(archive(aliasDeclaration), accepted)).toThrow(/declaration/);
		const metadata = files(); metadata[1].body = '{}'; expect(() => verifyNativePackage(archive(metadata), accepted)).toThrow(/acceptance metadata/);
	});
	it.each(['1', '2', '5', 'g', 'x', 'L', 'K', '\0'])('refuses unsupported archive entry type %s before trust', type => {
		expect(() => verifyNativePackage(archive([...files(), { path: 'package/other', type }]), accepted)).toThrow(/Only regular-file/);
	});
	it.each(['package/../uws.js', '/package/uws.js', 'package/node_modules./uWebSockets.js/uws.js', 'package/node_m~1/uWebSockets.js/uws.js', 'package/file:stream', 'package/CON', 'package//uws.js', 'package/uws.js/', 'package/file?name', 'package/file|name'])('refuses unsafe path %s', path => {
		expect(() => nativePackageArchiveEntries(archive([{ path }]))).toThrow(/Unsafe tar/);
	});
	it('refuses duplicate, case-alias and file-directory conflicts', () => {
		for (const extra of [{ ...files()[3] }, { path: 'package/Node_Modules/uWebSockets.js/uws.js', body: native['uws.js'] }, { path: 'package/node_modules', body: '' }]) expect(() => verifyNativePackage(archive([...files(), extra]), accepted)).toThrow(/Duplicate or conflicting/);
	});
	it('refuses every extended header, including injected metadata and prefixed PAX paths', () => {
		const path = files().at(-1).path;
		for (const body of [pax('path', path), pax('mtime', '0\n' + pax('path', 'package/elsewhere.js')), pax('path', path) + pax('path', path), '999 path=package/x\n', pax('linkpath', 'package/x')]) {
			expect(() => nativePackageArchiveEntries(archive([{ path: 'PaxHeader', type: 'x', body }, { path: 'package/file' }]))).toThrow(/Only regular-file/);
		}
	});
	it('requires canonical USTAR magic, empty prefix and link fields, and plain file paths', () => {
		for (const mutate of [
			header => header.fill(0, 257, 265),
			header => header.write('xx', 263, 2),
			header => header.write('package/prefix', 345, 155),
			header => header.write('package/target', 157, 100),
			header => { header[499] = 1; },
			header => { header[511] = 1; }
		]) expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) { mutate(header); checksum(header); } }]))).toThrow(/Noncanonical|Only regular-file/);
		expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) { header[8] = 255; checksum(header); } }]))).toThrow(/Noncanonical tar entry path/);
	});
	it.each([
		['mode', 100, 8], ['uid', 108, 8], ['gid', 116, 8], ['size', 124, 12],
		['mtime', 136, 12], ['checksum', 148, 8], ['devmaj', 329, 8], ['devmin', 337, 8]
	])('refuses overflowing base-256 values in the %s numeric field', (_name, offset, width) => {
		expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) {
			header.fill(255, offset, offset + width); header[offset] = 128;
			if (offset !== 148) checksum(header);
		} }]))).toThrow(/numeric encoding/);
	});
	it.each([
		['mode', 100, 8], ['uid', 108, 8], ['gid', 116, 8],
		['mtime', 136, 12], ['devmaj', 329, 8], ['devmin', 337, 8]
	])('accepts omitted portable %s fields but refuses malformed octal values', (_name, offset, width) => {
		expect(nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) {
			header.fill(0, offset, offset + width); checksum(header);
		} }]))).toHaveLength(1);
		for (const value of ['9', '1\0' + '2', '-1', '  ']) {
			expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) {
				header.fill(0, offset, offset + width); header.write(value, offset, width, 'ascii'); checksum(header);
			} }]))).toThrow(/numeric field/);
		}
	});
	it('refuses an unterminated checksum that npm would extend into the type field', () => {
		expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) {
			header.fill(32, 148, 156);
			const sum = header.reduce((total, byte) => total + byte, 0);
			header.write(sum.toString(8).padStart(8, '0'), 148, 8, 'ascii');
		} }]))).toThrow(/checksum field/);
	});
	it('bounds entry sizes and total entry count', () => {
		expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', size: 128 * 1024 * 1024 + 1 }]))).toThrow(/Oversized tar entry/);
		expect(() => nativePackageArchiveEntries(archive(Array.from({ length: 20001 }, (_, index) => ({ path: 'package/files/' + index }))))).toThrow(/Too many/);
	});
	it('refuses bad checksums, ambiguous numeric fields, truncation and trailing data', () => {
		expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) { header[0] ^= 1; } }]))).toThrow(/checksum/);
		expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) { header.write('1\0' + '2'.repeat(10), 124, 12); checksum(header); } }]))).toThrow(/numeric field/);
		expect(() => nativePackageArchiveEntries(archive([{ path: 'package/file', mutate(header) { header[124] = 128; checksum(header); } }]))).toThrow(/numeric encoding/);
		const valid = tar(files()); expect(() => nativePackageArchiveEntries(gzipSync(valid.subarray(0, valid.length - 512)))).toThrow(/tar end/);
		expect(() => nativePackageArchiveEntries(gzipSync(Buffer.concat([valid, Buffer.from('trailing')])))).toThrow(/Truncated tar block/);
	});
});
