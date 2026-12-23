import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ADAPTER_ERROR_IDS, adapterErrorMessage } from './runtime/error-registry.js';

/**
 * The `npm install` argument for the adapter's pinned uWebSockets.js, derived
 * from its own optionalDependencies - a single source of truth, so a pin bump
 * can never leave an install hint pointing at a stale tag. Every user-facing
 * message that tells someone how to install the addon goes through here.
 *
 * @param {{ optionalDependencies?: Record<string, string> } | undefined} pkg
 *   the adapter's parsed package.json (or undefined if it could not be read)
 * @returns {string | null} e.g. an exact GitHub HTTPS archive URL, or
 *   null when package metadata cannot supply an exact ref
 */
export function uwsInstallSpec(pkg) {
	const spec = pkg && pkg.optionalDependencies && pkg.optionalDependencies['uWebSockets.js'];
	if (typeof spec !== 'string' || !spec) return null;
	if (/^https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/v\d+\.\d+\.\d+\.tar\.gz$/.test(spec)) {
		return spec;
	}
	// Retain bounded support for metadata from older published adapter versions.
	if (/^(?:github:)?uNetworking\/uWebSockets\.js#v\d+\.\d+\.\d+$/.test(spec)) {
		const installSpec = spec.replace(/^github:/, '');
		return installSpec;
	}
	return null;
}

/**
 * @param {{ optionalDependencies?: Record<string, string> } | undefined} pkg
 * @returns {string}
 */
export function uwsRecovery(pkg) {
	const hint = uwsInstallSpec(pkg);
	return hint
		? 'npm install ' + hint
		: 'Reinstall svelte-adapter-uws so its package metadata is available.';
}

/** Whether the default addon has a binary for this target. */
function defaultHasBinary(platform, arch, abi) {
	return ['127', '137', '147'].includes(abi) &&
		(arch === 'x64' ? ['linux', 'darwin', 'win32'] : arch === 'arm64' ? ['linux', 'darwin'] : []).includes(platform);
}

/**
 * What has to change when installing the same addon again cannot help.
 *
 * @param {unknown} cause what the native loader threw
 * @param {string | undefined} [bun] the running Bun version, if it is Bun
 * @returns {string | null} null when an install may be the answer
 */
export function nativeLoadAction(cause, bun = process.versions.bun) {
	if (bun) return 'uWebSockets.js does not load in Bun. Run this with Node, or use svelte-adapter-bunserve.';
	const text = cause instanceof Error ? cause.message : String(cause ?? '');
	const glibc = /GLIBC_([\d.]+)' not found/.exec(text);
	if (glibc) return `Use a system with glibc ${glibc[1]} or newer, such as the image node:22-trixie-slim.`;
	if (text.includes('ld-linux-')) return 'uWebSockets.js has no binary for musl. Use a glibc image such as node:22-trixie-slim instead of Alpine.';
	const binary = /Cannot find module '[^']*uws_([a-z0-9]+)_([a-z0-9]+)_(\d+)\.node'/.exec(text);
	// An app can pin an older addon that does not know its Node version yet.
	if (binary && !defaultHasBinary(binary[1], binary[2], binary[3])) {
		return `The installed uWebSockets.js has no binary for Node ABI ${binary[3]} on ${binary[1]} ${binary[2]}. ` +
			'The default has them for Node 22, 24 and 26 on Linux and macOS (x64, arm64) and on x64 Windows.';
	}
	return null;
}

/**
 * Build the "uWebSockets.js failed to load" error message with the action that
 * fits the native loader's error, and that error itself.
 *
 * @param {{ optionalDependencies?: Record<string, string> } | undefined} pkg
 *   the adapter's parsed package.json (or undefined if it could not be read)
 * @param {unknown} [cause]
 * @returns {string}
 */
export function uwsLoadErrorMessage(pkg, cause) {
	const detail = cause instanceof Error && cause.message
		? '\nNative loader cause: ' + cause.message
		: '';
	const action = nativeLoadAction(cause);
	const install = (cause instanceof Error && cause.message.includes("Cannot find module 'uWebSockets.js'")
		? 'Add it to the package.json of the application. In a workspace that is the package that runs the server, not the root:\n'
		: 'Check your chosen addon version or install the default in your application:\n') +
		'  ' + uwsRecovery(pkg) + '\n\n' +
		'If GitHub is unavailable, use svelte-adapter-ws. ' +
		'The default Linux addon requires glibc >= 2.38. ';
	return adapterErrorMessage(ADAPTER_ERROR_IDS.NATIVE_LOAD,
		` Node ${process.version} (ABI ${process.versions.modules}) on ${process.platform} ${process.arch}.\n` +
		(action ? action + '\n\n' : install) +
		'Check the install with svelte-adapter-uws-preflight (npm exec, pnpm exec, yarn or bunx).' +
		detail
	);
}

/**
 * Best-effort read of the adapter's own package.json, for the install hint.
 * Returns undefined if it cannot be read or parsed.
 * @returns {{ optionalDependencies?: Record<string, string> } | undefined}
 */
export function readAdapterPackageJson() {
	try {
		return JSON.parse(
			readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
		);
	} catch {
		return undefined;
	}
}
