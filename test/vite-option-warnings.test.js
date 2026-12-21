import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import uws from '../src/vite.js';

it('warns once per process for a set of unknown options', () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		// Refused options never became a plugin, so the corrected ones still warn.
		expect(() => uws({ path: 'bad', timeotMs: 1, unexpectedSetting: true })).toThrow();
		expect(warn).not.toHaveBeenCalled();

		// SvelteKit 3 closes one bundle per environment and evaluates the config again.
		uws({ timeotMs: 1, unexpectedSetting: true }).closeBundle();
		uws({ unexpectedSetting: false, timeotMs: 2 }).closeBundle();
		uws({ timeotMs: 3, unexpectedSetting: false });
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain("did you mean 'timeoutMs'?");
		expect(warn.mock.calls[0][0]).not.toMatch(/timeotMs|unexpectedSetting/);

		uws({ unexpectedSetting: true });
		expect(warn).toHaveBeenCalledTimes(2);
	} finally {
		warn.mockRestore();
	}
});

it('shares the warning with config workers while distinguishing equal-length typos', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	uws({ featureAlpha: true });
	try {
		const source = `
			import { parentPort, workerData } from 'node:worker_threads';
			const { default: uws } = await import(workerData);
			const warnings = [];
			console.warn = text => warnings.push(text);
			uws({ featureAlpha: false });
			const inheritedCount = warnings.length;
			uws({ featureBravo: false });
			parentPort.postMessage({ inheritedCount, warnings });
		`;
		const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), {
			workerData: new URL('../src/vite.js', import.meta.url).href
		});
		const [result] = await once(worker, 'message');
		expect(result.inheritedCount).toBe(0);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).not.toContain('featureBravo');
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
	}
}, 30000);
