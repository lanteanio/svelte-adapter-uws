import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { documentationFiles, linksOf, packageFiles } from '../scripts/check-links.js';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const architecture = read('docs/architecture.md');
const targets = source => linksOf(source).map(link => link.target.replace(/^\.\//, ''));

describe('ecosystem architecture documentation', () => {
	it('ships the architecture guide', () => {
		expect(new Set(packageFiles())).toContain('docs/architecture.md');
		expect(new Set(documentationFiles())).toContain('docs/architecture.md');
	});

	it('routes readers to the packaged architecture and privacy guides', () => {
		expect(targets(read('README.md'))).toEqual(expect.arrayContaining([
			'docs/architecture.md', 'docs/privacy-integration.md'
		]));
	});

	it('links the authoritative documents and names the responsible packages', () => {
		expect(targets(architecture)).toEqual(expect.arrayContaining([
			'../PROTOCOL.md', '../protocol.schema.json', 'compatibility.v2.csv', 'observability.md',
			'https://github.com/lanteanio', 'https://svelte-realtime.dev/', 'https://svelte-realtime-demo.lantean.io/'
		]));
		for (const name of ['svelte-adapter-uws', 'svelte-realtime', 'svelte-adapter-uws-extensions', 'svti.me']) {
			expect(architecture).toContain(name);
		}
	});

	it('documents the memory pressure inputs, option and metric', () => {
		for (const name of ['memory.max', 'memory.limit_in_bytes', 'memoryHeapUsedRatio', 'heap_used_ratio']) {
			expect(architecture).toContain(name);
		}
	});
});
