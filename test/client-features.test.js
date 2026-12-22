// The client's `features` record is how a library tells a capability this
// client has from one an older client lacks. Flags are only ever added, with
// the behaviour they name, and never removed or set false within a major
// version, so the exact set below changes only by growing.

import { describe, expect, it } from 'vitest';
import * as adapterClient from '../src/client.js';

describe('client features', () => {
	it('declares exactly the shipped capabilities', () => {
		expect(adapterClient.features).toEqual({ sourceGap: true, resolveUrl: true, oversized: true });
		for (const value of Object.values(adapterClient.features)) expect(value).toBe(true);
	});

	it('is frozen, so no caller can switch a flag', () => {
		expect(Object.isFrozen(adapterClient.features)).toBe(true);
		expect(() => { /** @type {any} */ (adapterClient.features).sourceGap = false; }).toThrow(TypeError);
		expect(() => { /** @type {any} */ (adapterClient.features).other = true; }).toThrow(TypeError);
		expect(adapterClient.features.sourceGap).toBe(true);
	});
});
