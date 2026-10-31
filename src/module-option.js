import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * The SvelteKit import aliases a module option can be written with: `$lib`
 * where the app's Kit version has it, every `alias` entry, and the directory
 * their targets resolve from.
 *
 * @typedef {{ lib?: string | null, alias?: Record<string, string> | null, base?: string | null }} KitAliases
 */

// What Vite tries for an import without an extension, or of a directory.
const MODULE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx', '.json'];

const kind = (file) => {
	try { return statSync(file).isDirectory() ? 'directory' : 'file'; } catch { return null; }
};

// The module file an aliased path names, completed as Vite completes an
// import before it looks into a directory: the path itself, then the path
// with an extension. A directory, or a path that names nothing, is returned
// as it is: the resolver that imports it decides, Vite's for the plugin,
// with package entries and index files, and esbuild's in the fallback.
function moduleFile(file) {
	if (kind(file) === 'file') return file;
	for (const extension of MODULE_EXTENSIONS) if (kind(file + extension) === 'file') return file + extension;
	return file;
}

const posix = (value) => value.replaceAll('\\', '/');

/**
 * Resolve a module option (`websocket.handler`, `websocket.metrics`) written
 * with a SvelteKit alias to an absolute path, matching the alias the way
 * SvelteKit configures Vite: `$lib` and a plain key match the key itself and
 * any path below it, a `key/*` entry matches only paths below `key`, and a
 * plain key that also has a `key/*` entry matches only itself. Alias targets
 * resolve from `kit.base`, the directory SvelteKit resolves them from: the
 * working directory on SvelteKit 2, the Vite root on SvelteKit 3. The result
 * is completed to a module file as Vite completes an import. Returns null
 * when no alias matches, leaving the caller's own base directory in charge.
 *
 * @param {string} specifier
 * @param {KitAliases | null | undefined} kit
 * @returns {string | null}
 */
export function resolveAliasedModule(specifier, kit) {
	if (typeof specifier !== 'string' || !kit) return null;
	const base = kit.base || process.cwd();
	/** @type {Array<[string, string]>} */
	const entries = [];
	if (typeof kit.lib === 'string' && kit.lib) entries.push(['$lib', kit.lib]);
	const alias = kit.alias && typeof kit.alias === 'object' ? kit.alias : {};
	for (const [key, value] of Object.entries(alias)) {
		if (typeof value === 'string') entries.push([key, value]);
	}
	for (const [key, rawTarget] of entries) {
		const posixTarget = posix(rawTarget);
		const target = path.resolve(base, posixTarget.endsWith('/*') ? posixTarget.slice(0, -2) : posixTarget);
		if (key.endsWith('/*')) {
			const prefix = key.slice(0, -2) + '/';
			if (specifier.startsWith(prefix) && specifier.length > prefix.length) {
				return moduleFile(path.resolve(target, specifier.slice(prefix.length)));
			}
			continue;
		}
		if (specifier === key) return moduleFile(target);
		if (key !== '$lib' && Object.hasOwn(alias, key + '/*')) continue;
		if (specifier.startsWith(key + '/')) return moduleFile(path.resolve(target, specifier.slice(key.length + 1)));
	}
	return null;
}

/**
 * The aliases a SvelteKit configuration declares, for {@link resolveAliasedModule}.
 * SvelteKit 3 configuration is flat, has no `$lib`, and resolves alias targets
 * from the Vite root; SvelteKit 2 resolves them from the working directory.
 *
 * @param {Record<string, any> | null | undefined} config - Kit 2's `kit` object, or Kit 3's flat configuration
 * @param {boolean} flat
 * @param {string} [viteRoot] - the Vite root, where SvelteKit 3 resolves alias targets from
 * @returns {KitAliases}
 */
export function kitAliases(config, flat, viteRoot) {
	return {
		lib: flat ? null : (config?.files?.lib || 'src/lib'),
		alias: config?.alias ?? null,
		base: flat ? (viteRoot || process.cwd()) : process.cwd()
	};
}

/**
 * The warning for a module option the adapter's esbuild fallback bundles from
 * a directory whose package.json has `exports` or `module`: esbuild takes
 * the index file or `main`, while the routes, which Vite resolves, may import
 * another file, a second instance of the handler in production. Null when the
 * option names a file or a plain directory.
 *
 * @param {string} option - the option's name, for the message
 * @param {string | null | undefined} file - the path the option resolved to
 * @returns {string | null}
 */
export function directoryOptionWarning(option, file) {
	if (!file || kind(file) !== 'directory') return null;
	let manifest;
	try { manifest = JSON.parse(readFileSync(path.join(file, 'package.json'), 'utf8')); } catch { return null; }
	if (manifest?.exports === undefined && manifest?.module === undefined) return null;
	return option + ' names the directory ' + file + ', whose package.json has "exports" or "module". ' +
		'Without the Vite plugin it is bundled as esbuild resolves it, which can be another file than the one the routes import. ' +
		"Add uws() from 'svelte-adapter-uws/vite' to the Vite config, or name the file.";
}
