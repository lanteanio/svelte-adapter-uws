import { describe, expect, it } from 'vitest';
import { invalidRequestTarget } from '../src/runtime/utils/request-target.js';

describe('application request targets', () => {
	it.each(['', 'relative', '*'])('rejects a target without a leading slash (%j)', (target) => {
		expect(invalidRequestTarget(target, undefined)).toBe(true);
	});

	it('accepts origin-form paths and percent-encoded queries', () => {
		expect(invalidRequestTarget('/', undefined)).toBe(false);
		expect(invalidRequestTarget('/catalog', 'q=blue%20shoes')).toBe(false);
	});
});
