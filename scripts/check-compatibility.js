#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prerelease, satisfies, valid } from 'semver';

export function uwsRefFromSpec(spec) {
	return typeof spec === 'string'
		? /^(?:https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/(v\d+\.\d+\.\d+)\.tar\.gz|github:uNetworking\/uWebSockets\.js#(v\d+\.\d+\.\d+))$/.exec(spec)?.slice(1).find(Boolean) ?? null
		: null;
}

const read = (file) => JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'));

export function validatePackage(pkg, lock, schema, fixtures) {
	const errors = [];
	if (!valid(pkg.version) || pkg.publishConfig?.tag !== (prerelease(pkg.version) ? 'next' : 'latest')) {
		errors.push('publishConfig.tag must match the package version');
	}
	if (lock.version !== pkg.version || lock.packages[''].version !== pkg.version) {
		errors.push('package-lock.json disagrees with package.json');
	}
	const native = pkg.optionalDependencies?.['uWebSockets.js'];
	const installed = lock.packages['node_modules/uWebSockets.js'];
	if (!native?.startsWith('https://') || !uwsRefFromSpec(native) ||
		installed?.resolved !== native || 'v' + installed.version !== uwsRefFromSpec(native) ||
		lock.packages[''].optionalDependencies?.['uWebSockets.js'] !== native) {
		errors.push('Expected an upstream uWebSockets.js release matching the lockfile');
	}

	const facts = pkg.installTuple;
	if (facts?.schemaVersion !== 2 || 'siblings' in facts || 'published' in facts) {
		errors.push('installTuple must describe only this package');
		return errors;
	}
	if (schema.$id !== 'urn:lantean-protocol:revision-' + facts.wireProtocol) {
		errors.push('installTuple.wireProtocol differs from protocol.schema.json');
	}
	for (const name of ['node', 'svelte', '@sveltejs/kit']) {
		const range = name === 'node' ? pkg.engines.node : pkg.peerDependencies[name];
		if (!range || facts.requires?.[name] !== range) errors.push('Incorrect installTuple range for ' + name);
	}
	const kits = fixtures.map((fixture) => fixture.packages['node_modules/@sveltejs/kit'].version);
	const tested = facts.tested?.['@sveltejs/kit'];
	if (!Array.isArray(tested) || kits.some((version) => !tested.includes(version)) ||
		tested.some((version) => !kits.includes(version) || !satisfies(version, pkg.peerDependencies['@sveltejs/kit']))) {
		errors.push('installTuple must name the SvelteKit versions exercised by the fixtures');
	}
	return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const errors = validatePackage(read('package.json'), read('package-lock.json'), read('protocol.schema.json'),
		['test/fixture', 'test/fixtures/kit3'].map((path) => read(path + '/package-lock.json')));
	if (errors.length) throw new Error(errors.join('\n'));
	console.log('check-compatibility: release channel, native dependency, protocol and fixture versions agree.');
}
