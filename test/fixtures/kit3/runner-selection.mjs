import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { WebSocket } from 'ws';
import adapter from '../../../src/index.js';
import uws from '../../../src/vite.js';

const mode = process.argv[2];
assert.ok(['direct', 'wrapped', 'none'].includes(mode), 'Expected direct, wrapped or none');
const root = fileURLToPath(new URL('.', import.meta.url));
process.chdir(root);
process.env.KIT3_MODULE_TOKEN = 'fixture-secret';
const fetchHTTP = globalThis.fetch;
const baseAdapter = adapter({ websocket: { handler: './src/socket.js' } });
const options = mode === 'none' ? {} : {
	adapter: mode === 'wrapped' ? { ...baseAdapter, name: 'wrapped-adapter' } : baseAdapter
};
const watchdog = setTimeout(() => {
	console.error('Kit 3 runner smoke exceeded its startup, I/O or shutdown deadline');
	process.exit(1);
}, 60000);
watchdog.unref();
let server;
let socket;
try {
	server = await createServer({
		configFile: false,
		root,
		plugins: [sveltekit(options), uws({ handler: './src/socket.js' })],
		server: { host: '127.0.0.1', port: 0, watch: null }
	});
	await server.listen();
	const port = server.httpServer.address().port;
	const origin = 'http://127.0.0.1:' + port;
	const response = await fetchHTTP(origin + '/counter', { signal: AbortSignal.timeout(10000) });
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { messages: 0 });
	socket = new WebSocket('ws://127.0.0.1:' + port + '/ws', { headers: { Origin: origin } });
	await once(socket, 'open', { signal: AbortSignal.timeout(10000) });
	const nextFrame = () => once(socket, 'message', { signal: AbortSignal.timeout(10000) }).then(([data]) => JSON.parse(data.toString()));
	const subscribed = nextFrame();
	socket.send(JSON.stringify({ type: 'subscribe', topic: 'kit3', ref: 'runner' }));
	assert.equal((await subscribed).type, 'subscribed');
	const roundtrip = nextFrame();
	socket.send(JSON.stringify({ type: 'fixture-publish', payload: { mode } }));
	assert.deepEqual((await roundtrip).data, { mode });
	assert.deepEqual(await (await fetchHTTP(origin + '/counter', { signal: AbortSignal.timeout(10000) })).json(), { messages: 1 }, 'HTTP and WebSocket must share the current SvelteKit module graph');
	console.log('Kit 3 shared module graph: ' + mode);
} finally {
	socket?.terminate();
	await server?.close();
	clearTimeout(watchdog);
}
