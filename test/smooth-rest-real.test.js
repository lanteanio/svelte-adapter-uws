// A server reports an entity only while it changes, so the last frame of a
// drag looks to a viewer like the first missing one. Driven by a real
// authority and wire codec over a real socket.

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { connect } from '../src/client.js';
import { createSmoothAuthority, createSmoothWireCodec } from '../src/plugins/smooth/server.js';
import { createSmoothChannel, SMOOTH_FRESHNESS } from '../src/plugins/smooth/client.js';
import { hasUWS } from './helpers/real-runtime.js';

const TICK_MS = 50;
const STALL_MS = 300;

(hasUWS ? describe : describe.skip)('a smoothed entity that stops while it moves', () => {
	it.each([
		['push', false], ['push', true], ['pull', false], ['pull', true]
	])('rests where the server has it (%s view, last state repeated: %s)', async (mode, repeats) => {
		const { createTestServer } = await import('../src/testing.js');
		let viewer;
		const server = await createTestServer({ handler: { open(ws) { viewer = ws; } } });
		onTestFinished(() => server.close());
		const connection = connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
		onTestFinished(() => connection.close());

		const apply = (state, command) => ({ x: state.x + command.dx, y: 0 });
		const authority = createSmoothAuthority({ apply });
		const ann = {};
		authority.ensure('ann', ann, { x: 0, y: 0 });
		const codec = createSmoothWireCodec();
		const publish = (key, data) => server.platform.publishWire('__smooth:room', 'update', { key, data }, codec, { seq: false });

		const channel = createSmoothChannel({
			mode, apply, initial: { x: 0, y: 0 }, stallMs: STALL_MS,
			transport: {
				sendCommand() {},
				sync: async () => ({ topic: 'room', t: Date.now(), you: 'bob', states: [{ key: 'ann', state: { x: 0, y: 0 } }] })
			}
		});
		onTestFinished(() => channel.destroy());
		const stalls = [];
		channel.onStall((stalled) => stalls.push(stalled));
		const seen = [];
		const see = (x, freshness) => seen.push({ x, freshness });
		if (mode === 'push') channel.onFrame((_local, remote) => {
			const state = remote.get('ann');
			if (state) see(state.x, state[SMOOTH_FRESHNESS]);
		});
		else {
			const frames = setInterval(() => channel.sample((_key, x, _y, _state, freshness) => see(x, freshness)), 16);
			onTestFinished(() => clearInterval(frames));
		}
		await vi.waitFor(() => expect(seen.at(-1)).toEqual({ x: 0, freshness: 'live' }));
		expect(await server.platform.subscribe(viewer, '__smooth:room')).toBeNull();

		// 600 px/s for 16 ticks, let go in full motion.
		let tick = 0;
		let lastFrame = 0;
		const ticks = setInterval(() => {
			if (++tick <= 16) authority.enqueue('ann', [{ id: tick, cmd: { dx: 30 } }], ann);
			const { updates } = authority.drain();
			for (const update of updates) publish(update.key, update.state);
			if (repeats && tick === 18) publish('ann', authority.get('ann').state);
			if (updates.length > 0 || tick === 18) lastFrame = performance.now();
		}, TICK_MS);
		onTestFinished(() => clearInterval(ticks));

		await vi.waitFor(() => expect(tick).toBeGreaterThan(18), 3000);
		await vi.waitFor(() => expect(performance.now() - lastFrame).toBeGreaterThan(600), 3000);
		expect(authority.get('ann').state.x).toBe(480);
		expect(seen.at(-1)).toEqual({ x: 480, freshness: repeats ? 'live' : 'stale' });
		expect(stalls).toEqual(repeats ? [] : [true]);
		const path = seen.map((frame) => frame.x);
		expect(new Set(path).size, 'interpolated between ticks').toBeGreaterThan(17);
		if (!repeats) expect(Math.max(...path), 'extrapolated past the last one').toBeGreaterThan(480);
	}, 15_000);
});
