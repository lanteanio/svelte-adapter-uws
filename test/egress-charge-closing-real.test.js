// A reader that is closing gets nothing any more, so nobody is charged for it and
// it takes no other reader's place in the charge. A socket closes for a while when
// its close waits for a full send buffer, and while its close hook runs.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const walked = { capability: 'closing.walked:1', schemaVersion: 1, encode: () => new Uint8Array([1]) };
const codecs = { walked, shared: { ...walked, capability: 'closing.shared:1', shared: true } };
const data = 'x'.repeat(5000);

// Vite dev reports no figures.
describe.each(serverSurfaces.filter(([name]) => name !== 'Vite dev'))('charge beside a closing reader on %s', (surface, boot) => {
	const sockets = new Set();
	const app = { upgrade: () => ({}), shutdown() {}, open: (ws) => { sockets.add(ws); }, close: (ws) => { sockets.delete(ws); closing?.(); } };
	let server, open, chargedBytes, closing, ends = 0;
	beforeAll(async () => {
		globalThis.__stopHooks = app;
		server = await boot(app, 'default', { windowMs: 600_000, topic: { bytes: 1e12 } });
		const built = surface === 'built production'
			&& await import(new URL('./fixture/' + variantOut('default') + '/handler/state.js', import.meta.url).href);
		open = built ? built.wsConnections : sockets;
		chargedBytes = () => built ? built.counters.egressBytesWindow : server.platform.pressure.egress.bytes;
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { await server?.stop(); delete globalThis.__stopHooks; });

	async function join(topic, codec, form) {
		const before = new Set(open);
		const client = await connectRealClient(server.wsUrl);
		client.socket = await vi.waitUntil(() => [...open].find((ws) => !before.has(ws)));
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, ...(form === 'binary' ? [codec.capability] : [])] });
		expect(await client.waitFor((frame) => frame?.type === 'hello-ok', 3000)).not.toBeNull();
		expect(await server.platform.subscribe(client.socket, topic)).toBeNull();
		client.ws.on('message', (raw, isBinary) => { if (isBinary || raw.includes('"event":"tick"')) client.bytes += raw.length; });
		return client;
	}
	/** The marker follows everything already sent, so all of it has arrived. */
	async function arrived(client) {
		const mark = ++ends;
		server.platform.send(client.socket, 'control', 'end', mark);
		expect(await client.waitFor((frame) => frame?.event === 'end' && frame.data === mark, 3000)).not.toBeNull();
	}

	const forms = [['binary', 'json'], ['json', 'binary'], ['binary', 'binary'], ['json', 'json']];
	const cases = Object.keys(codecs).flatMap((name) => ['waits for its buffer', 'is in its close hook'].flatMap((why) => forms.map((form) => [name, why, ...form])));
	it.each(cases)('%s codec: one %s, the closing one reads %s, the other %s', async (name, why, leaving, staying) => {
		const codec = codecs[name], topic = 'closing-' + cases.findIndex((c) => c.join() === [name, why, leaving, staying].join());
		const gone = await join(topic, codec, leaving);
		const stays = await join(topic, codec, staying);
		const publish = () => server.platform.publishWire(topic, 'tick', data, codec);
		publish();
		await arrived(stays);
		stays.bytes = 0;
		let charged;
		const measured = () => { const before = chargedBytes(); publish(); charged = chargedBytes() - before; };
		if (why === 'is in its close hook') {
			closing = measured;
			gone.close();
			await vi.waitUntil(() => charged !== undefined, 3000);
			closing = undefined;
		} else {
			gone.ws._socket.pause();
			const filler = new Uint8Array(1 << 18);
			for (let i = 0; i < 1000 && gone.socket.send(filler, true, false) !== 2; i++);
			gone.socket.end(4000);
			// It has not closed: its close frame has no room yet.
			expect(open.has(gone.socket)).toBe(true);
			measured();
		}
		await arrived(stays);
		expect(stays.bytes).toBeGreaterThan(0);
		expect(charged).toBe(stays.bytes);
		gone.ws.terminate();
		stays.close();
		await vi.waitUntil(() => open.size === 0, 5000);
	});
});
