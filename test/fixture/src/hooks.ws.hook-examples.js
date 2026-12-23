// hooks.ws.js
let ticks = 0;
let timer;

export function init({ platform }) {
	// Publish without waiting for the first WebSocket connection. Every worker
	// runs this timer, for its own connections only.
	timer = setInterval(() => {
		platform.publish('clock', 'tick', ++ticks, { relay: false, seq: false });
	}, 1000);
}

// hooks.ws.js
import { writeFile } from 'node:fs/promises';

// With the `init` example above.
export async function shutdown({ signal }) {
	clearInterval(timer);
	// The last write gives up when the shutdown budget is spent.
	await writeFile('ticks.txt', String(ticks), { signal: signal ?? undefined });
}
