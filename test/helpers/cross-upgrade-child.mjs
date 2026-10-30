// Child process for test/upgrade-cross-callback-real.test.js. Completes
// upgrades whose hooks settle inside another connection's upgrade callback,
// then proves the server still admits a fresh connection. A regression ends
// this process from native code, so it runs outside the test worker.
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startRealRuntime } from './real-runtime.js';

const [surface] = process.argv.slice(2);
const server = await start(surface);

/**
 * @param {string} lane
 * @returns {Promise<WebSocket>}
 */
function welcomed(lane) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(server.wsUrl, { headers: { 'x-upgrade-lane': lane } });
		ws.on('message', (data) => { if (String(data).includes('"welcome"')) resolve(ws); });
		ws.on('error', (error) => reject(new Error(lane + ': ' + error.message)));
		ws.on('close', (code) => reject(new Error(lane + ': closed ' + code + ' before its welcome')));
	});
}

try {
	const first = welcomed('cross-first');
	await new Promise((r) => setTimeout(r, 100));
	const sockets = await Promise.all([first, welcomed('cross-second')]);
	sockets.push(...await Promise.all([welcomed('pair'), welcomed('pair')]));
	await new Promise((r) => setTimeout(r, 100));
	const fresh = await welcomed('plain');
	sockets.push(fresh);
	assert.equal(sockets.length, 5);
	for (const ws of sockets) ws.terminate();
	console.log('CROSS_CALLBACK_UPGRADES_COMPLETED');
} finally {
	await server.stop();
}

async function start(name) {
	if (name === 'built') {
		const built = await startRealRuntime({ variant: 'upgradelanes' });
		return { wsUrl: built.wsUrl, stop: () => built.stop() };
	}
	const handler = await import('../fixture/src/hooks.ws.upgrade-lanes.js');
	const { createTestServer } = await import('../../src/testing.js');
	const test = await createTestServer({ handler, upgradeAdmission: { perTickBudget: 1 } });
	return { wsUrl: test.wsUrl, stop: () => test.close() };
}
