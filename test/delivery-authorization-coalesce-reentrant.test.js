import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { hasUWS, connectRealClient } from './helpers/real-runtime.js';

function application() {
	let release;
	const held = new Promise(resolve => { release = resolve; });
	const app = { release };
	app.handler = {
		open(ws) { app.socket = ws; },
		init({ platform }) {
			app.platform = platform;
			platform.authorizeDelivery((ws, delivery) => {
				if (delivery.event === 'block') return held;
				if (delivery.event === 'latest' && delivery.data === 1) {
					platform.sendCoalesced(ws, { key: 'k', topic: 'scan', event: 'latest', data: 2 });
				}
				return true;
			});
		}
	};
	return app;
}

async function exercise(url, app) {
	const client = await connectRealClient(url);
	try {
		expect(await client.waitFor(frame => frame?.type === 'welcome', 3000)).not.toBeNull();
		app.platform.send(app.socket, 'scan', 'block', 0);
		app.platform.sendCoalesced(app.socket, { key: 'k', topic: 'scan', event: 'latest', data: 1 });
		app.release(true);
		expect(await client.waitFor(frame => frame?.event === 'latest' && frame.data === 2, 3000)).not.toBeNull();
		expect(client.frames.map(raw => JSON.parse(raw)).filter(frame => frame.event === 'block' || frame.event === 'latest')
			.map(frame => [frame.event, frame.data])).toEqual([['block', 0], ['latest', 1], ['latest', 2]]);
	} finally { client.close(); }
}

(hasUWS ? describe : describe.skip)('coalescing during authorization on the test server', () => {
	it('retains a newer same-key value offered while the previous value is decided', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const app = application();
		const server = await createTestServer({ handler: app.handler });
		try { await exercise(server.wsUrl, app); } finally { await server.close(); }
	});
});

describe('coalescing during authorization on the Vite server', () => {
	it('retains a newer same-key value offered while the previous value is decided', async () => {
		const { default: uws } = await import('../src/vite.js');
		const app = application();
		const httpServer = createServer();
		await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
		try {
			const plugin = uws({ allowedOrigins: '*', handler: '/virtual-ws-handler' });
			await plugin.configureServer({
				httpServer, middlewares: { stack: [], use() {} },
				config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
				async ssrLoadModule() { return { default: app.handler, ...app.handler }; }
			});
			await exercise('ws://127.0.0.1:' + httpServer.address().port + '/ws', app);
		} finally { await new Promise(resolve => httpServer.close(resolve)); }
	});
});
