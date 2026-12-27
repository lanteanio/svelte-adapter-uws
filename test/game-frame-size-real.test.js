// How large a binary game frame of a client may be, on the built production
// server, createTestServer and Vite dev. The JSON form of the lane ends below
// 8,192 bytes and the binary form ends at the same size. Names that the shapes
// of a small frame repeat are limited too, because the room gets them written out.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { decodeGameFrame } from '../src/runtime/handler/game-ingress.js';
import { buildBinaryFrame, parseBinaryFrame } from '../src/runtime/wire.js';
import { encodeValue } from '../src/runtime/wire-value.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

// The default fixture of the built server answers the same message.
const handler = {
	message(ws, { data, isBinary, platform }) {
		if (isBinary) return;
		const msg = JSON.parse(Buffer.from(data).toString());
		if (msg.type !== 'game-grant') return;
		platform.grantPublish(ws, msg.topic);
		platform.send(ws, 'probe', 'game-granted', { topic: msg.topic });
	}
};

const bytes = (length) => Uint8Array.from({ length }, (_, i) => i * 131 & 255);

/** A game frame that is exactly `length` bytes long and carries raw bytes. */
function frameOf(length) {
	const overhead = buildBinaryFrame(1, 3, 1, encodeValue(['in', bytes(length)])).byteLength - length;
	const frame = buildBinaryFrame(1, 3, 1, encodeValue(['in', bytes(length - overhead)]));
	expect(frame.byteLength).toBe(length);
	return { frame, data: bytes(length - overhead) };
}

const asJson = (value) => JSON.parse(JSON.stringify(value));

async function connect(wsUrl) {
	const ws = new WebSocket(wsUrl, { origin: wsUrl.replace('ws:', 'http:').replace(/\/ws$/, '') });
	const messages = [];
	const games = [];
	ws.on('message', (raw, isBinary) => {
		if (!isBinary) { messages.push(JSON.parse(raw.toString())); return; }
		const parsed = parseBinaryFrame(new Uint8Array(raw));
		games.push({ seq: parsed.seq, ...decodeGameFrame(parsed.payload) });
	});
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	return {
		ws, messages, games,
		send: (frame) => ws.send(JSON.stringify(frame)),
		saw: (match) => expect.poll(() => messages.find(match), { timeout: 5000 }).toBeTruthy()
	};
}

describe.each(serverSurfaces)('binary game frames on %s', (name, boot) => {
	// Vite dev sends every page the JSON form.
	const compact = name !== 'Vite dev';
	let server;
	let room = 0;
	beforeAll(async () => { server = await boot(handler); }, 400000);
	afterAll(async () => { await server?.stop(); });

	/** One player, one page that takes the compact form and one plain JSON client. */
	async function join(run) {
		const topic = 'arena:size:' + (++room);
		const player = await connect(server.wsUrl), page = await connect(server.wsUrl), plain = await connect(server.wsUrl);
		try {
			page.send({ type: 'hello', caps: ['game.fanout:1'] });
			for (const c of [page, plain]) {
				c.send({ type: 'subscribe', topic, ref: 1 });
				await c.saw(m => m.type === 'subscribed' && m.ref === 1);
			}
			player.send({ type: 'game-grant', topic });
			await player.saw(m => m.event === 'game-granted');
			player.send({ type: 'hello', caps: ['wire.ingress:1'] });
			player.send({ type: 'ingress-bind', id: 3, kind: 'game:1' });
			await player.saw(m => m.type === 'ingress-bound' && m.id === 3);
			const events = (c) => c.messages.filter(m => m.topic === topic && m.event).map(m => [m.seq, m.event, m.data]);
			await run({
				topic, player,
				denials: () => player.messages.filter(m => m.type === 'game-denied'),
				/** Wait until both members have these events and nothing else, each in its own form. */
				async arrived(expected) {
					const seen = () => compact ? page.games.map(g => [g.seq, g.event, g.data]) : events(page);
					await expect.poll(() => [seen().length, events(plain).length], { timeout: 5000 }).toEqual([expected.length, expected.length]);
					expect(seen()).toEqual(compact ? expected : asJson(expected));
					expect(events(plain)).toEqual(asJson(expected));
				}
			});
			expect(player.ws.readyState).toBe(WebSocket.OPEN);
		} finally { for (const c of [player, page, plain]) c.ws.terminate(); }
	}

	it('refuses 8,192 bytes unread and relays 8,191 as before', () => join(async ({ player, denials, arrived }) => {
		const { frame, data } = frameOf(8191);
		player.ws.send(frameOf(8192).frame);
		// This one has no readable value, so whoever decodes it drops it without an answer.
		player.ws.send(buildBinaryFrame(1, 3, 2, new Uint8Array(20000).fill(0x3f)));
		player.ws.send(frame);
		await arrived([[1, 'in', data]]);
		await expect.poll(denials).toEqual(Array(2).fill({ type: 'game-denied', reason: 'INVALID' }));
	}));

	it('refuses shapes that repeat more than 262,144 letters of names', () => join(async ({ player, denials, arrived }) => {
		const rows = (count, letters) => Array.from({ length: count }, (_, i) => ({ ['n'.repeat(letters)]: i & 63 }));
		const send = (data) => {
			const frame = buildBinaryFrame(1, 3, 1, encodeValue(['in', data], { shapeIntern: true }));
			expect(frame.byteLength).toBeLessThan(8192);
			player.ws.send(frame);
		};
		send(rows(65, 4096));
		send(rows(64, 4096));
		// The most objects that fit, with names of the length that always fits.
		send(rows(2700, 32));
		await arrived([[1, 'in', rows(64, 4096)], [2, 'in', rows(2700, 32)]]);
		await expect.poll(denials).toEqual([{ type: 'game-denied', reason: 'INVALID' }]);
	}));

	it('does not limit what the server publishes', () => join(async ({ topic, arrived }) => {
		const data = bytes(65536);
		server.platform.publishGame(null, topic, 'map', data);
		await arrived([[1, 'map', data]]);
	}));
});
