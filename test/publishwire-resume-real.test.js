// A stateless codec that throws on publishWire leaves nothing behind: no seq
// taken, no max-seen record, and no frame held for a client whose resume
// cutover is in flight. Driven over real sockets on the built runtime and on
// createTestServer with the same fixture hooks: one binary-capable live
// subscriber, one JSON client mid-resume.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import * as resumeWireHooks from './fixture/src/hooks.ws.resume-wire.js';

const describeUWS = hasUWS ? describe : describe.skip;
const { RESUME_WIRE_CAPABILITY } = resumeWireHooks;
let teardown = [];

afterEach(async () => {
	for (const fn of teardown.reverse()) {
		try { await fn(); } catch { /* already down */ }
	}
	teardown = [];
});

async function until(predicate, label, ms = 5000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const hit = predicate();
		if (hit) return hit;
		if (Date.now() > deadline) throw new Error('timed out: ' + label);
		await new Promise((r) => setTimeout(r, 5));
	}
}

let nonce = 0;
async function client(url) {
	const ws = new WebSocket(url);
	const frames = [];
	ws.on('message', (data, binary) => frames.push(binary ? { binary: true, frame: parseBinaryFrame(data) } : JSON.parse(data.toString())));
	await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
	teardown.push(() => ws.terminate());
	return {
		frames,
		send: (m) => ws.send(JSON.stringify(m)),
		async ask(type, event, extra = {}) {
			const id = ++nonce;
			ws.send(JSON.stringify({ type, nonce: id, ...extra }));
			return (await until(() => frames.find((f) => f.event === event && f.data?.nonce === id), event)).data;
		}
	};
}

async function bootProduction() {
	const server = await startRealRuntime({ variant: 'resumewire' });
	teardown.push(() => server.stop());
	return server.wsUrl;
}

async function bootTesting() {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer({ handler: resumeWireHooks });
	teardown.push(() => server.close());
	return server.wsUrl;
}

async function bootVite() {
	const { bootViteDev } = await import('./helpers/vite-dev.js');
	const server = await bootViteDev({ handler: resumeWireHooks, pluginOptions: { allowedOrigins: '*' } });
	teardown.push(() => server.close());
	return 'ws://127.0.0.1:' + server.port + '/ws';
}

describeUWS.each([
	{ label: 'production', boot: bootProduction },
	{ label: 'createTestServer', boot: bootTesting }
])('stateless publishWire refusal on $label', ({ boot }) => {
	it('takes no seq and holds no frame for a resuming client when the codec throws', async () => {
		const url = await boot();
		const topic = 'resume-wire:room';
		const live = await client(url);
		live.send({ type: 'hello', caps: [RESUME_WIRE_CAPABILITY] });
		live.send({ type: 'subscribe', topic, ref: 1 });
		await until(() => live.frames.some((f) => f.type === 'subscribed'), 'live subscribed');

		const resuming = await client(url);
		await resuming.ask('hold-resume', 'held');
		resuming.send({ type: 'subscribe', topic, ref: 2, recover: { offset: 0 } });
		await until(() => resuming.frames.some((f) => f.event === 'resume-entered'), 'resume entered');

		expect((await live.ask('wire-publish', 'wire-published', { topic, marker: 1 })).threw).toBe(false);
		expect((await live.ask('wire-publish', 'wire-published', { topic, marker: 9, bad: true })).threw).toBe(true);
		expect((await live.ask('wire-publish', 'wire-published', { topic, marker: 2 })).threw).toBe(false);
		await live.ask('release-resume', 'released');

		const binary = () => live.frames.filter((f) => f.binary).map((f) => [f.frame.payload[0], f.frame.seq]);
		await until(() => binary().length === 2, 'live binary frames');
		expect(binary()).toEqual([[1, 1], [2, 2]]);
		const updates = () => resuming.frames.filter((f) => f.topic === topic && f.event === 'update');
		await until(() => updates().length >= 2, 'resumed frames');
		await new Promise((r) => setTimeout(r, 100));
		expect(updates().map((f) => [f.data.marker, f.seq])).toEqual([[1, 1], [2, 2]]);
	}, 60000);
});

describe.each([
	{ label: 'production', boot: bootProduction, enabled: hasUWS },
	{ label: 'createTestServer', boot: bootTesting, enabled: hasUWS },
	{ label: 'Vite', boot: bootVite, enabled: true }
])('resume capture cleanup on $label', ({ boot, enabled }) => {
	it.runIf(enabled)('honors wire exclusions during concurrent resumes on single and batched sends', async () => {
		const url = await boot();
		const topic = 'capture:exclude';
		const live = await client(url);
		live.send({ type: 'subscribe', topic, ref: 1 });
		await until(() => live.frames.some((f) => f.type === 'subscribed'), 'live subscribed');
		await live.ask('hold-resume', 'held');
		const peers = [await client(url), await client(url)];
		for (const peer of peers) {
			peer.send({ type: 'subscribe', topic, ref: 2, recover: { offset: 0 } });
			await until(() => peer.frames.some((f) => f.event === 'resume-entered'), 'resume entered');
		}
		await live.ask('publish-excluded', 'published', { topic });
		await live.ask('release-resume', 'released');
		const markers = (peer) => peer.frames.filter((f) => f.topic === topic && f.event === 'update').map((f) => f.data.marker);
		for (const peer of [live, ...peers]) await until(() => markers(peer).includes(20), 'last update');
		expect(markers(live)).toEqual([1, 2, 3, 4, 5, 13, 14, 15, 20]);
		expect(markers(peers[0])).toEqual([2, 4, 14, 20]);
		expect(markers(peers[1])).toEqual([1, 3, 5, 13, 15, 20]);
	}, 60000);

	it.runIf(enabled).each([
		['single', 'joins it during the recovery'], ['batch', 'joins them during the recovery'],
		['single', 'held it before'], ['batch', 'held them before'],
		['single', 'joined it with ws.subscribe'], ['batch', 'joined them with ws.subscribe']
	])('delivers each event of the window once on a %s subscribe when the connection %s', async (kind, how) => {
		const url = await boot();
		const topics = kind === 'single' ? ['capture:one'] : ['capture:one', 'capture:two'];
		const held = how.includes('held'), direct = how.includes('ws.subscribe');
		const app = await client(url), peer = await client(url);
		const acks = (ref) => peer.frames.filter((f) => f.type === 'subscribed' && f.ref === ref).length;
		if (held) {
			peer.send({ type: 'subscribe-batch', topics, ref: 1 });
			await until(() => acks(1) === topics.length, 'first subscribe');
		}
		if (direct) await peer.ask('direct-subscribe', 'direct-subscribed', { topics });
		await app.ask('hold-resume', 'held');
		peer.send(kind === 'single'
			? { type: 'subscribe', topic: topics[0], ref: 2, recover: { offset: 0 } }
			: { type: 'subscribe-batch', topics, ref: 2, recover: Object.fromEntries(topics.map(topic => [topic, { offset: 0 }])) });
		await until(() => peer.frames.some((f) => f.event === 'resume-entered'), 'recover hook entered');
		await app.ask('publish', 'published', { topics, marker: 1 });
		if (!held && !direct) await app.ask('server-subscribe', 'server-subscribed', { topics });
		await app.ask('publish', 'published', { topics, marker: 2 });
		await app.ask('release-resume', 'released');
		await until(() => acks(2) === topics.length, 'subscribed');
		await app.ask('publish', 'published', { topics, marker: 3 });
		for (const topic of topics) {
			const at = (marker) => peer.frames.findIndex((f) => f.topic === topic && f.data?.marker === marker);
			await until(() => at(3) !== -1, 'last event');
			expect(peer.frames.filter((f) => f.topic === topic && f.event === 'update').map((f) => f.data.marker).sort()).toEqual([1, 2, 3]);
			expect(at(1)).toBeLessThan(peer.frames.findIndex((f) => f.type === 'subscribed' && f.topic === topic && f.ref === 2));
		}
	}, 60000);

	it.runIf(enabled).each(['single', 'batch'].flatMap(kind => [
		[kind, 'first', ['recover 1', 'recover 2', 'publish 1', 'end 1', 'publish 2', 'end 2', 'publish 3'], [1, 2, 3]],
		// Event 1 is older than the second recovery, so its history covers that.
		[kind, 'second', ['recover 1', 'publish 1', 'recover 2', 'publish 2', 'end 2', 'publish 3', 'end 1'], [2, 3]]
	]))('delivers each event once when two %s recoveries of a topic overlap and the %s one ends first', async (kind, _which, steps, expected) => {
		const url = await boot();
		const topic = 'capture:twice';
		const app = await client(url), peer = await client(url);
		const run = {
			async recover(ref) {
				await app.ask('hold-resume', 'held');
				peer.send(kind === 'single'
					? { type: 'subscribe', topic, ref, recover: { offset: 0 } }
					: { type: 'subscribe-batch', topics: [topic], ref, recover: { [topic]: { offset: 0 } } });
				await until(() => peer.frames.filter((f) => f.event === 'resume-entered').length === ref, 'recover hook entered');
			},
			publish: (marker) => app.ask('publish', 'published', { topics: [topic], marker }),
			async end(ref) {
				await app.ask('release-resume', 'released', { oldest: ref === 1 });
				await until(() => peer.frames.some((f) => f.type === 'subscribed' && f.ref === ref), 'subscribed');
			}
		};
		for (const step of steps) {
			const [name, n] = step.split(' ');
			await run[name](Number(n));
		}
		await until(() => peer.frames.some((f) => f.data?.marker === 3), 'last event');
		expect(peer.frames.filter((f) => f.topic === topic && f.event === 'update').map((f) => f.data.marker)).toEqual(expected);
	}, 60000);

	it.runIf(enabled).each(['single', 'batch'])('closes each %s capture when the backend throws after a concurrent subscribe', async (kind) => {
		const url = await boot();
		const resuming = await client(url);
		const topics = kind === 'single' ? ['capture:lobby'] : ['capture:lobby', 'capture:garden'];
		await resuming.ask('hold-resume', 'held');

		// Observe only the temporary registrations for these topics. The test
		// and Vite mirrors keep their capture maps private.
		const registries = new Map();
		const mapSet = Map.prototype.set;
		const probe = vi.spyOn(Map.prototype, 'set').mockImplementation(function (key, value) {
			if (topics.includes(key) && value instanceof Set) mapSet.call(registries, key, this);
			return mapSet.call(this, key, value);
		});
		try {
			resuming.send(kind === 'single'
				? { type: 'subscribe', topic: topics[0], ref: 1, recover: { offset: 0 } }
				: { type: 'subscribe-batch', topics, ref: 1, recover: Object.fromEntries(topics.map(topic => [topic, { offset: 0 }])) });
			await until(() => resuming.frames.some((f) => f.event === 'resume-entered'), 'recover hook entered');
		} finally {
			probe.mockRestore();
		}

		function ack(topic, ref) {
			return until(() => resuming.frames.some((f) => f.type === 'subscribed' && f.topic === topic && f.ref === ref), 'subscribe acknowledgement for ' + topic);
		}
		for (const topic of topics) {
			expect(registries.get(topic)?.get(topic)?.size).toBe(1);
			resuming.send({ type: 'subscribe', topic, ref: 2 });
			await ack(topic, 2);
			expect(registries.get(topic)?.get(topic)?.size).toBe(1);
		}

		// Live membership exists on its own by now. Nothing may stay registered.
		await resuming.ask('release-resume', 'released', { fail: true });
		for (const topic of topics) {
			await ack(topic, 1);
			expect(registries.get(topic).has(topic)).toBe(false);
		}
	}, 60000);
});
