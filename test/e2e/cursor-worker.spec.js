// Real-browser proof of the cursor canvas pipeline, against both the vite
// dev server and the production build (the two bundler paths the worker
// chunk must survive). What only a browser can verify:
//
//   - `new Worker(new URL('./cursor-worker.js', import.meta.url))` resolves
//     and boots through the consumer's bundler from the linked package;
//   - the OffscreenCanvas transfer + the worker's second WebSocket handshake
//     work end-to-end against the app's real endpoint;
//   - remote movers driven over a raw socket reach the worker (decode ->
//     state -> paint) and surface on the main thread ONLY via the thinned
//     feed;
//   - the page's main thread stays free of cursor-attributable long tasks
//     while the stream is live.

import { test, expect } from '@playwright/test';
import { mover } from './cursor-mover.js';

async function openCursorPage(page) {
	const [worker] = await Promise.all([page.waitForEvent('worker'), page.goto('/cursors')]);
	await expect(page.locator('#mounted')).toHaveText('true');
	expect(worker.url()).toContain('cursor-worker');
	return worker;
}

test('canvas mount boots the render worker and remote movers paint without touching the main thread', async ({ page, baseURL }) => {
	test.setTimeout(60000);
	await page.addInitScript(() => {
		window.__longTasks = 0;
		try {
			new PerformanceObserver((list) => { window.__longTasks += list.getEntries().length; })
				.observe({ type: 'longtask', buffered: false });
		} catch { /* longtask unsupported: counter stays 0 */ }
	});

	const worker = await openCursorPage(page);

	const blank = await page.locator('#cursor-canvas').screenshot();

	// Reset the long-task counter after load/compile noise; measure only the
	// streaming window.
	await page.evaluate(() => { window.__longTasks = 0; });

	const m = await mover(baseURL, 'e2e-board');
	for (let i = 0; i < 30; i++) {
		m.move(40 + i * 8, 60 + (i % 5) * 20);
		await page.waitForTimeout(16);
	}

	// The thinned feed is the only main-thread surface of the stream; one
	// remote mover must appear on it.
	try {
		await expect(page.locator('#feed-size')).toHaveText('1', { timeout: 5000 });
	} catch (err) {
		const dbg = await worker.evaluate(() => {
			const d = globalThis.__cursorWorkerDebug;
			return d ? {
				phase: d.phase, topic: d.topic, url: d.url, wsReadyState: d.wsReadyState,
				reconnectAttempts: d.reconnectAttempts, positions: d.positions,
				users: d.users, wireIds: d.wireIds, hasRect: d.hasRect, lastVisible: d.lastVisible
			} : null;
		}).catch(() => 'worker.evaluate failed');
		console.log('[cursor-worker debug]', JSON.stringify(dbg));
		throw err;
	}
	const feed = await page.evaluate(() => window.__cursorFeed);
	expect(feed).toHaveLength(1);
	expect(feed[0][1].user).toEqual({ name: 'anon' });
	expect(typeof feed[0][1].data.x).toBe('number');

	// Pixels changed: the painted frame differs from the blank canvas.
	const painted = await page.locator('#cursor-canvas').screenshot();
	expect(painted.equals(blank)).toBe(false);

	// No cursor-attributable main-thread long tasks during the stream.
	const longTasks = await page.evaluate(() => window.__longTasks);
	expect(longTasks).toBeLessThanOrEqual(1);

	m.ws.close();
});

test('loads the main-thread fallback and paints when workers are unavailable', async ({ page, baseURL }) => {
	await page.addInitScript(() => { delete globalThis.Worker; });
	await page.goto('/cursors');
	await expect(page.locator('#mounted')).toHaveText('true');

	const m = await mover(baseURL, 'e2e-board');
	try {
		m.move(80, 60);
		await expect(page.locator('#feed-size')).toHaveText('1');
		const canvas = page.locator('#cursor-canvas');
		await expect.poll(() => canvas.evaluate((element) => {
			const rect = element.getBoundingClientRect();
			const context = element.getContext('2d');
			const pixel = context?.getImageData(
				Math.round(80 * element.width / rect.width),
				Math.round(60 * element.height / rect.height), 1, 1
			);
			return pixel?.data[3] ?? 0;
		})).toBeGreaterThan(0);
		expect(page.workers()).toHaveLength(0);
	} finally {
		m.ws.close();
	}
});

test('a mover at known coordinates paints in the mapped canvas region across the viewport ladder', async ({ page, baseURL }) => {
	test.setTimeout(120000);
	// Narrow mobile to wide desktop. The canvas is a fixed 400x300 board with
	// a 1:1 data-to-pixel mapping (the page sends offsetX/offsetY), so the
	// mapped region must hold at every rung even when the page reflows.
	const RUNGS = [
		{ width: 360, height: 640 },
		{ width: 768, height: 1024 },
		{ width: 1280, height: 800 },
		{ width: 1920, height: 1080 }
	];
	const TARGET = { x: 320, y: 60 };

	for (const rung of RUNGS) {
		await page.setViewportSize(rung);
		await page.goto('/cursors');
		// The worker boots synchronously inside the mount effect, so once
		// mounted reads true it is already running; the feed assertion below
		// is what proves the pipeline moved.
		await expect(page.locator('#mounted')).toHaveText('true');

		const canvas = page.locator('#cursor-canvas');
		// Page coordinates, which a full-page screenshot clips by. The canvas is
		// wider than the narrowest rung, so the page can be scrolled sideways.
		const box = await canvas.evaluate((node) => {
			const rect = node.getBoundingClientRect();
			return { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width };
		});
		expect(box.width, 'canvas must lay out').toBeGreaterThan(0);
		// A region around the target and a far region that must stay blank; a
		// cursor painted at the wrong coordinates passes a mere changed-pixels
		// check but fails exactly one of these.
		const near = { x: box.x + TARGET.x - 24, y: box.y + TARGET.y - 24, width: 48, height: 48 };
		const far = { x: box.x + 30, y: box.y + 190, width: 60, height: 60 };
		const nearBlank = await page.screenshot({ clip: near, fullPage: true });
		const farBlank = await page.screenshot({ clip: far, fullPage: true });

		const m = await mover(baseURL, 'e2e-board');
		// Hold the remote cursor at one spot until the paint settles.
		for (let i = 0; i < 10; i++) {
			m.move(TARGET.x, TARGET.y);
			await page.waitForTimeout(50);
		}
		await expect(page.locator('#feed-size')).toHaveText('1', { timeout: 5000 });
		await page.waitForTimeout(200);

		const nearPainted = await page.screenshot({ clip: near, fullPage: true });
		const farPainted = await page.screenshot({ clip: far, fullPage: true });
		expect(nearPainted.equals(nearBlank), `rung ${rung.width}x${rung.height}: the mapped region must paint`).toBe(false);
		expect(farPainted.equals(farBlank), `rung ${rung.width}x${rung.height}: a region away from the mover must stay blank`).toBe(true);

		m.ws.close();
		// Let the roster drop the mover before the next rung remounts.
		await page.waitForTimeout(300);
	}
});

/** Follow a link inside the app, without loading a new document. */
async function follow(page, href) {
	await page.evaluate((to) => {
		const link = document.createElement('a');
		link.href = to;
		document.body.append(link);
		link.click();
		link.remove();
	}, href);
	await expect(page).toHaveURL(href);
}

test('the render workers of left pages end without a new document', async ({ page }) => {
	test.setTimeout(90000);
	await page.goto('/');
	await expect(page.locator('#status')).toHaveText('open');
	await page.evaluate(() => { window.__sameDocument = true; });
	let started = 0;
	page.on('worker', () => started++);
	for (let i = 0; i < 10; i++) {
		await follow(page, '/cursors');
		await expect(page.locator('#mounted')).toHaveText('true');
		await expect.poll(() => started).toBe(i + 1);
		await follow(page, '/');
		await expect(page.locator('#cursor-canvas')).toHaveCount(0);
	}
	await expect.poll(async () => {
		await page.requestGC();
		return page.workers().length;
	}, { timeout: 30000 }).toBe(0);
	expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
});

test('a canvas that is taken out of the document and put back draws on the same worker', async ({ page, baseURL }) => {
	test.setTimeout(60000);
	let started = 0;
	page.on('worker', () => started++);
	await page.goto('/cursors?keep');
	await expect(page.locator('#mounted')).toHaveText('true');
	const canvas = page.locator('#kept-canvas');
	const blank = await canvas.screenshot();
	for (const topic of ['e2e-kept', 'e2e-kept', 'e2e-kept-other']) {
		await page.evaluate(() => window.__kept.remove());
		await expect(canvas).toHaveCount(0);
		await page.requestGC();
		await page.evaluate((name) => window.__kept.putBack(name), topic);
		const m = await mover(baseURL, topic);
		try {
			await expect.poll(async () => {
				m.move(80, 60);
				return (await canvas.screenshot()).equals(blank);
			}).toBe(false);
		} finally {
			m.ws.close();
		}
		await expect.poll(async () => (await canvas.screenshot()).equals(blank)).toBe(true);
	}
	expect(started).toBe(1);
	expect(page.workers()).toHaveLength(1);
});

test('the cursor worker receives fresh positions after navigating away and back', async ({ page, baseURL }) => {
	test.setTimeout(60000);
	await openCursorPage(page);

	const m = await mover(baseURL, 'e2e-board');
	try {
		m.move(100, 100);
		await expect(page.locator('#feed-size')).toHaveText('1');
		await page.goto('/');
		await openCursorPage(page);
		m.move(120, 120);
		await expect(page.locator('#feed-size')).toHaveText('1');
		await expect.poll(() => page.evaluate(() => window.__cursorFeed[0]?.[1].data.x)).toBe(120);
	} finally {
		m.ws.close();
	}
});
