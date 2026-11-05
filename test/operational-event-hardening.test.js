// The operational-event pipeline is called from inside catch blocks on
// timers and request paths - places where a throw becomes an uncaught
// exception that kills the worker. That is not theoretical: an invalid
// dataClass at two pressure listener-failure sites once turned a throwing
// user onPressure callback into a worker crash, because createDiagnostic
// validated the class by throwing and nothing above it caught. These tests
// pin the two layers of the fix: emitOperationalEvent is total (it can drop
// an event, never throw), and every dataClass literal in the runtime is a
// declared class so nothing is ever dropped for that reason.

import { describe, expect, it, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnosticError, emitOperationalEvent, setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { getRuntimeEnv, resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { ADAPTER_ERROR_IDS, ADAPTER_ERROR_REGISTRY } from '../src/runtime/error-registry.js';
import { DATA_CLASSES } from '../src/runtime/observability-manifest.js';

const srcDir = fileURLToPath(new URL('../src', import.meta.url));

function walk(dir) {
	const files = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const absolute = path.join(dir, entry.name);
		if (entry.isDirectory()) files.push(...walk(absolute));
		else if (entry.isFile() && absolute.endsWith('.js')) files.push(absolute);
	}
	return files;
}

afterEach(() => {
	vi.restoreAllMocks();
	try { setOperationalEventSink(null); } catch { /* sink API absent */ }
});

describe('operational event hardening', () => {
	it('emitOperationalEvent never throws: an invalid record is dropped to console, not raised', () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		let record;
		expect(() => {
			record = emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.pressure',
				event: 'pressure.listener-failed',
				severity: 'error',
				dataClass: 'not-a-declared-class',
				message: 'A pressure listener failed.',
				attributes: {}
			});
		}).not.toThrow();
		expect(record).toBeNull();
		expect(consoleError).toHaveBeenCalled();
	});

	it('the default console sink survives unserializable attributes', () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(() => {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.test',
				event: 'test.unserializable',
				severity: 'error',
				message: 'Attributes that JSON.stringify rejects.',
				attributes: { big: BigInt(7) }
			});
		}).not.toThrow();
		// The envelope still reached the console even though the attributes
		// could not be rendered.
		expect(consoleError).toHaveBeenCalled();
	});

	// The three last-resort lines below are the pipeline reporting its own
	// collapse, and each one's registry entry sends an operator somewhere
	// specific. Nothing executed them until now, so the entries could - and did -
	// describe conditions their own code cannot produce: one blamed the formatter
	// for a console that refused a well-formed line, the other reported two lost
	// records when the first had already printed. A gate cannot read prose; these
	// drive each line from the condition it claims to be about.
	function printedErrors(spy) {
		return spy.mock.calls.flat().filter((value) => typeof value === 'string').join('\n');
	}

	it('separates a console that refuses the line from a record that cannot be rendered', () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		// Nothing wrong with this record. The WARN channel is broken - a host that
		// wrapped the console, a transport whose write end is gone.
		vi.spyOn(console, 'warn').mockImplementation(() => { throw new Error('transport gone'); });

		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.test',
			event: 'test.console-write',
			severity: 'warn',
			message: 'A record that formats perfectly well.',
			attributes: { ok: true }
		});

		const printed = printedErrors(consoleError);
		expect(printed).toContain('ADAPTER-ERR-DIAGNOSTIC-CONSOLE-WRITE');
		// The formatter never failed. Reporting this as a render collapse told the
		// operator to go and inspect the envelope of a record that is fine.
		expect(printed).not.toContain('ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE');
	});

	it('reports a render collapse when the process serialization itself is broken', () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		// The record here is entirely valid. What is broken is the serialization
		// the format is built on, which is the ONLY thing that can fail both
		// attempts - see the case below for why the record never can.
		vi.spyOn(JSON, 'stringify').mockImplementation(() => { throw new Error('serializer patched'); });

		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.test',
			event: 'test.render-collapse',
			severity: 'error',
			message: 'A perfectly valid record.',
			attributes: {}
		});

		const printed = printedErrors(consoleError);
		expect(printed).toContain('ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE');
		expect(printed).toContain('test.render-collapse');
		expect(printed).not.toContain('ADAPTER-ERR-DIAGNOSTIC-CONSOLE-WRITE');
	});

	it('cannot be driven into a render collapse by any record the runtime accepts', () => {
		// This is the property the entry above rests on, and the reason its
		// guidance sends an operator at the process rather than at the emitter.
		// The retry strips the attributes, and everything createDiagnostic leaves
		// behind is a bounded string or number it produced itself - the message is
		// cut to 512 characters at creation - so the second attempt has nothing
		// left that JSON can refuse. Every hostile payload below is absorbed.
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const circular = /** @type {any} */ ({});
		circular.self = circular;
		const hostile = [
			['bigint', { big: BigInt(7) }],
			['circular', circular],
			['throwing-getter', { get boom() { throw new Error('hostile getter'); } }],
			['huge-message', { note: 'x'.repeat(4096) }]
		];

		for (const [name, attributes] of hostile) {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.test',
				event: 'test.hostile-payload',
				severity: 'error',
				message: 'y'.repeat(4096),
				attributes
			});
			expect(printedErrors(consoleError), name).not.toContain('ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE');
		}
	});

	it('cannot be driven into a render collapse by a sink that mutates the record', () => {
		// A configured sink is handed the record by reference. One that mutated a
		// validated field and then threw gave the fallback a record it could no
		// longer rebuild, and that reached the render collapse with the process
		// serializer perfectly healthy - the one cause that entry rules out. The
		// record is frozen at the trust boundary now, so the mutation is refused
		// rather than absorbed and then documented.
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		/** @type {any} */
		let seen = null;
		setOperationalEventSink((record) => {
			seen = record;
			// Both of these would produce the collapse if they landed: severity
			// makes the rebuild fail validation, message makes it unserializable.
			try { record.severity = 'not-a-severity'; } catch { /* refused, which is the point */ }
			try { record.message = BigInt(7); } catch { /* refused */ }
			throw new Error('sink down');
		});

		emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.test',
			event: 'test.mutating-sink',
			severity: 'error',
			message: 'A valid record handed to a hostile sink.',
			attributes: {}
		});

		const printed = printedErrors(consoleError);
		expect(JSON.stringify({}), 'the serializer is healthy throughout').toBe('{}');
		expect(printed).not.toContain('ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE');
		// The ordinary fallback ran instead: the event and its sink-failure notice.
		expect(printed).toContain('A valid record handed to a hostile sink.');
		expect(printed).toContain('operational.sink.failed');
		expect(Object.isFrozen(seen), 'the sink must not receive a mutable record').toBe(true);
	});

	it('survives a serialization that refuses only some shapes, and says so', () => {
		// A wrapper that refuses one shape - a scrubber keyed on a field, a size
		// ceiling - is not the total failure the entry first described. Under it
		// the collapse line prints for the matching record while every other
		// diagnostic keeps working, so "the whole operational stream is gone" was
		// wrong, and so was pointing the operator at `JSON.stringify({})`: that
		// returns `{}` under exactly this wrapper and reads as all-clear.
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const real = JSON.stringify;
		vi.spyOn(JSON, 'stringify').mockImplementation(function (value, ...rest) {
			const text = real.call(JSON, value, ...rest);
			if (typeof text === 'string' && text.includes('refuse-me')) throw new Error('wrapper refused');
			return text;
		});

		const emit = (event, message) => emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.test',
			event,
			severity: 'error',
			message,
			attributes: {}
		});
		emit('test.selective-refused', 'carries the refuse-me marker');
		emit('test.selective-ordinary', 'an ordinary record');

		const printed = printedErrors(consoleError);
		expect(printed).toContain('ADAPTER-ERR-DIAGNOSTIC-RENDER-COLLAPSE');
		expect(printed).toContain('test.selective-refused');
		// The stream did NOT go quiet, which is the half the entry had wrong.
		expect(printed).toContain('an ordinary record');
		// And the check the entry used to prescribe still reads as healthy here.
		expect(JSON.stringify({})).toBe('{}');

		const entry = ADAPTER_ERROR_REGISTRY.find(
			(candidate) => candidate.id === ADAPTER_ERROR_IDS.DIAGNOSTIC_RENDER_COLLAPSE
		);
		// So the guidance must not settle it on the trivial case alone, and must
		// not promise that everything else is gone. It has to name a second test,
		// and that test is the shape the RETRY formats - the envelope with no
		// attributes, which is what threw. Note this record carried `attributes:
		// {}` and still collapsed: the attributes were never the input under
		// suspicion, so guidance sending the operator to serialize them would
		// convict a wrapper on evidence this failure cannot supply.
		expect(entry.nextAction).toMatch(/no attributes|without attributes/i);
		expect(entry.nextAction).not.toMatch(/on the event's own attributes/);
		expect(entry.consequence).toMatch(/selective|only certain shapes/);
	});

	it('points the render-collapse guidance at the process, never at the emitter', () => {
		// Three of these entries have now shipped guidance for a state their own
		// code cannot be in, and a counting gate cannot see it. The case above
		// produces this line from a VALID record emitted by the adapter itself, so
		// any guidance naming the record or its emitter as the thing to inspect is
		// wrong by construction, whatever else it says.
		const entry = ADAPTER_ERROR_REGISTRY.find(
			(candidate) => candidate.id === ADAPTER_ERROR_IDS.DIAGNOSTIC_RENDER_COLLAPSE
		);
		expect(entry, 'the render-collapse entry must exist').toBeTruthy();
		expect(entry.nextAction).toMatch(/JSON\.stringify/);
		expect(entry.nextAction).toMatch(/not (a suspect|start at the emitter)/);
	});

	it('keeps the original event when a broken sink is reported and the notice cannot be built', () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		setOperationalEventSink(() => { throw new Error('sink down'); });
		// The notice stamps its own wall clock and this one refuses. The event
		// under test carries an explicit occurredAt, so the broken clock is met
		// ONLY while building the notice - the shape the entry now describes.
		const base = getRuntimeEnv();
		setRuntimeEnv({
			...base,
			clock: { ...base.clock, wallEpoch: () => { throw new Error('clock gone'); } }
		});

		try {
			emitOperationalEvent({
				source: 'svelte-adapter-uws',
				component: 'runtime.test',
				event: 'test.sink-notice',
				severity: 'error',
				message: 'The sink will refuse this one.',
				occurredAt: '2026-08-02T12:00:00.000Z',
				attributes: {}
			});
		} finally {
			resetRuntimeEnv();
		}

		const printed = printedErrors(consoleError);
		expect(printed).toContain('ADAPTER-ERR-DIAGNOSTIC-SINK-NOTICE');
		// The original event is NOT lost. It is printed by the console fallback
		// before anything about the notice can fail, which is why telling an
		// operator that two records went missing was wrong.
		expect(printed).toContain('[lantean/diagnostic');
		expect(printed).toContain('The sink will refuse this one.');
	});

	it('every dataClass literal in the runtime names a declared class', () => {
		// The totality guard above stops a crash; this stops the silent
		// event-drop that an undeclared class would now cause instead.
		const declared = new Set(Object.keys(DATA_CLASSES));
		const offenders = [];
		for (const file of walk(srcDir)) {
			const source = readFileSync(file, 'utf8');
			// Either quote style, any casing: a quoted literal that is not a
			// declared class is an offense regardless of how it is spelled.
			for (const match of source.matchAll(/dataClass:\s*['"]([\w-]+)['"]/g)) {
				if (!declared.has(match[1])) {
					offenders.push(path.relative(srcDir, file) + ': ' + match[1]);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	it('classifies caught values with bounded name, code, and message', () => {
		const err = new Error('x'.repeat(2000));
		/** @type {any} */ (err).code = 'E_SOMETHING';
		expect(diagnosticError(err)).toEqual({
			name: 'Error',
			code: 'E_SOMETHING',
			message: 'x'.repeat(512)
		});
		expect(diagnosticError('plain string')).toEqual({
			name: 'Error',
			code: null,
			message: 'plain string'
		});
		const hostile = new Proxy({}, { get() { throw new Error('trap'); } });
		expect(() => diagnosticError(hostile)).not.toThrow();
	});

	it.each([null, { slice() { return { secret: 'private-diagnostic-slice' }; } }])('captures changing diagnostic fields once before bounding them: %j', laterName => {
		const reads = { name: 0, code: 0, message: 0 };
		const failure = {
			get name() { return reads.name++ === 0 ? 'RecoverFailure' : laterName; },
			get code() { return reads.code++ === 0 ? 'UNAVAILABLE' : { private: 'private-diagnostic-code' }; },
			get message() { if (reads.message++ > 0) throw new Error('private-diagnostic-message'); return 'backfill unavailable'; },
			stack: 'private-diagnostic-stack', detail: { secret: 'private-diagnostic-detail' }
		};
		const record = diagnosticError(failure);
		expect(record).toEqual({ name: 'RecoverFailure', code: 'UNAVAILABLE', message: 'backfill unavailable' });
		expect(reads).toEqual({ name: 1, code: 1, message: 1 });
		expect(JSON.stringify(record)).not.toContain('private-diagnostic');
	});

	it('ignores object-valued names and contains each throwing getter independently', () => {
		const slice = vi.fn(() => ({ secret: 'private-diagnostic-slice' }));
		const code = { toString: () => 'UNAVAILABLE' };
		expect(diagnosticError({ name: { slice }, code, message: 42 })).toEqual({ name: 'Error', code: 'UNAVAILABLE', message: '42' });
		expect(slice).not.toHaveBeenCalled();
		const reads = [];
		const failure = {};
		for (const key of ['name', 'code', 'message']) Object.defineProperty(failure, key, { get() { reads.push(key); throw new Error('private-diagnostic-getter'); } });
		expect(diagnosticError(failure)).toEqual({ name: 'Error', code: null, message: 'Uninspectable thrown value' });
		expect(reads).toEqual(['name', 'code', 'message']);
	});

	it('contains revoked proxies and changing or throwing proxy getters', () => {
		const revoked = Proxy.revocable({}, {}); revoked.revoke();
		expect(diagnosticError(revoked.proxy)).toEqual({ name: 'Error', code: null, message: 'Uninspectable thrown value' });
		const reads = new Map();
		const changing = new Proxy({}, { get(_target, key) {
			const count = (reads.get(key) ?? 0) + 1; reads.set(key, count);
			if (count > 1) throw new Error('private-diagnostic-second-read');
			return { name: 'ProxyFailure', code: 17, message: 'proxy failure' }[key];
		} });
		expect(diagnosticError(changing)).toEqual({ name: 'ProxyFailure', code: '17', message: 'proxy failure' });
		expect([...reads]).toEqual([['name', 1], ['code', 1], ['message', 1]]);
	});

	it('contains failed String conversions and preserves ordinary primitive formatting', () => {
		const hostile = { [Symbol.toPrimitive]() { throw new Error('private-diagnostic-coercion'); } };
		expect(diagnosticError({ name: 'RecoverFailure', code: hostile, message: hostile })).toEqual({ name: 'RecoverFailure', code: null, message: 'Uninspectable thrown value' });
		for (const value of [null, undefined, true, 42, 7n, Symbol('failure')]) expect(diagnosticError(value)).toEqual({ name: 'Error', code: null, message: String(value) });
		expect(diagnosticError({ name: 'n'.repeat(81), code: { toString: () => 'c'.repeat(81) }, message: { toString: () => 'm'.repeat(513) } })).toEqual({ name: 'n'.repeat(80), code: 'c'.repeat(80), message: 'm'.repeat(512) });
	});

	it('uses the primitive string slicer even when an error getter changes the prototype', () => {
		const original = String.prototype.slice;
		const privateSlice = vi.fn(() => ({ secret: 'private-diagnostic-slice' }));
		let record;
		try {
			record = diagnosticError({ get name() { String.prototype.slice = privateSlice; return 'n'.repeat(81); }, code: 'c'.repeat(81), message: 'm'.repeat(513) });
		} finally { String.prototype.slice = original; }
		expect(record).toEqual({ name: 'n'.repeat(80), code: 'c'.repeat(80), message: 'm'.repeat(512) });
		expect(privateSlice).not.toHaveBeenCalled();
	});

	it('uses the captured apply even when an error getter replaces Reflect.apply', () => {
		const original = Reflect.apply;
		const privateApply = vi.fn(() => ({ secret: 'private-diagnostic-apply' }));
		let record;
		try {
			record = diagnosticError({ get name() { Reflect.apply = privateApply; return 'n'.repeat(81); }, code: 'c'.repeat(81), message: 'm'.repeat(513) });
		} finally { Reflect.apply = original; }
		expect(record).toEqual({ name: 'n'.repeat(80), code: 'c'.repeat(80), message: 'm'.repeat(512) });
		expect(privateApply).not.toHaveBeenCalled();
	});

	it('the pressure listener-failure record shape is valid and pseudonymous', () => {
		// The exact input src/runtime/handler/pressure-metrics.js emits when a
		// user onPressure callback throws: it must produce a real record, not
		// a drop and not a throw.
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
		const record = emitOperationalEvent({
			source: 'svelte-adapter-uws',
			component: 'runtime.pressure',
			event: 'pressure.listener-failed',
			severity: 'error',
			dataClass: 'pseudonymous',
			message: 'A pressure listener failed.',
			attributes: { error: diagnosticError(new Error('listener boom')) }
		});
		expect(record).not.toBeNull();
		expect(record.dataClass).toBe('pseudonymous');
		expect(record.attributes.error.message).toBe('listener boom');
		expect(consoleError).toHaveBeenCalledTimes(1);
	});
});
