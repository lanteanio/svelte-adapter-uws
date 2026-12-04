// Drive the bundled client and presence store on both ends of a live room.
// The presence fixture disables heartbeats so missed diffs cannot be repaired.
// These cases use a granted send window and cover delivery within that window.
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const STORE_TIMEOUT_MS = 4000;

(hasUWS ? describe : describe.skip)('bundled client presence delivery', () => {
	let runtime;
	const workers = new Set();

	beforeAll(async () => {
		runtime = await startRealRuntime({ variant: 'presence' });
	}, 60000);

	afterEach(async () => {
		await Promise.all([...workers].map((worker) => worker.terminate()));
		workers.clear();
	});

	afterAll(async () => {
		await runtime?.stop();
	});

	function startClient(token, topic) {
		const worker = new Worker(new URL('./helpers/presence-client-worker.js', import.meta.url), {
			workerData: { url: runtime.wsUrl, token, topic }
		});
		workers.add(worker);
		let roster = [];
		let leaseReady = false;
		let failure;
		worker.on('message', (message) => {
			if (message.type === 'lease-ready') leaseReady = true;
			if (message.type === 'roster') roster = message.roster;
		});
		worker.on('error', (error) => { failure = error; });
		worker.on('exit', (code) => {
			if (workers.has(worker)) failure ??= new Error('Presence client ' + token + ' exited with ' + code);
		});
		function check(assertion) {
			return vi.waitFor(() => {
				if (failure) throw failure;
				assertion();
			}, { timeout: STORE_TIMEOUT_MS, interval: 10 });
		}
		return {
			async join() {
				// Join an already lease-managed connection so admission must
				// use the negotiated client send window.
				await check(() => expect(leaseReady, token + ' negotiated lease flow control').toBe(true));
				worker.postMessage({ type: 'join' });
			},
			update(...updates) { worker.postMessage({ type: 'update', updates }); },
			leave() { worker.postMessage({ type: 'leave' }); },
			async disconnect() {
				workers.delete(worker);
				await worker.terminate();
			},
			expectMember(id, fields) {
				return check(() => expect(roster.find((member) => member.id === id), token + ' sees ' + id).toMatchObject(fields));
			},
			expectRoster(ids) {
				return check(() => expect(roster.map((member) => member.id).sort(), token + ' roster').toEqual([...ids].sort()));
			}
		};
	}

	async function startFlood() {
		const peers = [];
		let timer;
		function stop() {
			clearInterval(timer);
			for (const peer of peers) peer.close();
		}
		try {
			for (let i = 0; i < 4; i++) peers.push(await connectRealClient(runtime.wsUrl));
			await Promise.all(peers.map(async (peer) => {
				peer.send({ type: 'subscribe', topic: 'flood', ref: 1 });
				expect(await peer.waitFor((frame) => frame?.type === 'subscribed' && frame.ref === 1, STORE_TIMEOUT_MS)).not.toBeNull();
			}));
			const publisher = peers[0];
			const frame = JSON.stringify({
				type: 'broadcast', topic: 'flood', event: 'background', payload: { blob: 'x'.repeat(512) }
			});
			timer = setInterval(() => {
				if (publisher.ws.readyState === publisher.ws.OPEN) publisher.send(frame);
			}, 5);
			await Promise.all(peers.map(async (peer) => {
				expect(await peer.waitFor((frame) => frame?.topic === 'flood' && frame.event === 'background', STORE_TIMEOUT_MS)).not.toBeNull();
			}));
			return stop;
		} catch (error) {
			stop();
			throw error;
		}
	}

	it.each([
		{ name: 'on an idle worker', load: false },
		{ name: 'during unrelated fan-out', load: true }
	])('converges on joins, typing updates and departures $name', async ({ load }) => {
		const room = load ? 'room-load' : 'room-idle';
		const observer = startClient('observer', room);
		await observer.join();
		await observer.expectRoster(['observer']);

		const stopFlood = load ? await startFlood() : null;
		try {
			for (let iteration = 0; iteration < 4; iteration++) {
				const id = 'peer-' + iteration;
				const peer = startClient(id, room);
				await peer.join();
				await Promise.all([peer.expectRoster(['observer', id]), observer.expectRoster(['observer', id])]);

				peer.update({ typing: true });
				await observer.expectMember(id, { typing: true });
				peer.update({ status: 'draft' }, { status: 'ready-' + iteration, typing: false });
				await observer.expectMember(id, { status: 'ready-' + iteration, typing: false });

				if (iteration % 2 === 0) peer.leave();
				else await peer.disconnect();
				await observer.expectRoster(['observer']);
				if (iteration % 2 === 0) await peer.disconnect();
			}
		} finally {
			stopFlood?.();
		}
	}, 60000);
});
