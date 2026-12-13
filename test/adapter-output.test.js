import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import adapter from '../src/index.js';
import { hasUWS } from './helpers/real-runtime.js';

describe('build output directory', () => {
	it.runIf(hasUWS).each([null, '', 0])('keeps conditional feature flags off for %j', async value => {
		const build = adapter({ websocket: value, precompress: value });
		const compress = vi.fn();
		const writeServer = vi.fn(() => { throw new Error('assets copied'); });
		await expect(build.adapt({
			config: { paths: { base: '' } },
			getBuildDirectory: () => 'tmp',
			rimraf() {}, mkdirp() {}, log: { minor() {} }, writeClient() {}, writePrerendered() {},
			compress, writeServer
		})).rejects.toThrow('assets copied');
		expect(compress).not.toHaveBeenCalled();
		expect(build.websocketPath).toBeNull();
		expect(build.serverModules).toEqual(adapter({ websocket: false }).serverModules);
	});

	it('refuses invalid paths before receiving a builder', () => {
		for (const out of [
			'', ' ', '\t', '.', './', '././', 'nested/..', '../outside', 'foo/../../bar',
			'../', '..\\outside', 'nested\\..', 'C:build', 'C:\\build\\..\\dist',
			...(process.platform === 'win32' ? ['/absolute'] : ['C:\\build']),
			'\\\\host\\share\\build', 'bad\0path', 'nested/.. /build', null, false, 1, [], {}
		]) {
			expect(() => adapter({ out })).toThrow(/out must be a non-empty path.*below the project root/);
		}
	});

	it.runIf(hasUWS)('checks the actual build root for links and files before the first removal', async () => {
		const root = mkdtempSync(path.join(tmpdir(), 'uws-output-'));
		try {
			const project = path.join(root, 'project');
			const outside = path.join(root, 'elsewhere');
			mkdirSync(project);
			mkdirSync(outside);
			const candidates = [
				'link/build', 'link', 'file', project, root, outside, path.join(root, 'project-other'),
				path.join(project, 'link', 'build'), path.join(project, 'file')
			].map(out => adapter({ out }));
			for (const candidate of candidates) candidate.vite.plugins[0].configResolved({ root: project });
			// A link created after configuration must still be rejected.
			symlinkSync(outside, path.join(project, 'link'), 'junction');
			writeFileSync(path.join(project, 'file'), 'keep');
			const builder = {
				config: { paths: { base: '' } },
				getBuildDirectory: () => path.join(project, '.svelte-kit'),
				rimraf: vi.fn(() => { throw new Error('removal reached'); })
			};
			for (const candidate of candidates) {
				await expect(candidate.adapt(builder)).rejects.toThrow(/out must be a non-empty path/);
			}
			expect(builder.rimraf).not.toHaveBeenCalled();
			for (const [out, directory] of [
				[undefined, 'build'], ['./dist/site/', 'dist/site'], [path.join(project, 'dist', 'app'), 'dist/app']
			]) {
				const valid = adapter({ out });
				valid.vite.plugins[0].configResolved({ root: project });
				await expect(valid.adapt(builder)).rejects.toThrow('removal reached');
				expect(builder.rimraf).toHaveBeenLastCalledWith(path.join(project, directory));
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
