import { afterEach, describe, expect, it, vi } from 'vitest';
import * as client from '../src/client.js';
import { throttle, debounce } from '../src/plugins/throttle/server.js';
import { createDedup } from '../src/plugins/dedup/server.js';
import { createSession } from '../src/plugins/session/server.js';
import { createLock } from '../src/plugins/lock/server.js';
import { createQueue } from '../src/plugins/queue/server.js';
import { createWebhookAdmission, createRetryBudget, createWebhookBreaker } from '../src/plugins/webhooks/controls.js';
import { createSmoothAuthority, createSmoothWireCodec } from '../src/plugins/smooth/server.js';
import { createCellWireCodec } from '../src/plugins/smooth/cell-codec.js';
import { createSmoothChannel } from '../src/plugins/smooth/client.js';
import { createCrdtWireCodec } from '../src/plugins/crdt/codec.js';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { createCrdtChannel } from '../src/plugins/crdt/channel.js';
import { createChannel } from '../src/plugins/channels/server.js';
import { createMiddleware } from '../src/plugins/middleware/server.js';

const apply = (state) => state;
const smoothTransport = { sendCommand() {}, sync: async () => null };
const crdtTransport = { sendUpdate() {}, sync: async () => null };
const factories = [
	['throttle', (o) => throttle(10, o), { maxTopics: null, maxTopicLength: null }, 'maxTopicLenght', 'maxTopicLength'],
	['debounce', (o) => debounce(10, o), { maxTopics: null, maxTopicLength: null }, 'maxTopicLenght', 'maxTopicLength'],
	['createDedup', (o) => createDedup({ ttl: 100, ...o }), { maxEntries: null, maxIdLength: null }, 'maxEntrie', 'maxEntries'],
	['createSession', (o) => createSession({ ttl: 100, ...o }), { maxEntries: null }, 'maxEntrie', 'maxEntries'],
	['createLock', createLock, { maxKeys: null, maxKeyLength: null, maxWaitersPerKey: null }, 'maxKeyLenght', 'maxKeyLength'],
	['createQueue', createQueue, { concurrency: null, maxSize: null, maxKeys: null, maxPendingTotal: null, maxRunningTotal: null, maxKeyLength: null, onDrop: null }, 'concurency', 'concurrency'],
	['createWebhookAdmission', createWebhookAdmission, { capacity: null, refillPerSec: null, maxKeys: null }, 'capcity', 'capacity'],
	['createRetryBudget', createRetryBudget, { capacity: null, refillPerSec: null, maxKeys: null }, 'capcity', 'capacity'],
	['createWebhookBreaker', createWebhookBreaker, { failureThreshold: null, resetMs: null, maxKeys: null }, 'resetMss', 'resetMs'],
	['createSmoothAuthority', (o) => createSmoothAuthority({ apply, ...o }), { onMissing: null, queueCap: null, maxCommandsPerTick: null }, 'queueCpa', 'queueCap'],
	['createSmoothWireCodec', createSmoothWireCodec, { binary: null, timeSource: null }, 'binar', 'binary'],
	['createCellWireCodec', createCellWireCodec, { binary: null }, 'binar', 'binary'],
	['createCrdtWireCodec', createCrdtWireCodec, { binary: null }, 'binar', 'binary'],
	['createCrdtAuthority', createCrdtAuthority, { persist: null, debounceWait: null, debounceMaxWait: null, snapshotEvery: null, flushTimeout: null, persistOnEmpty: null, gc: null, onError: null }, 'debounceWiat', 'debounceWait'],
	['createCrdtChannel', (o) => createCrdtChannel({ transport: crdtTransport, ...o }), { gc: null, reconcileIntervalMs: null }, 'reconcileIntervalMss', 'reconcileIntervalMs'],
	['createSmoothChannel', (o) => createSmoothChannel({ apply, initial: null, transport: smoothTransport, ...o }), { computeError: null, errorThreshold: null, smoothTimeMs: null, windowCap: null, windowMaxAgeMs: null, interpolationMs: null, extrapolateMs: null, snapGapMs: null, snapSpeedPerSec: null, stallMs: null, resumeEaseMs: null, cmdRate: null, wire: null, mode: null }, 'smoothTimeMss', 'smoothTimeMs']
];

function dispose(value) { value?.destroy?.(); }
afterEach(() => vi.restoreAllMocks());

describe('remaining plugin option factories', () => {
	for (const [name, create, omitted, typo, key] of factories) {
		it(name + ' uses absent defaults for null configuration without changing the input', () => {
			const input = { ...omitted };
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const value = create(input);
			try {
				expect(input).toEqual(omitted);
				expect(warn).not.toHaveBeenCalled();
			} finally { dispose(value); }
		});
		it(name + ' aggregates unknown keys, suggests the documented spelling and warns once', () => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const input = { [typo]: null, unusedPluginSetting: 1 };
			dispose(create(input));
			dispose(create(input));
			expect(warn).toHaveBeenCalledTimes(1);
			const message = String(warn.mock.calls[0][0]);
			expect(message).toContain('unknown ' + name + ' option(s)');
			expect(message).toContain(typo + " (did you mean '" + key + "'?)");
			expect(message).toContain('unusedPluginSetting');
		});
	}
});

describe('application data and invalid option values', () => {
	it('preserves null as smooth initial application state and accepts absent nested codecs', () => {
		const channel = createSmoothChannel({ apply, initial: null, transport: smoothTransport, wire: { state: null, command: null } });
		try { expect(channel.predicted).toBeNull(); } finally { channel.destroy(); }
	});
	it('keeps arbitrary channel event names and null validators as application schema', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const channel = createChannel('topic', { arbitraryEvent: null });
		const platform = { publish: vi.fn() };
		const payload = { arbitrary: 'value' };
		channel.publish(platform, 'arbitraryEvent', payload);
		expect(platform.publish).toHaveBeenCalledWith('topic', 'arbitraryEvent', payload, undefined);
		expect(warn).not.toHaveBeenCalled();
	});
	it('keeps middleware function arguments separate from option bags', () => {
		expect(() => createMiddleware(null)).toThrow('each argument must be a function');
		expect(() => createMiddleware(() => {})).not.toThrow();
	});
	it('aggregates unknown nested wire and persistence options', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		dispose(createSmoothChannel({ apply, initial: null, transport: smoothTransport, wire: { statee: null, comand: null } }));
		dispose(createCrdtAuthority({ persist: { lod: null, stor: null } }));
		expect(warn).toHaveBeenCalledTimes(2);
		expect(String(warn.mock.calls[0][0])).toContain("wire.statee (did you mean 'wire.state'?)");
		expect(String(warn.mock.calls[1][0])).toContain('persist.lod');
		expect(String(warn.mock.calls[1][0])).toContain("persist.stor (did you mean 'persist.store'?)");
	});
	it('rejects ignored flags and invalid smooth hooks with plain Error', () => {
		for (const create of [createSmoothWireCodec, createCellWireCodec, createCrdtWireCodec]) {
			expect(() => create({ binary: 'false' })).toThrow(/must be true or false/);
			expect(create({ binary: false })).toBeNull();
		}
		for (const options of [{ apply: null }, { apply, onMissing: 1 }, { apply, queueCap: 0 }, { apply, maxCommandsPerTick: 0 }]) {
			try { createSmoothAuthority(options); throw new TypeError('accepted invalid options'); }
			catch (error) { expect(Object.getPrototypeOf(error)).toBe(Error.prototype); }
		}
		expect(() => createCrdtAuthority({ gc: 'false' })).toThrow(/must be true or false/);
		expect(() => createCrdtAuthority({ persistOnEmpty: 0 })).toThrow(/must be true or false/);
		expect(() => createCrdtChannel({ transport: crdtTransport, gc: 1 })).toThrow(/must be true or false/);
	});
	it('refuses overflowing scheduled delays and preserves lazy expiry durations and infinite flush opt-out', () => {
		const tooLong = 0x80000000;
		for (const factory of [throttle, debounce]) expect(() => factory(tooLong)).toThrow(/2147483647/);
		for (const key of ['debounceWait', 'debounceMaxWait', 'flushTimeout']) expect(() => createCrdtAuthority({ [key]: tooLong })).toThrow(/2147483647/);
		expect(() => createSmoothChannel({ apply, initial: null, transport: smoothTransport, cmdRate: 1000 / tooLong })).toThrow(/2147483647/);
		dispose(createCrdtAuthority({ debounceWait: 0x7fffffff, debounceMaxWait: 0x7fffffff, flushTimeout: Infinity }));
		expect(() => createDedup({ ttl: tooLong })).not.toThrow();
		expect(() => createSession({ ttl: tooLong })).not.toThrow();
		expect(() => createWebhookBreaker({ resetMs: tooLong })).not.toThrow();
	});
});

describe('smooth option validation and ingress ownership', () => {
	it('rejects a rate-derived timer overflow before acquiring an ingress binding', () => {
		const bind = vi.spyOn(client, 'bindIngress').mockReturnValue({ send: () => false, live: () => false, dispose() {} });
		expect(() => createSmoothChannel({
			apply,
			initial: {},
			cmdRate: 1000 / 2147483648,
			transport: { ...smoothTransport, ingress: { topic: 'commands' } }
		})).toThrow(/2147483647/);
		expect(bind).not.toHaveBeenCalled();
	});

	it('rejects an invalid mode with a plain Error before acquiring an ingress binding', () => {
		const bind = vi.spyOn(client, 'bindIngress').mockReturnValue({ send: () => false, live: () => false, dispose() {} });
		for (const mode of ['fast', 1, true, {}]) {
			try {
				createSmoothChannel({
					apply,
					initial: {},
					mode,
					transport: { ...smoothTransport, ingress: { topic: 'commands' } }
				});
				throw new TypeError('accepted invalid mode');
			} catch (error) {
				expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
				expect(error.message).toContain('mode');
			}
		}
		expect(bind).not.toHaveBeenCalled();
	});

	it('acquires and releases its ingress binding for valid options', () => {
		const dispose = vi.fn();
		const bind = vi.spyOn(client, 'bindIngress').mockReturnValue({ send: () => false, live: () => false, dispose });
		const channel = createSmoothChannel({ apply, initial: {}, transport: { ...smoothTransport, ingress: { topic: 'commands' } } });
		try {
			expect(bind).toHaveBeenCalledTimes(1);
		} finally {
			channel.destroy();
		}
		expect(dispose).toHaveBeenCalledTimes(1);
	});
});
