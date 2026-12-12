// Run with node --test test/integration/smooth-sync.mjs in a sibling checkout.
// SIBLINGS_ROOT can name the directory containing svelte-realtime.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { createTestServer } from '../../src/testing.js';
import * as smooth from '../../src/plugins/smooth/server.js';

const root = process.env.SIBLINGS_ROOT || fileURLToPath(new URL('../../../', import.meta.url));
const serverModule = pathToFileURL(resolve(root, 'svelte-realtime/src/server.js')).href;
const { live, realtime, __register, _setSmoothRuntime, _resetSmooth } = await import(serverModule);

test('live.smooth applies commands submitted while the socket is still joining', async () => {
	const server = await createTestServer({ handler: realtime() });
	const joining = Promise.withResolvers();
	const release = Promise.withResolvers();
	const applied = [];
	let channel, connection, started = false;
	try {
		_setSmoothRuntime(smooth);
		const name = 'smooth-joining';
		const shape = live.smooth({
			topic: name, initial: { x: 0 }, tickMs: 20,
			async guard() {
				if (started) return;
				started = true;
				joining.resolve();
				await release.promise;
			},
			apply(state, cmd) {
				applied.push(cmd.dx);
				return { x: state.x + cmd.dx };
			}
		});
		const sync = name + '/shape/__smooth/sync';
		const command = name + '/shape/__smooth/command';
		__register(sync, shape.__smoothSync, name);
		__register(command, shape.__smoothCommand, name);
		globalThis.window = { location: new URL(server.wsUrl) };
		const client = await import('../../src/client.js');
		const { createSmoothChannel } = await import('../../src/plugins/smooth/client.js');
		connection = client.connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
		await client.ready();
		const sent = [];
		channel = createSmoothChannel({
			mode: 'pull', initial: { x: 0 }, apply: (state, cmd) => ({ x: state.x + cmd.dx }),
			transport: {
				async sync() {
					const reply = client.once('__rpc', 'join', { timeout: 5000 });
					connection.send({ rpc: sync, id: 'join', args: [] });
					const { data } = await reply;
					assert.equal(data.ok, true);
					return data.data;
				},
				sendCommand(batch) {
					sent.push(...batch);
					connection.send({ rpc: command, args: [batch] });
				}
			}
		});
		await Promise.race([joining.promise, pause(5000, null, { ref: false }).then(() => assert.fail('Sync did not reach the server'))]);
		channel.command({ dx: 2 });
		channel.command({ dx: 3 });
		channel.sample();
		assert.deepEqual(sent, []);
		release.resolve();
		for (let i = 0; i < 500 && applied.length < 2; i++) {
			await pause(10);
			channel.sample();
		}
		assert.deepEqual(applied, [2, 3]);
	} finally {
		release.resolve();
		channel?.destroy();
		connection?.close();
		delete globalThis.window;
		await server.close();
		_resetSmooth();
		_setSmoothRuntime(null);
	}
});
