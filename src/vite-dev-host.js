import { isIP } from 'node:net';
import { invalidHost } from './runtime/utils/request-target.js';

/**
 * Lowercase ASCII letters only so configured DNS patterns never match via
 * Unicode case-folding (for example U+212A Kelvin sign to ASCII `k`).
 * @param {string} value
 */
function lowerAscii(value) {
	return value.replace(/[A-Z]+/g, (part) => part.toLowerCase());
}

/**
 * Vite's HTTP Host middleware does not run on the upgrade event. Older Vite
 * releases store configured listener/origin names separately in resolved config.
 * @param {{ server?: { allowedHosts?: true | string[], host?: string | boolean, origin?: string }, additionalAllowedHosts?: string[] }} config
 */
export function devHostPolicy(config) {
	const allowed = config.server?.allowedHosts;
	const extra = config.additionalAllowedHosts ?? [];
	const rawNames = [...(Array.isArray(allowed) ? allowed : []), ...extra];
	if (typeof config.server?.host === 'string') rawNames.push(config.server.host);
	// Vite 5.0 predates additionalAllowedHosts. Its configured server origin
	// still names an explicitly trusted development host.
	if (config.server?.origin) {
		try { rawNames.push(new URL(config.server.origin).hostname); } catch { /* Vite ignores invalid origins. */ }
	}
	/** @type {string[]} */
	const names = [];
	for (const raw of rawNames) {
		if (typeof raw !== 'string') continue;
		const name = lowerAscii(raw);
		if (!name || name === '.' || name.includes('..')) continue;
		names.push(name);
	}
	/** @param {string | undefined} authority */
	return (authority) => {
		if (!authority || invalidHost(authority)) return false;
		if (allowed === true) return true;
		if (authority[0] === '[') return isIP(authority.slice(1, authority.indexOf(']'))) === 6;
		const host = lowerAscii(authority.split(':', 1)[0]);
		if (isIP(host) === 4) return true;
		if (host[0] === '.' || host.includes('..')) return false;
		if (host === 'localhost' || host.endsWith('.localhost')) return true;
		return names.some(name => name[0] === '.'
			? host === name.slice(1) || host.endsWith(name)
			: host === name);
	};
}
