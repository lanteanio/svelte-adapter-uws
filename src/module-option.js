import path from 'node:path';

/**
 * The SvelteKit import aliases a module option can be written with: `$lib`
 * where the app's Kit version has it, and every `alias` entry.
 *
 * @typedef {{ lib?: string | null, alias?: Record<string, string> | null }} KitAliases
 */

/**
 * Resolve a module option (`websocket.handler`, `websocket.metrics`) written
 * with a SvelteKit alias to an absolute path, matching the alias the way
 * SvelteKit configures Vite: `$lib` and a plain key match the key itself and
 * any path below it, a `key/*` entry matches only paths below `key`, and a
 * plain key that also has a `key/*` entry matches only itself. Alias targets
 * resolve from the working directory, as SvelteKit resolves them. Returns null
 * when no alias matches, leaving the caller's own base directory in charge.
 *
 * @param {string} specifier
 * @param {KitAliases | null | undefined} kit
 * @returns {string | null}
 */
export function resolveAliasedModule(specifier, kit) {
	if (typeof specifier !== 'string' || !kit) return null;
	/** @type {Array<[string, string]>} */
	const entries = [];
	if (typeof kit.lib === 'string' && kit.lib) entries.push(['$lib', kit.lib]);
	const alias = kit.alias && typeof kit.alias === 'object' ? kit.alias : {};
	for (const [key, value] of Object.entries(alias)) {
		if (typeof value === 'string') entries.push([key, value]);
	}
	for (const [key, rawTarget] of entries) {
		const target = rawTarget.endsWith('/*') ? rawTarget.slice(0, -2) : rawTarget;
		if (key.endsWith('/*')) {
			const prefix = key.slice(0, -2) + '/';
			if (specifier.startsWith(prefix) && specifier.length > prefix.length) {
				return path.resolve(target, specifier.slice(prefix.length));
			}
			continue;
		}
		if (specifier === key) return path.resolve(target);
		if (key !== '$lib' && Object.hasOwn(alias, key + '/*')) continue;
		if (specifier.startsWith(key + '/')) return path.resolve(target, specifier.slice(key.length + 1));
	}
	return null;
}

/**
 * The aliases a SvelteKit configuration declares, for {@link resolveAliasedModule}.
 * SvelteKit 3 configuration is flat and has no `$lib`.
 *
 * @param {Record<string, any> | null | undefined} config - Kit 2's `kit` object, or Kit 3's flat configuration
 * @param {boolean} flat
 * @returns {KitAliases}
 */
export function kitAliases(config, flat) {
	return {
		lib: flat ? null : (config?.files?.lib || 'src/lib'),
		alias: config?.alias ?? null
	};
}
