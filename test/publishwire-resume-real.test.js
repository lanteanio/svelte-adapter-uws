// A stateless codec that throws on publishWire leaves nothing behind: no seq
// taken, no max-seen record, and no frame held for a client whose resume
// cutover is in flight. Driven over real sockets on the built runtime and on
// createTestServer with the same fixture hooks: one binary-capable live
// subscriber, one JSON client mid-resume.

import { afterEach, describe, expect, it } from 'vitest';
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
