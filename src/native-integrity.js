import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const nativeDirectory = fileURLToPath(new URL('../node_modules/uWebSockets.js', import.meta.url));
const acceptedPath = new URL('../scripts/uws-accepted.json', import.meta.url);
const OPEN_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
const BUNDLED_SUBJECT = 'The bundled uWebSockets.js failed integrity verification: ';

/** Read trusted package metadata without evaluating the native dependency. */
export function readAcceptedNativeManifest() {
	return JSON.parse(readFileSync(acceptedPath, 'utf8'));
}

function integrityError(message, cause) {
	return Object.assign(new Error(BUNDLED_SUBJECT + message, { cause }), {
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

/**
 * Find the payload the adapter loads and verify it before anything evaluates.
 * The package-local bundle is used whenever it exists, and a bundle that fails
 * the check is refused without looking further. An install that has no bundle
 * (a git or linked install, or a package manager that drops bundled
 * dependencies) loads the uWebSockets.js that resolves from this package
 * instead, under the same per-file check against the accepted record.
 *
 * @param {{ bundled?: string, resolveInstalled?: () => string | null, accepted?: { files: Record<string, string> } }} [options]
 * @returns {{ directory: string, entry: string, version: string, source: 'bundle' | 'resolved' }}
 */
export function resolveNativePayload({ bundled = nativeDirectory, resolveInstalled = resolveInstalledPayload, accepted } = {}) {
	if (pathPresent(bundled)) return { ...verifyNativeIntegrity(bundled, accepted), source: 'bundle' };
	const directory = resolveInstalled();
	if (directory === null) {
		const root = packageRoot();
		throw Object.assign(new Error('svelte-adapter-uws has no native bundle, and no uWebSockets.js resolves from it.'), {
			code: 'ERR_UWS_MISSING',
			adapterRoot: root,
			// A package outside any node_modules is a source checkout (a linked or
			// directory install): its own install provides the payload.
			sourceCheckout: !root.split(sep).includes('node_modules')
		});
	}
	try {
		return { ...verifyNativeIntegrity(directory, accepted), source: 'resolved' };
	} catch (error) {
		if (error?.code !== 'ERR_UWS_INTEGRITY') throw error;
		const reason = error.message.slice(BUNDLED_SUBJECT.length).replace(/ Reinstall the adapter package\.$/, '');
		throw Object.assign(new Error('The uWebSockets.js at ' + directory + ' failed integrity verification: ' + reason, { cause: error.cause }), {
			code: 'ERR_UWS_INTEGRITY',
			payloadSource: 'resolved',
			payloadPath: directory
		});
	}
}

/** The real path of this package, as Node module lookup sees it. */
function packageRoot() {
	return realpathSync(fileURLToPath(new URL('..', import.meta.url)));
}

/** @param {string} path */
function pathPresent(path) {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		return error?.code !== 'ENOENT';
	}
}

/**
 * The uWebSockets.js that Node module lookup reaches from this package: the
 * first node_modules/uWebSockets.js among the ancestors of its real path,
 * found on disk without requiring anything.
 *
 * @returns {string | null} the real directory, or null when none exists
 */
function resolveInstalledPayload() {
	let directory = packageRoot();
	for (;;) {
		const candidate = join(directory, 'node_modules', 'uWebSockets.js');
		if (basename(directory) !== 'node_modules' && pathPresent(candidate)) {
			try {
				return realpathSync(candidate);
			} catch {
				// A dangling link: the check that follows refuses it by this path.
				return candidate;
			}
		}
		const parent = dirname(directory);
		if (parent === directory) return null;
		directory = parent;
	}
}
