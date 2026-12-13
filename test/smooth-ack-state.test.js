import { describe, expect, it, vi } from 'vitest';
import { connect } from '../src/client.js';
import { createTestServer } from '../src/testing.js';
import { createSmoothChannel } from '../src/plugins/smooth/client.js';
import { createSmoothAuthority, createSmoothWireCodec } from '../src/plugins/smooth/server.js';
import { decodeSmooth, encodeSmooth, SmoothDecodeDict, SmoothEncodeDict } from '../src/plugins/smooth/codec.js';
import { hasUWS } from './helpers/real-runtime.js';

const suite = hasUWS ? describe : describe.skip;
const json = value => JSON.parse(JSON.stringify(value));

// Each rule changes state in place in a different spot. The same function
// runs on the server and predicts in the browser.
const rules = {
	'a nested list': (state, item) => {
		state.items.push(item);
		return { ...state, hp: state.hp - 1 };
	},
	'the whole state': (state, item) => {
		state.name = 'holding ' + item;
		state.armed = !state.armed;
		state.hp--;
		state.pack.slots[item % 2] = item;
		state.items = [...state.items, item];
		return state;
	},
	'a removed field': (state, item) => {
		state.hp--;
		if (item % 2) delete state.pack;
		else state.pack = { slots: [item] };
		return state;
	}
};

const initial = () => ({ hp: 10, name: 'new', armed: false, items: [], pack: { slots: [0, 0], label: 'bag' } });

it.each(Object.entries(rules))('acknowledges the current state after apply changed %s in place', (_name, apply) => {
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	const authority = createSmoothAuthority({ apply });
	authority.ensure('me', {}, initial());
	for (let id = 1; id < 8; id++) {
		authority.enqueue('me', [{ id, cmd: id }]);
		const [ack] = authority.drain().acks;
		const received = decodeSmooth(encodeSmooth('ack', { ...ack, t: id }, enc), dec, 1).data;
		expect(received).toEqual({ id, t: id, state: json(ack.state) });
		// The receiver predicts on this object, so it can end up changed too.
		for (const key in received.state) {
			if (Array.isArray(received.state[key])) received.state[key].push('predicted');
			else if (key === 'pack') received.state.pack.slots.push('predicted');
			else received.state[key] = null;
		}
	}
});

it('acknowledges a scratch object that is refilled for every command', () => {
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	const scratch = { x: 0, label: '', tags: [''], pos: { deep: [0] } };
	for (let id = 1; id < 6; id++) {
		scratch.x = id * 10;
		scratch.label = 'tick ' + (id >> 1);
		scratch.tags[0] = scratch.label;
		scratch.pos.deep[0] = id;
		const frame = encodeSmooth('ack', { id, t: id, state: scratch }, enc);
		expect(decodeSmooth(frame, dec, 1).data.state).toEqual(json(scratch));
	}
});

it('repeats nothing for an unchanged state, even when it is rebuilt from new objects', () => {
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	const state = () => ({
		hp: 5, name: 'a longer player name', ready: true, none: null, skip: undefined, cb() {},
		items: [{ id: 1, on: () => 0 }, [2.5, 'x']], ['__proto__']: { a: 1 }
	});
	const sizes = [];
	for (let id = 1; id < 4; id++) {
		const frame = encodeSmooth('ack', { id, t: id, state: state() }, enc);
		sizes.push(frame.length);
		expect(decodeSmooth(frame, dec, 1).data.state).toEqual(json(state()));
	}
	// Op, flags, id, stamp, repeat flag and three empty field lists.
	expect(sizes.slice(1)).toEqual([8, 8]);
});

it.each([
	[{ a: [1, 2] }, { a: [1] }], [{ a: [1] }, { a: { 0: 1 } }], [{ a: { b: 1 } }, { a: { b: 1, c: 2 } }],
	[{ a: { b: 1, c: 2 } }, { a: { b: 1 } }], [{ a: { b: 1 } }, { a: { c: 1 } }], [{ a: null }, { a: {} }],
	[{ a: { b: 1 } }, { a: Object.assign(Object.create({ b: 1 }), { c: 1 }) }], [{ a: { ['__proto__']: {} } }, { a: { b: 1 } }],
	[{ a: { b: 1 } }, { a: { b: 1, c: Object.assign(() => {}, { toJSON: () => 2 }) } }], [{ a: [null] }, { a: [NaN] }], [{ a: [] }, { a: {} }], [{ a: '1' }, { a: 1 }], [{ a: 1 }, { a: '1' }],
	[{ a: [new Date(0)] }, { a: [new Date(1)] }], [{ a: { 0: 7 } }, { a: Uint8Array.of(7) }], [{ a: { 0: 7 } }, { a: Uint8Array.of(8) }]
])('acknowledges %j and then %j', (first, second) => {
	const enc = new SmoothEncodeDict(() => 10);
	const dec = new SmoothDecodeDict();
	for (const [id, state] of [first, second, first, second, second].entries()) {
		expect(decodeSmooth(encodeSmooth('ack', { id, t: 1, state }, enc), dec, 1).data.state).toEqual(json(state));
	}
});

suite('owner state over a live socket', () => {
	it('keeps the owner equal to the server while both sides change state in place', async () => {
		const apply = rules['the whole state'];
		const authority = createSmoothAuthority({ apply });
		const wire = createSmoothWireCodec();
		let binary = 0;
		vi.stubGlobal('WebSocket', class extends WebSocket {
			constructor(url) {
				super(url);
				this.addEventListener('message', ({ data }) => { if (typeof data !== 'string') binary++; });
			}
		});
		const server = await createTestServer({ handler: {
			message(ws, { data }) {
				const { batch } = JSON.parse(Buffer.from(data).toString());
				if (!batch) return;
				authority.ensure('me', ws, initial());
				authority.enqueue('me', batch);
				for (const ack of authority.drain().acks) {
					server.platform.sendWire(ack.ws, '__smooth:room', 'ack', { id: ack.id, state: ack.state, t: Date.now() }, wire);
				}
			}
		} });
		let connection, channel;
		try {
			connection = connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
			channel = createSmoothChannel({
				mode: 'pull', cmdRate: 0, initial: initial(), apply,
				transport: {
					sendCommand: batch => connection.send({ batch }),
					sync: async () => ({ topic: 'room', you: 'me', t: Date.now(), ack: 0, states: [{ key: 'me', state: initial() }] })
				}
			});
			await expect.poll(() => channel.self).toBe('me');
			for (let i = 1; i < 6; i++) {
				channel.command(i);
				channel.command(i + 1);
				channel.sample();
				await expect.poll(() => { channel.sample(); return channel.windowSize; }).toBe(0);
				expect(binary).toBeGreaterThanOrEqual(i);
				expect(channel.predicted).toEqual(json(authority.get('me').state));
			}
		} finally {
			channel?.destroy();
			connection?.close();
			vi.unstubAllGlobals();
			await server.close();
		}
	}, 15000);
});
