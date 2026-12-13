import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';

function expectArgumentError(call, message) {
	assert.throws(call, error => {
		expect(error.name).toBe('TypeError');
		expect(error.message).toMatch(message);
		expect(error.message).not.toContain('private-value');
		return true;
	});
}

for (const surface of ['built', 'testing', 'vite']) {
	(hasUWS || surface === 'vite' ? describe : describe.skip)('platform argument diagnostics on ' + surface, () => {
		let platform, server, getSocket;
		const topic = 'argument-checks';
		const event = 'entry';
		const handler = {
			init(ctx) { platform = ctx.platform; },
			open(ws) { getSocket = () => ws; }
		};
		beforeAll(async () => {
			if (surface === 'built') {
				server = await startRealRuntime();
				const base = new URL('./fixture/build/handler/', import.meta.url);
				({ platform } = await import(new URL('platform.js', base).href));
				const { wsConnections } = await import(new URL('state.js', base).href);
				getSocket = () => wsConnections.values().next().value;
			} else if (surface === 'testing') {
				const { createTestServer } = await import('../src/testing.js');
				const test = await createTestServer({ handler });
				server = { wsUrl: test.wsUrl, stop: () => test.close() };
				platform = test.platform;
			} else {
				const dev = await bootViteDev({ handler });
				server = { wsUrl: 'ws://127.0.0.1:' + dev.port + '/ws', headers: { origin: 'http://127.0.0.1:' + dev.port }, stop: () => dev.close() };
				await vi.waitFor(() => expect(platform).toBeDefined(), { timeout: 5000 });
			}
		}, 120000);
		afterAll(async () => { await server?.stop(); });

		it('explains how to wrap one message and accepts empty and single-entry arrays', () => {
			for (const bad of [undefined, null]) {
				expectArgumentError(() => platform.batch(bad, { get onCommit() { throw new Error('read options too early'); } }), /^platform\.batch.*messages.*array.*topic.*event/i);
			}
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				for (const value of [{}, { topic, event }, { length: 0 }, new Set(), (function* () {})()]) {
					expect(platform.batch(value)).toEqual([]);
				}
				expect(platform.batch({ length: 1, 0: { topic, event } })).toEqual([false]);
				expect(warn.mock.calls.flat().join(' ')).toMatch(/platform\.batch.*messages.*array/);
				expect(warn).toHaveBeenCalledOnce();
			} finally { warn.mockRestore(); }
			expect(platform.batch([])).toEqual([]);
			expect(platform.batch([{ topic, event }])).toEqual([false]);
		});

		it('names a malformed entry before publishing any prefix', () => {
			const commits = [];
			let reads = 0;
			const first = {
				topic, event,
				get options() { reads++; return { onCommit: entry => commits.push(entry) }; },
				get data() { reads++; return 0; }
			};
			const hooks = { get onCommit() { reads++; return undefined; } };
			for (const bad of [null, 1, 'private-value', {}, { topic }, { topic: 4, event }, { topic, event: [] }]) {
				expectArgumentError(() => platform.batch([first, bad], hooks), /^platform\.batch.*messages\[1\].*topic.*event/i);
			}
			expectArgumentError(() => platform.batch([first, , first]), /messages\[1\]/);
			expect(commits).toEqual([]);
			expect(reads).toBe(0);
		});

		it('warns about invalid filters without inspecting payloads with no peers', () => {
			expect(platform.connections).toBe(0);
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const payload = { toJSON() { throw new Error('serialized too early'); } };
				for (const bad of ['everyone', null, undefined, {}, false]) {
					expect(platform.sendTo(bad, topic, event, payload)).toBe(0);
				}
				expect(warn.mock.calls.flat().join(' ')).toMatch(/platform\.sendTo.*filter.*function/);
				expect(warn).toHaveBeenCalledOnce();
			} finally { warn.mockRestore(); }
			expect(platform.sendTo(() => true, topic, event)).toBe(0);
		});

		it('warns once and returns DROPPED for a missing socket', () => {
			const before = platform.closedWsAborts;
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				for (const bad of [null, undefined, {}, false, { send: 'private-value' }, Object.create(null)]) {
					expect(platform.send(bad, topic, event, {}, { seq: 1 })).toBe(2);
				}
				expect(warn.mock.calls.flat().join(' ')).toMatch(/platform\.send\b.*ws.*WebSocket/);
				expect(warn).toHaveBeenCalledOnce();
			} finally { warn.mockRestore(); }
			expect(platform.closedWsAborts).toBe(before);
			let reads = 0;
			const scripted = {
				getUserData() { return {}; },
				get send() {
					reads++;
					return function () { return this === scripted ? 1 : 2; };
				}
			};
			expect(platform.send(scripted, topic, event)).toBe(1);
			expect(reads).toBe(1);
			expect(platform.send({ send() { return 1; } }, topic, event)).toBe(1);
			expect(platform.send({ get send() { throw new Error('closed'); } }, topic, event)).toBe(2);
		});

		it('leaves proxy method lookups inside guarded delivery', () => {
			const receiver = { send() { return 1; }, getUserData() { return {}; } };
			const forwarded = new Proxy({}, { get: (_, key) => receiver[key] });
			expect(platform.send(forwarded, topic, event)).toBe(1);
			const { proxy, revoke } = Proxy.revocable(receiver, {});
			revoke();
			expect(platform.send(proxy, topic, event)).toBe(2);
		});

		it('uses the checked values once and preserves real send and close outcomes', async () => {
			const client = await connectRealClient(server.wsUrl, { headers: server.headers });
			let ws;
			try {
				await expect.poll(() => getSocket?.()).toBeTruthy();
				ws = getSocket();
				expectArgumentError(() => platform.sendTo('everyone', topic, event), /platform\.sendTo.*filter/);
				expect(platform.sendTo(() => true, topic, 'filtered', 1)).toBe(1);
				expect(platform.send(ws, topic, 'direct', 2)).toBe(1);
				client.send({ type: 'subscribe', topic, ref: 'ready' });
				expect(await client.waitFor(f => f?.type === 'subscribed' && f.topic === topic && f.ref === 'ready', 5000)).not.toBeNull();
				const reads = [];
				const messages = [];
				Object.defineProperty(messages, 0, { get() {
					reads.push('entry');
					return {
						get topic() { reads.push('topic'); return topic; },
						get event() { reads.push('event'); return event; },
						get options() { reads.push('options'); return { seq: false }; },
						get data() { reads.push('data'); return 3; }
					};
				} });
				expect(platform.batch(messages)).toEqual([true]);
				expect(reads.sort()).toEqual(['data', 'entry', 'event', 'options', 'topic']);
				expect(await client.waitFor(f => f?.topic === topic && f.event === event, 5000)).not.toBeNull();
				expect(client.frames.map(frame => JSON.parse(frame)).filter(f => f.topic === topic && f.event)
					.map(f => [f.event, f.data])).toEqual([['filtered', 1], ['direct', 2], [event, 3]]);
			} finally { client.close(); }
			await expect.poll(() => platform.connections).toBe(0);
			const before = platform.closedWsAborts;
			expect(platform.send(ws, topic, event)).toBe(2);
			expect(platform.closedWsAborts).toBe(before + 1);
		}, 20000);
	});
}
