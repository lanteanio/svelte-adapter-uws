// node --expose-gc bench/connection-memory.mjs [--limit <bytes>]
// Bytes on the heap of the built server for one open connection, as the average
// of 750 after 200 that warm it up. The clients run in a process of their own,
// say hello like the bundled client and then do nothing. With --limit the exit
// code is 1 when a connection takes more. Two runs differ by less than 10 bytes,
// but the tables of the server grow in steps, so keep the numbers of clients.
// Node 24, Linux: 2,780 bytes in 0.6.0, 1,934 with each id as one string.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import WebSocket from 'ws';

const CAPS = ['batch', 'batch.hoist:1', 'lease', 'wire.ingress:1', 'game.fanout:1', 'relay.resync:1', 'liveness:1', 'hello.ok:1', 'wire.id.batch:1', 'wire.noseq:1'];

if (process.send) {
	const url = process.argv[2];
	process.on('message', async (count) => {
		for (let i = 0; i < count; i += 50) await Promise.all(Array.from({ length: Math.min(50, count - i) }, () => new Promise((resolve, reject) => {
			const ws = new WebSocket(url);
			ws.on('open', () => ws.send(JSON.stringify({ type: 'hello', wireRevision: 1, caps: CAPS })));
			ws.on('message', (data) => { if (data.includes('"hello-ok"')) resolve(ws); });
			ws.on('error', reject);
		})));
		process.send?.(count);
	});
} else {
	if (!globalThis.gc) throw new Error('Run with --expose-gc');
	const { startRealRuntime } = await import('../test/helpers/real-runtime.js');
	const limit = process.argv[2] === '--limit' ? Number(process.argv[3]) : Infinity;
	// This build takes 1,000 connections from one address in ten seconds.
	const server = await startRealRuntime({ variant: 'envelopenames' });
	const clients = fork(import.meta.filename, [server.wsUrl], { execArgv: [] });
	const held = async (count) => {
		clients.send(count);
		await once(clients, 'message');
		for (let i = 0; i < 4; i++) { globalThis.gc(); await new Promise(setImmediate); }
		return process.memoryUsage().heapUsed;
	};
	try {
		const before = await held(200), after = await held(750);
		const bytes = Math.round((after - before) / 750);
		console.log('bytes for a connection:', bytes);
		if (bytes > limit) process.exitCode = 1;
	} finally {
		clients.disconnect();
		await server.stop();
	}
}
