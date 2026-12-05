import { describe, expect, it } from 'vitest';
import config from '../vitest.config.js';

const plugin = config.plugins.find((entry) => entry.name === 'built-fixture-source-maps');
const code = 'export const port = 39055;';
const generated = '/repo/test/fixture/build/handler.js';
const variant = '/repo/test/fixture/build-waiting-default/server/internal.js?import';

describe('Vitest fixture maps', () => {
	function configure(watch, coverage) {
		plugin.configureVitest({ vitest: { config: { watch, coverage: { enabled: coverage } } } });
	}

	it('keeps generated fixture code without an inlined map in ordinary runs', () => {
		configure(false, false);
		expect(plugin.transform(code, generated)).toEqual({ code, map: { mappings: '' } });
		expect(plugin.transform(code, variant)).toEqual({ code, map: { mappings: '' } });
		expect(plugin.transform(code, '/repo/test/fixture/src/handler.js')).toBeUndefined();
		expect(plugin.transform(code, '/repo/src/runtime/handler.js')).toBeUndefined();
	});

	it.each([[true, false], [false, true]])('keeps maps in watch=%s and coverage=%s runs', (watch, coverage) => {
		configure(watch, coverage);
		expect(plugin.transform(code, generated)).toBeUndefined();
		expect(plugin.transform(code, variant)).toBeUndefined();
	});
});
