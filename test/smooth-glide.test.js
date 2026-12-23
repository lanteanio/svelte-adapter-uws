// Named fields that glide with the position of a smooth entity: the ring and
// the predictor on their own first, then the channel on a scripted socket.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FRESH_COASTING, FRESH_LIVE, SAMPLE_ACTIVE, SAMPLE_SETTLED, createSmoother } from '../src/plugins/smooth/interpolate.js';
import { createPredictor } from '../src/plugins/smooth/predict.js';
import { readGlide } from '../src/plugins/smooth/glide.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';

const fail = (message) => new Error(message);
const glide = readGlide({ z: 'linear', yaw: 'degrees' }, fail);

/** Smooth `[t, state]` frames of one entity without any delay of its own. */
function smootherOf(frames, options = {}) {
	const s = createSmoother({ delayMs: 0, extrapolateMs: 250, snapGapMs: 500, glide, ...options });
	const out = { x: 0, y: 0, fresh: 0, g: new Float64Array(glide.names.length) };
	const feed = ([t, state]) => s.ingest({ event: 'update', data: { key: 'a', data: state }, t }, t);
	frames.forEach(feed);
	return {
		s, out, feed,
		at(t) {
			s.beginFrame(t);
			const status = s.sampleInto('a', t, out);
			return { status, x: out.x, z: out.g[0], yaw: out.g[1], fresh: out.fresh };
		}
	};
}
const at = (x, z, yaw) => ({ x, y: 0, z, yaw });

describe('gliding fields of a remote entity', () => {
	it('blends them at the same instant as the position', () => {
		const e = smootherOf([[0, at(0, 0, 0)], [100, at(10, 4, 90)]]);
		expect(e.at(25)).toMatchObject({ x: 2.5, z: 1, yaw: 22.5, status: SAMPLE_ACTIVE });
	});

	it('takes the short way round an angle in both directions', () => {
		const e = smootherOf([[0, at(0, 0, 359)], [100, at(1, 0, 1)], [200, at(2, 0, 350)]]);
		expect(e.at(50).yaw).toBe(360);
		expect(e.at(150).yaw).toBeCloseTo(-4.5);
		const r = createSmoother({ delayMs: 0, extrapolateMs: 250, snapGapMs: 500, glide: readGlide({ yaw: 'radians' }, fail) });
		for (const [t, yaw] of [[0, 3.1], [100, -3.1]]) r.ingest({ event: 'update', data: { key: 'a', data: { x: t, y: 0, yaw } }, t }, t);
		const out = { x: 0, y: 0, g: new Float64Array(1) };
		r.sampleInto('a', 50, out);
		expect(out.g[0]).toBeCloseTo(Math.PI);
	});

	it('spans a missing frame', () => {
		const e = smootherOf([[0, at(0, 0, 340)], [50, at(5, 1, 350)], [200, at(20, 4, 20)]]);
		expect(e.at(125)).toMatchObject({ x: 12.5, z: 2.5, yaw: 365 });
	});

	it('coasts on a late frame, then returns to the newest values', () => {
		const e = smootherOf([[0, at(0, 0, 350)], [100, at(10, 1, 0)]]);
		expect(e.at(150)).toMatchObject({ x: 15, z: 1.5, yaw: 365, fresh: FRESH_COASTING });
		expect(e.at(1000)).toMatchObject({ x: 10, z: 1, yaw: 0, status: SAMPLE_SETTLED });
	});

	it('counts a change in one of them as motion and a repeat as rest', () => {
		const e = smootherOf([[0, at(5, 0, 0)], [100, at(5, 0, 40)]]);
		expect(e.at(50)).toMatchObject({ x: 5, yaw: 20, status: SAMPLE_ACTIVE });
		expect(e.at(125).yaw).toBe(50);
		expect(e.s.allResting(['a'])).toBe(false);
		e.feed([150, at(5, 0, 40)]);
		expect(e.s.allResting(['a'])).toBe(true);
		// What coasting drew past the resting place is eased back.
		const eased = e.at(200);
		expect(eased.yaw).toBeGreaterThan(40);
		expect(eased.yaw).toBeLessThan(50);
		expect(eased.fresh).toBe(FRESH_LIVE);
		expect(e.at(300).yaw).toBe(40);
	});

	it('jumps in all of them when the position jumps', () => {
		const e = smootherOf([[0, at(0, 0, 0)], [100, at(1, 0, 0)], [200, at(900, 50, 180)], [300, at(901, 50, 180)]]);
		expect(e.at(110)).toMatchObject({ x: 900, z: 50, yaw: 180 });
		// Nor does the jump carry on as speed when it is the newest sample.
		const newest = smootherOf([[0, at(0, 0, 0)], [100, at(1, 0, 0)], [200, at(900, 50, 180)]]);
		expect(newest.at(260)).toMatchObject({ x: 900, z: 50, yaw: 180, status: SAMPLE_SETTLED });
		// An entity that only turned its head before is set down the same way.
		const turned = smootherOf([[0, at(0, 0, 0)], [100, at(0, 0, 30)], [200, at(900, 50, 180)]]);
		expect(turned.at(150)).toMatchObject({ x: 900, z: 50, yaw: 180 });
	});

	it('jumps across a gap and glides a height that alone changes', () => {
		expect(smootherOf([[0, at(0, 0, 0)], [900, at(10, 5, 90)]]).at(450)).toMatchObject({ x: 10, z: 5, yaw: 90 });
		expect(smootherOf([[0, at(0, 0, 0)], [100, at(0, 5000, 0)]]).at(50).z).toBe(2500);
	});

	it('leaves the other fields alone when one value cannot glide', () => {
		const e = smootherOf([[0, at(0, 0, 0)], [100, { x: 10, y: 0, yaw: 90 }], [200, at(20, 8, 180)]]);
		expect(e.at(50)).toMatchObject({ x: 5, z: NaN, yaw: 45 });
		expect(e.at(150)).toMatchObject({ x: 15, z: 8, yaw: 135 });
		// A value that stays missing is no change.
		const rest = smootherOf([[0, { x: 1, y: 1 }], [100, { x: 1, y: 1 }]]);
		expect(rest.s.allResting(['a'])).toBe(true);
	});

	it('eases them into the new basis after a resume', () => {
		const e = smootherOf([[0, at(0, 0, 350)], [100, at(10, 1, 350)]]);
		e.at(100);
		const drawn = e.s.renderedSnapshot();
		e.s.reset();
		e.feed([200, at(12, 2, 10)]);
		e.s.armResumeEase(drawn, 100);
		const yaw = [e.at(200), e.at(250), e.at(301)].map((p) => [p.z, p.yaw]);
		expect(yaw).toEqual([[1, -10], [1.5, 0], [2, 10]]);
	});
});

describe('gliding fields of the predicted entity', () => {
	const out = { x: 0, y: 0, g: new Float64Array(2) };
	const predictorOf = (options) => createPredictor({
		apply: (s, c) => ({ ...s, x: s.x + (c.dx ?? 0), z: s.z + (c.dz ?? 0), yaw: (s.yaw + (c.turn ?? 0)) % 360 }),
		initial: at(0, 0, 340), glide, ...options
	});
	const drawn = (p, t) => { const moving = p.renderInto(out, t); return { x: out.x, z: out.g[0], yaw: out.g[1], moving }; };

	it('sweeps them across the command cadence', () => {
		const p = predictorOf();
		for (const t of [0, 40, 80]) p.command({ dz: 1, turn: 10 }, t);
		// The sweep lasts 50 ms and starts where the last one was drawn.
		expect(drawn(p, 80)).toMatchObject({ x: 0, moving: true });
		expect(drawn(p, 80).z).toBeCloseTo(1.8);
		expect(drawn(p, 80).yaw).toBeCloseTo(-2);
		expect(drawn(p, 130)).toMatchObject({ z: 3, yaw: 10, moving: false });
	});

	it('eases a correction that is in one of them only', () => {
		const p = predictorOf();
		p.command({ turn: 10 }, 0);
		expect(p.ack(1, at(0, 6, 10), 50)).toMatchObject({ divergence: 0 });
		expect(drawn(p, 50)).toMatchObject({ x: 0, z: 0, yaw: -10, moving: true });
		expect(p.correcting).toBe(true);
		expect(drawn(p, 100)).toMatchObject({ z: 3, yaw: 0 });
		expect(drawn(p, 150)).toMatchObject({ z: 6, yaw: 10, moving: false });
	});

	it('jumps in them when the position is placed or the server was silent', () => {
		const placed = predictorOf();
		for (const t of [0, 50, 100, 150]) placed.command({ dx: 1 }, t);
		placed.ack(4, at(5000, 80, 90), 400);
		expect(drawn(placed, 400)).toMatchObject({ x: 5000, z: 80, yaw: 90, moving: false });
		const silent = predictorOf();
		silent.command({ turn: 10 }, 0);
		silent.ack(1, at(0, 0, 350), 50);
		silent.command({ turn: 10 }, 700);
		silent.ack(2, at(0, 9, 0), 750);
		expect(drawn(silent, 750)).toMatchObject({ z: 9, yaw: 0, moving: false });
	});

	it('keeps its sweep when the server agrees after a rest', () => {
		const p = predictorOf({ initial: at(0, 0, 0) });
		p.command({}, 0);
		p.ack(1, at(0, 0, 0), 50);
		p.command({ dx: 9, dz: 9, turn: 9 }, 2000);
		p.command({ dx: 9, dz: 9, turn: 9 }, 2050);
		const before = drawn(p, 2070);
		expect(before.z).toBeLessThan(18);
		p.ack(2, at(9, 9, 9), 2070);
		expect(drawn(p, 2070)).toEqual(before);
		for (const t of [2080, 2100, 2110]) {
			const { x, z, yaw } = drawn(p, t);
			expect([z, yaw]).toEqual([x, x]);
		}
	});

	it('keeps a value that cannot glide out of the others', () => {
		const p = predictorOf({ initial: { x: 0, y: 0, z: null, yaw: 0 }, apply: (s, c) => ({ ...s, yaw: s.yaw + c.turn }) });
		p.command({ turn: 10 }, 0);
		p.ack(1, { x: 0, y: 0, z: 'up', yaw: 30 }, 50);
		expect(drawn(p, 100)).toMatchObject({ z: NaN, yaw: 20 });
	});
});

describe('the glide option', () => {
	it.each([
		[{ yaw: 'angle' }, /glide\.yaw must be 'linear', 'radians' or 'degrees'/],
		[{ yaw: 'toString' }, /glide\.yaw must be/],
		[{ z: 'linear', x: 'linear' }, /glide\.x is not needed/],
		[['z'], /glide must be an object/],
		['z', /glide must be an object/]
	])('refuses %j', (option, message) => {
		expect(() => readGlide(option, fail)).toThrow(message);
	});

	it('is off when it names nothing', () => {
		expect(readGlide(undefined, fail)).toBe(null);
		expect(readGlide(null, fail)).toBe(null);
		expect(readGlide({}, fail)).toBe(null);
	});
});

/** The socket of the page. */
class PageSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor() {
		this.readyState = PageSocket.CONNECTING;
		PageSocket.last = this;
		queueMicrotask(() => {
			this.readyState = PageSocket.OPEN;
			this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"glide"}' });
		});
	}
	send() {}
	close() { this.readyState = PageSocket.CLOSED; }
	emit(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

describe('a channel with gliding fields', () => {
	let mono, client, createSmoothChannel, frames, count = 0;
	beforeEach(async () => {
		frames = [];
		globalThis.WebSocket = /** @type {any} */ (PageSocket);
		globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: 'localhost' } });
		globalThis.requestAnimationFrame = /** @type {any} */ ((cb) => frames.push(cb));
		globalThis.cancelAnimationFrame = /** @type {any} */ (() => {});
		client = await import('../src/client.js');
		({ createSmoothChannel } = await import('svelte-adapter-uws/plugins/smooth/client'));
		mono = 10_000;
		const clock = { now: () => mono, monotonic: () => mono, wallEpoch: () => mono };
		setRuntimeEnv({ clock });
		try { client.connect().close(); } catch { /* first test */ }
		client.connect({ url: 'ws://localhost/ws' });
		await settle();
	});
	afterEach(() => resetRuntimeEnv());

	async function open(options) {
		const topic = 'glide-' + count++;
		const channel = createSmoothChannel({
			apply: (s, c) => ({ ...s, ...c }), initial: at(0, 0, 0), interpolationMs: 100,
			transport: { sendCommand() {}, sync: async () => ({ topic, t: mono, you: 'me', ack: 0, states: [{ key: 'other', state: at(0, 0, 350) }] }) },
			glide: { z: 'linear', yaw: 'degrees' }, ...options
		});
		await settle();
		const update = (state) => PageSocket.last.emit({ topic: '__smooth:' + topic, event: 'update', data: { key: 'other', data: state }, t: mono });
		return { channel, update };
	}

	it('hands sample() the drawn values in one reused object', async () => {
		const { channel, update } = await open({ mode: 'pull' });
		const seen = [];
		const visit = (key, x, y, state, freshness, glide) => seen.push({ key, x, glide, z: glide.z, yaw: glide.yaw, state });
		mono += 100;
		update({ ...at(10, 4, 10), name: 'Ada' });
		mono += 50;
		const frame = channel.sample(visit);
		expect(seen[0]).toMatchObject({ key: 'other', x: 5, z: 2, yaw: 360, state: { z: 4, yaw: 10, name: 'Ada' } });
		expect(frame.local.glide).toEqual({ z: 0, yaw: 0 });
		mono += 100;
		update({ x: 20, y: 0, z: 'roof', yaw: 20 });
		channel.sample(visit);
		// The newest value of a field that cannot glide, beside one that does.
		mono += 100;
		channel.sample(visit);
		expect(seen.at(-1)).toMatchObject({ x: 20, z: 'roof', yaw: 20 });
		expect(new Set(seen.map((s) => s.glide)).size).toBe(1);
		channel.command({ z: 7 });
		expect(channel.sample().local.glide.z).toBe(7);
		channel.destroy();
		expect(channel.sample().local.glide).toEqual({ z: undefined, yaw: undefined });
	});

	it('puts them into the states of onFrame', async () => {
		const { channel, update } = await open();
		let painted;
		channel.onFrame((local, remote) => { painted = { local, other: remote.get('other') }; });
		mono += 100;
		update({ ...at(10, 4, 10), name: 'Ada' });
		mono += 50;
		frames.splice(0).forEach((cb) => cb());
		expect(painted.other).toEqual({ x: 5, y: 0, z: 2, yaw: 360, name: 'Ada', [Symbol.for('svelte-adapter-uws.smooth.freshness')]: 'live' });
		expect(painted.local).toEqual(at(0, 0, 0));
		channel.destroy();
	});

	it('passes undefined without the option', async () => {
		const { channel, update } = await open({ mode: 'pull', glide: undefined });
		mono += 100;
		update(at(10, 4, 10));
		mono += 50;
		const args = [];
		expect(channel.sample((...rest) => args.push(rest)).local.glide).toBe(undefined);
		expect(args[0].slice(1)).toEqual([5, 0, at(10, 4, 10), 'live']);
		channel.destroy();
	});

	it('refuses a field it cannot blend when the channel is made', async () => {
		await expect(open({ glide: { yaw: 'angle' } })).rejects.toThrow("smooth: glide.yaw must be 'linear', 'radians' or 'degrees'");
	});
});
