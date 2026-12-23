#!/usr/bin/env node
import { isScriptEntry } from './script-entry.js';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const kit2 = ['test/fixture', 'test/fixtures/svelte4'];
const svelte4 = ['test/fixtures/svelte4'];

// Each exception applies to one reviewed advisory in one locked fixture line.
// A new advisory, package version, or affected root dependency requires review.
const legacy = {
	'@sveltejs/kit': {
		directories: kit2, version: '2.70.4',
		advisories: {
			'GHSA-pfhg-q3qv-9q6r': 'Enhanced-form redirect handling is fixed in Kit 3. These applications exercise Kit 2 compatibility.',
			'GHSA-27mw-82g8-phjj': 'Prerendered cache-header handling is fixed in Kit 3. The locked Kit 2 fixtures still exercise the supported builder.',
			'GHSA-3r8g-jcqq-3p5j': 'Remote form parsing is fixed in Kit 3.1.1. Keeping the Kit 2 builder in these private fixtures requires this version.',
			'GHSA-6cf5-gc4q-fm3x': 'Private query batching is fixed in Kit 3.1.1. These private fixtures cover Kit 2 applications.'
		}
	},
	svelte: {
		directories: svelte4, version: '4.2.20',
		advisories: {
			'GHSA-crpf-4hrx-3jrp': 'The SSR inherited-attribute fix is on Svelte 5. This application verifies the final Svelte 4 compiler.',
			'GHSA-m56q-vw4c-c2cp': 'Dynamic SSR element name validation is fixed on Svelte 5. This application covers Svelte 4 compilation.',
			'GHSA-f7gr-6p89-r883': 'The SSR spread-attribute fix is on Svelte 5. This fixture retains Svelte 4 rendering coverage.',
			'GHSA-phwv-c562-gvmh': 'The contenteditable SSR binding fix is on Svelte 5. This application exercises the Svelte 4 runtime.',
			'GHSA-rcqx-6q8c-2c42': 'The DOM clobbering fix is on Svelte 5. This fixture retains the supported Svelte 4 client.',
			'GHSA-pr6f-5x2q-rwfp': 'The later SSR spread-attribute fix is on Svelte 5. The Svelte 4 fixture must exercise the older SSR compiler.'
		}
	},
	vite: {
		directories: svelte4, version: '5.4.21',
		advisories: {
			'GHSA-4w7w-66w2-5vf9': 'Optimized dependency source-map handling is fixed on newer Vite lines. The Svelte 4 plugin requires Vite 5.',
			'GHSA-v6wh-96g9-6wx3': 'The Windows UNC editor-launch fix has no Vite 5 release. The fixture retains the Vite 5 dev server.',
			'GHSA-698v-4r3x-3vcv': 'Windows editor argument escaping is fixed on newer Vite lines. This app exercises the Vite 5 and plugin 3 pairing.',
			'GHSA-r825-w8mm-5pxw': 'The editor CLI flag fix has no Vite 5 release. This fixture exercises the supported Vite 5 development path.',
			'GHSA-587h-7wmj-h5pm': 'The Windows editor file existence check is fixed on newer Vite lines. The Svelte 4 fixture uses Vite 5.',
			'GHSA-9jrq-w75r-8gcw': 'The middleware origin fix has no Vite 5 release. This local test application retains the Vite 5 dev server.',
			'GHSA-rq7h-c2jc-7f22': 'The filesystem allow-list fix is on newer Vite lines. This fixture covers the last Vite 5 release.',
			'GHSA-fx2h-pf6j-xcff': 'The Windows alternate-path deny-list fix has no Vite 5 release. This test application retains Vite 5.',
			'GHSA-p4f5-76q4-ffq7': 'The fix for network-exposed dev servers has no Vite 5 release. This fixture serves its dev server on loopback only.'
		}
	},
	esbuild: {
		directories: svelte4, version: '0.21.5',
		advisories: {
			'GHSA-67mh-4wv8-2f99': 'The development-server origin fix requires a later esbuild minor. Vite 5.4.21 requires the 0.21.x API in this fixture.'
		}
	}
};

export function checkAudit(directory, lock, report) {
	if (!report.vulnerabilities || typeof report.vulnerabilities !== 'object' || Array.isArray(report.vulnerabilities)) {
		throw new Error('npm audit returned no vulnerability map');
	}
	const entries = Object.entries(report.vulnerabilities);
	if (report.error || report.auditReportVersion !== 2 || entries.length !== report.metadata?.vulnerabilities?.total) {
		throw new Error('npm audit did not return a complete v2 vulnerability report');
	}
	const allowed = new Set();
	const errors = [];
	const exceptions = [];
	for (const [name, finding] of entries) {
		if (!Array.isArray(finding.via) || !finding.via.length) throw new Error('Missing advisory sources for ' + name);
		for (const advisory of finding.via) {
			if (typeof advisory === 'string') {
				if (!Object.hasOwn(report.vulnerabilities, advisory)) errors.push(name + ' references a missing advisory for ' + advisory);
				continue;
			}
			const id = /^https:\/\/github\.com\/advisories\/(GHSA-[\da-z-]+)$/.exec(advisory.url)?.[1];
			const rule = Object.hasOwn(legacy, name) ? legacy[name] : null;
			const reason = rule?.advisories[id];
			if (!reason || !rule.directories.includes(directory) || advisory.name !== name ||
				!Array.isArray(finding.nodes) || !finding.nodes.length ||
				!finding.nodes.every(node => lock.packages[node]?.version === rule.version)) {
				errors.push(name + ' ' + (advisory.url || advisory.title || 'unknown advisory'));
				continue;
			}
			allowed.add(name);
			exceptions.push(name + '@' + rule.version + ' ' + id + ' - ' + reason);
		}
	}
	// npm includes dependants as findings and can report cycles between peers.
	// Every transitive finding must lead back to a reviewed direct advisory.
	let previousSize;
	do {
		previousSize = allowed.size;
		for (const [name, finding] of entries) {
			if (finding.via.some(via => typeof via === 'string' && allowed.has(via))) allowed.add(name);
		}
	} while (allowed.size !== previousSize);
	for (const [name] of entries) if (!allowed.has(name)) errors.push('Unreviewed finding for ' + name);
	return { errors, exceptions };
}

function main() {
	const root = fileURLToPath(new URL('../', import.meta.url));
	let failed = false;
	for (const directory of ['.', 'test/fixture', 'test/fixtures/svelte4', 'test/fixtures/kit3']) {
		try {
			const cwd = join(root, directory);
			const result = spawnSync(process.execPath, [process.env.npm_execpath, 'audit', '--package-lock-only', '--json', '--audit-level=low'], {
				cwd, encoding: 'utf8', windowsHide: true
			});
			if (result.error || ![0, 1].includes(result.status)) throw result.error || new Error('npm audit exited ' + result.status);
			const report = JSON.parse(result.stdout);
			const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json'), 'utf8'));
			const { errors, exceptions } = checkAudit(directory, lock, report);
			if (result.status !== 0 && !report.metadata.vulnerabilities.total) throw new Error(result.stderr || 'npm audit failed with no recorded findings');
			console.log(directory + ': ' + report.metadata.vulnerabilities.total + ' affected package(s)');
			for (const reason of exceptions) console.log('  ' + reason);
			for (const error of errors) console.error('  ' + error);
			if (errors.length) failed = true;
		} catch (error) {
			console.error(directory + ': ' + error.message);
			failed = true;
		}
	}
	if (failed) process.exitCode = 1;
}

if (isScriptEntry(import.meta.url)) main();
