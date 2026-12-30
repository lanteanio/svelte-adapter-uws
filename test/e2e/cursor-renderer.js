import { expect } from '@playwright/test';

// Check before the app loads. A broken worker on a capable engine must fail.
export function canTransferCanvas(page) {
	return page.evaluate(() => typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
		&& typeof window.HTMLCanvasElement.prototype.transferControlToOffscreen === 'function');
}

export async function openCursorPage(page, url = '/cursors', transfer) {
	transfer ??= await canTransferCanvas(page);
	const [worker] = await Promise.all([transfer ? page.waitForEvent('worker') : null, page.goto(url)]);
	await expect(page.locator('#mounted')).toHaveText('true');
	if (worker) expect(worker.url()).toContain('cursor-worker');
	else expect(page.workers()).toHaveLength(0);
	return worker;
}
