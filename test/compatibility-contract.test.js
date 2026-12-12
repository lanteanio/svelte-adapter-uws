import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validatePackage } from '../scripts/check-compatibility.js';

const read = (file) => JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
const pkg = read('package.json');
const lock = read('package-lock.json');
const schema = read('protocol.schema.json');
const fixtures = ['test/fixture', 'test/fixtures/kit3'].map((dir) => read(dir + '/package-lock.json'));

describe('published adapter compatibility', () => {
	it('matches the actual dependencies and runtime protocol', () => {
		expect(validatePackage(pkg, lock, schema, fixtures)).toEqual([]);
	});

	it.each([
		['channel', (p) => { p.publishConfig.tag = 'wrong'; }],
		['version', (p) => { p.version += '.1'; }],
		['native archive', (p) => { p.optionalDependencies['uWebSockets.js'] = 'latest'; }],
		['protocol', (p) => { p.installTuple.wireProtocol++; }],
		['peer', (p) => { p.peerDependencies.svelte = '^1'; }],
		['Node', (p) => { p.engines.node = '>=18'; }],
		['Kit fixture', (p) => { p.installTuple.tested['@sveltejs/kit'].pop(); }],
		['unpublished packages', (p) => { p.installTuple.siblings = {}; }]
	])('rejects a conflicting %s', (_, change) => {
		const changed = structuredClone(pkg);
		change(changed);
		expect(validatePackage(changed, lock, schema, fixtures).length).toBeGreaterThan(0);
	});
});
