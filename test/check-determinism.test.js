import { expect, it } from 'vitest';
import { scanSource } from '../scripts/check-determinism.js';

it('reports value references and timer cancellation independently on one line', () => {
	const source = [
		'const clock = Date.now, choose = Math.random;',
		'const frame = requestAnimationFrame, cancel = window.cancelAnimationFrame;',
		'const expire = AbortSignal',
		'  .timeout;',
		'const random = crypto["randomUUID"], stop = clearImmediate;'
	].join('\n');
	expect(scanSource('src/example.js', source).map(f => [f.line, f.primitive])).toEqual([
		[1, 'Date.now'], [1, 'Math.random'],
		[2, 'requestAnimationFrame'], [2, 'window.cancelAnimationFrame'],
		[3, 'AbortSignal.timeout'], [5, 'crypto.randomUUID'], [5, 'clearImmediate']
	]);
});

it('limits runtime exceptions to the real module and the imported binding', () => {
	const source = `
		import { randomBytes } from '../runtime.js';
		import { randomInt as draw } from 'node:crypto';
		import * as ticks from 'node:timers';
		randomBytes(4); setTimeout(draw, 1); crypto.randomBytes(2); ticks.clearTimeout(5);
	`;
	expect(scanSource('src/runtime/handler/example.js', source).map(f => f.primitive))
		.toEqual(['setTimeout', 'randomInt', 'crypto.randomBytes', 'ticks.clearTimeout']);
	expect(scanSource('src/feature/runtime.js', source).map(f => f.primitive))
		.toEqual(['randomBytes', 'setTimeout', 'randomInt', 'crypto.randomBytes', 'ticks.clearTimeout']);
	expect(scanSource('src/runtime/runtime.js', source)).toEqual([]);
});

it('distinguishes code from text, capability probes and intentional native boundaries', () => {
	const source = [
		'// Date.now()',
		'const timers = { setTimeout: schedule };',
		'if (typeof globalThis.performance?.now === "function") use(globalThis.performance.now);',
		'const label = "Date.now() // determinism-allow: text"; setInterval(work, 2);',
		'const stamp = `time: ${Date.now()}`;',
		'clearTimeout(handle); // determinism-allow: native socket',
		'queueMicrotask(fn); // determinism-allow:'
	].join('\n');
	expect(scanSource('src/example.cjs', source).map(f => f.line)).toEqual([3, 4, 5, 7]);
});

it('finds destructured native reads, including renamed properties and timer modules', () => {
	const source = [
		'const { now: clock } = Date, { random: pick } = Math;',
		'const { setTimeout: delay } = globalThis;',
		'let clear; ({ ["clearTimeout"]: clear } = window);',
		'const timers = require("node:timers");',
		'const { setImmediate: soon } = timers;',
		'const { randomUUID: id } = require("crypto");',
		'const { setInterval } = globalThis;',
		'const { now: injected } = runtime;',
		'timers.clearInterval(handle); require("node:timers/promises").setTimeout(1);'
	].join('\n');
	expect(scanSource('src/example.cjs', source).map(f => [f.line, f.primitive])).toEqual([
		[1, 'Date.now'], [1, 'Math.random'], [2, 'globalThis.setTimeout'],
		[3, 'window.clearTimeout'], [5, 'timers.setImmediate'], [6, 'crypto.randomUUID'],
		[7, 'globalThis.setInterval'], [9, 'timers.clearInterval'], [9, 'node:timers/promises.setTimeout']
	]);
});

it('allows explicit date inputs and local schedulers without hiding a native reference', () => {
	const source = [
		'new Date(0); new Date("1970-01-01"); new Date(stamp);',
		'function schedule(setTimeout) { setTimeout(run); }',
		'{ const setTimeout = injected; setTimeout(run, 10); }',
		'new Date(); Date(0); new Date(...args);',
		'new Date(Date.now()); setTimeout(run);'
	].join('\n');
	expect(scanSource('src/example.js', source).map(f => [f.line, f.primitive])).toEqual([
		[4, 'new Date'], [4, 'Date'], [4, 'new Date'], [5, 'Date.now'], [5, 'setTimeout']
	]);
});

it('follows Node and browser globals and performance hook aliases', () => {
	const source = [
		'import { performance as clock } from "node:perf_hooks";',
		'import * as hooks from "perf_hooks";',
		'export const native = globalThis, wall = Date;',
		'global.setTimeout(run); native.cancelAnimationFrame(handle);',
		'const read = clock.now, other = hooks.performance.now;',
		'const { now: stamp } = wall;',
		'const { Math: { random: pick } } = globalThis;',
		'function render(clock, global) { clock.now(); global.setTimeout(render); }',
		'new global.Date(); new wall(0); wall();'
	].join('\n');
	expect(scanSource('src/example.js', source).map(f => [f.line, f.primitive])).toEqual([
		[4, 'global.setTimeout'], [4, 'native.cancelAnimationFrame'],
		[5, 'clock.now'], [5, 'performance.now'], [6, 'wall.now'], [7, 'Math.random'],
		[9, 'new Date'], [9, 'Date']
	]);
	const cjs = 'const { performance: perf } = require("node:perf_hooks"); perf.now();';
	expect(scanSource('src/example.cjs', cjs).map(f => f.primitive)).toEqual(['perf.now']);
});

it('checks statically imported process clocks, Web Crypto and deferred timer modules', () => {
	const source = [
		'import { hrtime as time, nextTick as tick } from "node:process";',
		'import proc from "process";',
		'import { webcrypto as rng } from "node:crypto";',
		'const timers = await import("node:timers");',
		'const { webcrypto: web } = await import("crypto");',
		'time.bigint(); tick(run); proc.hrtime();',
		'rng.getRandomValues(bytes); web.randomUUID();',
		'timers.setTimeout(run, 10); (await import("timers/promises")).setImmediate();',
		'function schedule(time, rng, timers) { time.bigint(); rng.randomUUID(); timers.setTimeout(run); }',
		'const local = await import("./timers.js"); local.setInterval(run);'
	].join('\n');
	expect(scanSource('src/example.js', source).map(f => [f.line, f.primitive])).toEqual([
		[6, 'process.hrtime'], [6, 'process.nextTick'], [6, 'proc.hrtime'],
		[7, 'rng.getRandomValues'], [7, 'web.randomUUID'],
		[8, 'timers.setTimeout'], [8, 'timers/promises.setImmediate']
	]);
});

it('allows a renamed injected scheduler while reporting native timers on the same line', () => {
	const source = `
		import { setTimer as setTimeout } from './runtime.js';
		import { cancelFrame as cancelAnimationFrame } from '../client-runtime.js';
		import { setTimeout as nativeWait } from 'timers/promises';
		setTimeout(work, 1); cancelAnimationFrame(id); nativeWait(2); globalThis.clearTimeout(id);
	`;
	expect(scanSource('src/runtime/example.js', source).map(f => f.primitive))
		.toEqual(['setTimeout', 'globalThis.clearTimeout']);
});
