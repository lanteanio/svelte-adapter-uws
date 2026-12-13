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
			'', ' ', '\t', '.', './', '././', 'nested/..', '../', process.cwd(), path.parse(process.cwd()).root,
			...(process.platform === 'win32' ? ['C:build', 'Z:/', 'Q:/', 'nested\\..', 'nested/.. /build'] : []),
			'bad\0path', null, false, 1, [], {}
		]) {
			expect(() => adapter({ out })).toThrow(/out must be a non-empty path.*project root/);
		}
	});

	it.runIf(hasUWS)('protects the real project and accepts workspace output before the first removal', async () => {
		const root = mkdtempSync(path.join(tmpdir(), 'uws-output-'));
		try {
			const project = path.join(root, 'project');
			const outside = path.join(root, 'elsewhere');
			const alias = path.join(root, 'web');
			mkdirSync(project);
			mkdirSync(outside);
			symlinkSync(project, alias, 'junction');
			symlinkSync(path.join(root, 'retired'), path.join(project, 'dangling'), 'junction');
			symlinkSync(outside, path.join(project, 'link'), 'junction');
			symlinkSync(root, path.join(project, 'parent'), 'junction');
			writeFileSync(path.join(project, 'file'), 'keep');
			const builder = {
				config: { paths: { base: '' } },
				getBuildDirectory: () => path.join(project, '.svelte-kit'),
				rimraf: vi.fn(() => { throw new Error('removal reached'); })
			};
			function build(out) {
				const candidate = adapter({ out });
				candidate.vite.plugins[0].configResolved({ root: alias });
				return candidate.adapt(builder);
			}
			for (const out of [alias, project, root, path.join(project, 'parent'), path.join(project, 'file')]) {
				await expect(build(out)).rejects.toThrow(/out must be a non-empty path/);
			}
			expect(builder.rimraf).not.toHaveBeenCalled();
			for (const out of [
				undefined, path.join(project, 'dangling'), './dist/site/', 'build/../site', '../dist/web', outside, path.join(project, 'dist'),
				path.join(project, 'link'), path.join(project, 'link', 'build'), path.join(alias, 'dist'),
				...(process.platform === 'win32' ? [] : ['build:site'])
			]) {
				await expect(build(out)).rejects.toThrow('removal reached');
				expect(builder.rimraf).toHaveBeenLastCalledWith(path.resolve(out ?? 'build'));
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
