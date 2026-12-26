import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
const build = fileURLToPath(new URL('../fixture/build/', import.meta.url));
const handler = await import(pathToFileURL(path.join(build, 'handler.js')).href);
const { cacheDir } = await import(pathToFileURL(path.join(build, 'handler/static-assets.js')).href);
cacheDir(process.argv[2], '/large-static', false);
const { counters, requestSignals } = await import(pathToFileURL(path.join(build, 'handler/state.js')).href);
// How many requests have come so far, which no counter of the runtime says.
let open = counters.inflightRequests, requests = 0;
Object.defineProperty(counters, 'inflightRequests', { get: () => open, set: (value) => { if (value > open) requests++; open = value; } });
await handler.start('127.0.0.1', Number(process.argv[3]));
process.send({ ready: true });
process.on('message', async ({ id, op, ahead = 0, limit = 60000, drain = false }) => {
	if (op === 'memory') {
		globalThis.gc();
		process.send({ id, rss: process.memoryUsage().rss });
	} else if (op === 'inflight') {
		process.send({ id, inFlight: counters.inFlightCount, responses: open, requests, signals: requestSignals.size });
	} else if (op === 'time') {
		// Move the clock, and shorten the minute a response may wait.
		const { monotonicNow, setRuntimeEnv } = await import(pathToFileURL(path.join(build, 'runtime.js')).href);
		const start = monotonicNow() + ahead - performance.now();
		setRuntimeEnv({
			clock: { monotonic: () => start + performance.now() },
			timers: { set: (fn, ms, ...args) => setTimeout(fn, ms === 60000 ? limit : ms, ...args) }
		});
		process.send({ id });
	} else if (op === 'stop') {
		await handler.shutdown();
		if (drain) await handler.drain();
		handler.forceCloseApp();
		process.exit(0);
	}
});
