import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { hasUWS } from './helpers/real-runtime.js';

const schema = JSON.parse(readFileSync(new URL('../protocol.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv2020({ strict: false }).compile(schema);
const validateNotice = new Ajv2020({ strict: false }).compile(schema.$defs['source-gap-event']);

describe('external-source gap envelope', () => {
	it('validates the reserved event while retaining ordinary application events', () => {
		expect(validate({ topic: 'todos', event: '__realtime.gap', data: { source: 'database-notify' } })).toBe(true);
		expect(validate({ topic: 'todos', event: '__realtime.gap', data: { source: 'database-notify', reason: 'reconnected', extra: true }, j: 60000 })).toBe(true);
		expect(validate({ topic: 'todos', event: 'changed', data: null, seq: 1 })).toBe(false);
		expect(validate({ topic: 'todos', event: 'changed', data: null, seq: 1, epoch: 7 })).toBe(true);
	});

	it('rejects malformed notices and markers that claim an application offset', () => {
		const notice = { topic: 'todos', event: '__realtime.gap', data: { source: 'database-notify' } };
		for (const change of [
			{ topic: '' }, { topic: '__presence:todos' }, { data: null }, { data: {} },
			{ data: { source: '' } }, { data: { source: ' \t' } }, { data: { source: 1 } },
			{ data: { source: 'database-notify', reason: 1 } },
			{ type: 'request' }, { seq: 1 }, { seq: null }, { id: 'input' }, { j: -1 }, { j: 60001 }
		]) expect(validateNotice({ ...notice, ...change }), JSON.stringify(change)).toBe(false);
		expect(validate({ topic: 'todos', event: '__realtime.gap', data: {} })).toBe(false);
		expect(validate({ type: 'batch', events: [{ topic: 'todos', event: '__realtime.gap', data: {} }] })).toBe(false);
	});

	it('keeps sequenced game fan-out and control frames with the same name distinct from a notice', () => {
		const game = { topic: 'room', event: '__realtime.gap', data: null, seq: 1, epoch: 7, id: 'input' };
		expect(validate(game)).toBe(true);
		expect(validateNotice(game)).toBe(false);
		const appControl = { type: 'application', topic: 'room', event: '__realtime.gap', data: { source: 'database-notify' } };
		expect(validate(appControl)).toBe(false);
		expect(validateNotice(appControl)).toBe(false);
		const coreControl = { type: 'request', ref: 1, topic: 'room', event: '__realtime.gap', data: { source: 'database-notify' } };
		expect(validate(coreControl)).toBe(true);
		expect(validateNotice(coreControl)).toBe(false);
	});
});

const itUWS = hasUWS ? it : it.skip;

itUWS('delivers the gap only on its topic without consuming an application sequence', async () => {
	const { createTestServer } = await import('../src/testing.js');
	const { WebSocket } = await import('ws');
	const server = await createTestServer();
	const ws = new WebSocket(server.wsUrl);
	const other = new WebSocket(server.wsUrl);
	const frames = [];
	const otherFrames = [];
	ws.on('message', bytes => { frames.push(JSON.parse(bytes.toString())); });
	other.on('message', bytes => { otherFrames.push(JSON.parse(bytes.toString())); });
	try {
		await Promise.all([ws, other].map(socket => new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); })));
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'todos', ref: 'todos' }));
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'other', ref: 'other' }));
		other.send(JSON.stringify({ type: 'subscribe', topic: 'other', ref: 'other' }));
		await expect.poll(() => frames.filter(frame => frame.type === 'subscribed').length).toBe(2);
		await expect.poll(() => otherFrames.some(frame => frame.type === 'subscribed')).toBe(true);
		server.platform.publish('todos', 'changed', { revision: 1 });
		server.platform.publish('todos', '__realtime.gap', { source: 'database-notify', reason: 'reconnected' }, { seq: false, jitterMs: 5000 });
		server.platform.publish('todos', 'changed', { revision: 2 });
		server.platform.publish('other', 'barrier', null);
		await expect.poll(() => frames.some(frame => frame.event === 'barrier')).toBe(true);
		await expect.poll(() => otherFrames.some(frame => frame.event === 'barrier')).toBe(true);
		const events = frames.filter(frame => frame.topic === 'todos' && frame.event);
		const epoch = server.platform.topicEpoch('todos');
		expect(events).toEqual([
			{ topic: 'todos', event: 'changed', data: { revision: 1 }, seq: 1, epoch },
			{ topic: 'todos', event: '__realtime.gap', data: { source: 'database-notify', reason: 'reconnected' }, j: 5000 },
			{ topic: 'todos', event: 'changed', data: { revision: 2 }, seq: 2, epoch }
		]);
		expect(events.every(frame => validate(frame))).toBe(true);
		expect(frames.filter(frame => frame.event === '__realtime.gap')).toHaveLength(1);
		expect(otherFrames.filter(frame => frame.topic === 'todos')).toEqual([]);
	} finally {
		ws.terminate();
		other.terminate();
		await server.close();
	}
});
