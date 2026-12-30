import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import WebSocket from 'ws';
import { startBrowserCoverage, stopBrowserCoverage } from './browser-coverage.js';
import { PROD_PORT } from './ports.js';

const PORT = PROD_PORT;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}/ws`;

// - Helpers ------------------------------------------------------------------

function connectWs(url = WS_URL) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url);
		ws.on('open', () => resolve(ws));
		ws.on('error', reject);
	});
}

function subscribe(ws, topic) {
	ws.send(JSON.stringify({ type: 'subscribe', topic }));
}

function waitFor(ws, predicate, timeoutMs = 5000) {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			ws.removeListener('message', handler);
			reject(new Error('Timed out waiting for message'));
		}, timeoutMs);

		function handler(raw) {
			const msg = JSON.parse(raw.toString());
			if (predicate(msg)) {
				clearTimeout(timeout);
				ws.removeListener('message', handler);
				resolve(msg);
			}
		}

		ws.on('message', handler);
	});
}

function collect(ws, durationMs = 1000) {
	return new Promise((resolve) => {
		const messages = [];

		function handler(raw) {
			messages.push(JSON.parse(raw.toString()));
		}

		ws.on('message', handler);
		setTimeout(() => {
			ws.removeListener('message', handler);
			resolve(messages);
		}, durationMs);
	});
}

const clipFile = new URL('../fixture/src/routes/media/clip.webm', import.meta.url);

// canPlayType can say "probably" without a decoder. Probe the known fixture
// in isolation so a bad response from the server cannot disable playback tests.
async function supportsClip(page) {
	const clip = await readFile(clipFile);
	expect(createHash('sha256').update(clip).digest('hex')).toBe('4c485e4c9f832e1df48defdb5e08ab309db20c7255cc924f1124472820a82fc7');
	return page.evaluate(async (data) => {
		const video = document.createElement('video');
		video.muted = true;
		video.preload = 'metadata';
		const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
		const url = URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }));
		try {
			return await new Promise((resolve, reject) => {
				video.onloadedmetadata = () => resolve(true);
				video.onerror = () => {
					if (video.error?.code === window.MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) resolve(false);
					else reject(new Error(`Fixture video failed: ${video.error?.message}`));
				};
				video.src = url;
				document.body.append(video);
			});
		} finally {
			video.remove();
			URL.revokeObjectURL(url);
		}
	}, clip.toString('base64'));
}

// - SSR & HTTP ---------------------------------------------------------------

test.describe('SSR and static files (production)', () => {
	test('renders the page with SSR data', async ({ request }) => {
		const res = await request.get('/');
		expect(res.status()).toBe(200);
		const html = await res.text();
		expect(html).toContain('hello from ssr');
	});

	test('serves static files with cache headers', async ({ request }) => {
		const res = await request.get('/test.txt');
		expect(res.status()).toBe(200);
		expect(await res.text()).toContain('static file content');
	});

	test('serves byte ranges of the video imported by a component', async ({ page, request }) => {
		const response = await request.get('/media');
		expect(response.status()).toBe(200);
		const src = await page.evaluate(html => new window.DOMParser().parseFromString(html, 'text/html')
			.querySelector('video[data-testid="clip"]').getAttribute('src'), await response.text());
		const url = new URL(src, response.url()).href;
		expect(new URL(url).pathname).toMatch(/^\/_app\/immutable\/assets\/clip\.[^/]+\.webm$/);
		const clip = await readFile(clipFile);
		const full = await request.get(url);
		expect(full.status()).toBe(200);
		expect(full.headers()['content-type']).toMatch(/^video\/webm\b/i);
		expect((await full.body()).equals(clip)).toBe(true);

		// WebKit can load the whole file first. Probe the built asset directly
		// so the browser's preloading and cache cannot hide a broken range.
		const get = (range) => request.get(url, { headers: { range, 'accept-encoding': 'identity' } });
		for (const [range, start, end] of [
			['bytes=0-1', 0, 1],
			['ByTeS=10-19', 10, 19],
			['BYTES=-32', clip.length - 32, clip.length - 1],
			['bytes=0-', 0, clip.length - 1],
			['bytes=25000-', 25000, clip.length - 1],
			['bytes=25000-' + '9'.repeat(310), 25000, clip.length - 1],
			['bytes=-' + '9'.repeat(310), 0, clip.length - 1]
		]) {
			const res = await get(range);
			expect(res.status(), range).toBe(206);
			expect(res.headers()['content-range']).toBe(`bytes ${start}-${end}/${clip.length}`);
			expect((await res.body()).equals(clip.subarray(start, end + 1)), range).toBe(true);
		}
		for (const range of ['bytes=bad', 'Bytes=1-0', 'BYTES=-0', 'bytes=0-1,4-5', `bytes=${clip.length}-`]) {
			const res = await get(range);
			expect(res.status(), range).toBe(200);
			expect(res.headers()['content-range']).toBeUndefined();
			expect((await res.body()).equals(clip), range).toBe(true);
		}
	});

	test('plays and seeks a video imported by a component', async ({ page }) => {
		test.skip(!await supportsClip(page), 'The browser cannot decode the local WebM fixture');
		await page.goto('/media');
		const reached = await page.getByTestId('clip').evaluate(async (video) => {
			const once = (name) => new Promise((resolve, reject) => {
				const fail = () => reject(new Error(`Video failed: ${video.error.message}`));
				if (video.error) return fail();
				video.addEventListener('error', fail, { once: true });
				video.addEventListener(name, () => {
					video.removeEventListener('error', fail);
					resolve();
				}, { once: true });
			});
			if (video.readyState < 1) await once('loadedmetadata');
			const seeked = once('seeked');
			video.currentTime = 15;
			await seeked;
			const at = video.currentTime;
			await video.play();
			do { await once('timeupdate'); } while (video.currentTime <= at && !video.ended);
			return { at, after: video.currentTime, error: video.error, duration: video.duration };
		});
		expect(reached.error).toBeNull();
		expect(reached.at).toBeCloseTo(15, 0);
		expect(reached.after).toBeGreaterThan(reached.at);
		expect(reached.duration).toBeCloseTo(20, 0);
	});

	test('returns 404 for missing routes', async ({ request }) => {
		const res = await request.get('/does-not-exist-at-all');
		expect(res.status()).toBe(404);
	});

	test('health check endpoint', async ({ request }) => {
		const res = await request.get('/healthz');
		expect(res.status()).toBe(200);
	});
});

// - WebSocket (Node.js ws client) --------------------------------------------

test.describe('WebSocket pub/sub (production)', () => {
	test('subscribe and receive published messages', async () => {
		const client = await connectWs();
		subscribe(client, 'test-topic');
		await new Promise((r) => setTimeout(r, 100));

		const trigger = await connectWs();

		const msg = await waitFor(client, (m) => m.event === 'connected');
		expect(msg.topic).toBe('test-topic');
		expect(msg.data.ts).toBeGreaterThan(0);

		trigger.close();
		client.close();
	});

	test('echo via custom message handler', async () => {
		const client = await connectWs();
		subscribe(client, 'test-topic');
		await new Promise((r) => setTimeout(r, 100));

		client.send(JSON.stringify({ type: 'echo', payload: 'prod echo' }));

		const msg = await waitFor(client, (m) => m.event === 'echo');
		expect(msg.data).toBe('prod echo');

		client.close();
	});

	test('broadcast reaches multiple subscribers', async () => {
		const c1 = await connectWs();
		const c2 = await connectWs();
		subscribe(c1, 'prod-broadcast');
		subscribe(c2, 'prod-broadcast');
		await new Promise((r) => setTimeout(r, 100));

		const sender = await connectWs();
		sender.send(JSON.stringify({
			type: 'broadcast',
			topic: 'prod-broadcast',
			event: 'ping',
			payload: 'pong'
		}));

		const [m1, m2] = await Promise.all([
			waitFor(c1, (m) => m.topic === 'prod-broadcast' && m.event === 'ping'),
			waitFor(c2, (m) => m.topic === 'prod-broadcast' && m.event === 'ping')
		]);

		expect(m1.data).toBe('pong');
		expect(m2.data).toBe('pong');

		sender.close();
		c1.close();
		c2.close();
	});

	test('unsubscribe stops delivery', async () => {
		const client = await connectWs();
		subscribe(client, 'unsub-prod');
		await new Promise((r) => setTimeout(r, 100));

		client.send(JSON.stringify({ type: 'unsubscribe', topic: 'unsub-prod' }));
		await new Promise((r) => setTimeout(r, 100));

		const sender = await connectWs();
		sender.send(JSON.stringify({
			type: 'broadcast',
			topic: 'unsub-prod',
			event: 'missed',
			payload: 'nope'
		}));

		const messages = await collect(client, 500);
		expect(messages.filter((m) => m.topic === 'unsub-prod')).toHaveLength(0);

		sender.close();
		client.close();
	});
});

// - Browser client -----------------------------------------------------------

test.describe('browser client.js (production)', () => {
	/** @type {any} */
	let cdpClient;

	test.beforeEach(async ({ page }) => {
		cdpClient = await startBrowserCoverage(page);
	});

	test.afterEach(async () => {
		if (cdpClient) {
			await stopBrowserCoverage(cdpClient);
			cdpClient = null;
		}
	});

	test('page loads and client connects', async ({ page }) => {
		await page.goto('/');
		const heading = page.locator('h1');
		await expect(heading).toHaveText('hello from ssr');

		const status = page.locator('#status');
		await expect(status).toHaveText('open', { timeout: 5000 });
	});

	test('client receives published messages', async ({ page }) => {
		await page.goto('/');
		await page.locator('#status').filter({ hasText: 'open' }).waitFor({ timeout: 5000 });

		const sender = await connectWs();
		await new Promise((r) => setTimeout(r, 200));
		sender.send(JSON.stringify({
			type: 'broadcast',
			topic: 'test-topic',
			event: 'prod-hello',
			payload: { from: 'node' }
		}));

		// The sender's own open hook publishes to this topic as well.
		const eventEl = page.locator('#event');
		await expect(eventEl).toContainText('"prod-hello"', { timeout: 5000 });

		const text = await eventEl.textContent();
		const parsed = JSON.parse(text);
		expect(parsed.topic).toBe('test-topic');
		expect(parsed.event).toBe('prod-hello');
		expect(parsed.data.from).toBe('node');

		sender.close();
	});
});
