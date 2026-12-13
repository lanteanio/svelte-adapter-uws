// What happens to the client's connection when the network drops, the tab goes
// to the background, the user leaves and comes back, or closes the page.
//
// The page talks to the built server through a TCP proxy owned by the test, so
// a lost connection is a real one: the sockets break and new ones are refused
// until the proxy lets them through again. Production server only, because
// Vite's own client reloads the page when its socket breaks, which would hide
// whether the adapter's client reconnected.

import net from 'node:net';
import { test, expect } from '@playwright/test';
import WebSocket from 'ws';

/** A TCP proxy whose connections can be cut, with the WebSocket ones told apart. */
async function startProxy(targetPort) {
	const pairs = new Set();
	const sockets = [];
	let reachable = true;
	const server = net.createServer((client) => {
		client.on('error', () => {});
		if (!reachable) {
			client.destroy();
			return;
		}
		const upstream = net.connect(targetPort, '127.0.0.1');
		upstream.on('error', () => client.destroy());
		const pair = { client, upstream };
		pairs.add(pair);
		client.once('data', (chunk) => {
			if (/\r\nupgrade: websocket\r\n/i.test(chunk.toString('latin1'))) {
				const entry = { closed: false };
				sockets.push(entry);
				client.once('close', () => { entry.closed = true; });
			}
		});
		client.on('close', () => { pairs.delete(pair); upstream.destroy(); });
		upstream.on('close', () => client.destroy());
		client.pipe(upstream);
		upstream.pipe(client);
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	return {
		url: `http://localhost:${server.address().port}`,
		/** Every WebSocket the page opened, oldest first. */
		sockets,
		cut() {
			reachable = false;
			for (const { client, upstream } of pairs) { client.destroy(); upstream.destroy(); }
		},
		restore() { reachable = true; },
		async close() {
			this.cut();
			await new Promise((resolve) => server.close(resolve));
		}
	};
}

let publisher;

/** Publish one event to the topic the page shows, straight to the server. The
 * socket stays open for the whole test: the fixture announces every socket that
 * closes on the same topic, which would replace the event on the page. */
function publish(event) {
	publisher.send(JSON.stringify({ type: 'broadcast', topic: 'test-topic', event, payload: {} }));
}

/** The page is live when it says so and shows an event published just now. */
async function expectLive(page, event, timeout = 20000) {
	await expect(page.locator('#status')).toHaveText('open', { timeout });
	// The status turns open before the server has taken the subscriptions back,
	// so publish again until one arrives.
	await expect(async () => {
		publish(event);
		await expect(page.locator('#event')).toContainText(`"${event}"`, { timeout: 500 });
	}).toPass({ timeout: 10000 });
}

/** Set the tab's visibility. Playwright pages always count as visible, so the
 * test states it and sends the event a browser sends on a tab change. */
function setHidden(page, hidden) {
	return page.evaluate((value) => {
		Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
		Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' });
		document.dispatchEvent(new Event('visibilitychange'));
	}, hidden);
}

let proxy;

test.beforeEach(async ({ baseURL }) => {
	proxy = await startProxy(Number(new URL(baseURL).port));
	publisher = new WebSocket(baseURL.replace(/^http/, 'ws') + '/ws');
	await new Promise((resolve, reject) => { publisher.once('open', resolve); publisher.once('error', reject); });
});

test.afterEach(async () => {
	publisher?.terminate();
	await proxy?.close();
});

test('reconnects and receives again after the connection was lost', async ({ page }) => {
	await page.goto(proxy.url);
	await expectLive(page, 'before-loss');
	await page.evaluate(() => { window.__samePage = true; });

	proxy.cut();
	await expect(page.locator('#status')).not.toHaveText('open', { timeout: 5000 });
	proxy.restore();

	await expectLive(page, 'after-loss');
	expect(await page.evaluate(() => window.__samePage), 'the page was reloaded instead of reconnecting').toBe(true);
	expect(proxy.sockets.length).toBeGreaterThanOrEqual(2);
});

test('a tab that lost its connection in the background is live again when shown', async ({ page }) => {
	await page.goto(proxy.url);
	await expectLive(page, 'before-hide');

	await setHidden(page, true);
	await expect(page.locator('#status')).toHaveText('suspended');
	proxy.cut();
	await expect(page.locator('#status')).not.toHaveText(/open|suspended/, { timeout: 5000 });
	proxy.restore();
	await setHidden(page, false);

	await expectLive(page, 'after-show');
});

test('a tab whose connection survived the background keeps that connection', async ({ page }) => {
	await page.goto(proxy.url);
	await expectLive(page, 'before-hide');

	await setHidden(page, true);
	await expect(page.locator('#status')).toHaveText('suspended');
	await setHidden(page, false);

	await expectLive(page, 'after-show');
	expect(proxy.sockets).toEqual([{ closed: false }]);
});

test('going back to the page connects it again', async ({ page }) => {
	await page.goto(proxy.url);
	await expectLive(page, 'before-leave');

	await page.goto(proxy.url + '/healthz');
	await expect.poll(() => proxy.sockets.every((socket) => socket.closed), { message: 'the connection stayed open after leaving the page' }).toBe(true);
	await page.goBack();

	await expectLive(page, 'after-back');
	expect(proxy.sockets.filter((socket) => !socket.closed)).toHaveLength(1);
});

test('closing the page closes its connection', async ({ page }) => {
	await page.goto(proxy.url);
	await expectLive(page, 'before-close');

	await page.close();
	await expect.poll(() => proxy.sockets, { timeout: 5000 }).toEqual([{ closed: true }]);
});
