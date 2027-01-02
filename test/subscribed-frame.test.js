import { expect, it, vi } from 'vitest';

vi.hoisted(() => { globalThis.WS_OPTIONS = {}; });
vi.mock('../src/runtime/ws-handler-bridge.js', () => ({ wsModule: {} }));
vi.mock('../src/runtime/handler/config.js', () => ({ ALLOW_NON_ASCII_TOPICS: false, WS_COMPRESSION_ON: false, closeHookRegistered: false }));
vi.mock('../src/runtime/manifest-bridge.js', () => ({ base: '', appPath: '_app', prerendered: new Set(), routePatterns: [] }));

import { sendSubscribed, sendSubscribedBatch } from '../src/runtime/handler/subscribe-hooks.js';
import { openSocket } from '../src/runtime/utils/socket-receiver.js';
import { WS_PLATFORM } from '../src/runtime/utils/ws-symbols.js';

function connection() {
	const frames = [];
	let epoch = 1;
	let reads = 0;
	const userData = { [WS_PLATFORM]: { topicEpoch: () => epoch } };
	const ws = {
		getUserData() { reads++; return userData; },
		send(frame) { frames.push(frame); return 1; },
		cork(callback) { callback(); }
	};
	openSocket(ws);
	reads = 0;
	return { ws, frames, answer(next) { epoch = next; }, get reads() { return reads; } };
}

it('writes the answer to a subscribe as JSON.stringify would', () => {
	const c = connection(), expected = [];
	for (const epoch of [1, 1, 1767312000123.25, 0, -0, NaN, 2, undefined, null, 'seven', { a: [1] }, 2]) {
		c.answer(epoch);
		for (const ref of [1, -1.5, 'a "quoted" \u2028 ref', '']) {
			const topics = ['room:1', 'caf\u00e9', 'with "quotes" \\ and \n', 'lone \ud800'];
			for (const topic of topics) {
				sendSubscribed(c.ws, topic, ref);
				expected.push(JSON.stringify({ type: 'subscribed', topic, ref, epoch }));
			}
			sendSubscribedBatch(c.ws, topics, ref);
			for (const topic of topics) expected.push(JSON.stringify({ type: 'subscribed', topic, ref, epoch }));
		}
	}
	expect(c.frames).toEqual(expected);
});

it('answers fifty topics without asking the transport for the user data again', () => {
	const c = connection();
	const topics = Array.from({ length: 50 }, (_, i) => 'room:' + i);
	for (const topic of topics) sendSubscribed(c.ws, topic, 1);
	sendSubscribedBatch(c.ws, topics, 2);
	expect(c.frames).toHaveLength(100);
	expect(c.reads).toBe(0);
});
