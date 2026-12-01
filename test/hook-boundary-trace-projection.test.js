// Verify hook-boundary.js projects thrown message-hook errors into a bounded,
// stack-free Error before handing them to span.recordException().

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	provider: { startSpan: vi.fn() }
}));

vi.mock('../src/runtime/tracing-bridge.js', () => ({
	tracingProvider: mocks.provider
}));

const { runMessageHook } = await import('../src/runtime/utils/hook-boundary.js');
const { setOperationalEventSink } = await import('../src/runtime/diagnostic.js');

let spans;

beforeEach(() => {
	spans = [];
	mocks.provider.startSpan.mockReset();
	mocks.provider.startSpan.mockImplementation((name, options) => {
		const entry = { name, options, errors: [], ended: 0 };
		spans.push(entry);
		return {
			spanContext: () => ({
				traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
				spanId: '0000000000000001',
				traceFlags: 1
			}),
			recordException(error) { entry.errors.push(error); },
			end() { entry.ended++; }
		};
	});
});

afterEach(() => {
	setOperationalEventSink(null);
	vi.restoreAllMocks();
});

describe('hook-boundary trace exception projection', () => {
	it('hands a bounded, stack-free Error projection to span.recordException', async () => {
		const events = [];
		setOperationalEventSink((record) => events.push(record));

		const rawError = Object.assign(new Error('m'.repeat(800)), {
			name: 'N'.repeat(120),
			code: 'E_SECRET_CODE',
			secretPayload: 'must-not-reach-tracer',
			stack: 'private-stack-trace-line'
		});
		const ws = { end: vi.fn() };
		await runMessageHook(() => { throw rawError; }, ws, {});

		expect(ws.end).toHaveBeenCalledWith(1011, 'Message handler error');
		expect(spans).toHaveLength(1);
		expect(spans[0].ended).toBe(1);
		expect(spans[0].errors).toHaveLength(1);

		const recorded = spans[0].errors[0];
		expect(recorded).toBeInstanceOf(Error);
		expect(recorded).not.toBe(rawError);
		expect(recorded.name).toBe('N'.repeat(80));
		expect(recorded.message).toBe('m'.repeat(512));
		expect(recorded.code).toBe('E_SECRET_CODE');
		expect(recorded.stack).toBeUndefined();
		expect(recorded.secretPayload).toBeUndefined();
		expect(Object.keys(recorded).sort()).toEqual(['code', 'name']);
		expect(Object.getOwnPropertyNames(recorded).sort()).toEqual(['code', 'message', 'name', 'stack']);

		expect(events).toHaveLength(1);
		expect(events[0].dataClass).toBe('application');
	});

	it('omits code on the projected trace Error when the thrown error has no code', async () => {
		setOperationalEventSink(() => {});
		const ws = { end: vi.fn() };
		await runMessageHook(() => { throw new Error('plain failure'); }, ws, {});
		expect(spans).toHaveLength(1);
		const recorded = spans[0].errors[0];
		expect(recorded).toBeInstanceOf(Error);
		expect(recorded.message).toBe('plain failure');
		expect(recorded.stack).toBeUndefined();
		expect('code' in recorded).toBe(false);
	});
});
