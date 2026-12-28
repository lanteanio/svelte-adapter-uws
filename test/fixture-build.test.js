import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { FIXTURE_VARIANTS } from './fixture/variants.js';
import { computeSourceDigest, fixtureBuildCount } from './helpers/fixture-build.js';

it('fits cold builds inside the memory and CPU limits without losing the last worker', () => {
	const GiB = 2 ** 30;
	expect(fixtureBuildCount(136, 4, 2 * GiB)).toBe(2);
	expect(fixtureBuildCount(136, 4, 2 * GiB - 1)).toBe(1);
	expect(fixtureBuildCount(136, 4, GiB / 2)).toBe(1);
	expect(fixtureBuildCount(136, 4, 0)).toBe(3);
	expect(fixtureBuildCount(136, 2, 8 * GiB)).toBe(2);
	expect(fixtureBuildCount(1, 4, 8 * GiB)).toBe(1);
});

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

		const options = FIXTURE_VARIANTS.posture.websocket;
		const original = options.postureExport;
		const prior = computeSourceDigest('posture', root);
		try {
			options.postureExport = original + '-alternate';
			expect(computeSourceDigest('posture', root)).not.toBe(prior);
		} finally {
			options.postureExport = original;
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
