// The server bundle resolver, driven through a real Rollup build with the
// CommonJS and JSON plugins the adapter uses, over a node_modules tree written
// for each case. The bundle is then run in a separate Node process, so what a
// case asserts is the value the deployed server would compute.

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { rollup } from 'rollup';
import commonjs from '@rollup/plugin-commonjs';
import json from '@rollup/plugin-json';
import { serverBundleResolver } from '../src/build-resolve.js';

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
});

// What the package brings into an application is its dependencies and
// optional dependencies, transitively, as the lockfile resolves them.
describe('installed dependency closure', () => {
	it('does not reach deepmerge', () => {
		const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
		const packages = lock.packages;
		const locate = (from, name) => {
			for (let dir = from; ; dir = dir.includes('node_modules/') ? dir.slice(0, dir.lastIndexOf('/node_modules/')) : '') {
				const key = (dir ? dir + '/' : '') + 'node_modules/' + name;
				if (packages[key]) return key;
				if (!dir) return null;
			}
		};
		const seen = new Set();
		const queue = [''];
		while (queue.length) {
			const key = queue.shift();
			const entry = packages[key];
			for (const name of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) {
				const found = locate(key, name);
				if (found && !seen.has(found)) {
					seen.add(found);
					queue.push(found);
				}
			}
		}
		const names = [...seen].map((k) => k.slice(k.lastIndexOf('node_modules/') + 'node_modules/'.length));
		expect(names).toContain('rollup');
		expect(names).toContain('@rollup/pluginutils');
		expect(names).not.toContain('@rollup/plugin-node-resolve');
		expect(names).not.toContain('deepmerge');
	});
});
