import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import uws from '../src/vite.js';

it('warns once for a set of unknown options until the owning build closes', () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const first = uws({ timeotMs: 1, unexpectedSetting: true });
		const duplicate = uws({ unexpectedSetting: false, timeotMs: 2 });
		duplicate.closeBundle();
		uws({ timeotMs: 3, unexpectedSetting: false });
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain("did you mean 'timeoutMs'?");
		expect(warn.mock.calls[0][0]).not.toMatch(/timeotMs|unexpectedSetting/);

		first.closeBundle();
		const next = uws({ timeotMs: 1, unexpectedSetting: true });
		first.closeBundle();
		uws({ timeotMs: 1, unexpectedSetting: true });
		expect(warn).toHaveBeenCalledTimes(2);
		next.closeBundle();
	} finally {
		warn.mockRestore();
	}
});

it('does not lose warnings after a configuration fails before it can close', () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	try {
		expect(() => uws({ path: 'bad', unrecognizedFlag: true })).toThrow();
		warn.mockClear();
		uws({ path: '/ok', unrecognizedFlag: true }).closeBundle();
		uws({ path: '/ok', unrecognizedFlag: true }).closeBundle();
		expect(warn).toHaveBeenCalledTimes(2);
	} finally {
		warn.mockRestore();
	}
});

it('shares the warning with config workers while distinguishing equal-length typos', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const owner = uws({ featureAlpha: true });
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
		owner.closeBundle();
		warn.mockRestore();
	}
}, 30000);
