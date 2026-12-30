// Real-browser proof of cursor smoothing: a remote mover sends two distant
// wire frames, and the canvas paints intermediate positions the wire never
// carried (render-in-the-past interpolation in the renderer), then settles.
// Runs against both the vite dev server and the production build, like the
// base cursor spec.

import { test, expect } from '@playwright/test';
import { mover } from './cursor-mover.js';
import { openCursorPage } from './cursor-renderer.js';

// Two screenshots can miss the whole interpolation, and reading a live
// OffscreenCanvas on the page stalls Firefox. Sample the painted scanline
// on each animation frame where the canvas is drawn.
function watchCanvas() {
	let ctx;
	const state = {
		ready: false, between: false, end: false,
		pixels: () => ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data
	};
	let started;
	function sample() {
		const { width, height } = ctx.canvas;
		const row = ctx.getImageData(0, height / 2, width, 1).data;
		const painted = x => row[Math.floor(x * width / 400) * 4 + 3] > 0;
		if (painted(40)) {
			// Space the wire samples beyond the fixture's 700 ms delay.
			started ??= performance.now();
			state.ready = performance.now() - started >= 750;
		}
		state.end = painted(360);
		if (state.ready && !state.between) {
			for (let x = 50; x < 350; x++) {
				if (painted(x)) { state.between = true; break; }
			}
		}
		requestAnimationFrame(sample);
	}

	if (typeof document !== 'undefined') {
		ctx = document.querySelector('#cursor-canvas').getContext('2d');
		sample();
		return state;
	}

	// Take the renderer's context on its first fill and restore the
	// native method immediately. Every draw still goes to the canvas.
	const proto = Object.getPrototypeOf(new OffscreenCanvas(1, 1).getContext('2d'));
	const fill = proto.fill;
	proto.fill = function (...args) {
		proto.fill = fill;
		ctx = this;
		const result = fill.apply(this, args);
		sample();
		return result;
	};
	return state;
}

test('a smoothed canvas animates between wire frames and settles', async ({ page, baseURL }) => {
	test.setTimeout(60000);
	const worker = await openCursorPage(page, '/smooth');
	const pixels = await (worker ?? page).evaluateHandle(watchCanvas);
	const m = await mover(baseURL, 'e2e-smooth');
	try {
		m.move(40, 150);
		await expect(page.locator('#feed-size')).toHaveText('1');
		await page.waitForFunction(() => window.__cursorFeed?.[0]?.[1].data.x === 40);
		await expect.poll(() => pixels.evaluate(state => state.ready)).toBe(true);
		expect(await pixels.evaluate(state => state.between)).toBe(false);

		// Neither endpoint touches the middle strip. A snap cannot pass.
		m.move(360, 150);
		await page.waitForFunction(() => window.__cursorFeed?.[0]?.[1].data.x === 360);
		m.move(360, 150);
		await expect.poll(() => pixels.evaluate(state => state.end)).toBe(true);
		expect(await pixels.evaluate(state => state.between), 'no intermediate cursor was painted').toBe(true);

		// Check the whole canvas stays identical across frames at rest.
		const stable = await pixels.evaluate(async state => {
			const rest = state.pixels();
			const start = performance.now();
			do {
				await new Promise(requestAnimationFrame);
				if (!state.end || state.pixels().some((byte, i) => byte !== rest[i])) return false;
			} while (performance.now() - start < 250);
			return true;
		});
		expect(stable).toBe(true);

		if (worker) {
			const dbg = await worker.evaluate(() => {
				const d = globalThis.__cursorWorkerDebug;
				return {
					smoothing: d.smoothing,
					smoothRings: d.smoothRings,
					smoothDelayMs: d.smoothDelayMs,
					smoothMotionPending: d.smoothMotionPending,
					clockOffsetMs: d.clockOffsetMs
				};
			});
			expect(dbg.smoothing).toBe(true);
			expect(dbg.smoothRings).toBeGreaterThanOrEqual(1);
			expect(dbg.smoothDelayMs).toBeGreaterThan(0);
			expect(dbg.smoothMotionPending).toBe(false);
			expect(typeof dbg.clockOffsetMs).toBe('number');
		} else {
			expect(page.workers()).toHaveLength(0);
		}
	} finally {
		m.ws.close();
	}
});
