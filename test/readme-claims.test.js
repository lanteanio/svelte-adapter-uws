import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('points to existing test and benchmark files in checkout commands', () => {
	for (const file of ['README.md', 'docs/adapter-options.md', 'docs/plugins.md', 'docs/performance.md', 'docs/testing.md']) {
		const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
		for (const [path] of source.matchAll(/\b(?:test\/[\w./-]+\.test\.js|bench\/[\w./-]+\.mjs)\b/g)) {
			expect(existsSync(new URL('../' + path, import.meta.url)), file + ' refers to ' + path).toBe(true);
		}
	}
});
