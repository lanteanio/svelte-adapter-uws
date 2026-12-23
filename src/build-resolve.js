import { existsSync, readFileSync, realpath as realpathCallback, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createFilter } from '@rollup/pluginutils';

// The callback realpath walks the path in JavaScript and keeps the spelling of
// the segments it was given; the native one canonicalizes case and short names
// on Windows. Module ids must match the spelling the rest of the build uses for
// the same file, or one file becomes two modules.
const realpathAsync = promisify(realpathCallback);

const EXTENSIONS = ['.mjs', '.js', '.json', '.node'];
// `module` before `main`: a package without an exports map that ships an ES
// build next to its CommonJS one is bundled from the ES build.
const MAIN_FIELDS = ['module', 'main'];
const PATH_LIKE = /^(?:\.\.?(?:\/|$)|\/|([A-Za-z]:)?[/\\])/;
const BARE_ROOT_FALLBACK = /^\.?\.?\//;

class ResolveError extends Error {}
// A target an array of fallbacks may skip over, as opposed to a malformed map.
class InvalidTargetError extends ResolveError {}

/**
 * The resolver the adapter's server bundle uses: Node's resolution with the
 * `exports` and `imports` maps, the `module`/`main` entry fields, file
 * extension and directory index lookup, and the `sideEffects` declarations of
 * the packages it lands in.
 *
 * Bare imports match the export conditions `default`, `module`, `node`, then
 * `import` for an import or `require` for a require, plus `production`, or
 * `development` when NODE_ENV names another environment. The CommonJS plugin
 * marks a require by passing `custom['node-resolve'].isRequire`. Built-in
 * modules stay external. Ids are real paths unless Rollup's
 * `preserveSymlinks` is set.
 *
 * @returns {import('rollup').Plugin}
 */
export function serverBundleResolver() {
	const environment = process.env.NODE_ENV && process.env.NODE_ENV !== 'production'
		? 'development'
		: 'production';
	const conditionsImport = ['default', 'module', 'import', 'node', environment];
	const conditionsRequire = ['default', 'module', 'require', 'node', environment];
	const rootDir = path.resolve(process.cwd());

	/** @type {Map<string, boolean>} */
	let fileCache = new Map();
	/** @type {Map<string, boolean>} */
	let dirCache = new Map();
	/** @type {Map<string, string>} */
	let realCache = new Map();
	/** @type {Map<string, PackageInfo | null>} */
	let packageCache = new Map();
	let preserveSymlinks = false;

	function statKind(file, cache, check) {
		let known = cache.get(file);
		if (known === undefined) {
			try {
				known = check(statSync(file));
			} catch (error) {
				if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
				known = false;
			}
			cache.set(file, known);
		}
		return known;
	}
	const isFile = (file) => statKind(file, fileCache, (s) => s.isFile());
	const isDirectory = (dir) => statKind(dir, dirCache, (s) => s.isDirectory());

	async function real(file) {
		if (preserveSymlinks) return file;
		let resolved = realCache.get(file);
		if (resolved === undefined) {
			try {
				resolved = await realpathAsync(file);
			} catch (error) {
				if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
				resolved = file;
			}
			realCache.set(file, resolved);
		}
		return resolved;
	}

	/**
	 * @typedef {{ json: Record<string, any>, root: string, main: string | undefined, sideEffects: (id: string) => boolean | null }} PackageInfo
	 */

	/**
	 * Read a package.json once per real path. Its entry point is the first
	 * string among the main fields, and its `sideEffects` declaration becomes a
	 * predicate over module ids. A file that is not valid JSON is no package.
	 * The manifest itself is resolved, not only its folder: in a layout where
	 * every file of a package is its own symlink into a store, the package
	 * root is the store folder, where the real-path module ids live.
	 *
	 * @param {string} file
	 * @returns {Promise<PackageInfo | null>}
	 */
	async function readPackage(file) {
		const key = await real(file);
		if (packageCache.has(key)) return packageCache.get(key);
		/** @type {PackageInfo | null} */
		let info = null;
		let json;
		try {
			json = JSON.parse(readFileSync(key, 'utf8'));
		} catch {
			json = null;
		}
		if (json && typeof json === 'object') {
			const root = path.dirname(key);
			const main = MAIN_FIELDS.map((field) => json[field]).find((value) => typeof value === 'string');
			let sideEffects = () => null;
			const declared = json.sideEffects;
			if (typeof declared === 'boolean') {
				sideEffects = () => declared;
			} else if (Array.isArray(declared)) {
				// A pattern without a slash names a file anywhere in the package.
				const patterns = declared.map((p) => (p.includes('/') ? p : `**/${p}`));
				sideEffects = createFilter(patterns, null, { resolve: root });
			}
			info = { json, root, main, sideEffects };
		}
		packageCache.set(key, info);
		return info;
	}

	/**
	 * The nearest package.json above `dir`, stopping at a node_modules folder.
	 * Records it as the package the resolution is in.
	 *
	 * @param {string} dir
	 * @param {{ pkg: PackageInfo | null }} state
	 */
	async function nearestPackage(dir, state) {
		for (let current = dir; ; current = path.dirname(current)) {
			const parsed = path.parse(current);
			if (current === parsed.root || parsed.base === 'node_modules') return null;
			const file = path.join(await real(current), 'package.json');
			if (isFile(file)) {
				const pkg = await readPackage(file);
				if (pkg) state.pkg = pkg;
				return pkg;
			}
		}
	}

	/** @returns {Promise<string | null>} */
	async function loadAsFile(file, pkg, state) {
		if (!pkg) await nearestPackage(path.dirname(file), state);
		if (isFile(file)) return file;
		for (const ext of EXTENSIONS) {
			if (isFile(file + ext)) return file + ext;
		}
		return null;
	}

	/** @returns {Promise<string | null>} */
	async function loadAsDirectory(dir, pkg, state) {
		const manifest = path.join(await real(dir), 'package.json');
		if (!isFile(manifest)) return loadAsFile(path.join(dir, 'index'), pkg, state);
		const own = await readPackage(manifest);
		if (own) state.pkg = own;
		if (own?.main) {
			const main = own.main === '.' || own.main === './' ? 'index' : own.main;
			const target = path.resolve(dir, main);
			return (await loadAsFile(target, own, state)) ??
				(await loadAsDirectory(target, own, state)) ??
				loadAsFile(path.join(dir, 'index'), own, state);
		}
		return loadAsFile(path.join(dir, 'index'), own, state);
	}

	/**
	 * Resolution without export maps: a path is tried as a file and then as a
	 * directory; a bare name is looked up in every node_modules folder from
	 * `basedir` to the filesystem root.
	 *
	 * @returns {Promise<string | null>}
	 */
	async function resolveClassic(specifier, basedir, state) {
		const start = await real(path.resolve(basedir));
		if (PATH_LIKE.test(specifier)) {
			let target = path.resolve(start, specifier);
			if (specifier === '.' || specifier === '..' || specifier.endsWith('/')) target += '/';
			const found = (await loadAsFile(target, null, state)) ?? (await loadAsDirectory(target, null, state));
			return found && real(found);
		}
		for (let dir = start; ; dir = path.dirname(dir)) {
			const candidate = path.join(dir, 'node_modules', specifier);
			if (isDirectory(path.dirname(candidate))) {
				const found = (await loadAsFile(candidate, null, state)) ?? (await loadAsDirectory(candidate, null, state));
				if (found) return real(found);
			}
			if (path.dirname(dir) === dir) return null;
		}
	}

	/**
	 * @typedef {{ specifier: string, importer: string | undefined, pkgURL: URL, pkgJsonPath: string, conditions: string[] }} MapContext
	 */

	function mapError(context, reason, field = 'exports') {
		return `Could not resolve import "${context.specifier}" in ${context.importer} using ${field} defined in ${context.pkgJsonPath}.${reason ? ` ${reason}` : ''}`;
	}

	// Segments a target or a pattern match may not contain, also when
	// percent-encoded.
	const INVALID_SEGMENTS = ['', '.', '..', 'node_modules'];
	function hasInvalidSegment(segments) {
		return segments.some((segment) => {
			let decoded = segment;
			try { decoded = decodeURI(segment); } catch { /* keep the raw segment */ }
			return INVALID_SEGMENTS.includes(segment) || INVALID_SEGMENTS.includes(decoded);
		});
	}

	/**
	 * One target of an exports or imports map. A string resolves inside the
	 * package (or, in an imports map, to another package), an array is a list
	 * of fallbacks, an object picks the first matching condition in its own key
	 * order, and null excludes the subpath.
	 *
	 * @param {MapContext} context
	 * @returns {Promise<string | null | undefined>} a file URL, null when
	 *   excluded, undefined when no condition matched
	 */
	async function resolveTarget(context, target, patternMatch, isImports, state) {
		if (typeof target === 'string') {
			if (!target.startsWith('./')) {
				if (!isImports || target.startsWith('/') || target.startsWith('../') || URL.canParse(target)) {
					throw new InvalidTargetError(mapError(context, `Invalid mapping: "${target}".`, isImports ? 'imports' : 'exports'));
				}
				const specifier = target.replace(/\*/g, patternMatch);
				const resolved = await resolveSpecifier(specifier, context.importer, context.conditions, state);
				return resolved ? pathToFileURL(resolved).href : null;
			}
			// A trailing slash maps a folder, the spelling Node accepted before
			// subpath patterns.
			const pattern = target.replace(/\/$/, '/*');
			const segments = pattern.split(/[/\\]/);
			const firstDot = segments.indexOf('.');
			if (firstDot !== -1 && firstDot < segments.length - 1 && hasInvalidSegment(segments.slice(firstDot + 1))) {
				throw new InvalidTargetError(mapError(context, `Invalid mapping: "${target}".`));
			}
			const base = new URL(pattern, context.pkgURL);
			if (!base.href.startsWith(context.pkgURL.href)) {
				throw new InvalidTargetError(mapError(context, `Resolved to ${base.href} which is outside package ${context.pkgURL.href}`));
			}
			if (!patternMatch) return base.href;
			if (hasInvalidSegment(patternMatch.split(/[/\\]/))) {
				throw new ResolveError(mapError(context, '', isImports ? 'imports' : 'exports'));
			}
			return new URL(pattern.replace(/\*/g, patternMatch), context.pkgURL).href;
		}
		if (Array.isArray(target)) {
			if (target.length === 0) return null;
			let lastError = null;
			for (const item of target) {
				try {
					const resolved = await resolveTarget(context, item, patternMatch, isImports, state);
					if (resolved !== undefined) return resolved;
				} catch (error) {
					if (!(error instanceof InvalidTargetError)) throw error;
					lastError = error;
				}
			}
			if (lastError) throw lastError;
			return null;
		}
		if (target && typeof target === 'object') {
			for (const [key, value] of Object.entries(target)) {
				if (key === 'default' || context.conditions.includes(key)) {
					const resolved = await resolveTarget(context, value, patternMatch, isImports, state);
					if (resolved !== undefined) return resolved;
				}
			}
			return undefined;
		}
		if (target === null) return null;
		throw new InvalidTargetError(mapError(context, 'Invalid exports field.'));
	}

	// Longer literal prefixes first, then longer keys.
	function compareKeys(a, b) {
		const baseA = a.includes('*') ? a.indexOf('*') + 1 : a.length;
		const baseB = b.includes('*') ? b.indexOf('*') + 1 : b.length;
		if (baseA !== baseB) return baseB - baseA;
		if (!a.includes('*')) return 1;
		if (!b.includes('*')) return -1;
		return b.length - a.length;
	}

	async function resolveMapKey(context, matchKey, map, isImports, state) {
		if (!matchKey.includes('*') && Object.hasOwn(map, matchKey)) {
			return resolveTarget(context, map[matchKey], '', isImports, state);
		}
		const keys = Object.keys(map).filter((k) => k.endsWith('/') || k.includes('*')).sort(compareKeys);
		for (const key of keys) {
			const star = key.indexOf('*');
			const prefix = star === -1 ? key : key.slice(0, star);
			if (!matchKey.startsWith(prefix) || matchKey === prefix) continue;
			const suffix = star === -1 ? '' : key.slice(star + 1);
			if (suffix.length === 0 || (matchKey.endsWith(suffix) && matchKey.length >= key.length)) {
				const patternMatch = matchKey.slice(prefix.length, matchKey.length - suffix.length);
				return resolveTarget(context, map[key], patternMatch, isImports, state);
			}
		}
		throw new ResolveError(mapError(context, '', isImports ? 'imports' : 'exports'));
	}

	const isConditionMap = (value) => typeof value === 'object' && value !== null &&
		Object.keys(value).every((k) => !k.startsWith('.'));

	async function resolveExports(context, subpath, exports, state) {
		if (typeof exports === 'object' && exports !== null) {
			const keys = Object.keys(exports);
			if (keys.some((k) => k.startsWith('.')) && keys.some((k) => !k.startsWith('.'))) {
				throw new ResolveError(mapError(context, 'Invalid "exports" field. All keys must either start with ./, or without one.'));
			}
		}
		const mapping = typeof exports === 'object' && exports !== null && !isConditionMap(exports);
		if (subpath === '.') {
			const main = typeof exports === 'string' || Array.isArray(exports) || isConditionMap(exports)
				? exports
				: exports['.'];
			if (main) {
				const resolved = await resolveTarget(context, main, '', false, state);
				if (resolved) return resolved;
			}
		} else if (mapping) {
			const resolved = await resolveMapKey(context, subpath, exports, false, state);
			if (resolved) return resolved;
		}
		throw new ResolveError(mapError(context, ''));
	}

	/**
	 * The package scope of `file`: the nearest package.json, not crossing a
	 * node_modules folder, read without recording it.
	 */
	async function packageScope(file) {
		for (let current = file; ; current = path.dirname(current)) {
			const parsed = path.parse(current);
			if (current === parsed.root || parsed.base === 'node_modules') return null;
			const manifest = path.join(current, 'package.json');
			if (isFile(manifest)) {
				const pkg = await readPackage(manifest);
				return pkg ? { pkg, manifest } : null;
			}
		}
	}

	function packageName(specifier) {
		if (specifier.startsWith('.') || specifier.startsWith('/') || path.isAbsolute(specifier)) return null;
		const parts = specifier.split('/');
		return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
	}

	/**
	 * Resolve with the package maps when they apply: `#` names through the
	 * importer's imports map, a bare name through the target package's exports
	 * map. Null when neither applies and classic resolution should run.
	 */
	async function resolveWithMaps(specifier, importer, conditions, state) {
		if (specifier.startsWith('#')) {
			const scope = importer ? await packageScope(importer) : null;
			if (!scope) throw new ResolveError(`Could not resolve import "${specifier}" in ${importer}. Could not find a parent package.json.`);
			const context = {
				specifier,
				importer,
				pkgURL: pathToFileURL(path.dirname(scope.manifest) + '/'),
				pkgJsonPath: scope.manifest,
				conditions
			};
			if (specifier === '#' || specifier.startsWith('#/')) {
				throw new ResolveError(mapError(context, 'Invalid import specifier.', 'imports'));
			}
			if (!scope.pkg.json.imports) throw new ResolveError(mapError(context, '', 'imports'));
			// The target's own package decides nothing here: an import through a
			// private map carries no sideEffects declaration, so the map resolves
			// against a state of its own and `state.pkg` stays unset.
			const resolved = await resolveMapKey(context, specifier, scope.pkg.json.imports, true, { pkg: null });
			if (resolved == null) throw new ResolveError(`Could not resolve import "${specifier}" in ${importer} using imports.`);
			return real(fileURLToPath(resolved));
		}
		const name = packageName(specifier);
		if (!name) return null;
		let manifest = null;
		/** @type {PackageInfo | null} */
		let pkg = null;
		const scope = importer ? await packageScope(importer) : null;
		if (scope && scope.pkg.json.name === name) {
			// A package importing itself by name. Its own sideEffects are not
			// applied, matching an import that never left the package.
			manifest = scope.manifest;
			pkg = scope.pkg;
		} else {
			const lookup = { pkg: null };
			manifest = await resolveClassic(`${name}/package.json`, importer ? path.dirname(importer) : rootDir, lookup);
			if (manifest) {
				pkg = await readPackage(manifest);
				state.pkg = lookup.pkg;
			}
		}
		if (!manifest || !pkg?.json.exports) return null;
		const subpath = name === specifier ? '.' : `.${specifier.slice(name.length)}`;
		const context = {
			specifier,
			importer,
			pkgURL: pathToFileURL(path.dirname(manifest) + '/'),
			pkgJsonPath: manifest,
			conditions
		};
		const resolved = await resolveExports(context, subpath, pkg.json.exports, state);
		return real(fileURLToPath(resolved));
	}

	/**
	 * @param {string} specifier
	 * @param {string | undefined} importer
	 * @param {string[]} conditions
	 * @param {{ pkg: PackageInfo | null }} state
	 * @returns {Promise<string | null>}
	 */
	async function resolveSpecifier(specifier, importer, conditions, state) {
		const mapped = await resolveWithMaps(specifier, importer, conditions, state);
		if (mapped) return mapped;
		const basedir = importer ? path.dirname(importer) : rootDir;
		const candidates = [specifier];
		// An entry named like `src/main.js` is a path, not a package.
		if (importer === undefined && specifier && !BARE_ROOT_FALLBACK.test(specifier)) candidates.push(`./${specifier}`);
		for (const candidate of candidates) {
			const own = { pkg: null };
			const found = await resolveClassic(candidate, basedir, own);
			if (found) {
				state.pkg = own.pkg;
				return found;
			}
		}
		return null;
	}

	return {
		name: 'svelte-adapter-uws:resolve',

		buildStart(options) {
			preserveSymlinks = options.preserveSymlinks === true;
			fileCache = new Map();
			dirCache = new Map();
			realCache = new Map();
			packageCache = new Map();
		},

		resolveId: {
			order: 'post',
			async handler(source, importer, options) {
				// Ids with a NUL byte belong to other plugins.
				if (source.includes('\0')) return null;
				if (importer && importer.includes('\0')) importer = undefined;
				const query = source.indexOf('?');
				const specifier = query === -1 ? source : source.slice(0, query);
				const suffix = query === -1 ? '' : source.slice(query);
				if (isBuiltin(specifier)) return false;
				const isRequire = options?.custom?.['node-resolve']?.isRequire === true;
				const conditions = isRequire ? conditionsRequire : conditionsImport;
				const state = { pkg: null };
				let location;
				try {
					location = await resolveSpecifier(specifier, importer, conditions, state);
				} catch (error) {
					if (!(error instanceof ResolveError)) throw error;
					this.warn(error.message);
					return null;
				}
				if (!location) return null;
				location = await real(location);
				return {
					id: location + suffix,
					moduleSideEffects: state.pkg ? state.pkg.sideEffects(location) : null
				};
			}
		}
	};
}

/**
 * Import a build tool (`esbuild`, `vite`) the adapter does not depend on.
 * Tries the adapter's own module graph first, then the application root, so
 * strict pnpm and Yarn Plug'n'Play installs that do not hoist the
 * application's packages still find it. Resolves to null when neither has the
 * package. Any other failure, including a missing dependency of the package
 * itself, is rethrown.
 * @param {string} specifier
 * @param {string} rootDir
 * @returns {Promise<any>}
 */
export async function resolveHostModule(specifier, rootDir) {
	const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const missingTarget = new RegExp(`(?:Cannot find (?:package|module) ['"]${escaped}['"]|tried to access ${escaped}(?![\\w@/.-]))`);
	/** @param {any} err */
	const matchesSpecifier = (err) => {
		const missing = err?.code === 'ERR_MODULE_NOT_FOUND'
			|| err?.code === 'MODULE_NOT_FOUND'
			|| err?.pnpCode === 'UNDECLARED_DEPENDENCY';
		return missing && typeof err?.message === 'string' && missingTarget.test(err.message);
	};
	try {
		return await import(specifier);
	} catch (error) {
		if (!matchesSpecifier(error)) throw error;
		let resolved;
		try {
			resolved = createRequire(path.join(rootDir, 'package.json')).resolve(specifier);
		} catch (fallbackError) {
			if (!matchesSpecifier(fallbackError)) throw fallbackError;
			return null;
		}
		const mod = await import(pathToFileURL(resolved).href);
		// This fallback resolves as require() does. Vite 5 answers with its CommonJS
		// entry, and Node finds most of its functions on the default export only.
		return mod.default && typeof mod.default === 'object' ? { ...mod.default, ...mod } : mod;
	}
}

/**
 * Hand Rollup the source maps Vite wrote, so the maps of the bundle name the
 * files of the application. Rollup does not read a map next to its input.
 * The copy in `copied` keeps its relative paths or not depending on the
 * SvelteKit version, so the map comes from beside the original. Without a
 * usable map the module is loaded as it is.
 *
 * Only files of the application keep their text in the map. SvelteKit writes the
 * values of private variables into modules it generates, also of variables the
 * bundle does not contain.
 *
 * @param {string} copied the server output copied for bundling
 * @param {string} original the server output Vite wrote
 * @returns {import('rollup').Plugin}
 */
export function viteSourceMaps(copied, original) {
	const generated = path.dirname(path.resolve(copied)) + path.sep;
	/** @param {string | null} name */
	const ownText = name => name !== null && !name.startsWith(generated) && existsSync(name);
	return {
		name: 'adapter-uws:vite-source-maps',
		async load(id) {
			const file = path.relative(path.resolve(copied), id);
			if (id.startsWith('\0') || file.startsWith('..') || path.isAbsolute(file)) return null;
			const source = path.resolve(original, file);
			try {
				const [json, code, written] = await Promise.all([source + '.map', id, source].map(name => readFile(name, 'utf8')));
				const map = JSON.parse(json);
				if (typeof map.mappings !== 'string' || code !== written) return null;
				const base = path.resolve(path.dirname(source), map.sourceRoot ?? '');
				const sources = map.sources.map(name => name && path.resolve(base, name));
				const sourcesContent = map.sourcesContent?.map((text, i) => ownText(sources[i]) ? text : null);
				return { code, map: { ...map, sourceRoot: undefined, sources, sourcesContent } };
			} catch {
				return null;
			}
		}
	};
}
