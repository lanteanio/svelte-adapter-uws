// Static asset directory walk security: symlink confinement, cycle/DAG safety,
// dotfile target enforcement, and precompressed sibling validation.
//
// `cacheDir` walks the static asset tree synchronously at boot. Without
// lstat/realpath confinement, dotfile target checks, and global visited-dir
// tracking, a symlink loop or diamond DAG can crash or stall boot, an
// out-of-root or dotfile-targeting symlink can expose secrets, and a `.br`/`.gz`
// directory or symlink can throw EISDIR or leak unintended bytes into cache.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { buildFixtureOnce } from './helpers/fixture-build.js';

function bindingLoads() {
	try {
		createRequire(import.meta.url).resolve('uWebSockets.js');
		return true;
	} catch {
		return false;
	}
}

const describeMaybe = bindingLoads() ? describe : describe.skip;

const SAMPLE = Array.from({ length: 100 }, (_, i) => `line ${i}: static asset security test payload\n`).join('');
const SAMPLE_BR = zlib.brotliCompressSync(Buffer.from(SAMPLE));
const SAMPLE_GZ = zlib.gzipSync(Buffer.from(SAMPLE));

/**
 * Create a lightweight stat-like object for virtual fs tests.
 * @param {'file' | 'dir' | 'symlink' | 'fifo'} kind
 * @param {number} [size]
 */
function fakeStat(kind, size = 16) {
	return {
		isFile: () => kind === 'file',
		isDirectory: () => kind === 'dir',
		isSymbolicLink: () => kind === 'symlink',
		mtimeMs: 1710000000000,
		size
	};
}

/**
 * Normalize a path for virtual fs map lookup across POSIX and Windows.
 * @param {string} p
 */
function normKey(p) {
	const resolved = path.resolve(p).replace(/\\/g, '/');
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Run `fn` while intercepting `fs` calls under `virtualPrefixes` with an
 * in-memory tree of files, directories, and symlinks (including cycles,
 * diamond DAGs, dangling links, dotfile targets, and out-of-root targets).
 * All other paths delegate to the real `node:fs` functions.
 *
 * @param {string[]} virtualPrefixes
 * @param {Map<string, { kind: 'dir', entries: string[] } | { kind: 'file', content: Buffer } | { kind: 'symlink', target: string, rawRealpath?: string } | { kind: 'fifo' }>} nodes
 * @param {(trace: { reads: string[], rawReads: string[], readdirs: string[] }) => void} fn
 */
function withVirtualFs(virtualPrefixes, nodes, fn) {
	const prefixes = virtualPrefixes.map(normKey);
	const isVirtual = (/** @type {unknown} */ p) => {
		if (typeof p !== 'string') return false;
		const k = normKey(p);
		return prefixes.some((pre) => k === pre || k.startsWith(pre + '/'));
	};

	const origRealpath = fs.realpathSync;
	const origLstat = fs.lstatSync;
	const origStat = fs.statSync;
	const origReaddir = fs.readdirSync;
	const origReadFile = fs.readFileSync;
	/** @type {{ reads: string[], rawReads: string[], readdirs: string[] }} */
	const trace = { reads: [], rawReads: [], readdirs: [] };

	/** @param {string} p @returns {string} */
	function resolveVirtual(p) {
		let cur = path.resolve(p);
		let rawOverride = null;
		for (let hops = 0; hops < 40; hops++) {
			const node = nodes.get(normKey(cur));
			if (!node) {
				const err = /** @type {NodeJS.ErrnoException} */ (new Error(`ENOENT: ${cur}`));
				err.code = 'ENOENT';
				throw err;
			}
			if (node.kind !== 'symlink') return rawOverride ?? cur;
			if (node.rawRealpath) rawOverride = node.rawRealpath;
			cur = path.resolve(node.target);
		}
		const err = /** @type {NodeJS.ErrnoException} */ (new Error(`ELOOP: ${p}`));
		err.code = 'ELOOP';
		throw err;
	}

	const spies = [
		vi.spyOn(fs, 'realpathSync').mockImplementation((p, opts) => {
			if (!isVirtual(p)) return origRealpath(p, opts);
			return resolveVirtual(String(p));
		}),
		vi.spyOn(fs, 'lstatSync').mockImplementation((p, opts) => {
			if (!isVirtual(p)) return origLstat(p, opts);
			const node = nodes.get(normKey(String(p)));
			if (!node) {
				if (opts && typeof opts === 'object' && opts.throwIfNoEntry === false) return undefined;
				const err = /** @type {NodeJS.ErrnoException} */ (new Error(`ENOENT: ${p}`));
				err.code = 'ENOENT';
				throw err;
			}
			return /** @type {any} */ (fakeStat(node.kind, node.kind === 'file' ? node.content.byteLength : 0));
		}),
		vi.spyOn(fs, 'statSync').mockImplementation((p, opts) => {
			if (!isVirtual(p)) return origStat(p, opts);
			try {
				const real = resolveVirtual(String(p));
				const node = nodes.get(normKey(real));
				if (!node) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
				return /** @type {any} */ (fakeStat(node.kind, node.kind === 'file' ? node.content.byteLength : 0));
			} catch (err) {
				if (opts && typeof opts === 'object' && opts.throwIfNoEntry === false) return undefined;
				throw err;
			}
		}),
		vi.spyOn(fs, 'readdirSync').mockImplementation((p, opts) => {
			if (!isVirtual(p)) return origReaddir(p, opts);
			const real = resolveVirtual(String(p));
			const key = normKey(real);
			trace.readdirs.push(key);
			const node = nodes.get(key);
			if (!node || node.kind !== 'dir') {
				const err = /** @type {NodeJS.ErrnoException} */ (new Error(`ENOTDIR: ${p}`));
				err.code = 'ENOTDIR';
				throw err;
			}
			return /** @type {any} */ (node.entries);
		}),
		vi.spyOn(fs, 'readFileSync').mockImplementation((p, opts) => {
			if (!isVirtual(p)) return origReadFile(p, opts);
			trace.rawReads.push(normKey(String(p)));
			const real = resolveVirtual(String(p));
			const key = normKey(real);
			trace.reads.push(key);
			const node = nodes.get(key);
			if (!node || node.kind !== 'file') {
				const err = /** @type {NodeJS.ErrnoException} */ (new Error(`EISDIR: ${p}`));
				err.code = 'EISDIR';
				throw err;
			}
			return /** @type {any} */ (node.content);
		})
	];

	try {
		fn(trace);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

describeMaybe('static assets walk: symlink confinement, cycle/DAG safety, and sibling checks', () => {
	/** @type {(dir: string, urlPrefix: string, immutable: boolean) => void} */
	let cacheDir;
	/** @type {Map<string, any>} */
	let staticCache;
	let tmpBase = '';

	beforeAll(async () => {
		expect(buildFixtureOnce(), 'fixture build must succeed for this integration test').toBe(true);
		({ cacheDir } = await import('./fixture/build/handler/static-assets.js'));
		({ staticCache } = await import('./fixture/build/handler/state.js'));
		tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'uws-static-sec-'));
	}, 240000);

	afterAll(() => {
		if (tmpBase) fs.rmSync(tmpBase, { recursive: true, force: true });
	});

	describe('on-disk edge cases (no symlinks required)', () => {
		it('handles a non-existent root directory cleanly', () => {
			expect(() => cacheDir(path.join(tmpBase, 'does-not-exist'), '/sec-missing', false)).not.toThrow();
			expect(staticCache.get('/sec-missing/index.html')).toBeUndefined();
		});

		it('handles a root path that is a regular file cleanly', () => {
			const filePath = path.join(tmpBase, 'not-a-dir.txt');
			fs.writeFileSync(filePath, 'hello');
			expect(() => cacheDir(filePath, '/sec-not-dir', false)).not.toThrow();
		});

		it('does not throw EISDIR when .br or .gz sibling is a directory', () => {
			const dir = path.join(tmpBase, 'sibling-dir');
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, 'app.js'), SAMPLE);
			fs.mkdirSync(path.join(dir, 'app.js.br'));
			fs.writeFileSync(path.join(dir, 'app.js.br', 'nested.txt'), 'inside-br-dir');
			fs.mkdirSync(path.join(dir, 'app.js.gz'));
			fs.writeFileSync(path.join(dir, 'app.js.gz', 'nested.txt'), 'inside-gz-dir');

			expect(() => cacheDir(dir, '/sec-sib-dir', false)).not.toThrow();

			const entry = staticCache.get('/sec-sib-dir/app.js');
			expect(entry).toBeTruthy();
			expect(entry.brBuffer).toBeUndefined();
			expect(entry.gzBuffer).toBeUndefined();
			expect(staticCache.get('/sec-sib-dir/app.js.br/nested.txt')?.buffer.toString()).toBe('inside-br-dir');
			expect(staticCache.get('/sec-sib-dir/app.js.gz/nested.txt')?.buffer.toString()).toBe('inside-gz-dir');
		});

		it('indexes regular .br and .gz sibling files and hides them as standalone entries', () => {
			const dir = path.join(tmpBase, 'sibling-ok');
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, 'bundle.js'), SAMPLE);
			fs.writeFileSync(path.join(dir, 'bundle.js.br'), SAMPLE_BR);
			fs.writeFileSync(path.join(dir, 'bundle.js.gz'), SAMPLE_GZ);

			cacheDir(dir, '/sec-sib-ok', false);

			const entry = staticCache.get('/sec-sib-ok/bundle.js');
			expect(entry).toBeTruthy();
			expect(entry.brBuffer?.equals(SAMPLE_BR)).toBe(true);
			expect(entry.gzBuffer?.equals(SAMPLE_GZ)).toBe(true);
			expect(staticCache.get('/sec-sib-ok/bundle.js.br')).toBeUndefined();
			expect(staticCache.get('/sec-sib-ok/bundle.js.gz')).toBeUndefined();
		});
	});

	describe('symlink cycle/DAG safety, dotfile target enforcement, and root confinement', () => {
		const root = path.join(os.tmpdir(), 'uws-vroot-static');
		const outside = path.join(os.tmpdir(), 'uws-vroot-outside');
		const prefixSpoof = path.join(os.tmpdir(), 'uws-vroot-static-secret');

		it('terminates on self-loop and nested self-loop symlinks without crashing boot', () => {
			const nodes = new Map([
				[normKey(root), { kind: 'dir', entries: ['loop', 'ok.txt', 'sub'] }],
				[normKey(path.join(root, 'loop')), { kind: 'symlink', target: root }],
				[normKey(path.join(root, 'ok.txt')), { kind: 'file', content: Buffer.from('root-ok') }],
				[normKey(path.join(root, 'sub')), { kind: 'dir', entries: ['self', 'inner.txt'] }],
				[normKey(path.join(root, 'sub', 'self')), { kind: 'symlink', target: path.join(root, 'sub') }],
				[normKey(path.join(root, 'sub', 'inner.txt')), { kind: 'file', content: Buffer.from('inner-ok') }]
			]);

			withVirtualFs([root], /** @type {any} */ (nodes), (trace) => {
				expect(() => cacheDir(root, '/v-self-loop', false)).not.toThrow();
				expect(trace.readdirs).toHaveLength(2);
			});

			expect(staticCache.get('/v-self-loop/ok.txt')?.buffer.toString()).toBe('root-ok');
			expect(staticCache.get('/v-self-loop/sub/inner.txt')?.buffer.toString()).toBe('inner-ok');
		});

		it('terminates on mutual and three-way cycles with zero duplicated buffers', () => {
			const dirA = path.join(root, 'a');
			const dirB = path.join(root, 'b');
			const dirC = path.join(root, 'c');
			const nodes = new Map([
				[normKey(root), { kind: 'dir', entries: ['a', 'b', 'c'] }],
				[normKey(dirA), { kind: 'dir', entries: ['a.txt', 'to_b'] }],
				[normKey(path.join(dirA, 'a.txt')), { kind: 'file', content: Buffer.from('from-a') }],
				[normKey(path.join(dirA, 'to_b')), { kind: 'symlink', target: dirB }],
				[normKey(dirB), { kind: 'dir', entries: ['b.txt', 'to_c', 'to_a'] }],
				[normKey(path.join(dirB, 'b.txt')), { kind: 'file', content: Buffer.from('from-b') }],
				[normKey(path.join(dirB, 'to_c')), { kind: 'symlink', target: dirC }],
				[normKey(path.join(dirB, 'to_a')), { kind: 'symlink', target: dirA }],
				[normKey(dirC), { kind: 'dir', entries: ['c.txt', 'to_a'] }],
				[normKey(path.join(dirC, 'c.txt')), { kind: 'file', content: Buffer.from('from-c') }],
				[normKey(path.join(dirC, 'to_a')), { kind: 'symlink', target: dirA }]
			]);

			withVirtualFs([root], /** @type {any} */ (nodes), (trace) => {
				expect(() => cacheDir(root, '/v-mutual', false)).not.toThrow();
				// Root + a + b + c: each real directory visited exactly once.
				expect(trace.readdirs).toHaveLength(4);
			});

			expect(staticCache.get('/v-mutual/a/a.txt')?.buffer.toString()).toBe('from-a');
			expect(staticCache.get('/v-mutual/b/b.txt')?.buffer.toString()).toBe('from-b');
			expect(staticCache.get('/v-mutual/c/c.txt')?.buffer.toString()).toBe('from-c');
			expect(staticCache.get('/v-mutual/a/to_b/b.txt')).toBeUndefined();
			expect(staticCache.get('/v-mutual/b/to_a/a.txt')).toBeUndefined();
		});

		it('traverses a 26-level symlink diamond DAG in strictly linear O(V + E) time', () => {
			// An ancestor-only cycle check would explore 2^26 (>67M) paths here.
			const levels = 26;
			/** @type {Map<string, any>} */
			const nodes = new Map();
			const topEntries = [];
			for (let i = 0; i <= levels; i++) {
				const name = `d${String(i).padStart(2, '0')}`;
				topEntries.push(name);
				const dirPath = path.join(root, name);
				if (i < levels) {
					const nextPath = path.join(root, `d${String(i + 1).padStart(2, '0')}`);
					nodes.set(normKey(dirPath), { kind: 'dir', entries: ['left', 'right'] });
					nodes.set(normKey(path.join(dirPath, 'left')), { kind: 'symlink', target: nextPath });
					nodes.set(normKey(path.join(dirPath, 'right')), { kind: 'symlink', target: nextPath });
				} else {
					nodes.set(normKey(dirPath), { kind: 'dir', entries: ['leaf.txt'] });
					nodes.set(normKey(path.join(dirPath, 'leaf.txt')), { kind: 'file', content: Buffer.from('diamond-leaf') });
				}
			}
			nodes.set(normKey(root), { kind: 'dir', entries: topEntries });

			withVirtualFs([root], nodes, (trace) => {
				expect(() => cacheDir(root, '/v-diamond', false)).not.toThrow();
				// Root + d00..d26 = 28 directories, visited at most once each.
				expect(trace.readdirs).toHaveLength(levels + 2);
			});

			expect(staticCache.get('/v-diamond/d26/leaf.txt')?.buffer.toString()).toBe('diamond-leaf');
		});

		it('traverses a dense 10-directory symlink clique in O(V + E) with no duplicate entries', () => {
			// An ancestor-only check would explore O(N!) permutations here.
			const n = 10;
			/** @type {Map<string, any>} */
			const nodes = new Map();
			const topEntries = [];
			for (let i = 0; i < n; i++) topEntries.push(`n${i}`);
			nodes.set(normKey(root), { kind: 'dir', entries: topEntries });

			for (let i = 0; i < n; i++) {
				const dirI = path.join(root, `n${i}`);
				const entries = ['file.txt'];
				nodes.set(normKey(path.join(dirI, 'file.txt')), { kind: 'file', content: Buffer.from(`node-${i}`) });
				for (let j = 0; j < n; j++) {
					if (i === j) continue;
					const linkName = `to_n${j}`;
					entries.push(linkName);
					nodes.set(normKey(path.join(dirI, linkName)), { kind: 'symlink', target: path.join(root, `n${j}`) });
				}
				nodes.set(normKey(dirI), { kind: 'dir', entries });
			}

			withVirtualFs([root], nodes, (trace) => {
				expect(() => cacheDir(root, '/v-clique', false)).not.toThrow();
				expect(trace.readdirs).toHaveLength(n + 1);
			});

			for (let i = 0; i < n; i++) {
				expect(staticCache.get(`/v-clique/n${i}/file.txt`)?.buffer.toString()).toBe(`node-${i}`);
			}
			expect(staticCache.get('/v-clique/n0/to_n1/file.txt')).toBeUndefined();
		});

		it('skips broken symlinks and non-file special entries cleanly without crashing boot', () => {
			const nodes = new Map([
				[normKey(root), { kind: 'dir', entries: ['broken.txt', 'pipe', 'ok.txt'] }],
				[normKey(path.join(root, 'broken.txt')), { kind: 'symlink', target: path.join(root, 'missing.txt') }],
				[normKey(path.join(root, 'pipe')), { kind: 'fifo' }],
				[normKey(path.join(root, 'ok.txt')), { kind: 'file', content: Buffer.from('good') }]
			]);

			withVirtualFs([root], /** @type {any} */ (nodes), () => {
				expect(() => cacheDir(root, '/v-broken', false)).not.toThrow();
			});

			expect(staticCache.get('/v-broken/ok.txt')?.buffer.toString()).toBe('good');
			expect(staticCache.get('/v-broken/broken.txt')).toBeUndefined();
			expect(staticCache.get('/v-broken/pipe')).toBeUndefined();
		});

		it('refuses out-of-root file, directory, chained, and sibling-prefix symlinks', () => {
			const secretFile = path.join(outside, 'secret.txt');
			const spoofFile = path.join(prefixSpoof, 'leak.txt');
			const nodes = new Map([
				[normKey(root), { kind: 'dir', entries: ['ok.txt', 'escape.txt', 'escape-dir', 'chain.txt', 'hop.txt', 'prefix-spoof.txt'] }],
				[normKey(path.join(root, 'ok.txt')), { kind: 'file', content: Buffer.from('public') }],
				[normKey(path.join(root, 'escape.txt')), { kind: 'symlink', target: secretFile }],
				[normKey(path.join(root, 'escape-dir')), { kind: 'symlink', target: outside }],
				[normKey(path.join(root, 'hop.txt')), { kind: 'symlink', target: secretFile }],
				[normKey(path.join(root, 'chain.txt')), { kind: 'symlink', target: path.join(root, 'hop.txt') }],
				[normKey(path.join(root, 'prefix-spoof.txt')), { kind: 'symlink', target: spoofFile }],
				[normKey(outside), { kind: 'dir', entries: ['secret.txt'] }],
				[normKey(secretFile), { kind: 'file', content: Buffer.from('TOP_SECRET') }],
				[normKey(prefixSpoof), { kind: 'dir', entries: ['leak.txt'] }],
				[normKey(spoofFile), { kind: 'file', content: Buffer.from('PREFIX_LEAK') }]
			]);

			/** @type {string[]} */
			let readPaths = [];
			withVirtualFs([root, outside, prefixSpoof], /** @type {any} */ (nodes), (trace) => {
				cacheDir(root, '/v-escape', false);
				readPaths = trace.reads;
			});

			expect(staticCache.get('/v-escape/ok.txt')?.buffer.toString()).toBe('public');
			expect(staticCache.get('/v-escape/escape.txt')).toBeUndefined();
			expect(staticCache.get('/v-escape/escape-dir/secret.txt')).toBeUndefined();
			expect(staticCache.get('/v-escape/chain.txt')).toBeUndefined();
			expect(staticCache.get('/v-escape/hop.txt')).toBeUndefined();
			expect(staticCache.get('/v-escape/prefix-spoof.txt')).toBeUndefined();
			expect(readPaths).not.toContain(normKey(secretFile));
			expect(readPaths).not.toContain(normKey(spoofFile));
		});

		it('blocks in-root symlinks targeting dot-excluded files, directories, and siblings when STATIC_DOTFILES is false', () => {
			const envFile = path.join(root, '.env');
			const gitDir = path.join(root, '.git');
			const gitConfig = path.join(gitDir, 'config');
			const wkDir = path.join(root, '.well-known');
			const wkSecurity = path.join(wkDir, 'security.txt');
			const wkNestedSecret = path.join(wkDir, '.nested-secret');
			const nodes = new Map([
				[normKey(root), {
					kind: 'dir',
					entries: [
						'.env', '.git', '.well-known',
						'public.txt', 'dirlink', 'nested-dot.txt', 'wk-link.txt',
						'app.js', 'app.js.br', 'app.js.gz'
					]
				}],
				[normKey(envFile), { kind: 'file', content: Buffer.from('SECRET_KEY=1') }],
				[normKey(gitDir), { kind: 'dir', entries: ['config'] }],
				[normKey(gitConfig), { kind: 'file', content: Buffer.from('[core]') }],
				[normKey(wkDir), { kind: 'dir', entries: ['security.txt', '.nested-secret'] }],
				[normKey(wkSecurity), { kind: 'file', content: Buffer.from('Contact: security@example.com') }],
				[normKey(wkNestedSecret), { kind: 'file', content: Buffer.from('HIDDEN_WK') }],
				[normKey(path.join(root, 'public.txt')), { kind: 'symlink', target: envFile }],
				[normKey(path.join(root, 'dirlink')), { kind: 'symlink', target: gitDir }],
				[normKey(path.join(root, 'nested-dot.txt')), { kind: 'symlink', target: wkNestedSecret }],
				[normKey(path.join(root, 'wk-link.txt')), { kind: 'symlink', target: wkSecurity }],
				[normKey(path.join(root, 'app.js')), { kind: 'file', content: Buffer.from(SAMPLE) }],
				[normKey(path.join(root, 'app.js.br')), { kind: 'symlink', target: envFile }],
				[normKey(path.join(root, 'app.js.gz')), { kind: 'symlink', target: envFile }]
			]);

			/** @type {string[]} */
			let readPaths = [];
			withVirtualFs([root], /** @type {any} */ (nodes), (trace) => {
				cacheDir(root, '/v-dot-sym', false);
				readPaths = trace.reads;
			});

			expect(staticCache.get('/v-dot-sym/public.txt')).toBeUndefined();
			expect(staticCache.get('/v-dot-sym/dirlink/config')).toBeUndefined();
			expect(staticCache.get('/v-dot-sym/nested-dot.txt')).toBeUndefined();
			expect(staticCache.get('/v-dot-sym/.well-known/.nested-secret')).toBeUndefined();
			expect(staticCache.get('/v-dot-sym/app.js')?.brBuffer).toBeUndefined();
			expect(staticCache.get('/v-dot-sym/app.js')?.gzBuffer).toBeUndefined();
			expect(readPaths).not.toContain(normKey(envFile));
			expect(readPaths).not.toContain(normKey(gitConfig));
			expect(readPaths).not.toContain(normKey(wkNestedSecret));

			// Top-level .well-known non-dot targets remain permitted.
			expect(staticCache.get('/v-dot-sym/.well-known/security.txt')?.buffer.toString()).toBe('Contact: security@example.com');
			expect(staticCache.get('/v-dot-sym/wk-link.txt')?.buffer.toString()).toBe('Contact: security@example.com');
		});

		it('walks real directories before symlink aliases and reads verified resolvedPath for file symlinks', () => {
			const sub = path.join(root, 'sub');
			const realFile = path.join(root, 'real.txt');
			const linkFile = path.join(root, 'link.txt');
			const nodes = new Map([
				[normKey(root), { kind: 'dir', entries: ['alias-dir', 'link.txt', 'real.txt', 'sub'] }],
				[normKey(path.join(root, 'alias-dir')), { kind: 'symlink', target: sub }],
				[normKey(linkFile), { kind: 'symlink', target: realFile }],
				[normKey(realFile), { kind: 'file', content: Buffer.from('real-content') }],
				[normKey(sub), { kind: 'dir', entries: ['nested.txt'] }],
				[normKey(path.join(sub, 'nested.txt')), { kind: 'file', content: Buffer.from('nested-content') }]
			]);

			/** @type {string[]} */
			let rawReads = [];
			withVirtualFs([root], /** @type {any} */ (nodes), (trace) => {
				cacheDir(root, '/v-inroot', false);
				rawReads = trace.rawReads;
				// Root + sub only; alias-dir does not shadow or re-walk sub.
				expect(trace.readdirs).toHaveLength(2);
			});

			expect(staticCache.get('/v-inroot/real.txt')?.buffer.toString()).toBe('real-content');
			expect(staticCache.get('/v-inroot/link.txt')?.buffer.toString()).toBe('real-content');
			// Canonical real directory owns its path; symlink alias does not shadow or duplicate it.
			expect(staticCache.get('/v-inroot/sub/nested.txt')?.buffer.toString()).toBe('nested-content');
			expect(staticCache.get('/v-inroot/alias-dir/nested.txt')).toBeUndefined();
			// TOCTOU hardening: cacheDir reads the verified resolvedPath, never the symlink path directly.
			expect(rawReads).not.toContain(normKey(linkFile));
			expect(rawReads.filter((p) => p === normKey(realFile))).toHaveLength(2);
		});

		it('normalizes Windows directory casing in visitedDirs so case-variant junctions cannot re-enter', () => {
			const sub = path.join(root, 'SubDir');
			const altCaseSub = process.platform === 'win32'
				? sub.toUpperCase()
				: sub;
			const nodes = new Map([
				[normKey(root), { kind: 'dir', entries: ['SubDir', 'alt-case-link'] }],
				[normKey(sub), { kind: 'dir', entries: ['item.txt'] }],
				[normKey(path.join(sub, 'item.txt')), { kind: 'file', content: Buffer.from('cased') }],
				[normKey(path.join(root, 'alt-case-link')), { kind: 'symlink', target: sub, rawRealpath: altCaseSub }]
			]);

			withVirtualFs([root], /** @type {any} */ (nodes), (trace) => {
				cacheDir(root, '/v-casing', false);
				expect(trace.readdirs).toHaveLength(2);
			});

			expect(staticCache.get('/v-casing/SubDir/item.txt')?.buffer.toString()).toBe('cased');
			expect(staticCache.get('/v-casing/alt-case-link/item.txt')).toBeUndefined();
		});

		it('guards .br and .gz siblings against out-of-root symlinks, broken symlinks, and dir symlinks', () => {
			const outsideBr = path.join(outside, 'secret.br');
			const outsideGz = path.join(outside, 'secret.gz');
			const sub = path.join(root, 'sub');
			const nodes = new Map([
				[normKey(root), {
					kind: 'dir',
					entries: [
						'escaped-sib.js', 'escaped-sib.js.br', 'escaped-sib.js.gz',
						'broken-sib.js', 'broken-sib.js.br',
						'dir-sib.js', 'dir-sib.js.br',
						'inroot-sib.js', 'inroot-sib.js.br', 'real-compressed.br',
						'sub'
					]
				}],
				[normKey(path.join(root, 'escaped-sib.js')), { kind: 'file', content: Buffer.from(SAMPLE) }],
				[normKey(path.join(root, 'escaped-sib.js.br')), { kind: 'symlink', target: outsideBr }],
				[normKey(path.join(root, 'escaped-sib.js.gz')), { kind: 'symlink', target: outsideGz }],
				[normKey(path.join(root, 'broken-sib.js')), { kind: 'file', content: Buffer.from(SAMPLE) }],
				[normKey(path.join(root, 'broken-sib.js.br')), { kind: 'symlink', target: path.join(root, 'missing.br') }],
				[normKey(path.join(root, 'dir-sib.js')), { kind: 'file', content: Buffer.from(SAMPLE) }],
				[normKey(path.join(root, 'dir-sib.js.br')), { kind: 'symlink', target: sub }],
				[normKey(path.join(root, 'inroot-sib.js')), { kind: 'file', content: Buffer.from(SAMPLE) }],
				[normKey(path.join(root, 'inroot-sib.js.br')), { kind: 'symlink', target: path.join(root, 'real-compressed.br') }],
				[normKey(path.join(root, 'real-compressed.br')), { kind: 'file', content: SAMPLE_BR }],
				[normKey(sub), { kind: 'dir', entries: [] }],
				[normKey(outside), { kind: 'dir', entries: ['secret.br', 'secret.gz'] }],
				[normKey(outsideBr), { kind: 'file', content: Buffer.from('tiny-secret-br') }],
				[normKey(outsideGz), { kind: 'file', content: Buffer.from('tiny-secret-gz') }]
			]);

			/** @type {string[]} */
			let readPaths = [];
			withVirtualFs([root, outside], /** @type {any} */ (nodes), (trace) => {
				expect(() => cacheDir(root, '/v-sib-sec', false)).not.toThrow();
				readPaths = trace.reads;
			});

			const escaped = staticCache.get('/v-sib-sec/escaped-sib.js');
			expect(escaped).toBeTruthy();
			expect(escaped.brBuffer).toBeUndefined();
			expect(escaped.gzBuffer).toBeUndefined();
			expect(readPaths).not.toContain(normKey(outsideBr));
			expect(readPaths).not.toContain(normKey(outsideGz));

			const broken = staticCache.get('/v-sib-sec/broken-sib.js');
			expect(broken).toBeTruthy();
			expect(broken.brBuffer).toBeUndefined();

			const dirSib = staticCache.get('/v-sib-sec/dir-sib.js');
			expect(dirSib).toBeTruthy();
			expect(dirSib.brBuffer).toBeUndefined();

			const inroot = staticCache.get('/v-sib-sec/inroot-sib.js');
			expect(inroot).toBeTruthy();
			expect(inroot.brBuffer?.equals(SAMPLE_BR)).toBe(true);
		});
	});

	describe('real OS symlinks (when permitted by host)', () => {
		it('enforces cycle safety and root confinement against real filesystem links', (context) => {
			const root = path.join(tmpBase, 'os-root');
			const outside = path.join(tmpBase, 'os-outside');
			fs.mkdirSync(path.join(root, 'a'), { recursive: true });
			fs.mkdirSync(path.join(root, 'b'), { recursive: true });
			fs.mkdirSync(outside, { recursive: true });
			fs.writeFileSync(path.join(root, 'a', 'ok.txt'), 'a-ok');
			fs.writeFileSync(path.join(root, 'b', 'ok.txt'), 'b-ok');
			fs.writeFileSync(path.join(outside, 'secret.txt'), 'host-secret');

			const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
			try {
				fs.symlinkSync(root, path.join(root, 'self-loop'), dirLinkType);
				fs.symlinkSync(path.join(root, 'b'), path.join(root, 'a', 'to_b'), dirLinkType);
				fs.symlinkSync(path.join(root, 'a'), path.join(root, 'b', 'to_a'), dirLinkType);
				fs.symlinkSync(outside, path.join(root, 'escape-dir'), dirLinkType);
			} catch (err) {
				if (['EPERM', 'ENOSYS'].includes(/** @type {NodeJS.ErrnoException} */ (err).code ?? '')) {
					return context.skip();
				}
				throw err;
			}

			expect(() => cacheDir(root, '/os-sym', false)).not.toThrow();
			expect(staticCache.get('/os-sym/a/ok.txt')?.buffer.toString()).toBe('a-ok');
			expect(staticCache.get('/os-sym/b/ok.txt')?.buffer.toString()).toBe('b-ok');
			expect(staticCache.get('/os-sym/escape-dir/secret.txt')).toBeUndefined();
		});
	});
});
