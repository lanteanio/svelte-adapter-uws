import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const nativeDirectory = fileURLToPath(new URL('../node_modules/uWebSockets.js', import.meta.url));
const acceptedPath = new URL('../scripts/uws-accepted.json', import.meta.url);
const OPEN_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);

/** Read trusted package metadata without evaluating the native dependency. */
export function readAcceptedNativeManifest() {
	return JSON.parse(readFileSync(acceptedPath, 'utf8'));
}

function integrityError(message, cause) {
	return Object.assign(new Error('The bundled uWebSockets.js failed integrity verification: ' + message, { cause }), {
		code: 'ERR_UWS_INTEGRITY'
	});
}

/**
 * Verify the package-local payload before any JavaScript or native code loads.
 * A node_modules ancestor may be a package-manager link; payload entries may not.
 *
 * @param {string} [directory]
 * @param {{ files: Record<string, string> }} [accepted]
 * @returns {{ directory: string, entry: string, version: string }}
 */
export function verifyNativeIntegrity(directory = nativeDirectory, accepted) {
	try {
		// Resolve lexically: a trailing separator must not make lstat follow the payload link.
		directory = resolve(directory);
		if (accepted === undefined) accepted = readAcceptedNativeManifest();
		const expected = accepted?.files;
		if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).length === 0) {
			throw integrityError('accepted file metadata is missing.');
		}
		if (!Object.hasOwn(expected, 'uws.js') || !Object.hasOwn(expected, 'package.json')) {
			throw integrityError('accepted file metadata is missing required entries.');
		}
		if (!lstatSync(directory).isDirectory()) throw integrityError('the payload is not a directory.');
		const names = Object.keys(expected).sort();
		if (JSON.stringify(readdirSync(directory).sort()) !== JSON.stringify(names)) {
			throw integrityError('the payload file set is missing or changed.');
		}
		let packageJsonBytes = null;
		for (const name of names) {
			if (!/^[A-Za-z0-9_.-]+$/.test(name) || name === '.' || name === '..' || !/^[a-f0-9]{64}$/.test(expected[name])) {
				throw integrityError('accepted file metadata is invalid.');
			}
			const path = join(directory, name);
			if (!lstatSync(path).isFile()) throw integrityError('a payload entry is not a regular file: ' + name);
			let bytes;
			const fd = openSync(path, OPEN_NOFOLLOW);
			try {
				if (!fstatSync(fd).isFile()) throw integrityError('a payload entry is not a regular file: ' + name);
				bytes = readFileSync(fd);
			} finally {
				closeSync(fd);
			}
			const digest = createHash('sha256').update(bytes).digest('hex');
			if (digest !== expected[name]) throw integrityError('a payload file changed: ' + name);
			if (name === 'package.json') packageJsonBytes = bytes;
		}
		const pkg = JSON.parse(packageJsonBytes.toString('utf8'));
		return { directory, entry: join(directory, 'uws.js'), version: pkg.version };
	} catch (cause) {
		if (cause?.code === 'ERR_UWS_INTEGRITY') throw cause;
		throw integrityError('the accepted payload could not be read. Reinstall the adapter package.', cause);
	}
}
