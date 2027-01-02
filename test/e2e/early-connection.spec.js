// The browser half of test/early-connection-real.test.js: the script runs
// under the policy of the page, the client of the page takes the socket over,
// and the server sees one upgrade for a page with a connection and none for a
// page without.

import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixture } from './build-fixture.js';

const directory = path.dirname(fileURLToPath(import.meta.url));
let server, origin;

test.beforeAll(async () => {
	test.setTimeout(240000);
	const out = buildFixture('early');
	const port = await new Promise((resolve) => {
		const probe = createServer().listen(0, '127.0.0.1', () => {
			const address = /** @type {import('node:net').AddressInfo} */ (probe.address());
			probe.close(() => resolve(address.port));
		});
	});
	origin = `http://127.0.0.1:${port}`;
	server = spawn(process.execPath, [path.join(directory, 'variant-server.js'), String(port), out], { stdio: ['pipe', 'inherit', 'inherit'] });
	await expect.poll(() => fetch(origin + '/healthz').then((answer) => answer.status, () => 0), { timeout: 30000 }).toBe(200);
});

test.afterAll(() => { server?.stdin.end(); });

const sockets = async () => (await fetch(origin + '/early/upgrades')).json();

test.beforeEach(async ({ page }) => {
	await expect.poll(async () => (await sockets()).open).toBe(0);
	await page.addInitScript(() => {
		const Native = window.WebSocket;
		const made = /** @type {any} */ (window).made = [];
		window.WebSocket = class extends Native {
			constructor(url, protocols) {
				super(url, protocols);
				made.push(document.currentScript ? 'html' : 'client');
			}
		};
		/** @type {any} */ (window).blocked = [];
		document.addEventListener('securitypolicyviolation', (event) => /** @type {any} */ (window).blocked.push(event.violatedDirective));
	});
});

const made = (page) => page.evaluate(() => /** @type {any} */ (window).made);

async function hearsNews(page) {
	await expect(page.locator('#status')).toHaveText('open');
	await expect.poll(async () => {
		await fetch(origin + '/early/upgrades', { method: 'POST', headers: { origin } });
		return page.locator('#news').textContent();
	}).toBe('hello');
}

for (const route of ['/early', '/early/static']) {
	test(`${route} opens one socket, from its HTML`, async ({ page }) => {
		const before = (await sockets()).upgrades;
		await page.goto(origin + route);
		await hearsNews(page);
		expect(await made(page)).toEqual(['html']);
		expect(await page.evaluate(() => /** @type {any} */ (window).blocked)).toEqual([]);
		expect(await sockets()).toEqual({ upgrades: before + 1, open: 1 });
	});
}

test('a page opens nothing before it is asked to', async ({ page }) => {
	const before = (await sockets()).upgrades;
	await page.goto(origin + '/early/idle');
	await page.waitForLoadState('networkidle');
	expect((await sockets()).upgrades).toBe(before);
	await expect(async () => {
		await page.locator('button').click();
		expect(await made(page)).toEqual(['client']);
	}).toPass();
	await expect.poll(async () => (await sockets()).upgrades).toBe(before + 1);
});

test('a page whose modules fail closes the socket when it is left', async ({ page }) => {
	await page.route('**/*.js', (route) => route.abort());
	await page.goto(origin + '/early');
	await expect.poll(async () => (await sockets()).open).toBe(1);
	await page.goto(origin + '/early/nocsr');
	await expect.poll(async () => (await sockets()).open).toBe(0);
	expect(await made(page)).toEqual([]);
});

test('a page that comes back with the back button has one open socket', async ({ page }) => {
	await page.goto(origin + '/early');
	await hearsNews(page);
	await page.goto(origin + '/early/nocsr');
	await expect.poll(async () => (await sockets()).open).toBe(0);
	await page.goBack();
	await hearsNews(page);
	expect((await sockets()).open).toBe(1);
});
