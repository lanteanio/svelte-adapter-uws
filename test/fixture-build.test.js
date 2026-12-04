import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { computeSourceDigest } from './helpers/fixture-build.js';

it('hashes adapter build sources and ignores generated fixture output', () => {
	const root = mkdtempSync(join(tmpdir(), 'adapter-fixture-digest-'));
	try {
		const fixture = join(root, 'test', 'fixture');
		const source = join(root, 'src');
		mkdirSync(source);
		mkdirSync(fixture, { recursive: true });
		writeFileSync(join(root, 'package.json'), '{}');
		for (const file of ['package.json', 'variants.js', 'svelte.config.js', 'vite.config.js']) {
			writeFileSync(join(fixture, file), '{}');
		}

		for (const name of ['build-config.js', 'build-resolve.js', 'build-rollup-lifecycle.js']) {
			const path = join(source, name);
			writeFileSync(path, 'export const value = 1;');
			const before = computeSourceDigest('default', root);
			writeFileSync(path, 'export const value = 2;');
			expect(computeSourceDigest('default', root), name).not.toBe(before);
		}

		const before = computeSourceDigest('default', root);
		for (const name of ['build', 'build-grant', '.svelte-kit']) {
			const output = join(fixture, name);
			mkdirSync(output);
			writeFileSync(join(output, 'index.js'), 'export const generated = true;');
		}
		expect(computeSourceDigest('default', root)).toBe(before);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
