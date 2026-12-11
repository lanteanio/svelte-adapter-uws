import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ADAPTER_ERROR_IDS, adapterErrorMessage } from './runtime/error-registry.js';

const UWS_ARCHIVE_PREFIX = 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/';

/**
 * The `npm install` argument for the adapter's pinned uWebSockets.js, derived
 * from its own optionalDependencies - a single source of truth, so a pin bump
 * can never leave an install hint pointing at a stale tag. Every user-facing
 * message that tells someone how to install the addon goes through here.
 *
 * @param {{ optionalDependencies?: Record<string, string>, bundleDependencies?: string[] } | undefined} pkg
 *   the adapter's parsed package.json (or undefined if it could not be read)
 * @returns {string | null} e.g. an exact GitHub HTTPS archive URL, or
 *   null when package metadata cannot supply an exact ref
 */
export function uwsInstallSpec(pkg) {
	const spec = pkg && pkg.optionalDependencies && pkg.optionalDependencies['uWebSockets.js'];
	if (typeof spec !== 'string' || !spec) return null;
	// A bundled release declares the accepted version; its install spec is the
	// release archive that version was accepted from.
	if (/^\d+\.\d+\.\d+$/.test(spec)) return UWS_ARCHIVE_PREFIX + 'v' + spec + '.tar.gz';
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
 * The next step when the native payload cannot be used. A bundle that fails
 * its check is restored by reinstalling the adapter. An install without the
 * bundle (a git or linked install, or a package manager that drops bundled
 * dependencies) needs the accepted archive next to the adapter, where the
 * loader finds it and checks it file by file.
 *
 * @param {{ optionalDependencies?: Record<string, string>, bundleDependencies?: string[] } | undefined} pkg
 * @param {unknown} [cause] the loader error, when there is one
 * @returns {string[]} one instruction per line
 */
export function uwsRecovery(pkg, cause) {
	const installHint = uwsInstallSpec(pkg);
	const bundled = Array.isArray(pkg?.bundleDependencies) && pkg.bundleDependencies.includes('uWebSockets.js');
	const code = /** @type {{ code?: unknown, payloadSource?: unknown, sourceCheckout?: unknown, adapterRoot?: unknown } | null} */ (cause !== null && typeof cause === 'object' ? cause : null);
	if (code?.code === 'ERR_UWS_MISSING' && code.sourceCheckout === true) {
		return ['This svelte-adapter-uws is a source checkout without its dependencies. Run npm ci in ' + String(code.adapterRoot) + '.'];
	}
	const withoutBundle = code?.code === 'ERR_UWS_MISSING' || code?.payloadSource === 'resolved';
	const ref = installHint?.match(/(v\d+\.\d+\.\d+)(?:\.tar\.gz)?$/)?.[1];
	if (bundled && !withoutBundle) {
		return ['Reinstall svelte-adapter-uws to restore its accepted native bundle' + (ref ? ' (' + ref + ')' : '') + '.'];
	}
	if (installHint === null) {
		return ['Reinstall svelte-adapter-uws so its package metadata is available, then use the exact native-addon command from Version compatibility.'];
	}
	if (!bundled) return ['npm install ' + installHint];
	return [
		'This install has no native bundle (a git or linked install, or yarn berry). Install the accepted payload next to the adapter:',
		'  npm install ' + installHint,
		'With yarn berry, add "resolutions": { "uWebSockets.js": "' + installHint + '" } to package.json and run yarn install.'
	];
}

/**
 * Build the "uWebSockets.js failed to load" error message with the exact
 * recovery spec and the native loader's original diagnostic.
 *
 * @param {{ optionalDependencies?: Record<string, string>, bundleDependencies?: string[] } | undefined} pkg
 *   the adapter's parsed package.json (or undefined if it could not be read)
 * @param {unknown} [cause]
 * @returns {string}
 */
export function uwsLoadErrorMessage(pkg, cause) {
	const recovery = uwsRecovery(pkg, cause).map((line) => '  ' + line + '\n').join('');
	const detail = cause instanceof Error && cause.message
		? '\nNative loader cause: ' + cause.message
		: '';
	return (
		adapterErrorMessage(ADAPTER_ERROR_IDS.NATIVE_LOAD, ' Make sure it is installed:\n' +
		recovery + '\n' +
		'The prebuilt Linux addon requires glibc >= 2.38; musl-based distributions ' +
		'are unsupported. The installed addon must also include a binary for this ' +
		'Node ABI and CPU architecture. Check the install with svelte-adapter-uws-preflight ' +
		'(npm exec, pnpm exec, yarn or bunx).' +
		detail)
	);
}

/**
 * Best-effort read of the adapter's own package.json, for the install hint.
 * Returns undefined if it cannot be read or parsed.
 * @returns {{ optionalDependencies?: Record<string, string>, bundleDependencies?: string[] } | undefined}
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
