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
		const pair = { client, upstream: null, isWs: false };
		pairs.add(pair);
		client.once('data', (chunk) => {
			const head = chunk.toString('latin1');
			if (head.startsWith('GET /__e2e-download ')) {
				client.end(
					'HTTP/1.1 200 OK\r\n' +
					'Content-Type: application/octet-stream\r\n' +
					'Content-Disposition: attachment; filename="report.txt"\r\n' +
					'Content-Length: 2\r\n' +
					'Connection: close\r\n\r\nok'
				);
				return;
			}
			const upstream = net.connect(targetPort, '127.0.0.1');
			pair.upstream = upstream;
			upstream.on('error', () => client.destroy());
			upstream.on('close', () => client.destroy());
			upstream.pipe(client);
			if (/\r\nupgrade: websocket\r\n/i.test(head)) {
				pair.isWs = true;
				const entry = { closed: false };
				sockets.push(entry);
				client.once('close', () => { entry.closed = true; });
			}
			upstream.write(chunk);
			client.pipe(upstream);
		});
		client.on('close', () => { pairs.delete(pair); pair.upstream?.destroy(); });
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		/** Every WebSocket the page opened, oldest first. */
		sockets,
		cut() {
			reachable = false;
			for (const { client, upstream } of pairs) { client.destroy(); upstream?.destroy(); }
		},
		dropHttp() {
			for (const pair of pairs) {
				if (!pair.isWs) { pair.client.destroy(); pair.upstream?.destroy(); }
			}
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
	const deadline = performance.now() + timeout;
	await expect(page.locator('#status')).toHaveText('open', { timeout });
	// The status turns open before the server has taken the subscriptions back,
	// so publish again until one arrives. Both checks share one deadline.
	await expect(async () => {
		publish(event);
		await expect(page.locator('#event')).toContainText(`"${event}"`, { timeout: 500 });
	}).toPass({ timeout: Math.max(1, Math.min(10000, deadline - performance.now())) });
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

// On Windows, Edge 159 crashes about a second after a download. The download gets
// a browser of its own, so that the crash cannot take the next test's browser.
const downloadTest = test.extend({
	page: async ({ playwright, browserName }, use) => {
		const browser = await playwright[browserName].launch();
		await use(await browser.newPage());
		await browser.close();
	}
});

downloadTest('clicking a plain download link keeps the page live without a 3-second reconnect pause', async ({ page }) => {
	await page.goto(proxy.url);
	await expectLive(page, 'before-download');
	await page.evaluate(() => {
		window.__samePage = true;
		const link = document.createElement('a');
		link.id = 'e2e-download-link';
		link.href = '/__e2e-download';
		link.setAttribute('data-sveltekit-reload', '');
		link.textContent = 'Download';
		document.body.appendChild(link);
	});

	// Drop idle HTTP keep-alive sockets so the browser opens a fresh connection
	// for /__e2e-download without disturbing the open WebSocket.
	proxy.dropHttp();
	const downloadPromise = page.waitForEvent('download');
	await page.click('#e2e-download-link');
	const download = await downloadPromise;
	expect(download.suggestedFilename()).toBe('report.txt');

	// Firefox drops the WebSocket with code 1001 on beforeunload even when the
	// navigation turns into a download; fast reconnect must bring the page back
	// to open well under the 2.25s minimum of the normal 3s backoff.
	await expectLive(page, 'after-download', 1500);
	expect(await page.evaluate(() => window.__samePage)).toBe(true);
});

test('closing the page closes its connection', async ({ page }) => {
	await page.goto(proxy.url);
	await expectLive(page, 'before-close');

	await page.close();
	await expect.poll(() => proxy.sockets, { timeout: 5000 }).toEqual([{ closed: true }]);
});
