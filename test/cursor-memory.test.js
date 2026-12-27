import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';

const TICKS = 150;

// A process of its own, because old space must hold nothing but these cursors.
// A young collection follows each flush. Returns the share of all payloads
// that reached old space.
function flushes(movers, options) {
	const script = `
import v8 from 'node:v8';
const { createCursor } = await import(${JSON.stringify(new URL('../src/plugins/cursor/server.js', import.meta.url).href)});
let sent = 0;
const platform = { publish() { sent++; return true; }, send() { sent++; return 1; }, bufferedAmount: () => 0, forEachSubscriber(_topic, each) { each(sockets[0]); } };
const cursors = createCursor({ throttle: 0, topicThrottle: 1, ...${JSON.stringify(options)} });
const sockets = Array.from({ length: ${movers} }, (_, id) => ({ getUserData: () => ({ id }) }));
const tick = async (n) => {
	const before = sent;
	for (const ws of sockets) cursors.update(ws, 'board', { x: n, y: 0, trail: new Array(1000).fill(n + 0.5) }, platform);
	const end = performance.now() + 10000;
	while (sent === before) { if (performance.now() > end) throw new Error('no flush'); await new Promise((resolve) => setTimeout(resolve, 1)); }
	global.gc({ type: 'minor' });
};
const oldSpace = () => v8.getHeapSpaceStatistics().filter((s) => /old|large_object/.test(s.space_name)).reduce((sum, s) => sum + s.space_used_size, 0);
for (let n = 0; n < 20; n++) await tick(n);
global.gc();
const start = oldSpace();
// The highest value counts: V8 may run a major collection at any time.
let peak = 0;
for (let n = 20; n < ${20 + TICKS}; n++) { await tick(n); peak = Math.max(peak, oldSpace() - start); }
console.log(peak / (${TICKS * movers} * 8000));
process.exit(0);
`;
	// V8 can allocate a payload directly in old space. Incremental marking
	// can also promote a whole tick's temporary allocations during a major
	// collection. Neither tells us whether a flush kept the sent positions.
	const output = execFileSync(process.execPath, [
		'--expose-gc', '--no-allocation-site-pretenuring', '--no-incremental-marking',
		'--input-type=module', '--eval', script
	], {
		encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
	});
	return Number(output.trim());
}

it.each([
	['the only mover of a topic', 1, {}, 0.1],
	['a few movers', 4, {}, 0.05],
	['more movers than one frame takes', 16, { maxMovers: 10 }, 0.05],
	['movers sent one by one to each subscriber', 4, { topicThrottle: 0, backpressure: { enabled: true } }, 0.05]
])('lets a young collection free the sent positions of %s', (_, movers, options, limit) => {
	expect(flushes(movers, options)).toBeLessThan(limit);
}, 40000);

it.each(['viewport', 'backpressure'])('leaves nothing behind of a dropped tracker with %s, without another worker', (option) => {
	const script = `
const { createCursor } = await import(${JSON.stringify(new URL('../src/plugins/cursor/server.js', import.meta.url).href)});
const { workerRelay } = await import(${JSON.stringify(new URL('../src/runtime/utils/worker-relay.js', import.meta.url).href)});
const kept = createCursor({ ${option}: true });
for (let i = 0; i < 500; i++) createCursor({ ${option}: true }).clear();
const made = workerRelay.receivers.size;
const end = performance.now() + 10000;
while (workerRelay.receivers.size > 1 && performance.now() < end) { await new Promise((resolve) => setTimeout(resolve, 5)); global.gc(); }
kept.clear();
console.log(JSON.stringify([made, workerRelay.receivers.size]));
process.exit(0);
`;
	const output = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '--eval', script], {
		encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
	});
	expect(JSON.parse(output)).toEqual([501, 1]);
}, 40000);
