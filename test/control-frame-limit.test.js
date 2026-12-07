import { describe, it, expect, afterEach } from 'vitest';

let uWS;
try {
	uWS = (await import('uWebSockets.js')).default;
} catch {
	uWS = null;
}

const describeUWS = uWS ? describe : describe.skip;

let server;

async function connectClient(url) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const messages = [];
	ws.on('message', (data, isBinary) => {
		if (isBinary) { messages.push({ binary: data }); return; }
		messages.push(JSON.parse(data.toString()));
	});
	await new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	return { ws, messages };
}

const tick = () => new Promise(r => setTimeout(r, 40));

// Build a control-SHAPED text frame (begins `{"type":`) of at least `size`
// bytes by padding an extra field. The pad content is irrelevant: the server
// rejects on size + prefix alone, without parsing.
function oversizedControlFrame(size) {
	const head = '{"type":"subscribe","topic":"chat","ref":1,"pad":"';
	const tail = '"}';
	const pad = 'x'.repeat(Math.max(0, size - head.length - tail.length));
	return head + pad + tail;
}

// Build a data-event SHAPED text frame (begins `{"topic":`).
function oversizedDataFrame(size) {
	const head = '{"topic":"chat","event":"e","data":"';
	const tail = '"}';
	const pad = 'x'.repeat(Math.max(0, size - head.length - tail.length));
	return head + pad + tail;
}

describeUWS('control-frame size ceiling reject', () => {
	afterEach(async () => {
		await server?.close();
		server = null;
	});

	it('rejects an oversized control-shaped frame with CONTROL_FRAME_TOO_LARGE and does not deliver it', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const appReceived = [];
		server = await createTestServer({
			handler: {
				message(_ws, ctx) { appReceived.push(ctx); }
			}
		});

		const { ws, messages } = await connectClient(server.wsUrl);
		await tick();
		const frame = oversizedControlFrame(9000);
		expect(frame.length).toBeGreaterThanOrEqual(8192);
		expect(frame.startsWith('{"type":')).toBe(true);
		ws.send(frame);
		await tick();

		const err = messages.find(m => m.type === 'error');
		expect(err).toBeDefined();
		expect(err.code).toBe('CONTROL_FRAME_TOO_LARGE');
		expect(err.limit).toBe(8192);
		// The offending frame's byte length rides along: the frame was
		// rejected without parsing, so no ref can be echoed and the size is
		// what identifies which frame overflowed.
		expect(err.size).toBe(Buffer.byteLength(frame));
		// The rejected frame must NOT reach the application message hook.
		expect(appReceived.length).toBe(0);

		ws.close();
	});

	it('counts the CONTROL_FRAME_TOO_LARGE reject in the connection outbound totals', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const { controlFrameTooLargeFrame } = await import('../src/runtime/wire.js');
		const closes = [];
		server = await createTestServer({
			handler: { close(_ws, ctx) { closes.push(ctx); } }
		});

		async function runConn(sendOversized) {
			const { ws } = await connectClient(server.wsUrl);
			await tick();
			if (sendOversized) {
				ws.send(oversizedControlFrame(9000));
				await tick();
			}
			ws.close();
			await new Promise(res => ws.on('close', res));
			await tick();
		}

		await runConn(false); // baseline: welcome only
		await runConn(true);  // welcome + CONTROL_FRAME_TOO_LARGE reject

		const [ctrl, rej] = closes;
		const rejectLen = controlFrameTooLargeFrame(Buffer.byteLength(oversizedControlFrame(9000))).length;
		// The reject is outbound traffic: it adds exactly one message and its bytes
		// to the connection totals. The delta would be 0 if the reject bypassed the
		// outbound counter, as it did before it was made symmetric with the other
		// control-demux sends (welcome / lease-ok / resumed / ingress-ok / denied).
		expect(rej.messagesOut - ctrl.messagesOut).toBe(1);
		expect(rej.bytesOut - ctrl.bytesOut).toBe(rejectLen);
	});

	it('does not reject a data-event-shaped frame over the ceiling; it falls through to the app hook', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const appReceived = [];
		server = await createTestServer({
			handler: {
				message(_ws, ctx) { appReceived.push(ctx); }
			}
		});

		const { ws, messages } = await connectClient(server.wsUrl);
		await tick();
		const frame = oversizedDataFrame(9000);
		expect(frame.startsWith('{"topic":')).toBe(true);
		ws.send(frame);
		await tick();

		expect(messages.find(m => m.type === 'error')).toBeUndefined();
		// A large user data-event frame is not control-shaped: it reaches the app.
		expect(appReceived.length).toBe(1);
		expect(appReceived[0].msg).toBeUndefined();

		ws.close();
	});

	it('acks a control frame just under the ceiling normally (no error)', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({});

		const { ws, messages } = await connectClient(server.wsUrl);
		await tick();
		// A normal small subscribe is well under 8192 bytes.
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'chat', ref: 7 }));
		await tick();

		expect(messages.find(m => m.type === 'error')).toBeUndefined();
		const ack = messages.find(m => m.type === 'subscribed' && m.topic === 'chat');
		expect(ack).toBeDefined();
		expect(ack.ref).toBe(7);

		ws.close();
	});

	it('delivers >=8 KiB application JSON frames whose 4th byte is y or whose key starts with type without rejecting them', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const { isControlFramePrefix } = await import('../src/runtime/wire.js');
		const pad = 'x'.repeat(9000);
		const falsePositives = [
			`{"sync":"${pad}"}`,
			`{"system":"${pad}"}`,
			`{"myData":"${pad}"}`,
			`{"byte":"${pad}"}`,
			`{"types":"${pad}"}`,
			`{"typescript":"${pad}"}`,
			`{"typeId":"${pad}"}`,
			`["xy${pad}"]`,
			`[{"y":1,"pad":"${pad}"}]`,
			`{ "type":"subscribe","pad":"${pad}"}`,
			`{"type" :"subscribe","pad":"${pad}"}`
		];
		for (const sample of falsePositives) {
			expect(isControlFramePrefix(Buffer.from(sample, 'utf8')), sample.slice(0, 24)).toBe(false);
		}
		expect(isControlFramePrefix(Buffer.from('{"type":', 'utf8'))).toBe(true);
		expect(isControlFramePrefix(Buffer.from('{"type"', 'utf8'))).toBe(false);
		for (let len = 0; len <= 6; len++) {
			expect(isControlFramePrefix(Buffer.from('{"type":'.slice(0, len), 'utf8'))).toBe(false);
		}
		// Non-zero byteOffset Uint8Array view and truncated 7-byte view over a longer backing buffer.
		const backing = Buffer.from('XX{"type":"ok"}', 'utf8');
		expect(isControlFramePrefix(new Uint8Array(backing.buffer, backing.byteOffset + 2, 8))).toBe(true);
		expect(isControlFramePrefix(new Uint8Array(backing.buffer, backing.byteOffset + 2, 7))).toBe(false);
		// UTF-8 BOM before {"type": must not match.
		expect(isControlFramePrefix(Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x22, 0x74, 0x79, 0x70, 0x65, 0x22, 0x3a))).toBe(false);

		const appReceived = [];
		server = await createTestServer({
			handler: {
				message(_ws, ctx) {
					appReceived.push({ text: Buffer.from(ctx.data).toString('utf8'), msg: ctx.msg });
				}
			}
		});

		const { ws, messages } = await connectClient(server.wsUrl);
		await tick();
		for (const sample of falsePositives) {
			expect(Buffer.byteLength(sample, 'utf8')).toBeGreaterThanOrEqual(8192);
			ws.send(sample);
		}
		// Also verify small {"sync":1} is never JSON-parsed on the control hot path.
		ws.send('{"sync":1}');
		await expect.poll(() => appReceived.length, { timeout: 2000 }).toBe(falsePositives.length + 1);
		expect(messages.filter((m) => m.type === 'error')).toEqual([]);
		for (let i = 0; i < falsePositives.length; i++) {
			expect(appReceived[i].text).toBe(falsePositives[i]);
			expect(appReceived[i].msg).toBeUndefined();
		}
		expect(appReceived[falsePositives.length]).toEqual({ text: '{"sync":1}', msg: undefined });
		ws.close();
	});
});
