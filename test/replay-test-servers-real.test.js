// An app's test file starts one test server after the other, often for the same
// topics. What a client of one recovers must not depend on the ones before it.

import { afterEach, describe, expect, it } from 'vitest';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';
import { createReplay } from '../src/plugins/replay/server.js';

const { createTestServer } = hasUWS ? await import('../src/testing.js') : {};

describe.skipIf(!hasUWS)('replay on several test servers in one module', () => {
	const open = [];
	afterEach(async () => { for (const one of open.splice(0).reverse()) await one.close(); });

	/** @param {ReturnType<typeof createReplay>} replay */
	async function serve(replay) {
		const server = await createTestServer({ handler: {
			message(ws, { data, platform }) { replay.hooks.message(ws, { data, platform }); }
		} });
		open.push(server);
		return server;
	}

	async function subscribe(server, topic) {
		const client = await connectRealClient(server.wsUrl);
		open.push(client);
		client.send({ type: 'subscribe', topic, ref: 1 });
		const { epoch } = (await client.waitFor((f) => f?.type === 'subscribed', 5000)).parsed;
		return { client, epoch };
	}

	/** A client subscribes, misses three rows and asks for them with the epoch it was given. */
	async function recover(server, replay, topic, between = () => {}) {
		const seq = replay.seq(topic);
		const { client, epoch } = await subscribe(server, topic);
		client.close();
		between();
		for (const n of [1, 2, 3]) replay.publish(server.platform, topic, 'row', n);
		const back = await subscribe(server, topic);
		expect(back.epoch).toBe(epoch);
		back.client.send({ type: 'replay', topic, since: seq, epoch, reqId: 'r' });
		await back.client.waitFor((f) => f?.topic === '__replay:' + topic && f.event !== 'msg', 5000);
		const answer = back.client.frames.map((raw) => JSON.parse(raw)).filter((f) => f.topic === '__replay:' + topic);
		expect(answer.map((f) => f.event === 'msg' ? f.data.data : f.event)).toEqual([1, 2, 3, 'end']);
	}

	it('recovers on each of several servers with a buffer of its own, one after the other', async () => {
		for (let i = 0; i < 3; i++) {
			const replay = createReplay();
			const server = await serve(replay);
			await recover(server, replay, 'sequential');
			await server.close();
		}
	});

	it('recovers on two servers that run at the same time', async () => {
		const [a, b] = [createReplay(), createReplay()];
		const [first, second] = [await serve(a), await serve(b)];
		await recover(first, a, 'overlapping');
		await recover(second, b, 'overlapping');
		await recover(first, a, 'overlapping');
	});

	it.each([
		['keeps its rows'],
		['is cleared between them', (replay) => replay.clear()],
		['is cleared once the next one runs', undefined, (replay) => replay.clear()]
	])('recovers on the next server when one buffer serves all and %s', async (_name, between = () => {}, started = () => {}) => {
		const topic = 'shared buffer ' + _name;
		const replay = createReplay();
		for (let i = 0; i < 3; i++) {
			const server = await serve(replay);
			started(replay);
			const { client, epoch } = await subscribe(server, topic);
			// What a page load reads before the first publish on this server.
			expect(replay.currentEpoch(topic)).toBe(epoch);
			client.close();
			await recover(server, replay, topic);
			await server.close();
			between(replay);
		}
	});

	it.each([['before', 0], ['after', 5]])('sends a client of an earlier server to a reload when it returns %s the first row of a new buffer', async (_when, rows) => {
		const topic = 'returning ' + rows;
		const old = createReplay();
		const before = await serve(old);
		const { client, epoch } = await subscribe(before, topic);
		for (const n of [1, 2, 3]) old.publish(before.platform, topic, 'row', n);
		client.close();
		await before.close();
		const replay = createReplay();
		const server = await serve(replay);
		for (let n = 1; n <= rows; n++) replay.publish(server.platform, topic, 'row', n);
		const back = await subscribe(server, topic);
		back.client.send({ type: 'replay', topic, since: 3, epoch, reqId: 'r' });
		const answer = await back.client.waitFor((f) => f?.topic === '__replay:' + topic, 5000);
		expect(answer.parsed.event).toBe('rehydrate');
		await recover(server, replay, topic);
	});

	it('is not disturbed by a buffer of an earlier server that is cleared late', async () => {
		const old = createReplay();
		const before = await serve(old);
		await recover(before, old, 'late clear');
		await before.close();
		const replay = createReplay();
		await recover(await serve(replay), replay, 'late clear', () => old.clear());
	});

	it('moves to a new epoch on the server whose topic restarts, and on no other', async () => {
		const [a, b] = [createReplay(), createReplay()];
		const [first, second] = [await serve(a), await serve(b)];
		await recover(first, a, 'restart');
		await recover(second, b, 'restart');
		const [was, other] = [first, second].map((server) => server.platform.topicEpoch('restart'));
		a.clear();
		expect(first.platform.topicEpoch('restart')).not.toBe(was);
		expect(second.platform.topicEpoch('restart')).toBe(other);
		expect(first.platform.bumpTopicEpoch('bumped')).not.toBe(second.platform.topicEpoch('bumped'));
	});

	/** The platform of a server, recording each row it sends; `during` runs after the row is out and may throw. */
	function recording(server, during) {
		const sent = [];
		const platform = Object.create(server.platform);
		platform.publish = (topic, event, data, options) => {
			sent.push([data, options.epoch, options.seq]);
			const result = server.platform.publish(topic, event, data, options);
			during(platform, data);
			return result;
		};
		return { sent, platform };
	}
	const boom = () => { throw new Error('after sending'); };

	it.each([
		['another buffer publishes', (own, other) => other],
		['the same buffer publishes and fails', (own) => own]
	])('a first row whose call throws keeps its epoch and number for itself when %s meanwhile', async (_name, pick) => {
		const server = await serve(createReplay());
		const [other, own] = [createReplay(), createReplay()];
		const inner = pick(own, other);
		const { sent, platform } = recording(server, (through, data) => {
			if (data === 'first') { inner.publish(through, 'shared', 'row', 'nested'); boom(); }
			if (data === 'nested' && inner === own) boom();
		});
		other.publish(platform, 'shared', 'row', 'before');
		expect(own.publish(platform, 'shared', 'row', 'first').outcome).toBe('indeterminate');
		other.publish(platform, 'shared', 'row', 'between');
		own.publish(platform, 'shared', 'row', 'second');
		const [, epoch, seq] = sent.find(([data]) => data === 'first');
		expect(sent.find(([data]) => data === 'second').slice(1)).not.toEqual([epoch, seq]);
		// Who has the first row learns that the second one is missing.
		expect(own.read('shared', seq, epoch)).toMatchObject({ complete: false });
	});

	it.each([false, true])('no two rows share an epoch and a number in random runs with nested publishes and throws (publishers that hide the server: %s)', async (hiding) => {
		const server = await serve(createReplay());
		let seed = 7;
		const pick = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff, (seed >> 8) % n);
		for (let run = 0; run < 1500; run++) {
			const buffers = [createReplay(), createReplay(), createReplay()];
			const add = (through, data) => {
				const buffer = buffers[pick(3)];
				if (hiding && pick(3) === 0) buffer.currentEpoch('run' + run);
				if (hiding && pick(6) === 0) buffer.clearTopic('run' + run);
				buffer.publish(hiding && pick(2) ? hidden : through, 'run' + run, 'row', data);
			};
			let depth = 0;
			const { sent, platform } = recording(server, (through, data) => {
				if (depth < 2 && pick(3) === 0) { depth++; add(through, data + '.nested'); depth--; }
				if (pick(5) === 0) boom();
			});
			const hidden = { publish: (topic, event, data, options) => platform.publish(topic, event, data + ' hidden', options) };
			for (let i = 0; i < 6; i++) add(platform, 'row ' + i);
			expect(new Set(sent.map(([, epoch, seq]) => epoch + ':' + seq)).size, JSON.stringify(sent)).toBe(sent.length);
		}
	});
});
