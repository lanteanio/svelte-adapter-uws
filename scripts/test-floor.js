#!/usr/bin/env node
// Runs the suites that load the browser client, for the support-floor job. The
// client is the only code in this package that imports a peer at runtime, and
// that peer is `svelte/store`. The suites are chosen by their imports, so a
// new one is included without a list to keep. A suite with `client` in its name
// always runs: some load the client in a worker, a child process or a bundle,
// which their imports do not show. Arguments go to vitest.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isScriptEntry } from './script-entry.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PEER = /\b(?:from|import)\s*\(?\s*['"`]svelte\/store['"`]/;
const RELATIVE = /\b(?:from|import)\s*\(?\s*['"`](\.\.?\/[^'"`?#]+\.m?js)/g;

/** @param {string} source @returns {string[]} the modules it imports by a relative path */
export const relativeModules = source => [...source.matchAll(RELATIVE)].map(match => match[1]);

/** @returns {string[]} the suites to run, relative to the repository */
export function floorSuites() {
	/** @type {Map<string, { peer: boolean, imports: string[] }>} */
	const modules = new Map();
	const load = (/** @type {string} */ file) => {
		const source = readFileSync(file, 'utf8');
		const module = { peer: PEER.test(source), imports: relativeModules(source).map(name => resolve(dirname(file), name)).filter(existsSync) };
		modules.set(file, module);
		return module;
	};
	const loadsClient = (/** @type {string} */ suite) => {
		const seen = new Set([suite]);
		for (const file of seen) {
			const module = modules.get(file) ?? load(file);
			if (module.peer) return true;
			for (const target of module.imports) seen.add(target);
		}
		return false;
	};
	return readdirSync(resolve(root, 'test')).map(name => 'test/' + name)
		.filter(name => name.endsWith('.test.js') && (name.includes('client') || loadsClient(resolve(root, name))));
}

if (isScriptEntry(import.meta.url)) {
	const suites = floorSuites();
	console.log(`${suites.length} suites load the browser client`);
	try {
		execFileSync(process.execPath, [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', ...suites, ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
	} catch (error) {
		process.exitCode = error.status || 1;
	}
}
