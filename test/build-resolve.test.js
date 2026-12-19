// The server bundle resolver, driven through a real Rollup build with the
// CommonJS and JSON plugins the adapter uses, over a node_modules tree written
// for each case. The bundle is then run in a separate Node process, so what a
// case asserts is the value the deployed server would compute.

import { describe, it, expect, afterAll } from 'vitest';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { rollup } from 'rollup';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
import { resolveHostModule, serverBundleResolver } from '../src/build-resolve.js';

const dirs = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** Write `files` (relative path -> contents; objects become JSON) under a new root. */
function tree(files) {
	const root = mkdtempSync(path.join(tmpdir(), 'build-resolve-'));
	dirs.push(root);
	for (const [rel, contents] of Object.entries(files)) {
		const file = path.join(root, rel);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
	}
	return root;
}

async function build(root, entries, { env } = {}) {
	const previous = process.env.NODE_ENV;
	const cwd = process.cwd();
	if (env !== undefined) process.env.NODE_ENV = env;
	process.chdir(root);
	let resolver;
	try {
		resolver = serverBundleResolver();
	} finally {
		process.chdir(cwd);
		if (previous === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = previous;
	}
	const warnings = [];
	const bundle = await rollup({
		input: Object.fromEntries(entries.map((e) => [path.basename(e).replace(/\W/g, '_'), path.join(root, e)])),
		onwarn: (w) => warnings.push(w),
		plugins: [resolver, commonjs({ strictRequires: true }), json()]
	});
	const modules = bundle.cache.modules.map((m) => m.id);
	const out = path.join(root, 'out');
	const written = await bundle.write({ dir: out, format: 'esm', entryFileNames: '[name].mjs', chunkFileNames: '[name]-[hash].mjs' });
	await bundle.close();
	return { warnings, modules, out, written };
}

/** Import each built entry in a fresh Node process and return its default export. */
function run(out, name) {
	const file = pathToFileURL(path.join(out, name + '.mjs')).href;
	const stdout = execFileSync(process.execPath, ['--input-type=module', '-e',
		`const m = await import(${JSON.stringify(file)}); console.log(JSON.stringify(m.default));`
	], { encoding: 'utf8', windowsHide: true });
	return JSON.parse(stdout);
}

const conditional = {
	'node_modules/cond/package.json': {
		name: 'cond',
		exports: {
			'.': {
				browser: './browser.js',
				node: { import: './node-import.mjs', require: './node-require.cjs' },
				default: './default.js'
			},
			'./feature': { development: './dev.mjs', production: './prod.mjs' },
			'./lib/*': './lib/*.mjs',
			'./legacy/': './old/',
			'./module-first': { module: './mod.mjs', import: './imp.mjs' },
			'./fallback': ['other:fallback', './fallback.mjs'],
			'./hidden': null
		}
	},
	'node_modules/cond/browser.js': 'export default "browser";',
	'node_modules/cond/default.js': 'export default "default";',
	'node_modules/cond/node-import.mjs': 'export default "node-import";',
	'node_modules/cond/node-require.cjs': 'module.exports = "node-require";',
	'node_modules/cond/dev.mjs': 'export default "development";',
	'node_modules/cond/prod.mjs': 'export default "production";',
	'node_modules/cond/lib/a.mjs': 'export default "pattern-a";',
	'node_modules/cond/old/b.js': 'export default "folder-b";',
	'node_modules/cond/mod.mjs': 'export default "module-condition";',
	'node_modules/cond/imp.mjs': 'export default "import-condition";',
	'node_modules/cond/fallback.mjs': 'export default "fallback";'
};

describe('server bundle resolver', () => {
	it('picks export conditions by import or require, in the order the map lists them', async () => {
		const root = tree({
			...conditional,
			'src/esm.mjs': [
				'import main from "cond";',
				'import feature from "cond/feature";',
				'import a from "cond/lib/a";',
				'import b from "cond/legacy/b.js";',
				'import first from "cond/module-first";',
				'import fallback from "cond/fallback";',
				'export default [main, feature, a, b, first, fallback];'
			].join('\n'),
			'src/cjs.cjs': 'module.exports = [require("cond"), require("cond/feature")];',
			'src/cjs-entry.mjs': 'import value from "./cjs.cjs"; export default value;'
		});
		const { out, warnings, written } = await build(root, ['src/esm.mjs', 'src/cjs-entry.mjs'], { env: 'production' });
		expect(warnings.filter((w) => w.plugin === 'svelte-adapter-uws:resolve')).toEqual([]);
		expect(written.output.flatMap((o) => o.type === 'chunk' ? o.imports.filter((i) => !i.startsWith('\0')) : [])
			.filter((i) => !written.output.some((o) => o.fileName === i))).toEqual([]);
		expect(run(out, 'esm_mjs')).toEqual(['node-import', 'production', 'pattern-a', 'folder-b', 'module-condition', 'fallback']);
		// An ES module required from CommonJS arrives as its namespace.
		expect(run(out, 'cjs_entry_mjs')).toEqual(['node-require', { default: 'production' }]);
	});

	it('takes the development condition when NODE_ENV names another environment', async () => {
		const root = tree({ ...conditional, 'src/esm.mjs': 'import feature from "cond/feature"; export default feature;' });
		const { out } = await build(root, ['src/esm.mjs'], { env: 'test' });
		expect(run(out, 'esm_mjs')).toBe('development');
	});

	it('warns about a subpath the exports map excludes and leaves it unbundled', async () => {
		const root = tree({ ...conditional, 'src/esm.mjs': 'import hidden from "cond/hidden"; import other from "cond/nope"; export default [hidden, other];' });
		const { warnings, modules } = await build(root, ['src/esm.mjs']);
		// The CommonJS plugin resolves each import through the rest of the chain
		// before Rollup asks this resolver itself, so an unresolved one warns twice.
		const messages = [...new Set(warnings.filter((w) => w.plugin === 'svelte-adapter-uws:resolve').map((w) => w.message))].sort();
		expect(messages).toHaveLength(2);
		expect(messages[0]).toContain('Could not resolve import "cond/hidden"');
		expect(messages[0]).toContain(path.join('cond', 'package.json'));
		expect(messages[1]).toContain('Could not resolve import "cond/nope"');
		expect(warnings.filter((w) => w.code === 'UNRESOLVED_IMPORT').map((w) => w.exporter).sort()).toEqual(['cond/hidden', 'cond/nope']);
		expect(modules.some((id) => id.includes('node_modules'))).toBe(false);
	});

	it('reads module before main, then directory indexes and extensionless files, without exports maps', async () => {
		const root = tree({
			'node_modules/dual/package.json': { name: 'dual', main: './main.cjs', module: './module.mjs' },
			'node_modules/dual/main.cjs': 'module.exports = "main-field";',
			'node_modules/dual/module.mjs': 'export default "module-field";',
			'node_modules/cjsonly/package.json': { name: 'cjsonly', main: 'lib' },
			'node_modules/cjsonly/lib/index.js': 'module.exports = { value: require("./util") + require("../data.json").n };',
			'node_modules/cjsonly/lib/util.js': 'module.exports = "dir-index+";',
			'node_modules/cjsonly/data.json': '{"n":"json"}',
			'node_modules/bare/index.js': 'module.exports = "no-manifest";',
			'node_modules/outer/package.json': { name: 'outer', main: 'index.js' },
			'node_modules/outer/index.js': 'module.exports = require("inner");',
			'node_modules/outer/node_modules/inner/index.js': 'module.exports = "nested-inner";',
			'node_modules/inner/index.js': 'module.exports = "hoisted-inner";',
			'src/esm.mjs': [
				'import dual from "dual";',
				'import cjsonly from "cjsonly";',
				'import bare from "bare";',
				'import outer from "outer";',
				'import inner from "inner";',
				'export default [dual, cjsonly.value, bare, outer, inner];'
			].join('\n'),
			'src/req.cjs': 'module.exports = require("dual");',
			'src/req-entry.mjs': 'import v from "./req.cjs"; export default v;'
		});
		const { out, modules } = await build(root, ['src/esm.mjs', 'src/req-entry.mjs']);
		expect(run(out, 'esm_mjs')).toEqual(['module-field', 'dir-index+json', 'no-manifest', 'nested-inner', 'hoisted-inner']);
		// The module field also wins for require: without an exports map there is
		// no condition to tell the two apart.
		expect(run(out, 'req_entry_mjs')).toBe('module-field');
		expect(modules.some((id) => id.endsWith('main.cjs'))).toBe(false);
	});

	it('resolves the importer package imports map and a package importing itself by name', async () => {
		const root = tree({
			...conditional,
			'package.json': {
				name: 'app',
				exports: { './self': './src/self.mjs' },
				imports: { '#internal': './src/internal.mjs', '#dep/*': 'cond/lib/*', '#node': { node: './src/node.mjs', default: './src/other.mjs' } }
			},
			'src/self.mjs': 'export default "self";',
			'src/internal.mjs': 'export default "internal";',
			'src/node.mjs': 'export default "imports-node";',
			'src/other.mjs': 'export default "imports-default";',
			'src/esm.mjs': [
				'import internal from "#internal";',
				'import dep from "#dep/a";',
				'import node from "#node";',
				'import self from "app/self";',
				'export default [internal, dep, node, self];'
			].join('\n')
		});
		const { out, written } = await build(root, ['src/esm.mjs']);
		// Node would resolve a `#` import left external through the same map at
		// run time, so the bundle must carry no imports for the value to count.
		expect(written.output.find((o) => o.fileName === 'esm_mjs.mjs').imports).toEqual([]);
		expect(run(out, 'esm_mjs')).toEqual(['internal', 'pattern-a', 'imports-node', 'self']);
	});

	it('keeps built-in modules external, with or without the node: scheme', async () => {
		const root = tree({
			'node_modules/path/index.js': 'module.exports = "not-the-builtin";',
			'src/esm.mjs': 'import { sep } from "node:path"; import p from "path"; import { readFileSync } from "fs"; import { test } from "node:test"; export default [sep === p.sep, typeof readFileSync, typeof test];'
		});
		const { out, written, modules } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toEqual([true, 'function', 'function']);
		expect(modules.some((id) => id.includes('node_modules'))).toBe(false);
		const imports = written.output.find((o) => o.fileName === 'esm_mjs.mjs').imports.sort();
		expect(imports).toEqual(['fs', 'node:path', 'node:test', 'path']);
	});

	it('applies the sideEffects declaration of the package a module resolves into', async () => {
		const root = tree({
			'node_modules/pure/package.json': { name: 'pure', sideEffects: false, module: 'index.mjs' },
			'node_modules/pure/index.mjs': 'import "./effect.mjs"; export const used = "pure-used";',
			'node_modules/pure/effect.mjs': 'globalThis.pureEffectRan = true;',
			'node_modules/listed/package.json': { name: 'listed', sideEffects: ['./keep.mjs'], module: 'index.mjs' },
			'node_modules/listed/index.mjs': 'import "./keep.mjs"; import "./drop.mjs"; export const used = "listed-used";',
			'node_modules/listed/keep.mjs': 'globalThis.listedKeepRan = true;',
			'node_modules/listed/drop.mjs': 'globalThis.listedDropRan = true;',
			'src/esm.mjs': [
				'import { used as a } from "pure";',
				'import { used as b } from "listed";',
				'export default [a, b, !!globalThis.pureEffectRan, !!globalThis.listedKeepRan, !!globalThis.listedDropRan];'
			].join('\n')
		});
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toEqual(['pure-used', 'listed-used', false, true, false]);
	});

	it('names a package reached through a symlink by its real path, once', async () => {
		const root = tree({
			'real/linked/package.json': { name: 'linked', main: 'index.js' },
			'real/linked/index.js': 'globalThis.linkedCount = (globalThis.linkedCount || 0) + 1; module.exports = globalThis.linkedCount;',
			'src/esm.mjs': 'import a from "linked"; import b from "../node_modules/linked/index.js"; export default [a, b];'
		});
		mkdirSync(path.join(root, 'node_modules'), { recursive: true });
		symlinkSync(path.join(root, 'real', 'linked'), path.join(root, 'node_modules', 'linked'), 'junction');
		const { out, modules } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toEqual([1, 1]);
		const linked = modules.filter((id) => id.endsWith(path.join('linked', 'index.js')));
		expect(linked).toEqual([path.join(root, 'real', 'linked', 'index.js')]);
	});

	it('keeps a query suffix on the resolved id', async () => {
		const root = tree({
			'node_modules/q/package.json': { name: 'q', main: 'index.js' },
			'node_modules/q/index.js': 'export default "q";',
			'src/esm.mjs': 'import v from "q?raw"; export default v;'
		});
		const seen = [];
		const bundle = await rollup({
			input: path.join(root, 'src/esm.mjs'),
			plugins: [serverBundleResolver(), { name: 'probe', load(id) { seen.push(id); return id.endsWith('?raw') ? 'export default "raw";' : null; } }]
		});
		await bundle.close();
		expect(seen).toContain(path.join(root, 'node_modules', 'q', 'index.js') + '?raw');
	});

	it('matches a sideEffects entry without a slash at any depth of the package', async () => {
		const root = tree({
			'node_modules/deep/package.json': { name: 'deep', sideEffects: ['keep.mjs'], module: 'index.mjs' },
			'node_modules/deep/index.mjs': 'import "./lib/keep.mjs"; import "./lib/drop.mjs"; export const used = "deep-used";',
			'node_modules/deep/lib/keep.mjs': 'globalThis.deepKeepRan = true;',
			'node_modules/deep/lib/drop.mjs': 'globalThis.deepDropRan = true;',
			'src/esm.mjs': 'import { used } from "deep"; export default [used, !!globalThis.deepKeepRan, !!globalThis.deepDropRan];'
		});
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toEqual(['deep-used', true, false]);
	});

	it('takes the export pattern with the longest prefix, whatever order the map lists them in', async () => {
		const root = tree({
			'node_modules/pat/package.json': { name: 'pat', exports: { './lib/*': './generic/*.mjs', './lib/special/*': './special/*.mjs' } },
			'node_modules/pat/generic/y.mjs': 'export default "generic-y";',
			'node_modules/pat/generic/special/x.mjs': 'export default "generic-special-x";',
			'node_modules/pat/special/x.mjs': 'export default "special-x";',
			'src/esm.mjs': 'import x from "pat/lib/special/x"; import y from "pat/lib/y"; export default [x, y];'
		});
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toEqual(['special-x', 'generic-y']);
	});

	it('tries .mjs before .js for an extensionless path', async () => {
		const root = tree({
			'node_modules/ext/package.json': { name: 'ext' },
			'node_modules/ext/thing.mjs': 'export default "mjs";',
			'node_modules/ext/thing.js': 'export default "js";',
			'src/esm.mjs': 'import v from "ext/thing"; export default v;'
		});
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toBe('mjs');
	});

	it('does not apply sideEffects to a package importing itself by name', async () => {
		const root = tree({
			'package.json': { name: 'app', sideEffects: false, exports: { './effect': './src/effect.mjs' } },
			'src/effect.mjs': 'globalThis.selfEffectRan = true;',
			'src/esm.mjs': 'import "app/effect"; export default !!globalThis.selfEffectRan;'
		});
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toBe(true);
	});

	it('does not apply the target package sideEffects to an imports map entry', async () => {
		const root = tree({
			'package.json': { name: 'app', imports: { '#fx': 'pure/effect.mjs' } },
			'node_modules/pure/package.json': { name: 'pure', sideEffects: false },
			'node_modules/pure/effect.mjs': 'globalThis.mappedEffectRan = true;',
			'src/esm.mjs': 'import "#fx"; export default !!globalThis.mappedEffectRan;'
		});
		const { out, written } = await build(root, ['src/esm.mjs']);
		expect(written.output.find((o) => o.fileName === 'esm_mjs.mjs').imports).toEqual([]);
		expect(run(out, 'esm_mjs')).toBe(true);
	});

	it('does not take sideEffects from a package.json above node_modules', async () => {
		const root = tree({
			'package.json': { name: 'app', sideEffects: false },
			'node_modules/noman/index.mjs': 'globalThis.nomanRan = true;',
			'src/esm.mjs': 'import "noman"; export default !!globalThis.nomanRan;'
		});
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toBe(true);
	});

	it('refuses an exports map that mixes subpath and condition keys', async () => {
		const root = tree({
			'node_modules/mixed/package.json': { name: 'mixed', exports: { '.': './a.mjs', node: './b.mjs' } },
			'node_modules/mixed/a.mjs': 'export default "a";',
			'node_modules/mixed/b.mjs': 'export default "b";',
			'src/esm.mjs': 'import v from "mixed"; export default v;'
		});
		const { warnings, modules } = await build(root, ['src/esm.mjs']);
		const own = warnings.filter((w) => w.plugin === 'svelte-adapter-uws:resolve').map((w) => w.message);
		expect(own.length).toBeGreaterThan(0);
		expect(own[0]).toContain('All keys must either start with ./, or without one.');
		expect(modules.some((id) => id.includes('node_modules'))).toBe(false);
	});

	it('refuses a pattern match that steps out of the mapped folder', async () => {
		const root = tree({
			'node_modules/seg/package.json': { name: 'seg', exports: { './lib/*': './lib/*.mjs' } },
			'node_modules/seg/lib/ok.mjs': 'export default "ok";',
			'node_modules/seg/secret.mjs': 'export default "secret";',
			'src/esm.mjs': 'import ok from "seg/lib/ok"; import secret from "seg/lib/../secret"; export default [ok, secret];'
		});
		const { warnings, modules } = await build(root, ['src/esm.mjs']);
		const own = warnings.filter((w) => w.plugin === 'svelte-adapter-uws:resolve').map((w) => w.message);
		expect(own.some((m) => m.includes('Could not resolve import "seg/lib/../secret"'))).toBe(true);
		expect(modules).toContain(path.join(root, 'node_modules', 'seg', 'lib', 'ok.mjs'));
		expect(modules.some((id) => id.endsWith('secret.mjs'))).toBe(false);
	});

	it('applies sideEffects to subpaths reached through an exports map', async () => {
		const root = tree({
			'node_modules/expfx/package.json': {
				name: 'expfx',
				sideEffects: ['./keep.mjs'],
				exports: { './keep': './keep.mjs', './drop': './drop.mjs' }
			},
			'node_modules/expfx/keep.mjs': 'globalThis.exportKeepRan = true;',
			'node_modules/expfx/drop.mjs': 'globalThis.exportDropRan = true;',
			'src/esm.mjs': 'import "expfx/keep"; import "expfx/drop"; export default [!!globalThis.exportKeepRan, !!globalThis.exportDropRan];'
		});
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toEqual([true, false]);
	});

	// Some installers give every file of a package its own symlink into a
	// store, package.json included, so the package root is only found by
	// resolving the manifest file itself.
	it('judges sideEffects of a package whose files are each a symlink against the store folder', async (ctx) => {
		const root = tree({
			'store/fx/package.json': { name: 'fx', sideEffects: ['./keep.mjs', './extra.mjs'], module: 'index.mjs' },
			'store/fx/index.mjs': 'import "./keep.mjs"; import "./drop.mjs"; export const used = "fx-used";',
			'store/fx/keep.mjs': 'globalThis.storeKeepRan = true;',
			'store/fx/drop.mjs': 'globalThis.storeDropRan = true;',
			'store/fx/extra.mjs': 'globalThis.storeExtraRan = true;',
			'src/esm.mjs': [
				'import { used } from "fx";',
				'import "fx/extra.mjs";',
				'export default [used, !!globalThis.storeKeepRan, !!globalThis.storeDropRan, !!globalThis.storeExtraRan];'
			].join('\n')
		});
		mkdirSync(path.join(root, 'node_modules', 'fx'), { recursive: true });
		for (const name of ['package.json', 'index.mjs', 'keep.mjs', 'drop.mjs', 'extra.mjs']) {
			try {
				symlinkSync(path.join(root, 'store', 'fx', name), path.join(root, 'node_modules', 'fx', name), 'file');
			} catch (error) {
				if (error.code !== 'EPERM' || process.platform !== 'win32') throw error;
				ctx.skip('creating a file symlink needs the symlink privilege on Windows (EPERM); the Linux CI job runs this case');
			}
		}
		const { out } = await build(root, ['src/esm.mjs']);
		expect(run(out, 'esm_mjs')).toEqual(['fx-used', true, false, true]);
	});

	it('judges sideEffects patterns of a linked package against its real path', async () => {
		const root = tree({
			'real/linkfx/package.json': { name: 'linkfx', sideEffects: ['./keep.mjs', './extra.mjs'], module: 'index.mjs' },
			'real/linkfx/index.mjs': 'import "./keep.mjs"; import "./drop.mjs"; export const used = "linkfx-used";',
			'real/linkfx/keep.mjs': 'globalThis.linkKeepRan = true;',
			'real/linkfx/drop.mjs': 'globalThis.linkDropRan = true;',
			'real/linkfx/extra.mjs': 'globalThis.linkExtraRan = true;',
			'real/linkmain/package.json': { name: 'linkmain', sideEffects: ['./index.mjs'], main: 'index.mjs' },
			'real/linkmain/index.mjs': 'globalThis.linkMainRan = true;',
			'src/esm.mjs': [
				'import { used } from "linkfx";',
				'import "linkfx/extra.mjs";',
				'import "linkmain";',
				'export default [used, !!globalThis.linkKeepRan, !!globalThis.linkDropRan, !!globalThis.linkExtraRan, !!globalThis.linkMainRan];'
			].join('\n')
		});
		mkdirSync(path.join(root, 'node_modules'), { recursive: true });
		for (const name of ['linkfx', 'linkmain']) {
			symlinkSync(path.join(root, 'real', name), path.join(root, 'node_modules', name), 'junction');
		}
		const { out } = await build(root, ['src/esm.mjs']);
		// A deep import reads the package from the folder it walks up to, a
		// bare one from the folder it lands in; both must be the real one.
		expect(run(out, 'esm_mjs')).toEqual(['linkfx-used', true, false, true, true]);
	});

	it('resolves an entry written as a path fragment from the project root, directory index included', async () => {
		const root = tree({ 'src/lib/index.mjs': 'export default "fragment-entry";' });
		const cwd = process.cwd();
		process.chdir(root);
		let modules;
		try {
			const bundle = await rollup({ input: 'src/lib', onwarn() {}, plugins: [serverBundleResolver()] });
			modules = bundle.cache.modules.map((m) => m.id);
			await bundle.close();
		} finally {
			process.chdir(cwd);
		}
		expect(modules).toEqual([path.join(root, 'src', 'lib', 'index.mjs')]);
	});

	it('resolves an import from a virtual module as if it came from the project root', async () => {
		const root = tree({
			'node_modules/qpkg/package.json': { name: 'qpkg', main: 'index.js' },
			'node_modules/qpkg/index.js': 'export default "from-root";'
		});
		const cwd = process.cwd();
		process.chdir(root);
		let resolver;
		try {
			resolver = serverBundleResolver();
		} finally {
			process.chdir(cwd);
		}
		const virtual = {
			name: 'virtual',
			resolveId(id) { return id === 'virtual:entry' ? '\0virtual' : null; },
			load(id) { return id === '\0virtual' ? 'import v from "qpkg"; export default v;' : null; }
		};
		const bundle = await rollup({ input: 'virtual:entry', onwarn() {}, plugins: [virtual, resolver] });
		const modules = bundle.cache.modules.map((m) => m.id);
		await bundle.close();
		expect(modules).toContain(path.join(root, 'node_modules', 'qpkg', 'index.js'));
	});
});

// What the package brings into an application is its dependencies, optional
// dependencies and required peers, transitively, as the lockfile resolves them.
// SvelteKit is one of those peers, and its own peer @sveltejs/vite-plugin-svelte
// depends on deepmerge; every SvelteKit application installs that plugin
// itself, so it is the one way in allowed.
function installedClosure(packages, { without = [] } = {}) {
	const parent = (key) => (key.includes('/node_modules/') ? key.slice(0, key.lastIndexOf('/node_modules/')) : '');
	const locate = (from, name) => {
		for (let dir = from; ; dir = parent(dir)) {
			const key = (dir ? dir + '/' : '') + 'node_modules/' + name;
			if (packages[key]) return key;
			if (!dir) return null;
		}
	};
	const nameOf = (key) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
	const seen = new Set();
	const queue = [''];
	while (queue.length) {
		const key = queue.shift();
		const entry = packages[key];
		const required = Object.keys(entry.peerDependencies || {})
			.filter((name) => !entry.peerDependenciesMeta?.[name]?.optional);
		for (const name of [...Object.keys({ ...entry.dependencies, ...entry.optionalDependencies }), ...required]) {
			if (without.includes(name)) continue;
			const found = locate(key, name);
			if (found && !seen.has(found)) {
				seen.add(found);
				queue.push(found);
			}
		}
	}
	return new Map([...seen].map((key) => [key, nameOf(key)]));
}

describe('installed dependency closure', () => {
	const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));

	it('reaches deepmerge only through @sveltejs/vite-plugin-svelte', () => {
		const closure = installedClosure(lock.packages);
		const names = [...closure.values()];
		expect(names).toContain('rollup');
		expect(names).toContain('@rollup/pluginutils');
		expect(names).toContain('@sveltejs/kit');
		expect(names).not.toContain('@rollup/plugin-node-resolve');
		const dependents = [...closure].filter(([key]) => {
			const entry = lock.packages[key];
			return Object.hasOwn({ ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies }, 'deepmerge');
		}).map(([, name]) => name);
		expect([...new Set(dependents)]).toEqual(['@sveltejs/vite-plugin-svelte']);
		expect([...installedClosure(lock.packages, { without: ['@sveltejs/vite-plugin-svelte'] }).values()]).not.toContain('deepmerge');
	});
});

// Build tools the adapter does not depend on: found in its own graph, else in
// the application root, as with a strict pnpm or Plug'n'Play install.
describe('build tool resolution from the application', () => {
	const app = () => tree({
		'package.json': { name: 'app', type: 'module' },
		'node_modules/app-only-tool/package.json': { name: 'app-only-tool', type: 'module', exports: './index.js' },
		'node_modules/app-only-tool/index.js': "export const loadEnv = () => ({ FROM: 'app' });\n",
		'node_modules/broken-tool/package.json': { name: 'broken-tool', type: 'module', exports: './index.js' },
		'node_modules/broken-tool/index.js': "import 'broken-tool-dependency';\nexport const x = 1;\n",
		// Vite 5's shape: functions copied onto module.exports, which Node cannot list by name.
		'node_modules/cjs-tool/package.json': { name: 'cjs-tool', type: 'module', exports: { import: './index.js', require: './index.cjs' } },
		'node_modules/cjs-tool/index.js': 'export const loadEnv = () => null;\n',
		'node_modules/cjs-tool/index.cjs': "Object.assign(module.exports, { loadEnv: () => ({ FROM: 'cjs' }) });\n"
	});

	// Vitest lists every CommonJS export by name and Node does not, so these
	// cases ask a copy of the resolver, whose own graph holds `files`, in plain Node.
	function answerInNode(specifier, root, files = {}) {
		const adapter = tree({
			'package.json': { name: 'adapter', type: 'module' },
			'node_modules/@rollup/pluginutils/package.json': { name: '@rollup/pluginutils', type: 'module', exports: './index.js' },
			'node_modules/@rollup/pluginutils/index.js': 'export const createFilter = () => () => true;\n',
			'ask.js': "import { resolveHostModule } from './build-resolve.js';\n" +
				'const [specifier, root] = process.argv.slice(2);\n' +
				"console.log(await resolveHostModule(specifier, root).then((tool) => 'loaded from ' + tool.loadEnv().FROM, (error) => 'rejected: ' + error.message));\n",
			...files
		});
		copyFileSync(new URL('../src/build-resolve.js', import.meta.url), path.join(adapter, 'build-resolve.js'));
		return execFileSync(process.execPath, [path.join(adapter, 'ask.js'), specifier, root], { encoding: 'utf8' });
	}

	it('prefers the adapter graph and falls back to the application root', async () => {
		const root = app();
		expect(typeof (await resolveHostModule('rollup', root)).rollup).toBe('function');
		expect((await resolveHostModule('app-only-tool', root)).loadEnv()).toEqual({ FROM: 'app' });
	});

	it('resolves to null only when the package itself is missing', async () => {
		const root = app();
		expect(await resolveHostModule('absent-build-tool', root)).toBeNull();
		await expect(resolveHostModule('broken-tool', root)).rejects.toThrow('broken-tool-dependency');
	});

	it('finds the functions of a tool whose application copy loads as CommonJS', () => {
		expect(answerInNode('cjs-tool', app())).toContain('loaded from cjs');
	}, 20000);

	// The application has a working copy, which must not hide the broken one. The
	// missing package's name only starts with the tool's.
	it.each([
		['Node', "import 'app-only-tool-helper';\n"],
		["Plug'n'Play", "throw Object.assign(new Error(\"app-only-tool tried to access app-only-tool-helper, but it isn't declared\"), { code: 'MODULE_NOT_FOUND', pnpCode: 'UNDECLARED_DEPENDENCY' });\n"]
	])('rethrows a missing dependency of a tool in the adapter graph, as %s reports it', (_, source) => {
		const answer = answerInNode('app-only-tool', app(), {
			'node_modules/app-only-tool/package.json': { name: 'app-only-tool', type: 'module', exports: './index.js' },
			'node_modules/app-only-tool/index.js': source
		});
		expect(answer).toMatch(/^rejected: .*app-only-tool-helper/);
	}, 20000);
});
