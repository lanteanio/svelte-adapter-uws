// A subscribe hook that asks the platform about the topic it is deciding runs
// itself. It used to hold the server for good, or to end the process when the runs
// filled the stack. So each server here has a process of its own and a time limit.

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { beginSubscribeCheck, endSubscribeCheck } from '../files/utils.js';

let hasUWS = true;
try { await import('uWebSockets.js'); } catch { hasUWS = false; }

const RUNNING = 4096;
const STARTED = 16384;
const CONNECTION = 32768;

describe('a subscribe hook that asks about its own topic', () => {
	const surfaces = [...(hasUWS ? ['production', 'testing'] : []), 'vite'];
	it.each(surfaces.flatMap((surface) => [[surface, 'subscribe'], [surface, 'subscribeBatch']]))('is ended on %s, %s', (surface, mode) => {
		const child = spawnSync(process.execPath, ['--stack-size=500', fileURLToPath(new URL('./subscribe-hook-loop-child.mjs', import.meta.url)), surface, mode], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL', windowsHide: true });
		const output = child.stdout + child.stderr;
		expect(child.status, output).toBe(0);
		const rows = JSON.parse(/ROWS (.*)/.exec(output)[1]);
		const { plain, many, grows, 'counts:0': counts, 'counts-loose:0': loose, ...loops } = rows;
		expect(plain).toEqual(['subscribed', 1]);
		expect(many).toEqual(['subscribed', 10001]);
		// The first run asks twice, and the limit starts afresh in between.
		expect(grows).toEqual(['subscribed', 2 * CONNECTION + 1]);
		expect(counts).toEqual(['RATE_LIMITED', CONNECTION + 1]);
		expect(loose).toEqual(['subscribed', CONNECTION + 1]);
		for (const [topic, [answer, runs]] of Object.entries(loops)) {
			// One that does not wait is not told of the refusal.
			expect([topic, answer]).toEqual([topic, topic.startsWith('loose') ? 'subscribed' : 'RATE_LIMITED']);
			expect([topic, runs <= STARTED + 1]).toEqual([topic, true]);
			// Each run had a turn of its own, or the stack would have ended them.
			if (!topic.startsWith('loose:subscribe')) expect([topic, runs > RUNNING]).toEqual([topic, true]);
		}
	}, 90000);
});

describe('the count of subscribe checks', () => {
	const connection = () => { const userData = {}; return { getUserData: () => userData }; };

	it('refuses the whole connection once one topic is at the limit, until none runs', () => {
		const ws = connection(), other = connection();
		const counted = Array.from({ length: RUNNING }, () => beginSubscribeCheck(ws, 'a'));
		const honest = beginSubscribeCheck(ws, 'b');
		expect(honest).not.toBeNull();
		expect(beginSubscribeCheck(ws, 'a')).toBeNull();
		expect(beginSubscribeCheck(ws, 'c')).toBeNull();
		expect(beginSubscribeCheck(other, 'a')).not.toBeNull();
		for (const check of counted) endSubscribeCheck(check, 'a');
		expect(beginSubscribeCheck(ws, 'c')).toBeNull();
		endSubscribeCheck(honest, 'b');
		expect(beginSubscribeCheck(ws, 'a')).not.toBeNull();
	});

	it('lets checks of one topic that overlap start without end while the event loop turns', async () => {
		const ws = connection();
		let held = beginSubscribeCheck(ws, 'a');
		for (let i = 0; i < 3 * STARTED; i++) {
			if (i % RUNNING === 0) await new Promise(setImmediate);
			const next = beginSubscribeCheck(ws, 'a');
			expect(next).not.toBeNull();
			endSubscribeCheck(held, 'a');
			held = next;
		}
	});

	it('refuses past 32,768 checks of different topics at once', () => {
		const ws = connection();
		const counted = Array.from({ length: CONNECTION }, (_, i) => beginSubscribeCheck(ws, 't' + i));
		expect(counted.includes(null)).toBe(false);
		expect(beginSubscribeCheck(ws, 'one more')).toBeNull();
		counted.forEach((check, i) => endSubscribeCheck(check, 't' + i));
		expect(beginSubscribeCheck(ws, 'one more')).not.toBeNull();
	});

	it('counts nothing on a closed socket', () => {
		const closed = { getUserData() { throw new Error('closed'); } };
		for (let i = 0; i < 2 * RUNNING; i++) expect(beginSubscribeCheck(closed, 'a')).toBeUndefined();
	});
});
