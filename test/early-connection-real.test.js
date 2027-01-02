// Which pages of a real build open the connection from their HTML, and what
// the server sees of it. The browser half is test/e2e/early-connection.spec.js.

import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const EARLY = /<script>(try\{let n="svelte-adapter-uws\.early"[^<]*)<\/script>/;
const KEY = Symbol.for('svelte-adapter-uws.early');

(hasUWS ? describe : describe.skip)('a connection opened by the HTML of a real build', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime({ variant: 'early' }); }, 400000);
	afterAll(async () => { await server?.stop(); });

	const page = async (path) => {
		const response = await fetch(server.httpUrl + path);
		return { response, html: await response.text() };
	};
	const sockets = async () => (await fetch(server.httpUrl + '/early/upgrades')).json();

	it('is in a page that asks for the connection while it renders, each time it renders', async () => {
		for (let i = 0; i < 3; i++) expect((await page('/early')).html).toMatch(EARLY);
	});

	it.each([
		['only asks for it after a click', '/early/idle'],
		['connects with options that need the client', '/early/options'],
		['loads no client', '/early/nocsr']
	])('is not in a page that %s', async (_name, path) => {
		for (let i = 0; i < 3; i++) expect((await page(path)).html).not.toMatch(EARLY);
	});

	it('does not move to another page that renders at the same time', async () => {
		const paths = Array.from({ length: 60 }, (_, i) => i % 2 ? '/early' : '/early/idle');
		const found = await Promise.all(paths.map(async (path) => EARLY.test((await page(path)).html)));
		expect(found).toEqual(paths.map((path) => path === '/early'));
	});

	it('is in every answer of a render that several visitors share', async () => {
		// The first answer says that the next ones may be shared.
		await page('/early/shared');
		const answers = await Promise.all(Array.from({ length: 10 }, async () => (await page('/early/shared')).html));
		for (const html of answers) expect(html).toMatch(EARLY);
		// Each render has a nonce of its own.
		const nonces = answers.map((html) => html.match(/nonce="([^"]+)"/)[1]);
		expect(new Set(nonces).size).toBeLessThan(nonces.length);
	});

	it('is allowed by the policy of a rendered and of a prerendered page', async () => {
		const rendered = await page('/early');
		const prerendered = await page('/early/static');
		const source = `'sha256-${createHash('sha256').update(rendered.html.match(EARLY)[1]).digest('base64')}'`;
		const policy = rendered.response.headers.get('content-security-policy');
		expect(policy.match(/script-src [^;]*/)[0]).toContain(source);
		expect(policy.match(/script-src [^;]*/)[0]).toContain("'self'");
		expect(policy.match(/default-src [^;]*/)[0]).toBe("default-src 'self'");
		expect(prerendered.html).toMatch(EARLY);
		expect(prerendered.html.match(/http-equiv="content-security-policy" content="([^"]*)"/)[1]).toContain(source);
	});

	it('is one upgrade, which the client then uses', async () => {
		const before = await sockets();
		const { html } = await page('/early');
		const { protocol, host, origin } = new URL(server.httpUrl);
		const win = Object.assign(new EventTarget(), { location: { protocol, host, origin } });
		const saved = ['window', 'document', 'WebSocket'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
		Object.assign(globalThis, { window: win, document: Object.assign(new EventTarget(), { hidden: false }), WebSocket });
		// The server of this test runs in the same process and has its own use for the key.
		const report = globalThis[KEY];
		let connection;
		try {
			// A window is the global object of a browser; here it has to be told.
			// Its timer would outlive the test.
			new Function('window', 'location', 'sessionStorage', 'setTimeout', 'addEventListener', html.match(EARLY)[1])(win, win.location, {}, () => {}, win.addEventListener.bind(win));
			globalThis[KEY] = win[KEY];
			await expect.poll(async () => (await sockets()).upgrades).toBe(before.upgrades + 1);
			const client = await import('../src/client.js');
			connection = client.connect();
			const news = [];
			connection.on('early-news').subscribe((event) => { if (event) news.push(event.data); });
			await expect.poll(async () => {
				await fetch(server.httpUrl + '/early/upgrades', { method: 'POST', headers: { origin } });
				return news[0];
			}, { timeout: 10000 }).toBe('hello');
			expect(await sockets()).toEqual({ upgrades: before.upgrades + 1, open: before.open + 1 });
		} finally {
			connection?.close();
			globalThis[KEY] = report;
			for (const [name, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, name, descriptor);
				else delete globalThis[name];
			}
		}
		await expect.poll(async () => (await sockets()).open).toBe(before.open);
	});
});

(hasUWS ? describe : describe.skip)('a build without the early connection', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime({ variant: 'earlyoff' }); }, 400000);
	afterAll(async () => { await server?.stop(); });

	it('has it in no page', async () => {
		for (const path of ['/early', '/early/static']) {
			const response = await fetch(server.httpUrl + path);
			expect(response.status).toBe(200);
			expect(await response.text()).not.toMatch(EARLY);
		}
	});
});

(hasUWS ? describe : describe.skip)('a handler with authenticate()', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime(); }, 400000);
	afterAll(async () => { await server?.stop(); });

	it('leaves the connection to the client, which asks it first', async () => {
		expect(await (await fetch(server.httpUrl + '/early')).text()).not.toMatch(EARLY);
	});
});
