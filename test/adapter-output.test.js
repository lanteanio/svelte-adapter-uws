import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import adapter from '../src/index.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS, rawUpgrade, startRealRuntime } from './helpers/real-runtime.js';

it.runIf(hasUWS).each([
	{ variant: 'switchnull', upgrade: '404', compressed: true },
	{ variant: 'switchempty', upgrade: '404', compressed: false },
	{ variant: 'switchzero', upgrade: '404', compressed: false },
	{ variant: 'switchon', upgrade: '101', compressed: false }
])('builds and serves $variant with independent WebSocket and compression switches', async ({ variant, upgrade, compressed }) => {
	const server = await startRealRuntime({ variant });
	try {
		const file = './fixture/' + variantOut(variant) + '/client/big-asset.txt';
		expect(existsSync(new URL(file, import.meta.url))).toBe(true);
		for (const suffix of ['.br', '.gz']) {
			expect(existsSync(new URL(file + suffix, import.meta.url))).toBe(compressed);
		}
		expect((await rawUpgrade(server.port, { Origin: server.httpUrl })).status).toBe(upgrade);
	} finally {
		await server.stop();
	}
}, 400000);

describe('build output directory', () => {
	const switched = [NaN, 0n, false].map(value => [value, false]).concat([true, 1, 2, 'true', 'True', '1', 'yes', 'on', [], () => {}].map(value => [value, true]));
	it.runIf(hasUWS).each(switched)('reads the feature switches %o as on: %s', async (value, on) => {
		const tmp = mkdtempSync(path.join(tmpdir(), 'uws-switch-'));
		try {
			const compress = vi.fn();
			await expect(adapter({ websocket: value, precompress: value }).adapt({
				config: { paths: { base: '' } },
				getBuildDirectory: () => tmp, getAppPath: () => '_app', generateManifest: () => '{}',
				rimraf() {}, mkdirp() {}, log: { minor() {}, warn() {} }, writeClient() {}, writePrerendered() {}, writeServer() {},
				prerendered: { paths: [] }, routes: [], compress
				// No server was written, so the bundling behind both switches fails.
			})).rejects.toThrow();
			expect(compress.mock.calls.length > 0).toBe(on);
			const handler = readFileSync(path.join(tmp, 'ws-handler.js'), 'utf8');
			expect(handler.includes('No WebSocket handler configured')).toBe(!on);
		} finally { rmSync(tmp, { recursive: true, force: true }); }
	});

	it('refuses invalid paths before receiving a builder', () => {
		for (const out of [
			'', ' ', '\t', '.', './', '././', 'nested/..', '../', process.cwd(), path.parse(process.cwd()).root,
			...(process.platform === 'win32' ? ['Z:/', 'Q:/', 'nested\\..'] : []),
			'bad\0path', null, false, 1, [], {}
		]) {
			expect(() => adapter({ out })).toThrow(/out must be a non-empty path.*project root/);
		}
	});

	it.runIf(hasUWS)('refuses the folders the project needs, on a drive without the native realpath too', async () => {
		const root = mkdtempSync(path.join(tmpdir(), 'uws-output-'));
		const project = path.join(root, 'project');
		const native = vi.spyOn(realpathSync, 'native');
		try {
			for (const name of ['src/routes', 'static', 'node_modules', 'build']) mkdirSync(path.join(project, name), { recursive: true });
			symlinkSync(project, path.join(root, 'alias'), 'junction');
			const builder = {
				config: { paths: { base: '' }, outDir: '.svelte-kit', files: { src: 'src', assets: path.join(project, 'static'), hooks: { server: 'server/hooks' }, lib: null } },
				getBuildDirectory: () => path.join(project, '.svelte-kit'),
				rimraf: vi.fn(() => { throw new Error('removal reached'); })
			};
			const build = async out => {
				const candidate = adapter({ out: path.join(root, out) });
				candidate.vite.plugins[0].configResolved({ root: project });
				return candidate.adapt(builder);
			};
			for (const drive of ['ordinary', 'without native realpath']) {
				if (drive !== 'ordinary') native.mockImplementation(() => { throw Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' }); });
				for (const out of ['', 'project', 'alias/src', ...['src', 'static', 'server', '.git', 'node_modules', '.svelte-kit'].map(name => 'project/' + name)]) {
					await expect(build(out), out + ' ' + drive).rejects.toThrow(/out must be a non-empty path/);
				}
				for (const out of ['project/build', 'project/static/build', 'project/node_modules/.build']) {
					await expect(build(out), out + ' ' + drive).rejects.toThrow('removal reached');
				}
			}
		} finally {
			native.mockRestore();
			rmSync(root, { recursive: true, force: true });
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
			async function build(out) {
				const candidate = adapter({ out });
				candidate.vite.plugins[0].configResolved({ root: alias });
				return candidate.adapt(builder);
			}
			// Other Windows paths to one directory. The administrative share is
			// missing for users without administrator rights.
			function spellings(directory) {
				if (process.platform !== 'win32') return [];
				const share = `localhost\\${directory[0]}$${directory.slice(2)}`;
				return [
					directory.toUpperCase(), `\\\\?\\${directory}`, `\\\\.\\${directory}.`,
					`\\\\${share}`, `\\\\?\\UNC\\${share}`, `//${share.replaceAll('\\', '/')}`
				].filter((spelling) => existsSync(spelling));
			}
			for (const out of [
				alias, project, root, path.join(project, 'parent', 'project'), path.join(alias, 'parent', 'project'),
				...[project, root, process.cwd()].flatMap(spellings)
			]) {
				await expect(build(out), out).rejects.toThrow(/out must be a non-empty path/);
			}
			expect(builder.rimraf).not.toHaveBeenCalled();
			for (const out of [
				undefined, path.join(project, 'dangling'), './dist/site/', 'build/../site', '../dist/web', outside, path.join(project, 'dist'),
				path.join(project, 'link'), path.join(project, 'link', 'build'), path.join(alias, 'dist'),
				// A link to a parent is replaced, not followed; a file is replaced as well.
				path.join(project, 'parent'), path.join(project, 'file'), 'build.',
				...(process.platform === 'win32' ? ['C:build', ...spellings(outside)] : ['build:site'])
			]) {
				await expect(build(out)).rejects.toThrow('removal reached');
				expect(builder.rimraf).toHaveBeenLastCalledWith(path.resolve(out ?? 'build'));
			}
			// What SvelteKit's builder does with a link named as the output.
			rmSync(path.join(project, 'parent'), { recursive: true, force: true });
			expect(existsSync(path.join(project, 'parent'))).toBe(false);
			expect(existsSync(path.join(project, 'file'))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
