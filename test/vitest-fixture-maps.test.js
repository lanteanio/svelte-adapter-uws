import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import config from '../vitest.config.js';

const plugin = config.plugins.find((entry) => entry.name === 'built-fixture-source-maps');
const code = 'export const port = 39055;';
const fixtureRoot = fileURLToPath(new URL('./fixture/', import.meta.url)).replaceAll('\\', '/');
const generated = fixtureRoot + 'build/handler.js';
const variant = fixtureRoot + 'build-waiting-default/server/internal.js?import';

describe('Vitest fixture maps', () => {
	function configure(watch, coverage) {
		plugin.configureVitest({ vitest: { config: { watch, coverage: { enabled: coverage } } } });
	}

	it.each([false, true])('keeps generated fixture code without an inlined map when coverage is %s', (coverage) => {
		configure(false, coverage);
		expect(plugin.transform(code, generated)).toEqual({ code, map: { mappings: '' } });
		expect(plugin.transform(code, variant)).toEqual({ code, map: { mappings: '' } });
		expect(plugin.transform(code, fixtureRoot + 'src/handler.js')).toBeUndefined();
		expect(plugin.transform(code, '/repo/src/runtime/handler.js')).toBeUndefined();
	});

	it('uses the checkout fixture path and file extension before the query', () => {
		configure(false, false);
		expect(plugin.transform(code, '/other/test/fixture/build/handler.js')).toBeUndefined();
		expect(plugin.transform(code, '/repo/module.js?path=' + generated)).toBeUndefined();
		expect(plugin.transform(code, fixtureRoot + 'build/data.json?filename=handler.js')).toBeUndefined();
	});

	it('keeps maps in watch runs', () => {
		configure(true, false);
		expect(plugin.transform(code, generated)).toBeUndefined();
		expect(plugin.transform(code, variant)).toBeUndefined();
	});

	it('leaves the built fixtures out of coverage reports', () => {
		expect(config.test.coverage.exclude).toEqual(['test/fixture/build*/**']);
	});
});
