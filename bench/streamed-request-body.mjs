// Time a normal duplex upload whose response starts before the last request chunk.
import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { startRealRuntime } from '../test/helpers/real-runtime.js';

const server = await startRealRuntime({ variant: 'bodybudget' });
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const chunk = Buffer.alloc(32 * 1024, 97);
const url = server.httpUrl + '/body-budget/large/echo?echo=1&id=benchmark';

function echo() {
	return new Promise((resolve, reject) => {
		const request = http.request(url, { method: 'POST', agent, headers: { origin: server.httpUrl } }, response => {
			let received = 0;
			response.once('data', () => request.end(chunk));
			response.on('data', bytes => { received += bytes.length; });
			response.once('error', reject);
			response.once('end', () => resolve([response.statusCode, received]));
		});
		request.setTimeout(5000, () => request.destroy(new Error('Timed out waiting for duplex echo')));
		request.once('error', reject);
		request.write(chunk);
	});
}

async function sample(count) {
	const start = performance.now();
	for (let i = 0; i < count; i++) {
		const [status, bytes] = await echo();
		assert.equal(status, 200);
		assert.equal(bytes, 2 * chunk.length);
	}
	return (performance.now() - start) / count;
}

try {
	await sample(100);
	const milliseconds = [];
	for (let i = 0; i < 9; i++) milliseconds.push(await sample(200));
	const sorted = [...milliseconds].sort((a, b) => a - b);
	console.log(JSON.stringify({ node: process.version, requestsPerRound: 200, milliseconds, medianMs: sorted[4] }));
} finally {
	agent.destroy();
	await server.stop();
}
