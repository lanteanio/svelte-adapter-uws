import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { checkRawPublish } from './helpers/raw-publish.js';
import { variantOut } from './fixture/variants.js';

const suite = hasUWS ? describe : describe.skip;
const BIN_CAP = 'fixture.delivery-bin:1';
const SHARED_CAP = 'fixture.delivery-shared:1';
const STATE_CAP = 'fixture.delivery-state:1';
const GAME_CAP = 'game.fanout:1';
const RESYNC_CAP = 'relay.resync:1';
const REFUSED = 1013;

suite('delivery authorization in the production runtime', () => {
	let server;
	const clients = [];
	beforeAll(async () => { server = await startRealRuntime({ variant: 'deliveryauth' }); }, 400000);
	afterAll(async () => { for (const client of clients) client.close(); await server?.stop(); });

	async function connect(id, caps = ['batch'], topic = 'scan') {
		const client = await connectRealClient(server.wsUrl, { headers: { cookie: 'token=' + id } });
		clients.push(client);
		client.closeCode = null;
		client.ws.on('close', (code) => { client.closeCode = code; });
		client.send({ type: 'hello', caps });
		client.send({ type: 'subscribe', topic, ref: id });
		expect((await client.waitFor(f => f?.type === 'subscribed' && f.ref === id, 2000))?.parsed.topic).toBe(topic);
		return client;
	}
	const has = (nonce) => (_parsed, raw) => raw.includes(nonce);
	async function revoke(operator, id) {
		operator.send({ type: 'revoke', id });
		expect(await operator.waitFor(f => f?.event === 'revoked' && f.data === id)).not.toBeNull();
	}
	async function hold(operator, id, ms) {
		operator.send({ type: 'hold', id, ms });
		expect(await operator.waitFor(f => f?.event === 'held' && f.data === id)).not.toBeNull();
	}

	it('refuses private cohort names on a raw publisher in the built handler', async () => {
		const built = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('deliveryauth'));
		const { platform } = await import(pathToFileURL(path.join(built, 'handler/platform.js')).href);
		const { subscribeToCohort } = await import(pathToFileURL(path.join(built, 'utils/subscription-topics.js')).href);
		const reader = await connect('cohort-reader', ['batch'], 'room');
		const writer = await connect('cohort-writer');
		try {
			let source, target;
			platform.forEachSubscriber('scan', (ws, ud) => { if (ud.id === 'cohort-writer') source = ws; });
			platform.forEachSubscriber('room', (ws, ud) => { if (ud.id === 'cohort-reader') target = ws; });
			checkRawPublish(source, target, subscribeToCohort);
			expect(await reader.waitFor(has('raw-publication'), 2000)).not.toBeNull();
			expect(reader.frames).not.toContain('forbidden-raw');
		} finally {
			reader.close();
			writer.close();
		}
	});

	it('delivers raw socket publishes to ordinary topics in a built handler', async () => {
		const reader = await connect('raw-reader', ['batch'], 'raw-topic');
		const writer = await connect('raw-writer');
		writer.send({ type: 'raw-publish' });
		expect(await reader.waitFor(has('raw-publication'), 2000)).not.toBeNull();
		reader.close();
		writer.close();
	});

	it.each(['normal', 'batch', 'coalesced', 'replay', 'game', 'sendTo', 'request', 'wire', 'wireBatch'])(
		'refuses revoked %s deliveries with a retry-class close and keeps an authorized recipient', async mode => {
			const caps = ['batch', BIN_CAP];
			const operator = await connect('operator-' + mode, caps);
			const victim = await connect('revoked-' + mode, caps);
			const control = await connect('allowed-' + mode, caps);
			operator.send({ type: 'publish', mode, nonce: 'before-' + mode });
			expect(await victim.waitFor(has('before-' + mode), 2000)).not.toBeNull();
			expect(await control.waitFor(has('before-' + mode), 2000)).not.toBeNull();
			if (mode === 'wire') expect((await victim.waitFor(has('bin:before-wire')))?.parsed).toBeNull();
			await revoke(operator, 'revoked-' + mode);
			operator.send({ type: 'publish', mode, nonce: 'after-' + mode });
			expect(await control.waitFor(has('after-' + mode), 2000)).not.toBeNull();
			expect(await victim.waitFor(has('after-' + mode), 100)).toBeNull();
			await expect.poll(() => victim.closeCode, { timeout: 5000 }).toBe(REFUSED);
			const reconnect = await connectRealClient(server.wsUrl, { headers: { cookie: 'token=revoked-' + mode } });
			clients.push(reconnect);
			reconnect.send({ type: 'subscribe', topic: 'scan', ref: 9 });
			expect((await reconnect.waitFor(f => f?.type === 'subscribe-denied'))?.parsed.reason).toBe('FORBIDDEN');
		});

	it.each(['normal', 'batch', 'sendTo', 'game', 'wireBatch'])('parses a %s frame once for every recipient', async mode => {
		const operator = await connect('ctx-operator-' + mode);
		const peers = [await connect('ctx-a-' + mode), await connect('ctx-b-' + mode)];
		operator.send({ type: 'publish', mode, nonce: 'ctx-' + mode });
		for (const peer of peers) expect(await peer.waitFor(has('ctx-' + mode), 2000)).not.toBeNull();
		operator.send({ type: 'contexts', event: 'ctx-' + mode });
		const reply = await operator.waitFor(f => f?.event === 'contexts' && f.data.event === 'ctx-' + mode, 2000);
		expect(reply?.parsed.data.distinct).toBe(1);
	});

	it('parses each batch envelope once when one recipient takes the binary batch', async () => {
		const operator = await connect('ctx-mixed-operator');
		const capable = await connect('ctx-mixed-capable', ['batch', STATE_CAP]);
		const peers = [await connect('ctx-mixed-a'), await connect('ctx-mixed-b')];
		operator.send({ type: 'publish', mode: 'wireBatch', nonce: 'ctx-mixed' });
		for (const peer of peers) expect(await peer.waitFor(has('ctx-mixed'), 2000)).not.toBeNull();
		expect(await capable.waitFor(has('ctx-mixed'), 2000)).not.toBeNull();
		operator.send({ type: 'contexts', event: 'ctx-mixed' });
		const reply = await operator.waitFor(f => f?.event === 'contexts' && f.data.event === 'ctx-mixed', 2000);
		expect(reply?.parsed.data.distinct).toBe(1);
		capable.close();
	});

	it.each(['normal', 'wire', 'sendTo', 'game'])('delivers a publish a policy issues during a %s fan-out after it', async mode => {
		const operator = await connect('nest-operator-' + mode);
		const capable = await connect('nest-capable-' + mode, ['batch', BIN_CAP]);
		const first = await connect('nest-first-' + mode);
		const later = await connect('nest-later-' + mode);
		operator.send({ type: 'publish', mode, nonce: 'nest-' + mode });
		for (const client of [capable, first, later]) {
			await expect.poll(() => client.frames.some(raw => raw.includes('after-nest-' + mode)), { timeout: 3000 }).toBe(true);
			const outer = client.frames.findIndex(raw => raw.includes('nest-' + mode) && !raw.includes('after-nest-'));
			const after = client.frames.findIndex(raw => raw.includes('after-nest-' + mode));
			expect(outer).toBeGreaterThanOrEqual(0);
			expect(outer).toBeLessThan(after);
		}
		capable.close();
	});

	it('answers a released socket as closed, so a cohort join from its close is abandoned', async () => {
		const built = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('deliveryauth'), 'handler');
		const { deliveryAuthorization } = await import(pathToFileURL(path.join(built, 'delivery-authorization.js')).href);
		const { sendControl, CONTROL_GONE } = await import(pathToFileURL(path.join(built, 'control-egress.js')).href);
		const { joinSharedCohort } = await import(pathToFileURL(path.join(built, 'cohort.js')).href);
		const { WS_CAPS } = await import(pathToFileURL(path.join(built, '..', 'utils.js')).href);
		const subscribed = [];
		let closed = false;
		const gone = () => { if (closed) throw new Error('Invalid access of closed uWS.WebSocket'); return 1; };
		const ud = { [WS_CAPS]: new Set([SHARED_CAP]) };
		const ws = {
			getUserData: () => ud,
			getBufferedAmount: () => { gone(); return 0; },
			send: gone,
			subscribe: (topic) => { gone(); subscribed.push(topic); return true; },
			unsubscribe: () => gone(),
			end: () => gone()
		};
		closed = true;
		deliveryAuthorization.closed(ws);
		expect(sendControl(ws, '{"type":"note"}')).toBe(CONTROL_GONE);
		joinSharedCohort(ws, ud, 'cohort-closing', SHARED_CAP);
		expect(subscribed).toEqual([]);
	});

	it.each(['sendWire', 'sendWireBatch', 'shared', 'state', 'game'])(
		'checks %s binary frames under their application topic', async mode => {
			const caps = ['batch', BIN_CAP, SHARED_CAP, STATE_CAP, GAME_CAP];
			const operator = await connect('bin-operator-' + mode, caps);
			const victim = await connect('bin-revoked-' + mode, caps);
			const control = await connect('bin-allowed-' + mode, caps);
			operator.send({ type: 'publish', mode, nonce: 'bin-before-' + mode });
			const first = await control.waitFor(has('bin-before-' + mode), 2000);
			expect(first).not.toBeNull();
			// A binary frame, not its JSON fallback: the policy saw topic `scan`.
			expect(first.parsed).toBeNull();
			expect(await victim.waitFor(has('bin-before-' + mode), 2000)).not.toBeNull();
			await revoke(operator, 'bin-revoked-' + mode);
			operator.send({ type: 'publish', mode, nonce: 'bin-after-' + mode });
			expect(await control.waitFor(has('bin-after-' + mode), 2000)).not.toBeNull();
			expect(await victim.waitFor(has('bin-after-' + mode), 100)).toBeNull();
			await expect.poll(() => victim.closeCode, { timeout: 5000 }).toBe(REFUSED);
			expect(control.closeCode).toBeNull();
		});

	it('discards held frames when authorization changes during the first pending check', async () => {
		const operator = await connect('queue-operator');
		const victim = await connect('queue-revoked');
		const control = await connect('queue-control');
		await hold(operator, 'queue-revoked');
		operator.send({ type: 'publish', nonce: 'queued-one' });
		operator.send({ type: 'publish', nonce: 'queued-two' });
		expect(await control.waitFor(has('queued-two'))).not.toBeNull();
		await revoke(operator, 'queue-revoked');
		await expect.poll(() => victim.closeCode, { timeout: 5000 }).toBe(REFUSED);
		expect(victim.frames.some(frame => frame.includes('queued-one') || frame.includes('queued-two'))).toBe(false);
	});

	it.each(['sync-burst', 'async-burst'])('delivers a 300-message burst to %s in order', async id => {
		const client = await connect(id);
		client.send({ type: 'burst', count: 300, nonce: id });
		await expect.poll(() => client.frames.filter(frame => frame.includes('"burst"')).length, { timeout: 5000 }).toBe(300);
		const order = client.frames.filter(frame => frame.includes('"burst"')).map(frame => JSON.parse(frame).data.i);
		expect(order).toEqual(Array.from({ length: 300 }, (_, i) => i));
		expect(client.closeCode).toBeNull();
	});

	it.each(['sync-replay', 'async-replay'])('replays 1000 missed messages to %s without a disconnect', async id => {
		const client = await connect(id);
		client.send({ type: 'replay', count: 1000, nonce: id });
		await expect.poll(() => client.frames.some(frame => frame.includes('"end"') && frame.includes('feed-' + id)), { timeout: 10000 }).toBe(true);
		const rows = client.frames.filter(frame => frame.includes('__replay:feed-' + id) && frame.includes('"msg"'));
		expect(rows).toHaveLength(1000);
		expect(client.closeCode).toBeNull();
	});

	it('queues a control frame behind an application frame whose decision is pending', async () => {
		const operator = await connect('order-operator');
		const client = await connect('order-held');
		await hold(operator, 'order-held');
		operator.send({ type: 'publish', nonce: 'order-app' });
		// The operator holds no decision, so its copy marks the publish as done.
		expect(await operator.waitFor(has('order-app'), 2000)).not.toBeNull();
		client.send({ type: 'subscribe', topic: 'order-other', ref: 'late' });
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(client.frames.some(frame => frame.includes('order-app') || frame.includes('"late"'))).toBe(false);
		operator.send({ type: 'release', id: 'order-held' });
		await expect.poll(() => client.frames.some(frame => frame.includes('"late"')), { timeout: 5000 }).toBe(true);
		const app = client.frames.findIndex(frame => frame.includes('order-app'));
		const ack = client.frames.findIndex(frame => frame.includes('"late"'));
		expect(app).toBeGreaterThanOrEqual(0);
		expect(app).toBeLessThan(ack);
	});

	it('keeps only the newest coalesced value while earlier frames are held', async () => {
		const operator = await connect('coalesce-operator');
		const client = await connect('coalesce-held');
		await hold(operator, 'coalesce-held');
		operator.send({ type: 'coalesce', target: 'coalesce-held', count: 5 });
		operator.send({ type: 'buffered', target: 'coalesce-held' });
		const held = await operator.waitFor(f => f?.event === 'buffered', 2000);
		expect(held?.parsed.data).toBeGreaterThan(0);
		operator.send({ type: 'release', id: 'coalesce-held' });
		await expect.poll(() => client.frames.filter(frame => frame.includes('"coalesce"')).length, { timeout: 5000 }).toBe(2);
		await new Promise(resolve => setTimeout(resolve, 100));
		const values = client.frames.filter(frame => frame.includes('"coalesce"')).map(frame => JSON.parse(frame).data);
		expect(values).toEqual([1, 5]);
	});

	it('counts held bytes and policy drops in the pressure sample', async () => {
		const operator = await connect('pressure-operator');
		const client = await connect('pressure-held');
		await hold(operator, 'pressure-held');
		for (let i = 0; i < 2; i++) operator.send({ type: 'big', target: 'pressure-held', size: 300000 });
		let n = 0;
		const sample = async (predicate) => {
			const deadline = Date.now() + 4000;
			while (Date.now() < deadline) {
				const tag = ++n;
				operator.send({ type: 'pressure', n: tag });
				const reply = await operator.waitFor(f => f?.event === 'pressure' && f.data.n === tag, 1000);
				if (reply && predicate(reply.parsed.data)) return reply.parsed.data;
				await new Promise(resolve => setTimeout(resolve, 100));
			}
			return null;
		};
		// The sample reports the payload bytes held (two frames of 300 kB); the
		// bound counts each held text frame twice, so the third is dropped.
		expect(await sample((p) => p.maxBufferedBytes >= 600000)).not.toBeNull();
		// The drop happens only now, so the window that reports it is still ahead.
		operator.send({ type: 'big', target: 'pressure-held', size: 300000 });
		expect(await sample((p) => p.droppedFrames >= 1)).not.toBeNull();
		operator.send({ type: 'release', id: 'pressure-held' });
		await expect.poll(() => client.frames.filter(frame => frame.includes('"big"')).length, { timeout: 5000 }).toBe(2);
		expect(client.closeCode).toBeNull();
	}, 20000);

	it('delivers a send followed by ws.end when the policy answers synchronously', async () => {
		const client = await connect('kick-sync');
		client.send({ type: 'kick', nonce: 'kick-notice' });
		await expect.poll(() => client.closeCode, { timeout: 5000 }).toBe(4001);
		expect(client.frames.some(frame => frame.includes('kick-notice'))).toBe(true);
	});

	it('checks frames relayed from sibling workers, single and batched', async () => {
		const operator = await connect('relay-operator');
		const single = await connect('relay-single');
		const batched = await connect('relay-batched');
		const slow = await connect('relay-slow');
		const control = await connect('relay-control');
		const env = (nonce, topic = 'scan') => JSON.stringify({ topic, event: 'relayed', data: nonce });
		server.handler.relayPublish('scan', env('relay-open'), false);
		for (const client of [single, batched, slow, control]) expect(await client.waitFor(has('relay-open'), 2000)).not.toBeNull();

		await revoke(operator, 'relay-single');
		server.handler.relayPublish('scan', env('relay-one'), false);
		await expect.poll(() => single.closeCode, { timeout: 5000 }).toBe(REFUSED);
		expect(single.frames.some(frame => frame.includes('relay-one'))).toBe(false);

		// One topic for every recipient: the shared batch envelope.
		await revoke(operator, 'relay-batched');
		server.handler.relayPublishBatched([{ topic: 'scan', env: env('relay-two') }, { topic: 'scan', env: env('relay-two-b') }], false);
		await expect.poll(() => batched.closeCode, { timeout: 5000 }).toBe(REFUSED);
		expect(batched.frames.some(frame => frame.includes('relay-two'))).toBe(false);

		// A topic no recipient holds: per-event delivery.
		await revoke(operator, 'relay-slow');
		server.handler.relayPublishBatched([{ topic: 'scan', env: env('relay-three') }, { topic: 'relay-elsewhere', env: env('relay-three-b', 'relay-elsewhere') }], false);
		await expect.poll(() => slow.closeCode, { timeout: 5000 }).toBe(REFUSED);
		expect(slow.frames.some(frame => frame.includes('relay-three'))).toBe(false);
		for (const nonce of ['relay-one', 'relay-two', 'relay-three']) expect(await control.waitFor(has(nonce), 2000)).not.toBeNull();
		expect(control.closeCode).toBeNull();
	});

	it('sends a gap marker on the control lane, behind frames still held', async () => {
		const operator = await connect('gap-operator');
		const victim = await connect('gap-revoked', ['batch', RESYNC_CAP]);
		const opted = await connect('gap-allowed', ['batch', RESYNC_CAP]);
		// A local publish gives the topic the seq history a gap is measured against.
		operator.send({ type: 'publish', nonce: 'gap-seed' });
		expect(await opted.waitFor(has('gap-seed'), 2000)).not.toBeNull();
		await hold(operator, 'gap-revoked');
		operator.send({ type: 'publish', nonce: 'gap-held' });
		expect(await opted.waitFor(has('gap-held'), 2000)).not.toBeNull();
		server.handler.signalRelayGaps([{ topic: 'scan', origin: 7, from: 2, to: 2, count: 1 }]);
		expect(await opted.waitFor(f => f?.topic === '__replay:scan' && f.event === 'gap', 2000)).not.toBeNull();
		// The fixture policy refuses gap events: the marker never reached it.
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(opted.closeCode).toBeNull();
		expect(victim.frames.some(frame => frame.includes('"gap"'))).toBe(false);
		await revoke(operator, 'gap-revoked');
		await expect.poll(() => victim.closeCode, { timeout: 5000 }).toBe(REFUSED);
		expect(victim.frames.some(frame => frame.includes('"gap"') || frame.includes('gap-held'))).toBe(false);
	});

	async function resumeModules() {
		const built = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('deliveryauth'), 'handler');
		const { beginResumeCapture, flushResumeTopic } = await import(pathToFileURL(path.join(built, 'resume-buffer.js')).href);
		const { captureResumeFrame } = await import(pathToFileURL(path.join(built, 'state.js')).href);
		return { beginResumeCapture, flushResumeTopic, captureResumeFrame };
	}
	/** A scripted socket; `refuse(raw)` makes the transport drop that frame. */
	function scriptedSocket(id, refuse = () => false) {
		const socket = { sent: [], ended: null };
		socket.ws = {
			getUserData: () => ({ id }),
			getBufferedAmount: () => 0,
			send(payload) {
				if (refuse(String(payload))) return 2;
				socket.sent.push(String(payload));
				return 1;
			},
			end(code) { socket.ended = code; }
		};
		return socket;
	}

	it('sends a resume truncation marker on the control lane', async () => {
		const { beginResumeCapture, flushResumeTopic, captureResumeFrame } = await resumeModules();
		const socket = scriptedSocket('resume-script');
		const handle = beginResumeCapture(['resume-probe'], socket.ws);
		captureResumeFrame('resume-probe', 1, '{"topic":"resume-probe","event":"tick","data":1,"seq":1}', false);
		handle.entries[0].buffer.overflow = true;
		flushResumeTopic(handle, 'resume-probe', 0);
		expect(socket.sent.some(raw => raw.includes('"truncated"'))).toBe(true);
		expect(socket.sent.some(raw => raw.includes('"tick"'))).toBe(true);
		expect(socket.ended).toBeNull();
	});

	it('signals a flush the transport refused partway on the control lane', async () => {
		const { beginResumeCapture, flushResumeTopic, captureResumeFrame } = await resumeModules();
		const socket = scriptedSocket('resume-partial', (raw) => raw.includes('"seq":2'));
		const handle = beginResumeCapture(['resume-partial'], socket.ws);
		captureResumeFrame('resume-partial', 1, '{"topic":"resume-partial","event":"tick","data":1,"seq":1}', false);
		captureResumeFrame('resume-partial', 2, '{"topic":"resume-partial","event":"tick","data":2,"seq":2}', false);
		flushResumeTopic(handle, 'resume-partial', 0);
		expect(socket.sent.map(raw => JSON.parse(raw).event)).toEqual(['tick', 'truncated']);
		expect(socket.ended).toBeNull();
	});

	it('never delivers a buffered resume frame the policy refuses', async () => {
		const operator = await connect('resume-operator');
		await revoke(operator, 'resume-revoked');
		const { beginResumeCapture, flushResumeTopic, captureResumeFrame } = await resumeModules();
		const socket = scriptedSocket('resume-revoked');
		const handle = beginResumeCapture(['resume-refused'], socket.ws);
		captureResumeFrame('resume-refused', 1, '{"topic":"resume-refused","event":"tick","data":"resume-secret","seq":1}', false);
		flushResumeTopic(handle, 'resume-refused', 0);
		expect(socket.sent.some(raw => raw.includes('resume-secret'))).toBe(false);
		expect(socket.ended).toBe(REFUSED);
	});

	it('ends an opted-in socket whose gap marker overflowed only after its held frames', async () => {
		const operator = await connect('gapend-operator');
		const victim = await connect('gapend-held', ['batch', RESYNC_CAP]);
		operator.send({ type: 'publish', nonce: 'gapend-seed' });
		expect(await victim.waitFor(has('gapend-seed'), 2000)).not.toBeNull();
		await hold(operator, 'gapend-held');
		for (let i = 0; i < 3; i++) operator.send({ type: 'big', target: 'gapend-held', size: 300000 });
		operator.send({ type: 'buffered', target: 'gapend-held' });
		expect((await operator.waitFor(f => f?.event === 'buffered' && f.data >= 600000, 2000))).not.toBeNull();
		server.handler.signalRelayGaps([{ topic: 'scan', origin: 8, from: 3, to: 3, count: 1 }]);
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(victim.closeCode).toBeNull();
		operator.send({ type: 'release', id: 'gapend-held' });
		await expect.poll(() => victim.closeCode, { timeout: 5000 }).toBe(1013);
		expect(victim.frames.filter(raw => raw.includes('"big"'))).toHaveLength(2);
	});

	async function builtGate() {
		const built = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('deliveryauth'), 'handler');
		return import(pathToFileURL(path.join(built, 'delivery-authorization.js')).href);
	}
	/** Index of the last frame of the call and of the first frame the policy issued during it. */
	function callThenNested(client, nonce) {
		let last = -1;
		let nestedAt = -1;
		client.frames.forEach((raw, i) => {
			if (raw.includes('after-' + nonce)) { if (nestedAt === -1) nestedAt = i; } else if (raw.includes(nonce)) last = i;
		});
		return { last, nestedAt };
	}

	it.each([
		['batchSlow', 'batch'],
		['batchCall', 'batchCall'],
		['wireBatch2', 'wireBatch2'],
		['wireBatch2Walk', 'wireBatch2Walk']
	])('delivers what a policy issues during a %s call after the whole call', async (label, mode) => {
		const nonce = 'nest-' + label;
		const operator = await connect('whole-operator-' + label);
		const readers = [await connect('whole-a-' + label), await connect('whole-b-' + label)];
		// A connection without the batch capability sends publishBatched down
		// its per-event path.
		if (mode === 'batch') readers.push(await connect('whole-plain-' + label, []));
		// A capable connection sends publishWireBatch down its per-connection walk.
		if (mode === 'wireBatch2Walk') await connect('whole-capable-' + label, ['batch', STATE_CAP]);
		operator.send({ type: 'publish', mode, nonce });
		for (const client of readers) {
			await expect.poll(() => callThenNested(client, nonce).nestedAt, { timeout: 5000 }).toBeGreaterThanOrEqual(0);
			// Both frames of the call arrived, and before anything the policy issued.
			expect(client.frames.filter((raw) => raw.includes(nonce) && !raw.includes('after-')).length).toBeGreaterThanOrEqual(2);
			const { last, nestedAt } = callThenNested(client, nonce);
			expect(last).toBeLessThan(nestedAt);
		}
	});

	it('delivers what a policy issues while deciding a binary cohort frame after the JSON cohort too', async () => {
		const nonce = 'nest-cohort';
		const operator = await connect('cohort-operator');
		const capable = await connect('cohort-capable', ['batch', SHARED_CAP]);
		const plain = await connect('cohort-plain');
		operator.send({ type: 'arm-binary-nest', nonce });
		expect(await operator.waitFor(f => f?.event === 'armed' && f.data === nonce, 2000)).not.toBeNull();
		operator.send({ type: 'publish', mode: 'shared', nonce });
		for (const client of [capable, plain]) {
			await expect.poll(() => callThenNested(client, nonce).nestedAt, { timeout: 5000 }).toBeGreaterThanOrEqual(0);
			const { last, nestedAt } = callThenNested(client, nonce);
			expect(last).toBeGreaterThanOrEqual(0);
			expect(last).toBeLessThan(nestedAt);
		}
		// The capable client took the binary frame, the plain one the envelope.
		expect(capable.frames.some((raw) => raw.includes('shared:' + nonce))).toBe(true);
		expect(plain.frames.some((raw) => raw.includes('"event":"' + nonce + '"'))).toBe(true);
		capable.close();
	});

	it('runs the close hook of a socket refused during a publish after the publish reached the rest', async () => {
		const operator = await connect('closehook-operator');
		const victim = await connect('leave-victim');
		const readers = [await connect('closehook-b'), await connect('closehook-c')];
		await revoke(operator, 'leave-victim');
		operator.send({ type: 'publish', nonce: 'closehook-outer' });
		await expect.poll(() => victim.closeCode, { timeout: 5000 }).toBe(REFUSED);
		for (const client of readers) {
			await expect.poll(() => client.frames.some((raw) => raw.includes('left-leave-victim')), { timeout: 5000 }).toBe(true);
			const outer = client.frames.findIndex((raw) => raw.includes('closehook-outer'));
			const left = client.frames.findIndex((raw) => raw.includes('left-leave-victim'));
			expect(outer).toBeGreaterThanOrEqual(0);
			expect(outer).toBeLessThan(left);
		}
	});

	it('rejects a request the policy held and then refused as never sent', async () => {
		const operator = await connect('reqheld-operator');
		const victim = await connect('reqheld-victim');
		await hold(operator, 'reqheld-victim');
		operator.send({ type: 'publish', mode: 'request-report', nonce: 'reqheld', target: 'reqheld-victim' });
		await revoke(operator, 'reqheld-victim');
		await expect.poll(() => victim.closeCode, { timeout: 5000 }).toBe(REFUSED);
		const failed = await operator.waitFor(f => f?.event === 'request-failed', 2000);
		expect(failed?.parsed.data).toContain('the request frame was never sent');
		expect(victim.frames.some((raw) => raw.includes('"reqheld"'))).toBe(false);
	});

	it('shows the replay plugin end frame to the policy, truncated or not', async () => {
		const client = await connect('replay-truncated');
		client.send({ type: 'replay', count: 1001, nonce: 'replay-truncated' });
		const end = await client.waitFor((f) => f?.topic === '__replay:feed-replay-truncated' && f.event === 'end', 10000);
		expect(end?.parsed.data).toEqual({ truncated: true });
		expect(client.closeCode).toBeNull();
		client.send({ type: 'replay-ends', topic: 'feed-replay-truncated' });
		const seen = await client.waitFor((f) => f?.event === 'replay-ends', 2000);
		expect(seen?.parsed.data).toEqual([{ topic: 'feed-replay-truncated', data: { truncated: true } }]);
	});

	it('releases what a connection held when its close event arrives', async () => {
		const { deliveryAuthorization } = await builtGate();
		const operator = await connect('release-operator');
		const client = await connect('release-held');
		const before = deliveryAuthorization.holding;
		await hold(operator, 'release-held');
		operator.send({ type: 'publish', nonce: 'release-frame' });
		expect(await operator.waitFor(has('release-frame'), 2000)).not.toBeNull();
		await expect.poll(() => deliveryAuthorization.holding, { timeout: 5000 }).toBe(before + 1);
		client.close();
		// Long before the 60 s decision bound could release it.
		await expect.poll(() => deliveryAuthorization.holding, { timeout: 3000 }).toBe(before);
		operator.send({ type: 'release', id: 'release-held' });
	});

	it('ends an incomplete resume only after the frames still held for it', async () => {
		const { beginResumeCapture, flushResumeTopic, captureResumeFrame } = await resumeModules();
		const operator = await connect('resume-end-operator');
		await hold(operator, 'resume-end');
		// The transport refuses the truncation marker; the policy holds the frames.
		const socket = scriptedSocket('resume-end', (raw) => raw.includes('"truncated"'));
		const handle = beginResumeCapture(['resume-end'], socket.ws);
		const big = (seq) => JSON.stringify({ topic: 'resume-end', event: 'tick', data: 'x'.repeat(300000), seq });
		captureResumeFrame('resume-end', 1, big(1), false);
		captureResumeFrame('resume-end', 2, big(2), false);
		handle.entries[0].buffer.overflow = true;
		expect(flushResumeTopic(handle, 'resume-end', 0)).toBe(true);
		expect(socket.ended).toBeNull();
		expect(socket.sent).toEqual([]);
		operator.send({ type: 'release', id: 'resume-end' });
		await expect.poll(() => socket.ended, { timeout: 5000 }).toBe(1013);
		expect(socket.sent.filter((raw) => raw.includes('"tick"'))).toHaveLength(2);
	});

	it('runs no drain work for a connection a refusal closed while it drained', async () => {
		const { deliveryAuthorization } = await builtGate();
		const operator = await connect('drain-operator');
		const victim = await connect('drain-victim');
		const before = deliveryAuthorization.holding;
		// Stop reading, so the transport fills and the next frame waits for drain.
		victim.ws._socket.pause();
		let sent = 0;
		while (deliveryAuthorization.holding === before && sent < 60) {
			operator.send({ type: 'big', target: 'drain-victim', size: 300000 });
			operator.send({ type: 'buffered', target: 'drain-victim' });
			await operator.waitFor(f => f?.event === 'buffered', 2000);
			operator.frames.length = 0;
			sent++;
		}
		expect(deliveryAuthorization.holding).toBe(before + 1);
		await revoke(operator, 'drain-victim');
		victim.ws._socket.resume();
		await expect.poll(() => victim.closeCode, { timeout: 10000 }).toBe(REFUSED);
		operator.send({ type: 'drains' });
		const drains = await operator.waitFor(f => f?.event === 'drains', 2000);
		expect(drains?.parsed.data).not.toContain('drain-victim');
	}, 30000);

	// Last: it shuts the runtime down.
	it('waits at shutdown for held frames behind a closing advisory, then closes once', async () => {
		const built = path.join(fileURLToPath(new URL('./fixture', import.meta.url)), variantOut('deliveryauth'), 'handler');
		const { deliveryAuthorization } = await import(pathToFileURL(path.join(built, 'delivery-authorization.js')).href);
		const operator = await connect('shutdown-operator');
		const client = await connect('shutdown-held');
		await hold(operator, 'shutdown-held');
		operator.send({ type: 'publish', nonce: 'shutdown-frame' });
		expect(await operator.waitFor(has('shutdown-frame'), 2000)).not.toBeNull();
		// The advisory closes every socket: the held one ends after its frame.
		operator.send({ type: 'advise' });
		await expect.poll(() => operator.closeCode, { timeout: 5000 }).toBe(1001);
		const stopping = server.handler.shutdown();
		// The frame is still held when shutdown starts, so shutdown has an end to wait for.
		expect(deliveryAuthorization.ended()).not.toBeNull();
		// Every socket is closing, so the hold is released from here.
		globalThis[Symbol.for('fixture.delivery-auth.release')]('shutdown-held');
		await stopping;
		server.handler.forceCloseApp();
		await expect.poll(() => client.closeCode, { timeout: 5000 }).toBe(1001);
		const frame = client.frames.findIndex(raw => raw.includes('shutdown-frame'));
		const advisory = client.frames.findIndex(raw => raw.includes('"reconnect"'));
		expect(frame).toBeGreaterThanOrEqual(0);
		expect(advisory).toBeGreaterThan(frame);
	}, 15000);
});
