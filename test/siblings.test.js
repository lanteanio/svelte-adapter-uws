import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mergeSiblingsRecord, prune } from '../scripts/siblings.js';

const name = 'svelte-adapter-uws';
const cut = (n) => `${name}-1.0.${n}-${String(n).repeat(12)}.tgz`;
let root;
let store;
let log;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'uws-siblings-'));
	store = join(root, '__cuts');
	mkdirSync(store);
	for (let n = 1; n <= 6; n++) {
		writeFileSync(join(store, cut(n)), '');
		utimesSync(join(store, cut(n)), n, n);
	}
	log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	log.mockRestore();
	rmSync(root, { recursive: true, force: true });
});

function installed(target, n) {
	mkdirSync(join(target, 'node_modules'), { recursive: true });
	writeFileSync(join(target, 'node_modules', '.siblings.json'), JSON.stringify({ [name]: { version: '1.0.' + n, tarball: join(store, cut(n)) } }));
}

it('keeps the newest cuts and those a linked worktree or a fixture has installed', () => {
	const repository = join(root, 'app');
	const worktree = join(root, 'elsewhere', 'worktree');
	// Without the hooks of whoever runs this.
	const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=' + root, '-C', repository, ...args], { stdio: 'pipe' });
	mkdirSync(repository);
	git('init', '-q');
	git('commit', '-q', '--allow-empty', '-m', 'first');
	git('worktree', 'add', '-q', '--detach', worktree);
	installed(worktree, 1);
	installed(join(repository, 'test', 'fixtures', 'kit3'), 3);

	prune(name, store, join(store, cut(6)));

	expect(readdirSync(store).sort()).toEqual([1, 3, 4, 5, 6].map(cut));
	expect(log.mock.calls).toEqual([['removed old cut ' + cut(2)]]);
}, 30_000);

it('reads the record of a repository git cannot open, and removes nothing when a record is damaged', () => {
	mkdirSync(join(root, 'broken', '.git'), { recursive: true });
	installed(join(root, 'broken'), 2);
	prune(name, store, join(store, cut(6)));
	expect(readdirSync(store).sort()).toEqual([2, 4, 5, 6].map(cut));
	writeFileSync(join(store, cut(1)), '');
	utimesSync(join(store, cut(1)), 1, 1);
	writeFileSync(join(root, 'broken', 'node_modules', '.siblings.json'), '{');
	log.mockClear();
	prune(name, store, join(store, cut(6)));
	expect(readdirSync(store)).toHaveLength(5);
	expect(log.mock.calls[0][0]).toContain('kept every old cut');
});

it('keeps the record of a cut that a later partial install left in place', () => {
	const target = join(root, 'app');
	installed(target, 1);
	const manifest = join(target, 'node_modules', name);
	mkdirSync(manifest);
	writeFileSync(join(manifest, 'package.json'), '{"version":"1.0.1"}');
	const previous = { version: '1.0.1', commit: 'a'.repeat(40), tarball: join(store, cut(1)) };
	writeFileSync(join(target, 'node_modules', '.siblings.json'), JSON.stringify({ [name]: previous }));
	const record = mergeSiblingsRecord(target, [{ name: 'svelte-realtime', version: '2.0.0', commit: 'b'.repeat(40), file: 'r.tgz' }]);
	expect(Object.keys(record).sort()).toEqual([name, 'svelte-realtime']);
	expect(record[name]).toEqual(previous);
	expect(existsSync(previous.tarball)).toBe(true);
});
