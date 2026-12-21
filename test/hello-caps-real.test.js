import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const GLOBAL_UNKNOWN_CAP = 256;
const HELLO_WINDOW_CAP = 8;
const SOCKET_UNKNOWN_CAP = 8;

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('hello capability hardening on the built runtime', () => {
	let server;
	let state;

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		state = await import(pathToFileURL(path.join(fixtureDir, 'build', 'handler', 'state.js')).href);
	}, 30_000);

	afterAll(async () => { await server?.stop(); });

	it('bounds malformed, repeated and unique capability floods and releases them on close', async () => {
		const baseline = state.capCounts.unknownSize;
		const client = await connectRealClient(server.wsUrl);
		const helloOk = () => client.frames.filter(raw => raw.includes('"type":"hello-ok"')).length;
		try {
			for (let round = 0; round < HELLO_WINDOW_CAP; round++) {
				const caps = ['hello.ok:1'];
				for (let i = 0; i < SOCKET_UNKNOWN_CAP; i++) caps.push(`repeat-${round}-${i}`);
				client.send({ type: 'hello', wireRevision: 1, caps });
			}
			client.send({ type: 'hello', wireRevision: 1, caps: ['hello.ok:1', 'over-hello-rate'] });
			await expect.poll(helloOk).toBe(HELLO_WINDOW_CAP);
			await new Promise(resolve => setTimeout(resolve, 100));
			expect(helloOk()).toBe(HELLO_WINDOW_CAP);
			expect(state.capCounts.unknownSize - baseline).toBe(SOCKET_UNKNOWN_CAP);
			expect(state.capCounts.has('repeat-0-0')).toBe(false);
			expect(state.capCounts.has('repeat-7-0')).toBe(true);
			expect(state.capCounts.has('over-hello-rate')).toBe(false);
			expect(client.ws.readyState).toBe(client.ws.OPEN);
		} finally {
			client.close();
		}
		await expect.poll(() => state.capCounts.unknownSize).toBe(baseline);

		const malformed = await connectRealClient(server.wsUrl);
		const malformedCaps = [null, {}, 1, 'bad whitespace', 'x'.repeat(65), 'hello.ok:1'];
		for (let i = 0; i < 100; i++) malformedCaps.push(`malformed-${i}`);
		try {
			malformed.send({ type: 'hello', wireRevision: 1, caps: malformedCaps });
			await expect.poll(() => malformed.frames.some(raw => raw.includes('"type":"hello-ok"'))).toBe(true);
			for (let i = 0; i < 100; i++) {
				expect(state.capCounts.has(`malformed-${i}`)).toBe(i < SOCKET_UNKNOWN_CAP);
			}
			expect(state.capCounts.has('bad whitespace')).toBe(false);
			expect(state.capCounts.has('x'.repeat(65))).toBe(false);
			expect(malformed.ws.readyState).toBe(malformed.ws.OPEN);
		} finally {
			malformed.close();
		}
		await expect.poll(() => state.capCounts.unknownSize).toBe(baseline);

		const flood = [];
		try {
			for (let socket = 0; socket < 40; socket++) {
				const peer = await connectRealClient(server.wsUrl);
				flood.push(peer);
				const caps = ['hello.ok:1'];
				for (let i = 0; i < SOCKET_UNKNOWN_CAP; i++) caps.push(`global-${socket}-${i}`);
				peer.send({ type: 'hello', wireRevision: 1, caps });
				await expect.poll(() => peer.frames.some(raw => raw.includes('"type":"hello-ok"'))).toBe(true);
			}
			expect(state.capCounts.unknownSize).toBeLessThanOrEqual(GLOBAL_UNKNOWN_CAP);
			let retained = 0;
			for (let socket = 0; socket < 40; socket++) {
				for (let i = 0; i < SOCKET_UNKNOWN_CAP; i++) {
					if (state.capCounts.has(`global-${socket}-${i}`)) retained++;
				}
			}
			expect(retained).toBe(GLOBAL_UNKNOWN_CAP);
		} finally {
			for (const peer of flood) peer.close();
		}
		await expect.poll(() => state.capCounts.unknownSize).toBe(baseline);
	}, 30_000);
});
