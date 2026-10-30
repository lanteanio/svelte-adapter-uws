// Text frames on the adapter's own paths, on the built production handler,
// createTestServer and Vite dev, read off a raw client socket: a peer fails
// the connection on a text frame that is not UTF-8, so every frame the adapter
// writes is well-formed, and a topic or event name with an unpaired surrogate
// is refused on the platform and on the wire. The raw socket a hook receives
// stays the runtime's own and is not checked.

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

/** The same probes the built fixture's message hook runs. */
const handler = {
	message(ws, { data, platform }) {
		const msg = JSON.parse(Buffer.from(data).toString());
		if (msg?.type === 'name-probe') {
			const outcome = (fn) => { try { fn(); return 'sent'; } catch (error) { return error.constructor.name; } };
			platform.send(ws, 'probe', 'names', {
				topic: outcome(() => platform.publish('n' + String.fromCharCode(0xd800), 'e', 1)),
				event: outcome(() => platform.publish('n', String.fromCharCode(0xdfff), 1)),
				pair: outcome(() => platform.publish('n' + String.fromCodePoint(0x1f600), 'e', 1)),
				data: outcome(() => platform.send(ws, 'probe', 'lone-data', String.fromCharCode(0xd800))),
				grant: String(platform.grantPublish(ws, 'r' + String.fromCharCode(0xd800)))
			});
			return;
		}
		if (msg?.type === 'text-frame-probe') ws.send(String.fromCharCode(0x6c, 0xd800, 0x21), false);
	}
};

/** A raw client that keeps every frame's bytes, without validating text. */
async function raw(wsUrl, wsOptions) {
	const ws = new WebSocket(wsUrl, { ...wsOptions, skipUTF8Validation: true });
	const frames = [];
	let closed = null;
	ws.on('message', (bytes, isBinary) => frames.push({ isBinary, bytes: Buffer.from(bytes) }));
	ws.on('close', (code) => { closed = code; });
	ws.on('error', () => {});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	const messages = () => frames.filter((f) => !f.isBinary).map((f) => { try { return JSON.parse(f.bytes.toString('utf8')); } catch { return null; } });
	return {
		ws, frames,
		closed: () => closed,
		messages,
		probe: (event) => messages().find((m) => m && m.topic === 'probe' && m.event === event)
	};
}

const SURFACES = [
	['the built production handler', hasUWS, true, async () => {
		const server = await startRealRuntime();
		return { wsUrl: server.wsUrl, stop: () => server.stop() };
	}],
	['createTestServer', hasUWS, true, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const test = await createTestServer({ handler });
		return { wsUrl: test.wsUrl, stop: () => test.close() };
	}],
	// Vite dev's raw socket is the ws library's, whose encoder writes U+FFFD
	// itself, so the pass-through is pinned on the native surfaces only.
	['Vite dev', true, false, async () => {
		const dev = await bootViteDev({ handler });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', wsOptions: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
	}]
];

for (const [surface, available, nativeSocket, boot] of SURFACES) {
	(available ? describe : describe.skip)('text frames on ' + surface, () => {
		let server;
		beforeAll(async () => { server = await boot(); }, 60000);
		afterAll(async () => { await server?.stop(); });

		it('refuses names with an unpaired surrogate and keeps every adapter frame valid UTF-8', async () => {
			const client = await raw(server.wsUrl, server.wsOptions);
			try {
				client.ws.send(JSON.stringify({ type: 'name-probe' }));
				await waitFor(() => client.probe('names') !== undefined && client.probe('lone-data') !== undefined, 'names answer');
				expect(client.probe('names').data).toEqual({ topic: 'Error', event: 'Error', pair: 'sent', data: 'sent', grant: 'false' });
				expect(client.probe('lone-data').data, 'JSON escapes a lone surrogate in data').toBe(String.fromCharCode(0xd800));
				// The wire lane refuses a client-named topic with one too.
				client.ws.send('{"type":"subscribe","topic":"room\\ud800","ref":7}');
				await waitFor(() => client.messages().some((m) => m && m.type === 'subscribe-denied' && m.ref === 7), 'denied');
				expect(client.messages().find((m) => m && m.ref === 7).reason).toBe('INVALID_TOPIC');
				for (const frame of client.frames.filter((f) => !f.isBinary)) {
					expect(Buffer.from(frame.bytes.toString('utf8')).equals(frame.bytes), 'a frame that is not UTF-8').toBe(true);
				}
				expect(client.closed()).toBe(null);
			} finally {
				client.ws.terminate();
			}
		});

		(nativeSocket ? it : it.skip)('hands the raw socket a string untouched', async () => {
			const client = await raw(server.wsUrl, server.wsOptions);
			try {
				client.ws.send(JSON.stringify({ type: 'text-frame-probe' }));
				const lone = '6ceda08021'; // 'l', U+D800 as the runtime encodes it, '!'
				await waitFor(() => client.frames.some((f) => f.bytes.toString('hex') === lone), 'raw frame');
				expect(client.frames.find((f) => f.bytes.toString('hex') === lone).isBinary).toBe(false);
			} finally {
				client.ws.terminate();
			}
		});
	});
}

describe('Vite dev raw socket frame type', () => {
	let dev;
	const received = [];
	beforeAll(async () => {
		dev = await bootViteDev({
			handler: {
				message(ws, { data }) {
					if (Buffer.from(data).toString() !== 'types') return;
					ws.send(new Uint8Array([0x61]), 1);
					ws.send(new Uint8Array([0x62]));
					ws.send('c', true);
				}
			}
		});
	}, 60000);
	afterAll(async () => { await dev?.close(); });

	it('follows isBinary as the native socket does: any truthy value is binary', async () => {
		const ws = new WebSocket('ws://127.0.0.1:' + dev.port + '/ws', { origin: 'http://127.0.0.1:' + dev.port });
		ws.on('message', (bytes, isBinary) => received.push([Buffer.from(bytes).toString(), isBinary]));
		await new Promise((resolve) => ws.once('open', resolve));
		ws.send('types');
		const mine = () => received.filter(([v]) => ['a', 'b', 'c'].includes(v));
		await waitFor(() => mine().length === 3, 'frames');
		ws.terminate();
		expect(mine()).toEqual([['a', true], ['b', false], ['c', true]]);
	});
});
