// A plugin package declares its own topic namespace and its side-effect hooks
// through svelte-adapter-uws/subscriptions, from its own copy of the module.
//
// The copy below is a separate module graph loaded from outside the package,
// the way a bundler or a nested node_modules duplicates it. Both helpers write
// registered-symbol slots, so the runtime that owns the connection honours them
// over the wire: the armed grant gate stands aside for the plugin's namespace
// only, and a marked plugin hook does not count as the application taking over
// authorization.

import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'acorn';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as subscriptions from '../src/subscriptions.js';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const entry = path.join(src, 'subscriptions.js');

async function loadPluginCopy() {
	const dir = mkdtempSync(path.join(tmpdir(), 'adapter-uws-plugin-copy-'));
	const dispose = () => rmSync(dir, { recursive: true, force: true });
	const copied = new Set();
	/** @param {string} file */
	function copyModule(file) {
		if (copied.has(file)) return;
		copied.add(file);
		const relative = path.relative(src, file);
		if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
			throw new Error('Plugin dependency is outside the source tree: ' + file);
		}
		const source = readFileSync(file, 'utf8');
		const out = path.join(dir, relative);
		mkdirSync(path.dirname(out), { recursive: true });
		writeFileSync(out, source);
		// Follow static relative imports and re-exports, including cycles, so
		// the copy always contains the same dependency graph as the package.
		const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
		for (const node of ast.body) {
			const specifier = node.source?.value;
			if (specifier?.startsWith('./') || specifier?.startsWith('../')) {
				copyModule(path.resolve(path.dirname(file), specifier));
			}
		}
	}
	try {
		copyModule(entry);
		const copy = await import(pathToFileURL(path.join(dir, 'subscriptions.js')).href);
		return { copy, dispose };
	} catch (error) {
		dispose();
		throw error;
	}
}

function pluginHandler(plugin, { mark }) {
	plugin.registerPluginOwnedPrefix('__dupplug:');
	const hooks = {
		// Admits only its member topic, by subscribing the socket; returns
		// nothing, like a roster join.
		subscribe(ws, topic) {
			if (topic === '__dupplug:member') plugin.trackedSubscribe(ws, topic);
		}
	};
	const exported = mark ? plugin.markSideEffectHooks(hooks, ['subscribe']) : hooks;
	return {
		...exported,
		message(ws, { data, platform }) {
			const request = JSON.parse(Buffer.from(data).toString());
			if (request.type === 'publish') platform.publish(request.topic, 'probe', request.n);
		}
	};
}

const surfaces = [
	{
		name: 'testing',
		enabled: hasUWS,
		async start(handler) {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ authorizeWireSubscribe: true, handler });
			return { wsUrl: server.wsUrl, stop: () => server.close() };
		}
	},
	{
		name: 'vite',
		enabled: true,
		async start(handler) {
			const dev = await bootViteDev({ handler, pluginOptions: { authorizeWireSubscribe: true } });
			const origin = 'http://127.0.0.1:' + dev.port;
			return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin }, stop: () => dev.close() };
		}
	}
];

for (const surface of surfaces) {
	(surface.enabled ? describe : describe.skip)('plugin-owned topics from a duplicated subscriptions module on ' + surface.name, () => {
		let server;
		let client;
		let dispose;
		afterEach(async () => {
			client?.close();
			await server?.stop();
			dispose?.();
			client = server = dispose = null;
		});

		async function subscribe(topic) {
			client.send({ type: 'subscribe', topic, ref: topic });
			const answer = await client.waitFor(frame => (frame?.type === 'subscribed' || frame?.type === 'subscribe-denied') && frame.topic === topic, 3000);
			return answer?.parsed.type ?? null;
		}

		it('defers only the registered namespace and keeps the grant gate armed for a marked hook', async () => {
			const loaded = await loadPluginCopy();
			dispose = loaded.dispose;
			expect(loaded.copy.registerPluginOwnedPrefix).not.toBe(subscriptions.registerPluginOwnedPrefix);
			server = await surface.start(pluginHandler(loaded.copy, { mark: true }));
			client = await connectRealClient(server.wsUrl, { headers: server.headers });

			expect(await subscribe('__dupplug:member'), 'the plugin hook admits its own topic').toBe('subscribed');
			client.send({ type: 'publish', topic: '__dupplug:member', n: 1 });
			expect(await client.waitFor(frame => frame?.topic === '__dupplug:member' && frame.event === 'probe' && frame.data === 1, 3000)).not.toBeNull();
			expect(await subscribe('__dupplug:outsider'), 'a hook that does not subscribe the socket admits nothing').toBe('subscribe-denied');
			expect(await subscribe('__elsewhere:topic'), 'an unregistered system namespace stays refused').toBe('subscribe-denied');
			expect(await subscribe('room'), 'the marked hook leaves the grant gate armed').toBe('subscribe-denied');
		});

		it('treats an unmarked plugin hook as the application taking over authorization', async () => {
			const loaded = await loadPluginCopy();
			dispose = loaded.dispose;
			server = await surface.start(pluginHandler(loaded.copy, { mark: false }));
			client = await connectRealClient(server.wsUrl, { headers: server.headers });
			expect(await subscribe('room')).toBe('subscribed');
			expect(await subscribe('__dupplug:member')).toBe('subscribed');
		});
	});
}

it('validates plugin prefixes and marks hooks through the public entry', () => {
	for (const bad of ['', '__', 'room:', '__a', '__a:b:', '__1x:']) {
		expect(() => subscriptions.registerPluginOwnedPrefix(bad), bad).toThrow();
	}
	expect(() => subscriptions.registerPluginOwnedPrefix(/** @type {any} */ (7))).toThrow(TypeError);
	const hooks = { subscribe() {}, subscribeBatch() {}, open() {} };
	expect(subscriptions.markSideEffectHooks(hooks, ['subscribe', 'subscribeBatch', 'missing'])).toBe(hooks);
	const marker = Symbol.for('adapter-uws.hook.side-effect-only');
	expect(hooks.subscribe[marker]).toBe(true);
	expect(hooks.subscribeBatch[marker]).toBe(true);
	expect(hooks.open[marker]).toBeUndefined();
});
