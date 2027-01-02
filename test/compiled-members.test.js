import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { afterAll, describe, expect, it } from 'vitest';
import { capCounts, topicSubscribers } from '../src/runtime/handler/state.js';
import { compiledMembers } from '../src/runtime/utils/compiled-members.js';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { createMessageAdmission } from '../src/runtime/utils/message-admission.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

setFlagsFromString('--allow-natives-syntax');
/** Whether V8 compiles reads of this object, or looks them up in a hash table. */
const compiled = /** @type {(object: object) => boolean} */ (new Function('object', 'return %HasFastProperties(object)'));

describe('objects that every message reads', () => {
	it('keep their members where V8 compiles the read', () => {
		expect(compiled(topicSubscribers)).toBe(true);
		expect(compiled(capCounts)).toBe(true);
		// Not only the first one of a process.
		for (let i = 0; i < 3; i++) {
			expect(compiled(createDeliveryAuthorization())).toBe(true);
			expect(compiled(createMessageAdmission(undefined))).toBe(true);
			expect(compiled(createMessageAdmission({ globalConcurrent: 4 }))).toBe(true);
		}
	});

	const stops = [];
	afterAll(async () => { for (const stop of stops) await stop(); });
	it.skipIf(!hasUWS)('also the observer of the built server', async () => {
		const runtime = await startRealRuntime({ variant: 'default' });
		stops.push(() => runtime.stop());
		const { deliveryObserver } = await import(pathToFileURL(path.resolve('test/fixture', variantOut('default'), 'handler/platform.js')).href);
		expect(compiled(deliveryObserver)).toBe(true);
	}, 30_000);
});

it('leaves getters alive, methods bound to the new object, and every attribute as it was', () => {
	let count = 1;
	const hidden = Symbol('hidden');
	const literal = {
		get count() { return count; },
		set count(value) { count = value * 2; },
		own() { return this; },
		[hidden]: 7
	};
	Object.defineProperty(literal, 'fixed', { value: 3, enumerable: false, writable: false, configurable: false });
	const object = compiledMembers(literal);
	count = 5;
	expect(object.count).toBe(5);
	object.count = 4;
	expect(literal.count).toBe(8);
	expect(object.own()).toBe(object);
	expect(Object.getOwnPropertyDescriptors(object)).toEqual(Object.getOwnPropertyDescriptors(literal));
	expect(Reflect.ownKeys(object)).toEqual(Reflect.ownKeys(literal));
});
