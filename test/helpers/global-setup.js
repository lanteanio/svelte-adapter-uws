// Build the fixture variants this run needs before tests start their own I/O
// timers. Distinct variants can build in parallel, and buildFixtureOnce keeps
// same-variant requests serialized across processes. Test suites also call
// buildFixtureOnce so they can build a variant on demand when run directly.

import { readFileSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { FIXTURE_VARIANTS } from '../fixture/variants.js';
import { fixtureBuildCount } from './fixture-build.js';
import { hasUWS } from './real-runtime.js';

const testDir = new URL('../', import.meta.url);

/**
 * Positional file filters this run was given, if any.
 *
 * Only tokens that look like a path are taken, so a flag VALUE (`--reporter dot`)
 * is never mistaken for a filter. Getting this wrong in either direction is
 * harmless: too few pre-builds means a lazy build later, too many means the old
 * behaviour.
 *
 * @returns {string[]}
 */
function fileFilters() {
	return process.argv
		.slice(2)
		.filter((arg) => !arg.startsWith('-'))
		.filter((arg) => arg.endsWith('.js') || arg.includes('/') || arg.includes('\\'))
		.map((arg) => arg.replace(/\\/g, '/'));
}

/**
 * Which fixture variants a test file needs, read off its source.
 *
 * A suite names a variant explicitly (`variant: 'grant'`) or takes the default
 * by omitting it. A file that does neither needs no build at all.
 *
 * @param {string} source
 * @returns {string[]}
 */
function variantsNeededBy(source) {
	// A suite names its variant through the helper option or by building it
	// directly - the spawned-child suites call `buildFixtureOnce('x')` and
	// never `startRealRuntime`, and missing them here re-creates the lock
	// contention this file exists to remove.
	const named = [
		...[...source.matchAll(/variant:\s*'([a-zA-Z]+)'/g)].map((m) => m[1]),
		...[...source.matchAll(/buildFixtureOnce\('([a-zA-Z]+)'\)/g)].map((m) => m[1])
	];
	// `startRealRuntime()` with no variant (or only some calls naming one) and
	// a bare `buildFixtureOnce()` both mean the default build.
	const usesDefault = /startRealRuntime\(\s*\)/.test(source) ||
		/startRealRuntime\(\s*\{(?![^}]*variant:)/.test(source) ||
		/buildFixtureOnce\(\s*\)/.test(source);
	return [...new Set(usesDefault ? ['default', ...named] : named)];
}

function buildGroup(names) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL('./fixture-prebuild-worker.js', import.meta.url), { workerData: names });
		let failed;
		worker.once('message', value => { failed = value; });
		worker.once('error', reject);
		worker.once('exit', status => {
			if (status === 0 && failed !== undefined) resolve(failed);
			else reject(new Error(`Fixture build worker exited ${status} for ${names.join(', ')}`));
		});
	});
}

export default async function setup() {
	// Without the native runtime every suite that needs a build is skipped, so
	// building would be pure cost. `real-runtime.js` already turns absence into a
	// hard failure under CI / REQUIRE_UWS, so this is only the local convenience
	// case.
	if (!hasUWS) return;

	const filters = fileFilters();
	/** @type {string[]} */
	let names;

	if (filters.length === 0) {
		// Variants only the Playwright lane consumes build in that lane's own
		// setup; pre-building them here would tax every full vitest run for
		// artifacts no .test.js file imports.
		names = Object.keys(FIXTURE_VARIANTS).filter((name) => !FIXTURE_VARIANTS[name].e2eOnly);
	} else {
		const needed = new Set();
		for (const file of readdirSync(testDir)) {
			if (!file.endsWith('.test.js')) continue;
			const rel = `test/${file}`;
			if (!filters.some((f) => rel.includes(f) || f.includes(file))) continue;
			for (const variant of variantsNeededBy(readFileSync(new URL(file, testDir), 'utf8'))) {
				needed.add(variant);
			}
		}
		// An unknown variant name would throw deeper in the build; drop anything
		// that is not a declared variant and let the suite report it properly.
		names = [...needed].filter((name) => name in FIXTURE_VARIANTS);
	}

	if (names.length === 0) return;
	const count = fixtureBuildCount(names.length, availableParallelism(), process.constrainedMemory());
	const groups = Array.from({ length: count }, () => []);
	names.forEach((name, index) => groups[index % count].push(name));
	const results = await Promise.allSettled(groups.map(buildGroup));
	const failed = results.flatMap((result, index) => {
		if (result.status === 'fulfilled') return result.value;
		console.error(result.reason);
		return groups[index];
	});
	if (failed.length > 0) {
		// Fail the run rather than letting each suite discover it separately: one
		// clear message beats N copies of "fixture variant failed to build".
		throw new Error(
			`fixture variant(s) failed to build: ${failed.join(', ')}. ` +
			'The build output is above; in test/fixture, `npm install` is the usual missing step.'
		);
	}
}
