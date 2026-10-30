// Text frames that are not valid UTF-8, sent by an application's hook through
// the raw socket, on the built production handler, createTestServer and Vite
// dev. A peer fails the connection on such a frame (RFC 6455 8.1), so a string
// goes out with U+FFFD for each unpaired surrogate, bytes that are not UTF-8
// throw before reaching the socket, and a topic with an unpaired surrogate is
// refused. What arrives is read off a raw client socket: frame type, bytes,
// and whether the connection survived.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, label, ms = 5000) {
	const until = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() >= until) throw new Error(label + ' deadline');
		await pause(5);
	}
}

/** The same probe the built fixture's message hook runs. */
const handler = {
	message(ws, { data, platform }) {
		const msg = JSON.parse(Buffer.from(data).toString());
		if (msg?.type === 'name-probe') {
			const outcome = (fn) => { try { fn(); return 'sent'; } catch (error) { return error.constructor.name; } };
			platform.send(ws, 'probe', 'names', {
				topic: outcome(() => platform.publish('n' + String.fromCharCode(0xd800), 'e', 1)),
				event: outcome(() => platform.publish('n', String.fromCharCode(0xdfff), 1)),
				pair: outcome(() => platform.publish('n' + String.fromCodePoint(0x1f600), 'e', 1)),
				data: outcome(() => platform.send(ws, 'probe', 'lone-data', String.fromCharCode(0xd800)))
			});
			return;
		}
		if (msg?.type !== 'text-frame-probe') return;
		const outcome = (fn) => { try { fn(); return 'sent'; } catch (error) { return error instanceof TypeError ? 'TypeError' : String(error); } };
		const results = {
			lone: outcome(() => ws.send(String.fromCharCode(0x6c, 0xd800, 0x21), false)),
			badBytes: outcome(() => ws.send(new Uint8Array([0x62, 0xff]), false)),
			goodBytes: outcome(() => ws.send(new TextEncoder().encode('ok-é'), false)),
			binaryAny: outcome(() => ws.send(new Uint8Array([0xff]), true)),
			badTopic: outcome(() => ws.publish('room' + String.fromCharCode(0xdc00), 'x', false)),
			// A native publish reaches the topic only from a subscribed socket.
			publishLone: outcome(() => { ws.subscribe('text-frame-room'); ws.publish('text-frame-room', String.fromCharCode(0xd83d) + 'p', false); })
		};
		platform.send(ws, 'probe', 'text-frame', results);
	}
};

async function raw(wsUrl, wsOptions) {
	const ws = new WebSocket(wsUrl, wsOptions);
	const frames = [];
	let closed = null;
	ws.on('message', (bytes, isBinary) => frames.push({ isBinary, bytes: Buffer.from(bytes) }));
	ws.on('close', (code) => { closed = code; });
	ws.on('error', () => {});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return {
		ws, frames,
		closed: () => closed,
		texts: () => frames.filter((f) => !f.isBinary).map((f) => f.bytes.toString('utf8')),
		json: (event) => frames.filter((f) => !f.isBinary).map((f) => { try { return JSON.parse(f.bytes.toString('utf8')); } catch { return null; } })
			.find((m) => m && m.topic === 'probe' && m.event === event)?.data
	};
}

const SURFACES = [
	['the built production handler', hasUWS, async () => {
		const server = await startRealRuntime();
		return { wsUrl: server.wsUrl, stop: () => server.stop(), probes: { names: true } };
	}],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const test = await createTestServer({ handler });
		return { wsUrl: test.wsUrl, stop: () => test.close(), probes: { names: true } };
	}],
	['Vite dev', true, async () => {
		const dev = await bootViteDev({ handler });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', wsOptions: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close(), probes: { names: true } };
	}]
];

for (const [surface, available, boot] of SURFACES) {
	(available ? describe : describe.skip)('text frames on ' + surface, () => {
		let server;
		beforeAll(async () => { server = await boot(); }, 60000);
		afterAll(async () => { await server?.stop(); });

		it('sends strings well-formed, refuses bytes that are not UTF-8, and keeps the connection', async () => {
			const watcher = await raw(server.wsUrl, server.wsOptions);
			const sender = await raw(server.wsUrl, server.wsOptions);
			try {
				watcher.ws.send(JSON.stringify({ type: 'subscribe', topic: 'text-frame-room', ref: 1 }));
				await waitFor(() => watcher.texts().some((t) => t.includes('"subscribed"') && t.includes('text-frame-room')), 'subscribed');
				sender.ws.send(JSON.stringify({ type: 'text-frame-probe' }));
				await waitFor(() => sender.json('text-frame') !== undefined, 'probe answer');
				expect(sender.json('text-frame')).toEqual({
					lone: 'sent', badBytes: 'TypeError', goodBytes: 'sent', binaryAny: 'sent', badTopic: 'TypeError', publishLone: 'sent'
				});
				await waitFor(() => watcher.texts().includes('�p'), 'published text');
				const text = sender.frames.filter((f) => !f.isBinary).map((f) => f.bytes.toString('hex'));
				expect(text).toContain(Buffer.from('l�!').toString('hex'));
				expect(text).toContain(Buffer.from('ok-é').toString('hex'));
				expect(text.some((hex) => hex === '62ff' || hex.startsWith('62ff')), 'the refused bytes never reached the socket').toBe(false);
				expect(sender.frames.filter((f) => f.isBinary).map((f) => f.bytes.toString('hex'))).toContain('ff');
				await pause(50);
				expect(sender.closed(), 'no 1007: every text frame was valid UTF-8').toBe(null);
				expect(watcher.closed()).toBe(null);
			} finally {
				sender.ws.terminate();
				watcher.ws.terminate();
			}
		}, 30000);

		it('refuses a topic or event name with an unpaired surrogate on the platform', async (ctx) => {
			if (!server.probes.names) ctx.skip();
			const client = await raw(server.wsUrl, server.wsOptions);
			try {
				client.ws.send(JSON.stringify({ type: 'name-probe' }));
				await waitFor(() => client.json('names') !== undefined, 'names answer');
				expect(client.json('names')).toEqual({ topic: 'Error', event: 'Error', pair: 'sent', data: 'sent' });
				await waitFor(() => client.json('lone-data') !== undefined, 'lone data');
				expect(client.json('lone-data'), 'JSON escapes a lone surrogate in data; the frame stays UTF-8').toBe(String.fromCharCode(0xd800));
				expect(client.closed()).toBe(null);
			} finally {
				client.ws.terminate();
			}
		});
	});
}
