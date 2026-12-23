// Two pages look at one scene from different sides. A pointer that one of them
// places in space has to be drawn where each camera sees that place.

import { expect, test } from '@playwright/test';

/** Where a camera sees a point, worked out apart from the page. */
function seen({ x, y, z }, angle) {
	const depth = 500 + (y * Math.cos(angle) - x * Math.sin(angle));
	return { x: 200 + 300 * (x * Math.cos(angle) + y * Math.sin(angle)) / depth, y: 150 - 300 * z / depth };
}

/** The centre of everything that is painted, in CSS pixels. */
const painted = (page) => page.locator('#scene').evaluate((canvas) => {
	const { width, height } = canvas;
	if (!width || !height) return null;
	const { data } = canvas.getContext('2d').getImageData(0, 0, width, height);
	let n = 0, x = 0, y = 0;
	for (let i = 0; i < width * height; i++) if (data[i * 4 + 3] > 200) { n++; x += i % width; y += Math.floor(i / width); }
	return n === 0 ? null : { x: (x / n + 0.5) * 400 / width, y: (y / n + 0.5) * 300 / height };
});

test('a pointer in space is at the same place for two cameras', async ({ browser, baseURL }) => {
	const angles = [0.3, 2.2];
	const pages = await Promise.all(angles.map(async (angle) => {
		const page = await (await browser.newContext({ baseURL })).newPage();
		await page.goto('/cursors/scene?angle=' + angle);
		await page.waitForFunction(() => typeof window.__point === 'function');
		return page;
	}));
	const sees = async (i, place, angle) => {
		const want = seen(place, angle);
		await expect.poll(async () => {
			const at = await painted(pages[i]);
			return at === null ? 'nothing' : Math.hypot(at.x - want.x, at.y - want.y) < 1.5 ? 'there' : JSON.stringify({ at, want });
		}, { timeout: 10_000 }).toBe('there');
	};
	try {
		for (const place of [{ x: 80, y: -60, z: 70 }, { x: -90, y: 40, z: -50 }]) {
			// Repeated, because a page that has just opened may still connect.
			await expect.poll(async () => {
				await pages[0].evaluate((p) => window.__point({ ...p, yaw: 1 }), place);
				return painted(pages[1]);
			}).not.toBe(null);
			for (const i of [0, 1]) await sees(i, place, angles[i]);
			expect(Math.abs(seen(place, angles[0]).x - seen(place, angles[1]).x)).toBeGreaterThan(20);
		}
		// The camera of one page turns and nobody moves.
		await pages[1].evaluate(() => window.__turn(1));
		await sees(1, { x: -90, y: 40, z: -50 }, 1);
	} finally {
		for (const page of pages) await page.context().close();
	}
});
