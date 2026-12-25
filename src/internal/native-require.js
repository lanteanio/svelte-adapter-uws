import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const addon = 'uWebSockets.js';

// npm can install the adapter's default under the adapter even when the
// application requests a different release. Prefer that explicit choice.
// Anchor lookup to the install, never to the server's working directory.
function nativeRequire() {
	const adapter = createRequire(import.meta.url);
	const path = fileURLToPath(import.meta.url);
	const modules = path.indexOf(sep + 'node_modules' + sep);
	const pnp = process.versions.pnp && adapter('pnpapi');
	const root = pnp
		? pnp.getPackageInformation(pnp.topLevel)?.packageLocation
		: modules === -1 ? null : path.slice(0, modules + 1);
	if (!root) return adapter;
	const manifest = join(root, 'package.json');
	if (!existsSync(manifest)) return adapter;
	const pkg = JSON.parse(readFileSync(manifest, 'utf8').trimStart());
	if (!pkg.dependencies?.[addon] && !pkg.optionalDependencies?.[addon] && !pkg.devDependencies?.[addon]) {
		return adapter;
	}

	const app = createRequire(manifest);
	try {
		app.resolve(addon);
		return app;
	} catch (error) {
		// An omitted dev or optional dependency can leave only the default.
		if (error.code !== 'MODULE_NOT_FOUND' || pkg.dependencies?.[addon] ||
			existsSync(join(root, 'node_modules', addon))) throw error;
		return adapter;
	}
}

export function loadNative() {
	return nativeRequire()(addon);
}

// The oldest release the adapter supports.
const oldest = [20, 69, 0];

/** What to say about an addon that loads but is older than the adapter supports, or null. */
export function oldNativeNotice(version) {
	const parts = String(version).split('.').map(Number);
	const at = oldest.findIndex((part, index) => parts[index] !== part);
	if (at === -1 || !(parts[at] < oldest[at])) return null;
	return `${version} is older than ${oldest.join('.')}, the oldest version the adapter supports. ` +
		'Remove uWebSockets.js from the package.json of the application to use the default, or install a newer one.';
}

// Exercise the same native entry as the server. Upstream does not export
// ./package.json, so read the version alongside the resolved entry point.
export function probeNativeVersion() {
	const require = nativeRequire();
	require(addon);
	const manifest = join(dirname(require.resolve(addon)), 'package.json');
	return JSON.parse(readFileSync(manifest, 'utf8')).version;
}
