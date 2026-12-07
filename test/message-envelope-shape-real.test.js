// What `MessageContext.msg` carries, driven through the BUILT runtime.
//
// `msg` is the control envelope the adapter already parsed, handed to the app
// hook so plugin dispatchers (svelte-realtime's `onJsonMessage`) don't re-run
// TextDecoder + JSON.parse on every frame. `index.d.ts` declares it undefined
// when the parsed value "was not a plain object (null / array / primitive)".
//
// The array is the shape that check can silently admit, because `typeof [] ===
// 'object'`: an array frame parses, passes an object test that does not name
// arrays, matches no control type (`type` is undefined on an array) and lands
// on the app hook as an envelope the declared contract says cannot arrive.
// `src/testing.js` and `src/vite.js` name the array; production has to as well,
// or an app sees one envelope shape in dev and another in production.
//
// Both arms run on ONE connection and carry a nonce, because `waitFor` scans
// the whole frame history and the second probe would otherwise read the first
// probe's answer back.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

describeUWS('the pre-parsed envelope handed to the app message hook', () => {
	/** @type {Awaited<ReturnType<typeof startRealRuntime>> | null} */
	let server = null;

	beforeAll(async () => {
		server = await startRealRuntime();
	}, 400000);

	afterAll(async () => {
		if (server) await server.stop();
	});

	it('is absent for a JSON array and non-control frames and present for an object envelope beginning {"type":', async () => {
		const client = await connectRealClient(server.wsUrl);
		try {
			// A JSON array never matches the 8-byte `{"type":` control-frame
			// prefix even when byte[3] is 'y', so it reaches the app hook as
			// raw bytes with no pre-parsed envelope at any size.
			client.send('[{"y":1,"nonce":"array"}]');
			const asArray = await client.waitFor(
				(parsed) => parsed?.event === 'envelope-shape' && parsed?.data?.nonce === 'array',
				2000
			);
			expect(asArray, 'the array frame must still reach the app hook as raw bytes').not.toBeNull();
			expect(
				asArray.parsed.data.present,
				'an array must not arrive as a pre-parsed envelope'
			).toBe(false);

			// Oversized frames whose byte[3] is 'y' but do NOT begin `{"type":`
			// must NOT be rejected with CONTROL_FRAME_TOO_LARGE; they must reach
			// the app hook intact as raw bytes.
			client.send(`[{"y":1,"nonce":"oversized-array","pad":"${'x'.repeat(9000)}"}]`);
			const oversizedArray = await client.waitFor(
				(parsed) => parsed?.event === 'envelope-shape' && parsed?.data?.nonce === 'oversized-array',
				2000
			);
			expect(oversizedArray, 'oversized JSON array must reach the app hook').not.toBeNull();
			expect(oversizedArray.parsed.data.present).toBe(false);

			client.send(`{"sync":1,"type":"envelope-shape-probe","nonce":"oversized-sync","pad":"${'x'.repeat(9000)}"}`);
			const oversizedSync = await client.waitFor(
				(parsed) => parsed?.event === 'envelope-shape' && parsed?.data?.nonce === 'oversized-sync',
				2000
			);
			expect(oversizedSync, 'oversized {"sync":...} frame must reach the app hook').not.toBeNull();
			expect(oversizedSync.parsed.data.present).toBe(false);

			// The control arm: compact `{"type":` under 8192 bytes reaches the
			// app hook pre-parsed when no core control type claims it.
			client.send('{"type":"envelope-shape-probe","nonce":"object"}');
			const asObject = await client.waitFor(
				(parsed) => parsed?.event === 'envelope-shape' && parsed?.data?.nonce === 'object',
				2000
			);
			expect(asObject, 'the object frame must reach the app hook').not.toBeNull();
			expect(
				asObject.parsed.data.present,
				'an object envelope no control type claims still arrives pre-parsed'
			).toBe(true);
			expect(asObject.parsed.data.isArray).toBe(false);

			// A real control-shaped frame (`{"type":`) over 8192 bytes IS
			// rejected with CONTROL_FRAME_TOO_LARGE and never reaches the app hook.
			client.send(`{"type":"envelope-shape-probe","nonce":"oversized-control","pad":"${'x'.repeat(9000)}"}`);
			const refused = await client.waitFor(
				(parsed) => parsed?.type === 'error' && parsed?.code === 'CONTROL_FRAME_TOO_LARGE',
				2000
			);
			expect(refused, 'an oversized {"type": frame must be rejected').not.toBeNull();
			expect(refused.parsed.size).toBeGreaterThan(8192);
		} finally {
			client.close();
		}
	});
});
