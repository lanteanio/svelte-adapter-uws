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
	const probes = [];
	let refused = 0;
	let rootUpgrades = 0;
	let rejectUpgrade = false;
	let stall = false;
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
			if (head.startsWith('HEAD ')) {
				probes.push(head);
				// Leave the second probe unanswered to exercise its deadline.
				if (stall || probes.length === 2) {
					pair.pendingProbe = stall;
					return;
				}
				client.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
				return;
			}
			if (rejectUpgrade && /\r\nupgrade: websocket\r\n/i.test(head)) {
				refused++;
				client.destroy();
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
			// The fixture listens on /ws. Forward root upgrades there without
			// changing the URL used by the browser or the initial page request.
			const root = pair.isWs && head.startsWith('GET / ');
			if (root) rootUpgrades++;
			upstream.write(root
				? Buffer.concat([Buffer.from('GET /ws '), chunk.subarray(6)])
				: chunk);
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
		sockets, probes,
		get refused() { return refused; },
		get rootUpgrades() { return rootUpgrades; },
		refuseUpgrades(stallProbes = false) {
			stall = stallProbes;
			this.dropHttp();
			rejectUpgrade = true;
			for (const { client, isWs } of pairs) if (isWs) client.destroy();
		},
		cut() {
			reachable = false;
			for (const { client, upstream } of pairs) { client.destroy(); upstream?.destroy(); }
		},
		dropHttp() {
			for (const pair of pairs) {
				if (!pair.isWs) { pair.client.destroy(); pair.upstream?.destroy(); }
			}
		},
		restore() {
			reachable = true;
			rejectUpgrade = stall = false;
			// Late answers from expired requests must not open another socket.
			for (const { client, pendingProbe } of pairs) {
				if (pendingProbe) client.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
			}
		},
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

test('only Firefox probes a failed same-origin handshake and a stalled probe cannot block recovery', async ({ page, browserName }) => {
	await page.addInitScript(() => {
		window.__retryOptions = { path: '/ws?private=1', reconnectInterval: 100, maxReconnectInterval: 200 };
	});
	await page.context().addCookies([{ name: 'private', value: '1', url: proxy.url }]);
	await page.goto(proxy.url);
	await expectLive(page, 'initial');
	expect(proxy.probes).toHaveLength(0);

	proxy.refuseUpgrades();
	await expect.poll(() => proxy.refused).toBeGreaterThanOrEqual(2);
	if (browserName === 'firefox') {
		await expect.poll(() => proxy.probes.length).toBe(2);
		for (const request of proxy.probes) {
			expect(request).toMatch(/^HEAD \/healthz HTTP/);
			expect(request).not.toMatch(/private|cookie:|referer:/i);
		}
	}
	proxy.restore();
	await expectLive(page, 'after-refusal', 5000);
	expect(proxy.probes).toHaveLength(browserName === 'firefox' ? 2 : 0);
});

test('a full same-origin socket URL without a path recovers like the default endpoint', async ({ page, browserName }) => {
	await page.addInitScript(() => {
		window.__retryOptions = { url: location.origin.replace(/^http/, 'ws'), reconnectInterval: 100, maxReconnectInterval: 200 };
	});
	await page.goto(proxy.url);
	await expectLive(page, 'initial-root');
	expect(proxy.rootUpgrades).toBe(1);
	expect(proxy.probes).toHaveLength(0);
	proxy.refuseUpgrades();
	await expect.poll(() => proxy.refused).toBeGreaterThanOrEqual(2);
	proxy.restore();
	await expectLive(page, 'root-reconnected', 5000);
	expect(proxy.rootUpgrades).toBe(2);
	if (browserName === 'firefox') expect(proxy.probes.length).toBeGreaterThan(0);
	else expect(proxy.probes).toHaveLength(0);
});

test('Firefox retries the socket when fetch is unavailable', async ({ page, browserName }) => {
	test.skip(browserName !== 'firefox', 'Only Firefox probes a failed handshake');
	await page.addInitScript(() => {
		window.__retryOptions = { reconnectInterval: 100, maxReconnectInterval: 200 };
	});
	await page.goto(proxy.url);
	await expectLive(page, 'initial');
	await page.evaluate(() => { delete window.fetch; });
	proxy.refuseUpgrades();
	await expect.poll(() => proxy.refused, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
	proxy.restore();
	await expectLive(page, 'without-fetch', 5000);
	expect(proxy.probes).toHaveLength(0);
});

test('Firefox keeps checking reachability when a different request is blocked', async ({ page, browserName }) => {
	test.skip(browserName !== 'firefox', 'Only Firefox probes a failed handshake');
	await page.addInitScript(() => {
		window.__retryOptions = { reconnectInterval: 100, maxReconnectInterval: 200 };
	});
	await page.goto(proxy.url);
	await expectLive(page, 'initial');
	proxy.refuseUpgrades(true);
	await expect.poll(() => proxy.probes.length).toBeGreaterThan(0);
	await page.evaluate(async () => {
		const policy = document.createElement('meta');
		policy.httpEquiv = 'Content-Security-Policy';
		policy.content = 'connect-src ' + location.origin.replace(/^http/, 'ws') + ' ' + location.origin + '/healthz';
		document.head.append(policy);
		const blocked = new Promise(resolve => document.addEventListener('securitypolicyviolation', event => {
			if (event.blockedURI === location.origin + '/other') resolve();
		}));
		await fetch('/other').catch(() => {});
		await blocked;
	});
	const before = proxy.probes.length;
	await expect.poll(() => proxy.probes.length).toBeGreaterThan(before);
	proxy.restore();
	await expectLive(page, 'still-checking', 5000);
});

test('Firefox keeps retrying the socket when the page disallows the optional HTTP check', async ({ page, browserName }) => {
	test.skip(browserName !== 'firefox', 'Only Firefox probes a failed handshake');
	await page.addInitScript(() => {
		window.__retryOptions = { reconnectInterval: 100, maxReconnectInterval: 200 };
	});
	await page.goto(proxy.url);
	await expectLive(page, 'initial');
	await page.evaluate(() => {
		const policy = document.createElement('meta');
		policy.httpEquiv = 'Content-Security-Policy';
		policy.content = 'connect-src ' + location.origin.replace(/^http/, 'ws');
		document.head.append(policy);
		window.__blockedChecks = 0;
		document.addEventListener('securitypolicyviolation', event => {
			if (event.blockedURI === location.origin + '/healthz') window.__blockedChecks++;
		});
	});
	proxy.refuseUpgrades();
	await expect.poll(() => page.evaluate(() => window.__blockedChecks)).toBeGreaterThan(0);
	// The browser refused the HTTP request. A later socket retry must
	// still reach the listener without waiting for the probe deadline.
	await expect.poll(() => proxy.refused, { timeout: 5000 }).toBeGreaterThanOrEqual(2);
	proxy.restore();
	await expectLive(page, 'socket-only', 5000);
	expect(await page.evaluate(() => window.__blockedChecks)).toBe(1);
	expect(proxy.probes).toHaveLength(0);
});

test('repeated slow probes do not queue a Firefox socket after every deadline', async ({ page, browserName }) => {
	test.skip(browserName !== 'firefox', 'Only Firefox probes a failed handshake');
	await page.addInitScript(() => {
		// Forward real requests through a wrapper that drops the abort signal.
		const request = window.fetch.bind(window);
		window.fetch = (input, init) => request(input, { ...init, signal: undefined });
		window.__retryOptions = { reconnectInterval: 100, maxReconnectInterval: 200 };
	});
	await page.goto(proxy.url);
	await expectLive(page, 'initial');
	proxy.refuseUpgrades(true);
	// The first stalled probe lets one socket through. A slow connection
	// refusal must not keep adding to the browser's own handshake backoff.
	await expect.poll(() => proxy.probes.length, { timeout: 10000 }).toBeGreaterThanOrEqual(3);
	expect(proxy.refused).toBe(2);
	proxy.restore();
	await expectLive(page, 'after-slow-probes', 5000);
	expect(proxy.sockets).toHaveLength(2);
});

for (const last of [false, true]) {
	test(last ? 'Firefox dials directly on the last allowed retry' : 'Firefox dials directly after the probe window expires', async ({ page, browserName }) => {
		test.skip(browserName !== 'firefox', 'Only Firefox probes a failed handshake');
		// With the full 25% jitter, even the earliest 40 s retry starts at 30 s.
		// Use a real deadline so both the browser and the client advance together.
		if (!last) test.setTimeout(65000);
		await page.addInitScript(last => {
			window.__retryOptions = last
				? { reconnectInterval: 1000, maxReconnectAttempts: 1 }
				: { reconnectInterval: 40000 };
		}, last);
		// A browser can reuse the navigation's connection without opening a new
		// one at the proxy, so inspect its requests as well.
		const probes = [];
		page.on('request', request => { if (request.method() === 'HEAD') probes.push(request.url()); });
		proxy.refuseUpgrades();
		await page.goto(proxy.url);
		await expect.poll(() => proxy.refused).toBe(1);
		proxy.restore();
		await expectLive(page, 'direct-retry', last ? 5000 : 55000);
		expect(probes).toEqual([]);
		expect(proxy.probes).toHaveLength(0);
	});
}

test('a different socket origin retries directly after a handshake failure', async ({ page, baseURL }) => {
	await page.addInitScript(url => {
		window.__retryOptions = { url, reconnectInterval: 100, maxReconnectInterval: 200 };
	}, proxy.url.replace(/^http/, 'ws') + '/ws');
	const probes = [];
	page.on('request', request => { if (request.method() === 'HEAD') probes.push(request.url()); });
	await page.goto(baseURL);
	await expectLive(page, 'across-origins');
	proxy.refuseUpgrades();
	await expect.poll(() => proxy.refused).toBeGreaterThanOrEqual(2);
	proxy.restore();
	await expectLive(page, 'across-origins-again', 5000);
	expect(probes).toEqual([]);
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
