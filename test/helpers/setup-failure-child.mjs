import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startRealRuntime, connectRealClient } from './real-runtime.js';
import { setOperationalEventSink } from '../../src/runtime/diagnostic.js';
import { formatDiagnostic } from '../../src/runtime/diagnostic-format.js';
import { ADAPTER_ERROR_REGISTRY } from '../../src/runtime/error-registry.js';
const [surface, mode] = process.argv.slice(2);
const records = [];
const dispose = setOperationalEventSink(record => records.push(record));
const server = await start(surface);
let warmup;
let healthy;
try {
	warmup = await connectRealClient(server.wsUrl, { headers: server.headers });
	assert.deepEqual((await warmup.waitFor(frame => frame?.topic === 'probe')).parsed.data, { opens: 1, closes: 0, connections: 1 });
	const failing = new WebSocket(server.wsUrl, { headers: { ...server.headers, 'x-setup-failure': mode, 'x-request-id': 'setup-probe' } });
	let accepted = false;
	failing.once('open', () => { accepted = true; });
	failing.on('error', () => {});
	// If setup erroneously runs the open hook its probe would leave this
	// client waiting forever for the failed-open close.
	if (mode === 'welcome') failing.on('message', () => failing.close(1000));
	const [code] = await once(failing, 'close', { signal: AbortSignal.timeout(3000) });
	const refused = mode === 'refusal' || mode === 'frozen-refusal';
	assert.equal(accepted, true, 'failure happened after the 101 handshake');
	assert.equal(code, refused ? 1008 : 1011, 'failed setup closes only its accepted connection');
	// One live peer makes both a leaked permit and a double release visible.
	healthy = await connectRealClient(server.wsUrl, { headers: server.headers });
	assert.deepEqual((await healthy.waitFor(frame => frame?.topic === 'probe')).parsed.data, { opens: 2, closes: 0, connections: 2 });
	if (surface !== 'vite') {
		await assert.rejects(connectRealClient(server.wsUrl), /Unexpected server response: 503/);
	}
	const events = records.filter(record => record.event === (refused ? 'runtime.websocket-attribution.failed' : 'runtime.websocket-open.failed'));
	assert.equal(events.length, 1);
	const event = events[0];
	assert.equal(event.component, refused ? 'runtime.websocket-attribution' : 'runtime.websocket-open');
	assert.equal(event.severity, 'error');
	if (!refused) assert.equal(event.message, 'Connection setup failed after the upgrade completed.');
	if (mode === 'early' && surface !== 'vite') assert.equal(event.attributes.requestId, undefined);
	else assert.equal(event.attributes.requestId, 'setup-probe');
	if (refused) assert.equal(event.attributes.error.message, 'fixture attribution failed');
	else if (mode === 'frozen-setup') assert.equal(event.attributes.error.name, 'TypeError');
	else if (mode === 'welcome') assert.equal(event.attributes.error.message, 'Welcome frame refused');
	else assert.match(event.attributes.error.message, /fixture (early setup|platform allocation|connection registration) failed/);
	const entry = ADAPTER_ERROR_REGISTRY.find(item => item.id === 'ADAPTER-ERR-CONNECTION-SETUP');
	assert.ok(entry, 'shared setup identity exists');
	if (!refused) assert.ok(formatDiagnostic(event).startsWith(entry.messagePrefix));
	assert.equal(records.some(record => record.event === 'ws.hook.open.failed' || record.event === 'ws.hook.close.failed'), false);
	assert.equal(records.some(record => record.event === 'runtime.websocket-upgrade.failed'), false);
	console.log('CONNECTION_SETUP_RECOVERED');
} finally { warmup?.close(); healthy?.close(); await server.stop(); dispose(); }

async function start(name) {
	if (name === 'built') {
		const built = await startRealRuntime({ variant: 'setupfailure' });
		return { wsUrl: built.wsUrl, headers: undefined, stop: () => built.stop() };
	}
	const handler = await import('../fixture/src/hooks.ws.setup-failure.js');
	if (name === 'testing') {
		const { createTestServer } = await import('../../src/testing.js');
		const test = await createTestServer({ handler, upgradeAdmission: { maxConnections: 2 } });
		return { wsUrl: test.wsUrl, headers: undefined, stop: () => test.close() };
	}
	if (name === 'vite') {
		const { bootViteDev } = await import('./vite-dev.js');
		const dev = await bootViteDev({ handler });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
	}
	throw new Error('unknown surface ' + name);
}
