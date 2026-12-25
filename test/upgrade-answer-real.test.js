// What the handshake gets for each answer an upgrade hook can give, on every
// server surface. Only an object opens the connection.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { hasUWS, rawUpgrade, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import * as handler from './fixture/src/hooks.ws.upgrade-answers.js';

const empty = Object.keys(handler.empty);
const refused = ['false', 'async false', 'wrapped false'];
const accepted = ['object', 'user', 'wrapped object'];
const faulty = ['true', 'one', 'text', 'throw'];

// Each server gets a hook function of its own: the report is limited per hook.
const own = () => ({ upgrade: (ctx) => handler.upgrade(ctx), open: handler.open });

const boot = {
	async built() {
		const runtime = await startRealRuntime({ variant: 'upgradeanswers' });
		return { port: runtime.port, close: () => runtime.stop() };
	},
	async 'test server'() {
		const { createTestServer } = await import('../src/testing.js');
		const server = await createTestServer({ handler: own() });
		return { port: Number(new URL(server.wsUrl).port), close: () => server.close() };
	},
	async 'vite dev'() {
		const vite = await bootViteDev({ handler: own(), preserveHandler: true, pluginOptions: { allowedOrigins: '*' } });
		return { port: vite.port, close: vite.close };
	}
};

describe.each(Object.keys(boot))('an upgrade hook answer on %s', (surface) => {
	describe.skipIf(surface !== 'vite dev' && !hasUWS)('is read so that', () => {
		let server;
		/** @type {any[]} */
		const events = [];
		let dispose;

		beforeAll(async () => {
			dispose = setOperationalEventSink((record) => { events.push(record); });
			server = await boot[surface]();
		}, 400000);
		afterAll(async () => { await server?.close(); dispose?.(); });

		const status = async (name) => (await rawUpgrade(server.port, { 'x-answer': name, Origin: 'http://127.0.0.1:' + server.port })).status;
		const emptyAnswerEvents = () => events.filter((record) => record.dataClass === 'operational' && record.event === 'runtime.websocket-upgrade.failed');

		// First, so that the one line a minute is still unspent for the next test.
		it('false refuses with 401 and reports nothing', async () => {
			for (const name of refused) expect(await status(name), name).toBe('401');
			expect(emptyAnswerEvents()).toEqual([]);
		});

		it('null, undefined, 0, NaN and an empty string refuse with 401, bare, awaited and inside upgradeResponse()', async () => {
			for (const name of empty) expect(await status(name), name).toBe('401');
		});

		it('an empty answer is reported once a minute, by its type and with the answers that work', async () => {
			const reports = emptyAnswerEvents();
			expect(reports).toHaveLength(1);
			expect(reports[0].attributes.errorId).toBe('ADAPTER-ERR-UPGRADE-HOOK');
			expect(reports[0].message).toContain('It returned null');
			expect(reports[0].message).toContain('{} for a visitor without user data');
			expect(reports[0].message).toContain('false to refuse');
		});

		it('an object accepts, bare and inside upgradeResponse()', async () => {
			for (const name of accepted) expect(await status(name), name).toBe('101');
		});

		it('true, a number, text and a throw still answer 500', async () => {
			for (const name of faulty) expect(await status(name), name).toBe('500');
		});
	});
});
