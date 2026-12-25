import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import adapter from 'svelte-adapter-uws';
import { hasUWS } from './helpers/real-runtime.js';

// Let Rollup discover and report the actual empty entries. Observe the
// warnings reaching its default logger without depending on terminal text.
const warnings = vi.hoisted(() => []);
vi.mock('rollup', async importOriginal => {
	const actual = await importOriginal();
	return {
		...actual,
		rollup: options => actual.rollup({
			...options,
			onwarn(warning) {
				const record = log => warnings.push(log);
				if (options.onwarn) options.onwarn(warning, record);
				else record(warning);
			}
		})
	};
});

it.runIf(hasUWS).each([
	['HTTP', {}, false],
	['WebSockets disabled', { websocket: false }, false],
	['the built-in handler', { websocket: true }, false],
	['an empty user handler', { websocket: true }, true]
])('only suppresses the generated handler warning for %s', async (_label, options, userHandler) => {
	const root = mkdtempSync(path.join(tmpdir(), 'uws-warning-'));
	try {
		// The adapter resolves out against cwd, even when Vite has its own root.
		// Give each case fresh output so it never rewrites another build.
		const instance = adapter({ ...options, out: path.join(root, 'build'), precompress: false });
		instance.vite.plugins[0].configResolved({ root });
		warnings.length = 0;
		await instance.adapt({
			config: { paths: { base: '' } },
			log: { minor() {}, warn() {} },
			getBuildDirectory: name => path.join(root, name),
			rimraf() {},
			mkdirp: dir => mkdirSync(dir, { recursive: true }),
			writeClient() {},
			writePrerendered() {},
			writeServer(dir) {
				writeFileSync(path.join(dir, 'index.js'), 'export class Server {}');
				writeFileSync(path.join(dir, '__other.js'), '');
				if (userHandler) writeFileSync(path.join(dir, 'ws-handler.js'), '');
			},
			generateManifest: () => '{}',
			getAppPath: () => '_app',
			prerendered: { paths: [] },
			routes: [],
			copy(from, to) {
				expect(to).toBe(path.join(root, 'build'));
				cpSync(from, to, { recursive: true });
			}
		});
		const empty = warnings.filter(w => w.code === 'EMPTY_BUNDLE').flatMap(w => w.names);
		expect(empty).toContain('__other');
		expect(empty.includes('ws-handler')).toBe(userHandler);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
