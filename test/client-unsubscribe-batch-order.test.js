// The bundled client coalesces the releases of one tick into one
// unsubscribe-batch frame, but never moves them behind a frame the application
// or the topic plane sends later in that tick. A message that makes the server
// subscribe the socket again (as a server-managed stream attach does) must
// arrive after the release it follows, or the late unsubscribe undoes it, and
// at the subscription cap a freed slot has to reach the server before the
// subscribe that uses it.

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../src/testing.js';
import { connectCore } from '../src/client.js';
import { withTopics } from '../src/client-topics.js';

async function until(predicate, what, ms = 3000) {
	const deadline = Date.now() + ms;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('timed out waiting for ' + what);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe('the bundled client keeps coalesced unsubscribes in wire order', () => {
	let server;
	let conn;
	let previous;
	afterEach(async () => {
		try { conn?.close(); } catch { /* closed */ }
		conn = null;
		if (previous !== undefined) globalThis.WebSocket = previous;
		previous = undefined;
		await server?.close();
		server = null;
	});

	/** Boot a server whose `rejoin` message subscribes the socket, and a recording client. */
	async function boot() {
		server = await createTestServer({
			handler: {
				message(ws, { data, platform }) {
					const msg = JSON.parse(Buffer.from(data).toString());
					if (msg.type === 'rejoin') platform.subscribe(ws, msg.topic);
				}
			}
		});
		const sent = [];
		previous = globalThis.WebSocket;
		globalThis.WebSocket = class extends WebSocket {
			constructor(url) {
				super(url);
				const send = this.send.bind(this);
				this.send = (data) => {
					if (typeof data === 'string') sent.push(JSON.parse(data));
					return send(data);
				};
			}
		};
		conn = withTopics(connectCore({ url: server.wsUrl }));
		await until(() => conn.baseEpochMs !== null, 'hello-ok');
		return sent;
	}

	const types = (sent) => sent.filter((f) => f.type !== 'hello').map((f) => f.type + ':' + (f.topic ?? f.topics?.join(',')));

	it('sends a held release before a message sent later in the same tick', async () => {
		const sent = await boot();
		const off = conn.on('room').subscribe(() => {});
		await until(() => server.platform.subscribers('room') === 1, 'the subscription');
		const before = sent.length;
		off();
		conn.send({ type: 'rejoin', topic: 'room' });
		await until(() => sent.length >= before + 2, 'both frames');
		expect(types(sent.slice(before))).toEqual(['unsubscribe:room', 'rejoin:room']);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(server.platform.subscribers('room')).toBe(1);
	});

	it('sends a release made in the same tick before the coalesced subscribe', async () => {
		const sent = await boot();
		const offA = conn.on('a').subscribe(() => {});
		await until(() => server.platform.subscribers('a') === 1, 'the first subscription');
		const before = sent.length;
		// The subscribe is queued first; the release still reaches the server first.
		const offB = conn.on('b').subscribe(() => {});
		offA();
		await until(() => server.platform.subscribers('b') === 1, 'the second subscription');
		expect(types(sent.slice(before))).toEqual(['unsubscribe:a', 'subscribe:b']);
		offB();
	});

	it('still coalesces releases with nothing sent between them', async () => {
		const sent = await boot();
		const offs = ['x', 'y', 'z'].map((topic) => conn.on(topic).subscribe(() => {}));
		await until(() => ['x', 'y', 'z'].every((topic) => server.platform.subscribers(topic) === 1), 'the subscriptions');
		const before = sent.length;
		for (const off of offs) off();
		await until(() => sent.length > before, 'the release');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(types(sent.slice(before))).toEqual(['unsubscribe-batch:x,y,z']);
	});
});
