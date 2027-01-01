// What a server loads at its start although nothing asked for it costs every
// start, and every worker again.

import { afterEach, describe, expect, it } from 'vitest';
import { variantOut } from './fixture/variants.js';
import { hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';

describe.runIf(hasUWS)('the HTML parser on the built server', () => {
	let server;
	afterEach(async () => { await server?.stop(); server = undefined; });
	const parser = async (variant) => {
		server = await startRealRuntime({ variant });
		return (await import(new URL('./fixture/' + variantOut(variant) + '/utils/html-parser.js', import.meta.url).href)).parse;
	};

	it.each([
		['not loaded without a limit for upgrades', 'default', 'undefined'],
		['not loaded when the waiting room is off', 'waitingoff', 'undefined'],
		['loaded for the waiting room that a limit brings', 'waitingdefault', 'function']
	])('is %s', async (_, variant, type) => {
		expect(await parser(variant)).toBeTypeOf(type);
	}, REAL_BOOT_BUDGET_MS);
});
