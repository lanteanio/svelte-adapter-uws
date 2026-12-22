// A message above the browser client's fixed limit, sent by every server surface
// to the bundled client: both ends say so, and neither repeats the content.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const LIMIT = 1048576;
let events, warnings;
beforeEach(() => {
	vi.resetModules();
	events = [];
	setOperationalEventSink(record => { if (record.event === 'wire.message.oversized') events.push(record.attributes); });
	warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { setOperationalEventSink(null); warnings.mockRestore(); });

const collect = store => {
	const values = [];
	store.subscribe(value => { if (value) values.push(value); });
	return values;
};

it.each(serverSurfaces)('reports it once on each side on %s', async (_surface, boot) => {
	const server = await boot({ subscribe() {} });
	const client = await import('../src/client.js');
	const connection = client.connect({ url: server.wsUrl });
	try {
		const { platform } = server;
		const seen = collect(client.on('secret-list')), dropped = collect(client.oversized);
		await vi.waitFor(() => expect(platform.subscribers('secret-list')).toBe(1), 4000);

		// Below the limit in characters, above it in bytes.
		const rows = 'ä'.repeat(600_000);
		const bytes = Buffer.byteLength(JSON.stringify({ topic: 'secret-list', event: 'set', data: rows }));
		let socket;
		platform.forEachSubscriber('secret-list', ws => { socket = ws; });
		platform.publish('secret-list', 'set', rows, { seq: false });
		platform.send(socket, '__rpc', 'call-7', rows);
		platform.send(socket, 'secret-list', 'set', 'small');
		await vi.waitFor(() => expect(seen.at(-1)?.data).toBe('small'), 8000);

		expect(client.features.oversized).toBe(true);
		expect(dropped).toEqual([
			{ topic: 'secret-list', event: 'set', bytes, limit: LIMIT },
			{ topic: '__rpc', event: 'call-7', bytes: expect.any(Number), limit: LIMIT }
		]);
		expect(seen).toEqual([expect.objectContaining({ data: 'small' })]);
		const lines = warnings.mock.calls.map(call => call.join(' ')).filter(line => line.includes('dropped a message'));
		expect(lines).toEqual([
			`[ws] dropped a message of ${bytes} bytes (limit ${LIMIT}), topic: secret-list`,
			expect.stringMatching(/topic: __rpc$/)
		]);

		expect(events).toEqual([expect.objectContaining({ bytes, limit: LIMIT, repeated: 0 })]);
		expect(events[0].topic).toEqual(expect.objectContaining({ kind: 'topic' }));
		expect(JSON.stringify(events)).not.toContain('secret-list');
	} finally {
		connection.close();
		await server.stop();
	}
}, REAL_BOOT_BUDGET_MS + 20_000);
