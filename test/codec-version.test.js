import { describe, expect, it, vi } from 'vitest';
import { connect, registerWireCodec } from '../src/client.js';
import { createTestServer } from '../src/testing.js';
import { hasUWS } from './helpers/real-runtime.js';

it.each([
	[undefined, 0], [null, 0], [0, 0], [1, 1], [127, 127], [128, 0], [200, 72], [255, 127], [256, 0], [1.5, 1], ['3', 3], [NaN, 0]
])('carries version %s as %i and leaves the layout bit to the caller', async (version, carried) => {
	vi.resetModules();
	const { versionByte } = await import('../src/runtime/utils/codec-version.js');
	expect(versionByte(version)).toBe(carried);
	expect(versionByte(version, true)).toBe(carried + 128);
});

it('reports a version that does not fit once and stays silent for valid ones', async () => {
	vi.resetModules();
	const { setOperationalEventSink } = await import('../src/observability.js');
	const { versionByte } = await import('../src/runtime/utils/codec-version.js');
	const events = [];
	const stop = setOperationalEventSink(event => { events.push(event); });
	try {
		for (const version of [undefined, 0, 127]) versionByte(version);
		expect(events).toEqual([]);
		for (const version of [200, 128, -1]) versionByte(version);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			event: 'wire.schema-version.truncated',
			attributes: { errorId: 'ADAPTER-ERR-WIRE-SCHEMA-VERSION', carriedVersion: 72 }
		});
	} finally {
		stop();
	}
});

(hasUWS ? describe : describe.skip)('a codec with a version above 127', () => {
	it('keeps delivering bytes and positions to a decoder that ignores the version', async () => {
		const server = await createTestServer({});
		const seen = [];
		registerWireCodec('raw:', {
			capability: 'raw:1', sink: true,
			decode: (payload, _state, version, seq, topic) => { seen.push([[...payload], version, seq, topic]); }
		});
		const connection = connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
		try {
			connection.on('raw:feed').subscribe(() => {});
			await expect.poll(() => server.platform.subscribers('raw:feed')).toBe(1);
			const wire = { capability: 'raw:1', schemaVersion: 200, encode: (_event, data) => data };
			server.platform.publishWire('raw:feed', 'bytes', Uint8Array.of(1, 2), wire, { seq: false });
			server.platform.publishWire('raw:feed', 'bytes', Uint8Array.of(3), wire);
			await expect.poll(() => seen).toEqual([[[1, 2], 72, 0, 'raw:feed'], [[3], 72, 1, 'raw:feed']]);
		} finally {
			connection.close();
			await server.close();
		}
	});
});
