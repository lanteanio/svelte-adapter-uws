import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { anchorsOf, linksOf, packageFiles } from '../scripts/check-links.js';

const read = (path) =>
	readFileSync(new URL('../' + path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const index = read('MIGRATION.md');
const oldGuide = read('docs/migrations/0.4-to-0.5.md');
const readme = read('README.md');

describe('packaged migration guides', () => {
	it('preserves links to the old guide from the migration index', () => {
		const indexAnchors = anchorsOf(index);
		const destinations = new Set(linksOf(index).map(link => link.target));
		for (const anchor of anchorsOf(oldGuide)) {
			expect(indexAnchors.has(anchor), 'missing legacy #' + anchor).toBe(true);
			expect(destinations.has('./docs/migrations/0.4-to-0.5.md#' + anchor)).toBe(true);
		}
	});

	it('ships the guides reached through the README and the migration index', () => {
		const packed = new Set(packageFiles());
		const targets = text => new Set(linksOf(text).map(link => link.target.split('#')[0]));
		const readmeLinks = targets(readme);
		const indexLinks = targets(index);
		expect(readmeLinks.has('./MIGRATION.md')).toBe(true);
		expect(packed.has('MIGRATION.md')).toBe(true);
		for (const path of ['0.4-to-0.5.md', '0.5-to-0.6.md', 'ecosystem-0.5-to-0.6.md']) {
			const target = 'docs/migrations/' + path;
			expect(indexLinks.has('./' + target), target).toBe(true);
			expect(packed.has(target), target).toBe(true);
		}
	});
});
