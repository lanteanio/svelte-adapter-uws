// What the built server keeps for a connection that does nothing. Each of these
// is a few hundred bytes, for as long as the connection is open.

import { setFlagsFromString } from 'node:v8';
import { Script } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WS_PLATFORM, WS_SESSION_ID } from '../src/runtime/utils.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';

setFlagsFromString('--allow-natives-syntax');
/**
 * Whether V8 holds a string in one piece, not as a tree of the parts it was joined
 * from. The V8 of Node 22 cannot tell.
 * @type {((text: string) => boolean) | undefined}
 */
let inOnePiece;
try {
	inOnePiece = new Script('(text) => %StringIsFlat(text)').runInThisContext();
	inOnePiece(''); // Compiles it while the flag is on.
} catch { /* No such function. */ }
setFlagsFromString('--no-allow-natives-syntax');

describe.runIf(hasUWS && inOnePiece)('memory of a connection on the built server', () => {
	let server, connections, client;
	beforeAll(async () => {
		server = await startRealRuntime();
		connections = (await import(new URL('./fixture/' + variantOut('default') + '/handler/state.js', import.meta.url).href)).wsConnections;
	}, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { client?.close(); await server?.stop(); });

	it('tells a joined text from one in one piece', () => {
		const parts = ['first part ', 'second part'];
		const text = parts[0] + parts[1];
		expect(inOnePiece(text)).toBe(false);
		expect(inOnePiece(JSON.parse('"first part second part"'))).toBe(true);
	});

	it('keeps both ids in one piece', async () => {
		client = await connectRealClient(server.wsUrl);
		const [ws] = connections, user = ws.getUserData();
		const ids = [user[WS_SESSION_ID], user[WS_PLATFORM].requestId];
		// Before anything reads them: a regular expression joins them too.
		expect(ids.map(inOnePiece)).toEqual([true, true]);
		for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	});
});
