import { describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import * as handler from './fixture/src/hooks.ws.publish-jitter.js';

const surfaces = [
	['built runtime', hasUWS, async () => startRealRuntime({ variant: 'publishjitter' })],
	['createTestServer', hasUWS, async () => {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler });
		return { wsUrl: server.wsUrl, stop: () => server.close() };
	}],
	['Vite', true, async () => {
		const dev = await bootViteDev({ handler, pluginOptions: { allowedOrigins: '*' } });
		return { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', stop: () => dev.close() };
	}]
];

for (const [name, enabled, start] of surfaces) {
	(enabled ? describe : describe.skip)(name + ' publish jitter', () => {
		it('delivers every entry with a bounded JSON window on both batch paths', async () => {
			const server = await start();
			try {
				for (const caps of [['batch'], []]) {
					const peer = await connectRealClient(server.wsUrl);
					try {
						peer.send({ type: 'hello', caps });
						peer.send({ type: 'subscribe', topic: 'windows', ref: 'windows' });
						expect(await peer.waitFor(f => f?.type === 'subscribed' && f.topic === 'windows', 3000)).toBeTruthy();
						for (const lane of ['direct', 'batch', 'combined']) {
							peer.send({ type: 'windows', lane });
							const first = lane + '0';
							const last = lane + '6';
							expect(await peer.waitFor(f => f?.event === last || f?.events?.some(e => e.event === last), 3000)).toBeTruthy();
							const frames = peer.frames.map(raw => JSON.parse(raw));
							const delivered = frames.flatMap(f => f.type === 'batch' ? f.events : [f]).filter(f => f.topic === 'windows' && f.event?.startsWith(lane));
							expect(delivered.map(f => f.data)).toEqual([0, 1, 2, 3, 4, 5, 6]);
							expect(delivered.map(f => f.j)).toEqual([60000, 60000, 60000, 12.5, undefined, undefined, undefined]);
							expect(delivered.map(f => f.seq)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
							if (lane === 'combined') expect(frames.some(f => f.type === 'batch' && f.events[0]?.event === first)).toBe(caps.includes('batch'));
						}
						peer.send({ type: 'wire-windows' });
						expect(await peer.waitFor(f => f?.event === 'wire3' && f?.data === 5, 3000)).toBeTruthy();
						const wireDelivered = peer.frames
							.map(raw => JSON.parse(raw))
							.filter(f => f.topic === 'windows' && f.event?.startsWith('wire'));
						expect(wireDelivered.map(f => [f.event, f.data, f.j])).toEqual([
							['wire0', 0, undefined],
							['wire1', 1, undefined],
							['wire2', 2, undefined],
							['wire2', 3, undefined],
							['wire3', 4, undefined],
							['wire3', 5, undefined]
						]);
					} finally { peer.close(); }
				}
			} finally { await server.stop(); }
		}, 120000);
	});
}

(hasUWS ? describe : describe.skip)('createTestServer publish option snapshotting', () => {
	it('snapshots seq, relay, compress, jitterMs, and excludeWs once before payload serialization', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const relayed = [];
		const sockets = [];
		const server = await createTestServer({
			__onPublish(frame) { relayed.push(frame); },
			handler: { open(ws) { sockets.push(ws); } }
		});
		const peer = await connectRealClient(server.wsUrl);
		let other = null;
		try {
			peer.send({ type: 'subscribe', topic: 'snap', ref: 'snap' });
			expect(await peer.waitFor(f => f?.type === 'subscribed' && f.topic === 'snap', 3000)).toBeTruthy();
			const peerWs = sockets[0];
			other = await connectRealClient(server.wsUrl);
			other.send({ type: 'subscribe', topic: 'snap', ref: 'snap' });
			expect(await other.waitFor(f => f?.type === 'subscribed' && f.topic === 'snap', 3000)).toBeTruthy();

			// Mutating options inside toJSON() must not change seq, relay, compress, or jitterMs.
			const directOpts = { seq: 10, relay: true, compress: true, jitterMs: 5000 };
			server.platform.publish('snap', 'direct', {
				toJSON() {
					directOpts.seq = 999;
					directOpts.relay = false;
					directOpts.compress = false;
					directOpts.jitterMs = 1;
					return 'direct-body';
				}
			}, directOpts);

			// Stateful getters on options must each be read once.
			let reads = { seq: 0, relay: 0, compress: 0, jitterMs: 0 };
			const getterOpts = {
				get seq() { return reads.seq++ === 0 ? 11 : 'invalid'; },
				get relay() { return reads.relay++ === 0 ? false : true; },
				get compress() { return reads.compress++ === 0 ? true : false; },
				get jitterMs() { return reads.jitterMs++ === 0 ? 2500 : 1; }
			};
			server.platform.publish('snap', 'getter', 'getter-body', getterOpts);
			expect(reads).toEqual({ seq: 1, relay: 1, compress: 1, jitterMs: 1 });

			// publishWire must snapshot seq, relay, compress, excludeWs once and ignore jitterMs.
			const wire = { capability: 'snap.wire:1', schemaVersion: 1, encode: () => null };
			let wireJitterReads = 0;
			const wireOpts = {
				seq: 12,
				relay: true,
				compress: true,
				excludeWs: peerWs,
				get jitterMs() { wireJitterReads++; return 5000; }
			};
			server.platform.publishWire('snap', 'wire-snap', {
				toJSON() {
					wireOpts.seq = 888;
					wireOpts.relay = false;
					wireOpts.compress = false;
					wireOpts.excludeWs = null;
					return 'wire-body';
				}
			}, wire, wireOpts);
			expect(wireJitterReads).toBe(0);

			server.platform.publish('snap', 'drain', 'done', { seq: false, relay: false });
			expect(await other.waitFor(f => f?.event === 'drain', 3000)).toBeTruthy();
			expect(await peer.waitFor(f => f?.event === 'drain', 3000)).toBeTruthy();
			const otherEvents = other.frames.map(raw => JSON.parse(raw)).filter(f => f.topic === 'snap' && f.event && f.event !== 'drain');
			expect(otherEvents).toEqual([
				{ topic: 'snap', event: 'direct', data: 'direct-body', seq: 10, epoch: server.platform.topicEpoch('snap'), j: 5000 },
				{ topic: 'snap', event: 'getter', data: 'getter-body', seq: 11, epoch: server.platform.topicEpoch('snap'), j: 2500 },
				{ topic: 'snap', event: 'wire-snap', data: 'wire-body', seq: 12, epoch: server.platform.topicEpoch('snap') }
			]);

			// peerWs was excluded by wireOpts.excludeWs before toJSON() cleared it.
			const peerEvents = peer.frames.map(raw => JSON.parse(raw)).filter(f => f.topic === 'snap' && f.event && f.event !== 'drain');
			expect(peerEvents.map(f => f.event)).toEqual(['direct', 'getter']);

			// onPublish saw direct (relay: true, compress: true, seq: 10) and wire-snap (relay: true, seq: 12), not getter (relay: false).
			expect(relayed.map(r => ({ kind: r.kind, seq: r.seq, compress: r.compress, event: JSON.parse(r.envelope).event }))).toEqual([
				{ kind: 'publish', seq: 10, compress: true, event: 'direct' },
				{ kind: 'publish', seq: 12, compress: false, event: 'wire-snap' }
			]);
		} finally {
			peer.close();
			other?.close();
			await server.close();
		}
	});
});
