// The hooks file that the WebSocketHandler declaration shows, run as it is
// written, with the client that joins its own topic.

import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const declaration = readFileSync(new URL('../src/index.d.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const example = /Shape of the user's WebSocket handler module\.[^]*?```js\n([^]*?)```/.exec(declaration)[1].replace(/^ \* ?/gm, '');

describe.each(serverSurfaces.filter(([surface]) => surface !== 'built production'))('the WebSocketHandler example on %s', (_surface, boot) => {
	let server;
	beforeAll(async () => {
		const setup = 'const validateSession = async (id) => id === "s1" ? { id: 7 } : null;\n';
		server = await boot(await import('data:text/javascript,' + encodeURIComponent(setup + example)));
	}, REAL_BOOT_BUDGET_MS);
	afterAll(() => server?.stop());

	it('lets a client join the topic of its own user and no other', async () => {
		const client = await connectRealClient(server.wsUrl, { headers: { cookie: 'session_id=s1' } });
		try {
			const answers = [];
			for (const [ref, topic] of ['user:7', 'user:8'].entries()) {
				client.ws.send(JSON.stringify({ type: 'subscribe', topic, ref }));
				answers.push(await client.waitFor((frame) => frame?.ref === ref, 3000).then((frame) => frame?.parsed));
			}
			expect(answers).toMatchObject([{ type: 'subscribed' }, { type: 'subscribe-denied', reason: 'FORBIDDEN' }]);
			server.platform.publish('user:7', 'notice', 'hi');
			expect(await client.waitFor((frame) => frame?.event === 'notice', 3000)).toMatchObject({ parsed: { topic: 'user:7', data: 'hi' } });
		} finally {
			client.close();
		}
	});
});
