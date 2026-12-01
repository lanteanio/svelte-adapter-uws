import { isIP } from 'node:net';
import { invalidHost } from './runtime/utils/request-target.js';

/**
 * Vite's HTTP Host middleware does not run on the upgrade event. Older Vite
 * releases store configured listener/origin names separately in resolved config.
 * @param {{ server?: { allowedHosts?: true | string[], host?: string | boolean, origin?: string }, additionalAllowedHosts?: string[] }} config
 */
export function devHostPolicy(config) {
	const allowed = config.server?.allowedHosts;
	const extra = config.additionalAllowedHosts ?? [];
	const names = [...(Array.isArray(allowed) ? allowed : []), ...extra];
	if (typeof config.server?.host === 'string') names.push(config.server.host);
	// Vite 5.0 predates additionalAllowedHosts. Its configured server origin
	// still names an explicitly trusted development host.
	if (config.server?.origin) {
		try { names.push(new URL(config.server.origin).hostname); } catch { /* Vite ignores invalid origins. */ }
	}
	/** @param {string | undefined} authority */
	return (authority) => {
		if (!authority || invalidHost(authority)) return false;
		if (allowed === true) return true;
		if (authority[0] === '[') return isIP(authority.slice(1, authority.indexOf(']'))) === 6;
		const host = authority.split(':', 1)[0];
		if (isIP(host) === 4 || host === 'localhost' || host.endsWith('.localhost')) return true;
		return names.some(name => name[0] === '.'
			? host === name.slice(1) || host.endsWith(name)
			: host === name);
	};
}
