import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative) => readFileSync(new URL('../' + relative, import.meta.url), 'utf8');
const README = read('README.md');
const MIGRATION = read('MIGRATION.md');
const PROTOCOL = read('PROTOCOL.md');
const VECTORS = read('test-vectors/README.md');
const PACKAGE = JSON.parse(read('package.json'));
const PACKAGED_RELEASE_HISTORY = './CHANGELOG.md';
const VECTORS_RELEASE_HISTORY = '../CHANGELOG.md';
const DOCS_SITE = 'https://svelte-realtime.dev/';
describe('documentation map', () => {
	it('links every companion from the package README', () => {
		for (const target of [
			DOCS_SITE,
			'./MIGRATION.md',
			'./PROTOCOL.md',
			'./docs/observability.md',
			'./docs/privacy-integration.md',
			'./docs/operations/v1/README.md',
			'./docs/capacity/v1/README.md',
			'./docs/translating.md',
			'./docs/compatibility.v2.csv',
			'./protocol.schema.json',
			'./test-vectors/README.md',
			PACKAGED_RELEASE_HISTORY
		]) {
			expect(README).toContain(`](${target})`);
		}
	});

	it('ships a stable release history and current versioned release route', () => {
		expect(PACKAGE.files).toContain('CHANGELOG.md');
		expect(README).toContain('](' + PACKAGED_RELEASE_HISTORY + ')');
	});

	it('gives companion docs a route back to their parent and release history', () => {
		for (const document of [MIGRATION, PROTOCOL]) {
			expect(document).toContain('](./README.md)');
		}
		expect(MIGRATION).toContain('](' + PACKAGED_RELEASE_HISTORY + ')');
		expect(PROTOCOL).toContain('](' + PACKAGED_RELEASE_HISTORY + ')');
		expect(VECTORS).toContain('](../README.md)');
		expect(VECTORS).toContain('](../PROTOCOL.md)');
		expect(VECTORS).toContain('](' + VECTORS_RELEASE_HISTORY + ')');
	});

	it('makes the schema, vectors, client, and server implementation paths clickable', () => {
		for (const target of [
			'./protocol.schema.json',
			'./test-vectors/README.md',
			'./src/client.js',
			'./src/runtime/wire.js',
			'./src/runtime/handler.js',
			'./src/vite.js',
			'./src/testing.js'
		]) {
			expect(PROTOCOL).toContain('](' + target + ')');
		}
	});
});
