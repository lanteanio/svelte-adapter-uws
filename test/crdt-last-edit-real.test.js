// The last edit of a visitor who leaves while another server holds the lease
// for the store, over real sockets: two servers, one storage.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { hasUWS } from './helpers/real-runtime.js';
import { createTestServer } from '../src/testing.js';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';

const text = (bytes) => {
	const doc = new Y.Doc();
	if (bytes) Y.applyUpdate(doc, bytes);
	return Object.keys(doc.getMap('page').toJSON()).sort();
};

describe.runIf(hasUWS)('the last edit before a visitor leaves', () => {
	const cleanups = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** One storage for all servers. Whoever stores holds the lease until it runs out, like a server that crashed. */
	const storage = { bytes: null, holder: null, until: 0, asked: [] };

	async function serve(name, flush) {
		const authority = createCrdtAuthority({
			persist: {
				load: () => storage.bytes,
				store(_topic, bytes) {
					storage.asked.push(name);
					if (storage.holder !== name && Date.now() < storage.until) {
						throw Object.assign(new Error('another server holds the lease'), { retryAfterMs: 200 });
					}
					Object.assign(storage, { bytes, holder: name, until: Date.now() + 1500 });
				}
			}
		});
		const server = await createTestServer({
			handler: {
				async message(ws, { data }) {
					const edit = Buffer.from(data);
					await authority.acquire('page');
					authority.applyUpdate('page', edit);
					ws.getUserData().editing = true;
					ws.send('saved');
				},
				close(ws) {
					if (ws.getUserData().editing) authority.release('page');
				},
				dispose: () => flush?.(authority)
			}
		});
		let open = true;
		const stop = () => open && (open = false, server.close());
		cleanups.push(() => authority.destroy(), stop);
		return {
			stop,
			async visit(key) {
				const doc = new Y.Doc();
				doc.getMap('page').set(key, 1);
				const ws = new WebSocket(server.wsUrl);
				await once(ws, 'open');
				ws.send(Y.encodeStateAsUpdate(doc));
				await once(ws, 'message');
				ws.close();
				await once(ws, 'close');
			}
		};
	}

	async function hop(flush) {
		Object.assign(storage, { bytes: null, holder: null, until: 0, asked: [] });
		const a = await serve('a');
		const b = await serve('b', flush);
		await a.visit('first');
		await expect.poll(() => text(storage.bytes)).toEqual(['first']);
		await b.visit('second');
		await expect.poll(() => storage.asked).toContain('b');
		expect(text(storage.bytes)).toEqual(['first']);
		return b;
	}

	it('is stored soon after the lease of the other server has ended', async () => {
		await hop();
		await expect.poll(() => text(storage.bytes), { timeout: 5000 }).toEqual(['first', 'second']);
	}, 20000);

	it('is stored by a server that stops while it waits for the lease', async () => {
		let flushed;
		const b = await hop(async (authority) => { flushed = await authority.persistNow(); });
		await b.stop();
		expect(flushed).toMatchObject({ ok: true, durable: ['page'] });
		expect(text(storage.bytes)).toEqual(['first', 'second']);
	});
});

describe.runIf(hasUWS)('a server process that has closed', () => {
	/** Runs a server for one visitor, closes it and lets the process end by itself. */
	async function close(mode) {
		const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/crdt-unsaved-exit.mjs', import.meta.url)), mode]);
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		const exited = once(child, 'exit');
		const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
		const [code] = await exited;
		clearTimeout(timer);
		return { code, output };
	}

	it('ends although the store of a document keeps failing', async () => {
		expect(await close('fails')).toEqual({ code: 0, output: 'closed\n' });
	}, 30000);

	it('stays until a store that only had to wait has landed', async () => {
		expect(await close('waits')).toEqual({ code: 0, output: 'closed\nstored\n' });
	}, 30000);
});
