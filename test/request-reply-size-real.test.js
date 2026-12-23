// A reply of the bundled client at the control-frame ceiling: the last size that
// arrives, and the error the waiting request gets for a larger one.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

let warnings;
beforeEach(() => { warnings = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warnings.mockRestore(); });

async function join(server, handler) {
	vi.resetModules();
	const client = await import('../src/client.js');
	const connection = client.connect({ url: server.wsUrl });
	client.onRequest(handler);
	client.on('room').subscribe(() => {});
	return connection;
}

it.each(serverSurfaces)('sends a reply up to the limit and an error above it on %s', async (_surface, boot) => {
	const server = await boot({ subscribe() {} });
	const { platform } = server;
	const connections = [];
	try {
		connections.push(await join(server, (event, data) => {
			if (event === 'throw') throw new Error(data.repeat(20_000));
			return data.repeat ? data : data.char.repeat(data.count) + 'x'.repeat(data.rest);
		}));
		let ws;
		await vi.waitFor(() => { platform.forEachSubscriber('room', socket => { ws = socket; }); expect(ws).toBeDefined(); }, 4000);
		// Longer than the test runs: a reply that is lost must not look like an error reply.
		const ask = (event, data) => platform.request(ws, event, data, { timeoutMs: 60_000 });

		const overhead = Buffer.byteLength('{"type":"reply","ref":1,"data":""}');
		for (const char of ['a', 'ä', '\u{1f600}']) {
			const size = Buffer.byteLength(char), room = 8191 - overhead;
			const fit = { char, count: Math.floor(room / size), rest: room % size };
			expect(Buffer.byteLength(await ask('ask', fit))).toBe(room);
			await expect(ask('ask', { ...fit, rest: fit.rest + 1 })).rejects.toThrow('The reply has 8192 bytes, the limit is 8191');
		}
		// Each of these characters takes six bytes in the frame.
		for (const char of ['no ', '\u0001']) await expect(ask('throw', char)).rejects.toThrow(char.repeat(400));

		connections.push(await join(server, () => 'here'));
		await vi.waitFor(() => expect(platform.subscribers('room')).toBe(2), 4000);
		const results = await platform.requestTopic('room', 'ask', { char: 'a', count: 20_000, rest: 0 }, { timeoutMs: 60_000 });
		expect(results).toHaveLength(2);
		expect(results).toContainEqual({ ok: true, reply: 'here' });
		expect(results).toContainEqual({ ok: false, error: expect.stringMatching(/^The reply has 200\d\d bytes, the limit is 8191$/) });
		expect(warnings.mock.calls.flat().join()).not.toContain('CONTROL_FRAME_TOO_LARGE');
	} finally {
		for (const connection of connections) connection.close();
		await server.stop();
	}
}, REAL_BOOT_BUDGET_MS + 20_000);
