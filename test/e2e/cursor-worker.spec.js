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

import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { test, expect } from '@playwright/test';
import { mover } from './cursor-mover.js';
import { canTransferCanvas, openCursorPage } from './cursor-renderer.js';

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
		if (!worker) throw err;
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
		// The feed can show the mover before the frame that draws it is on the page.
		await expect.poll(async () => (await page.screenshot({ clip: near, fullPage: true })).equals(nearBlank), {
			message: `rung ${rung.width}x${rung.height}: the mapped region must paint`,
			timeout: 5000
		}).toBe(false);
		const farPainted = await page.screenshot({ clip: far, fullPage: true });
		expect(farPainted.equals(farBlank), `rung ${rung.width}x${rung.height}: a region away from the mover must stay blank`).toBe(true);

		m.ws.close();
		// Let the roster drop the mover before the next rung remounts.
		await page.waitForTimeout(300);
	}
});

/**
 * Serve the app on another port. `change` gets each complete answer before the browser does.
 * @param {(answer: { url: string, status: number, headers: Record<string, any>, body: Buffer }) => void} change
 */
async function serveChanged(baseURL, change) {
	const { hostname, port } = new URL(baseURL);
	const sockets = new Set();
	const server = createServer((request, response) => {
		const headers = { ...request.headers };
		delete headers['accept-encoding'];
		request.pipe(httpRequest({ hostname, port, path: request.url, method: request.method, headers }, async (upstream) => {
			const answer = { url: request.url, status: upstream.statusCode, headers: { ...upstream.headers }, body: await buffer(upstream) };
			change(answer);
			delete answer.headers['transfer-encoding'];
			answer.headers['content-length'] = answer.body.length;
			response.writeHead(answer.status, answer.headers).end(answer.body);
		}));
	});
	server.on('upgrade', (request, socket, head) => {
		const upstream = connect(Number(port), hostname, () => {
			const lines = [`${request.method} ${request.url} HTTP/1.1`];
			for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
			upstream.write(lines.join('\r\n') + '\r\n\r\n');
			upstream.write(head);
			upstream.pipe(socket).pipe(upstream);
		});
		upstream.on('error', () => socket.destroy());
		socket.on('error', () => upstream.destroy());
		sockets.add(socket);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		url: `http://127.0.0.1:${server.address().port}`,
		close() { server.closeAllConnections(); server.close(); for (const socket of sockets) socket.destroy(); }
	};
}

/** Each keeps the worker script from starting in another way. */
const blocked = {
	'the app files come from another origin': async (baseURL) => {
		const files = await serveChanged(baseURL, ({ headers }) => { headers['access-control-allow-origin'] = '*'; });
		const app = await serveChanged(baseURL, (answer) => {
			if (answer.url === '/cursors') answer.body = Buffer.from(answer.body.toString().replace(/(["'])\.?\/_app\//g, `$1${files.url}/_app/`));
		});
		return [app, files];
	},
	'the content security policy forbids workers': async (baseURL) => [await serveChanged(baseURL, ({ headers }) => {
		headers['content-security-policy'] = "worker-src 'none'";
	})],
	'the worker script is gone': async (baseURL) => [await serveChanged(baseURL, (answer) => {
		if (answer.url.includes('cursor-worker')) answer.status = 404;
	})]
};

for (const [reason, serve] of Object.entries(blocked)) {
	test(`draws on the main thread and warns only about attempted workers when ${reason}`, async ({ page, baseURL }, testInfo) => {
		test.skip(testInfo.project.name !== 'prod', 'the development server has no built files to move');
		const expectedWarnings = await canTransferCanvas(page) ? 1 : 0;
		const servers = await serve(baseURL);
		const warnings = [];
		page.on('console', (message) => {
			if (message.type() === 'warning' && message.text().includes('cursor worker')) warnings.push(message.text());
		});
		try {
			await page.goto(servers[0].url + '/cursors');
			await expect(page.locator('#mounted')).toHaveText('true');
			await expect.poll(() => warnings.length).toBe(expectedWarnings);
			const canvas = page.locator('#cursor-canvas');
			const blank = await canvas.screenshot();
			const m = await mover(baseURL, 'e2e-board');
			try {
				await expect.poll(async () => {
					m.move(80, 60);
					return (await canvas.screenshot()).equals(blank);
				}).toBe(false);
				await expect(page.locator('#feed-size')).toHaveText('1');
			} finally {
				m.ws.close();
			}
			expect(page.workers()).toHaveLength(0);
			expect(warnings).toHaveLength(expectedWarnings);
		} finally {
			for (const server of servers) server.close();
		}
	});
}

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
	const transfer = await canTransferCanvas(page);
	await page.goto('/');
	await expect(page.locator('#status')).toHaveText('open');
	await page.evaluate(() => { window.__sameDocument = true; });
	let started = 0;
	page.on('worker', () => started++);
	for (let i = 0; i < 10; i++) {
		await follow(page, '/cursors');
		await expect(page.locator('#mounted')).toHaveText('true');
		await expect.poll(() => started).toBe(transfer ? i + 1 : 0);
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
	const expectedWorkers = await canTransferCanvas(page) ? 1 : 0;
	await page.goto('/cursors?keep');
	await expect(page.locator('#mounted')).toHaveText('true');
	const canvas = page.locator('#kept-canvas');
	const blank = await canvas.screenshot();
	async function checkPaint(topic) {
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
	// Removing a canvas before the worker takes it over cancels startup.
	// Prove the initial mount can paint before testing reuse.
	await checkPaint('e2e-kept');
	for (const topic of ['e2e-kept', 'e2e-kept', 'e2e-kept-other']) {
		await page.evaluate(() => window.__kept.remove());
		await expect(canvas).toHaveCount(0);
		await page.requestGC();
		await page.evaluate((name) => window.__kept.putBack(name), topic);
		await checkPaint(topic);
	}
	expect(started).toBe(expectedWorkers);
	expect(page.workers()).toHaveLength(expectedWorkers);
});

test('the cursor worker receives fresh positions after navigating away and back', async ({ page, baseURL }) => {
	test.setTimeout(60000);
	const transfer = await canTransferCanvas(page);
	await openCursorPage(page, '/cursors', transfer);

	const m = await mover(baseURL, 'e2e-board');
	try {
		m.move(100, 100);
		await expect(page.locator('#feed-size')).toHaveText('1');
		await page.goto('/');
		await openCursorPage(page, '/cursors', transfer);
		m.move(120, 120);
		await expect(page.locator('#feed-size')).toHaveText('1');
		await expect.poll(() => page.evaluate(() => window.__cursorFeed[0]?.[1].data.x)).toBe(120);
	} finally {
		m.ws.close();
	}
});

test('others see the user who moves over the canvas', async ({ page, baseURL }) => {
	const other = await mover(baseURL, 'e2e-board');
	const seen = [];
	other.ws.on('message', (raw, binary) => {
		if (binary) return;
		const { topic, event, data } = JSON.parse(raw.toString());
		if (topic === '__cursor:e2e-board' && (event === 'join' || event === 'remove')) seen.push(event + ' ' + data.key);
	});
	try {
		await page.goto('/cursors');
		await expect(page.locator('#mounted')).toHaveText('true');
		const box = await page.locator('#cursor-canvas').boundingBox();
		await expect.poll(async () => {
			await page.mouse.move(box.x + 20 + Math.random() * 100, box.y + 50);
			return seen.length;
		}).toBe(1);
		await page.goto('/');
		await expect.poll(() => seen.length).toBe(2);
		expect(seen[1]).toBe(seen[0].replace('join', 'remove'));
	} finally {
		other.ws.close();
	}
});
