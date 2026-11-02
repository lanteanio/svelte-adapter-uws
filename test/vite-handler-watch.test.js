import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { snapshotHandlerFiles, watchHandlerFiles } from '../src/vite-handler-watch.js';

const base = realpathSync.native(tmpdir());
const owned = [];
afterEach(() => {
	for (const { root, stop } of owned.splice(0)) {
		stop?.();
		if (path.dirname(root) !== base || !path.basename(root).startsWith('uws-handler-watch-')) throw new Error('Unexpected test root');
		rmSync(root, { recursive: true, force: true });
	}
});

function fixture(present = true) {
	const root = mkdtempSync(path.join(base, 'uws-handler-watch-'));
	const file = path.join(root, 'hooks.ws.js');
	if (present) writeFileSync(file, 'version one');
	const ownedRoot = { root, stop: null };
	owned.push(ownedRoot);
	const watcher = new EventEmitter();
	const events = [];
	for (const event of ['change', 'add', 'unlink']) watcher.on(event, file => events.push([event, file]));
	const captured = snapshotHandlerFiles([file]);
	return { root, file, watcher, events, start() {
		const watch = watchHandlerFiles(watcher, captured);
		ownedRoot.stop = () => watch.close();
		watch.activate();
		return watch;
	} };
}

describe('development handler watcher reconciliation', () => {
	it('repairs a save between configuration snapshot and native subscription exactly once', () => {
		const f = fixture();
		writeFileSync(f.file, 'version two');
		f.start();
		expect(f.events).toEqual([['change', f.file]]);
		f.watcher.emit('change', f.file);
		f.watcher.emit('change', f.file);
		expect(f.events).toEqual([['change', f.file]]);
	});

	it('deduplicates later listeners and all notifications for the same repaired revision', () => {
		const f = fixture();
		const all = [];
		const later = [];
		f.watcher.on('all', (event, file) => all.push([event, file]));
		const watch = watchHandlerFiles(f.watcher, snapshotHandlerFiles([f.file]));
		owned.at(-1).stop = () => watch.close();
		f.watcher.on('change', file => later.push(file));
		writeFileSync(f.file, 'version two');
		watch.activate();
		expect(f.events).toEqual([['change', f.file]]);
		expect(later).toEqual([f.file]);
		expect(all).toEqual([['change', f.file]]);
		f.watcher.emit('change', f.file);
		f.watcher.emit('all', 'change', f.file);
		expect(f.events).toEqual([['change', f.file]]);
		expect(later).toEqual([f.file]);
		expect(all).toEqual([['change', f.file]]);
	});

	it.each(['inside', 'parent'])('uses the watcher cwd for event paths and revision identity: %s', location => {
		const f = fixture();
		const cwd = location === 'inside' ? f.root : path.dirname(f.root);
		const relative = path.relative(cwd, f.file);
		f.watcher.options = { cwd };
		const all = [];
		f.watcher.on('all', (...args) => all.push(args));
		writeFileSync(f.file, 'version two');
		f.start();
		expect(f.events).toEqual([['change', relative]]);
		expect(all).toEqual([['change', relative]]);
		f.watcher.emit('change', relative);
		f.watcher.emit('all', 'change', relative);
		f.watcher.emit('change', f.file);
		f.watcher.emit('all', 'change', f.file);
		expect(f.events).toEqual([['change', relative]]);
		expect(all).toEqual([['change', relative]]);
		writeFileSync(f.file, 'version three');
		f.watcher.emit('change', relative);
		f.watcher.emit('all', 'change', relative);
		expect(f.events).toEqual([['change', relative], ['change', relative]]);
		expect(all).toEqual([['change', relative], ['change', relative]]);
	});

	it('records a backend revision emitted reentrantly during a synthetic change', async () => {
		const f = fixture();
		const changes = [];
		const all = [];
		let onceChanges = 0;
		let onceAll = 0;
		f.watcher.once('change', () => { onceChanges++; });
		const watch = watchHandlerFiles(f.watcher, snapshotHandlerFiles([f.file]));
		owned.at(-1).stop = () => watch.close();
		f.watcher.once('all', () => { onceAll++; });
		f.watcher.on('all', event => all.push(event));
		f.watcher.on('change', () => {
			changes.push(readFileSync(f.file, 'utf8'));
			if (changes.length !== 1) return;
			writeFileSync(f.file, 'version three');
			f.watcher.emit('change', f.file);
			f.watcher.emit('all', 'change', f.file);
		});
		writeFileSync(f.file, 'version two');
		watch.activate();
		watch.activate();
		await new Promise(resolve => setTimeout(resolve, 80));
		expect(changes).toEqual(['version two', 'version three']);
		expect(f.events).toEqual([['change', f.file], ['change', f.file]]);
		expect(all).toEqual(['change', 'change']);
		expect(onceChanges).toBe(1);
		expect(onceAll).toBe(1);
	});

	it.each([true, false])('supplies awaitWriteFinish stats for an existing file: %s', async present => {
		const f = fixture(present);
		f.watcher.options = { awaitWriteFinish: { stabilityThreshold: 30, pollInterval: 5 }, alwaysStat: false };
		const event = present ? 'change' : 'add';
		const observed = [];
		const all = [];
		f.watcher.on(event, (file, stats) => observed.push([file, stats]));
		f.watcher.on('all', (...args) => all.push(args));
		writeFileSync(f.file, 'version two');
		f.start();
		expect(observed).toEqual([]);
		await expect.poll(() => observed.length).toBe(1);
		const stats = observed[0][1];
		expect(stats?.isFile()).toBe(true);
		expect(typeof stats.size).toBe('number');
		expect(stats.size).toBe(Buffer.byteLength('version two'));
		expect(all).toHaveLength(1);
		expect(all[0]).toEqual([event, f.file, stats]);
		expect(all[0][2]).toBe(stats);
	});

	it('retains non-file EventEmitter behavior while its wrapper is installed', () => {
		const f = fixture();
		f.start();
		const bare = new EventEmitter();
		expect(f.watcher.emit()).toBe(bare.emit());
		const unrelated = Symbol('unrelated');
		expect(f.watcher.emit(unrelated)).toBe(bare.emit(unrelated));
		const received = [];
		f.watcher.once('custom', value => received.push(value));
		expect(f.watcher.emit('custom', 'value')).toBe(true);
		expect(received).toEqual(['value']);
	});
	it('preserves a later emit wrapper and restores only the emitter it owns', () => {
		const f = fixture();
		const original = f.watcher.emit;
		const watch = f.start();
		const installed = f.watcher.emit;
		let calls = 0;
		const later = function (...args) { calls++; return installed.apply(this, args); };
		f.watcher.emit = later;
		watch.close();
		expect(f.watcher.emit).toBe(later);
		f.watcher.emit('change', f.file);
		expect(calls).toBe(1);
		expect(f.events).toEqual([['change', f.file]]);
		const other = fixture();
		const otherOriginal = other.watcher.emit;
		other.start().close();
		expect(other.watcher.emit).toBe(otherOriginal);
		expect(original).toBe(otherOriginal);
	});

	it('keeps a later identical-byte save and unrelated file events', () => {
		const f = fixture();
		writeFileSync(f.file, 'version two');
		f.start();
		const previous = statSync(f.file);
		writeFileSync(f.file, readFileSync(f.file));
		utimesSync(f.file, previous.atime, new Date(previous.mtimeMs + 1000));
		f.watcher.emit('change', f.file);
		f.watcher.emit('change', path.join(f.root, 'other.js'));
		expect(f.events).toEqual([['change', f.file], ['change', f.file], ['change', path.join(f.root, 'other.js')]]);
	});

	it('does not duplicate a normal watcher event that arrived first', async () => {
		const f = fixture();
		f.start();
		writeFileSync(f.file, 'version two');
		f.watcher.emit('change', f.file);
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(f.events).toEqual([['change', f.file]]);
	});

	it.each(['add', 'unlink'])('reconciles a missed %s before subscription', event => {
		const f = fixture(event !== 'add');
		if (event === 'add') writeFileSync(f.file, 'new handler');
		else unlinkSync(f.file);
		f.start();
		expect(f.events).toEqual([[event, f.file]]);
		f.watcher.emit(event, f.file);
		expect(f.events).toHaveLength(1);
	});

	it('watches the parent so delete/recreate remains observable', async () => {
		const f = fixture();
		f.start();
		unlinkSync(f.file);
		await expect.poll(() => f.events.map(([event]) => event)).toEqual(['unlink']);
		writeFileSync(f.file, 'replacement');
		await expect.poll(() => f.events.map(([event]) => event)).toEqual(['unlink', 'add']);
	});

	it('follows a missing parent when it is created', async () => {
		const f = fixture(false);
		const nested = path.join(f.root, 'src', 'hooks.ws.js');
		const watch = watchHandlerFiles(f.watcher, snapshotHandlerFiles([nested]));
		owned.at(-1).stop = () => watch.close();
		watch.activate();
		mkdirSync(path.dirname(nested));
		writeFileSync(nested, 'new handler');
		await expect.poll(() => f.events).toEqual([['add', nested]]);
	});

	it('observes atomic file replacement and a renamed parent directory', async () => {
		const f = fixture();
		const nested = path.join(f.root, 'src', 'hooks.ws.js');
		mkdirSync(path.dirname(nested));
		writeFileSync(nested, 'one');
		const watch = watchHandlerFiles(f.watcher, snapshotHandlerFiles([nested]));
		owned.at(-1).stop = () => watch.close();
		watch.activate();
		const replacement = path.join(f.root, 'next.js');
		writeFileSync(replacement, 'two');
		renameSync(replacement, nested);
		await expect.poll(() => f.events).toEqual([['change', nested]]);
		renameSync(path.dirname(nested), path.join(f.root, 'old-src'));
		await expect.poll(() => f.events).toEqual([['change', nested], ['unlink', nested]]);
		mkdirSync(path.dirname(nested));
		writeFileSync(nested, 'three');
		await expect.poll(() => f.events).toEqual([['change', nested], ['unlink', nested], ['add', nested]]);
	});

	it('honors the installed watcher ignore matcher without suppressing normal callbacks', () => {
		const f = fixture();
		let checked;
		f.watcher._isIgnored = (file, stats) => { checked = [file, stats.isFile()]; return true; };
		writeFileSync(f.file, 'version two');
		f.start();
		expect(checked).toEqual([f.file.replaceAll('\\', '/'), true]);
		expect(f.events).toEqual([]);
		f.watcher.emit('change', f.file);
		expect(f.events).toEqual([['change', f.file]]);
	});

	it('honors awaitWriteFinish and cancels its pending stability timer on close', async () => {
		const f = fixture();
		f.watcher.options = { awaitWriteFinish: { stabilityThreshold: 60, pollInterval: 5 } };
		writeFileSync(f.file, 'version two');
		const watch = f.start();
		expect(f.events).toEqual([]);
		await new Promise(resolve => setTimeout(resolve, 20));
		writeFileSync(f.file, 'version three');
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(f.events).toEqual([]);
		await expect.poll(() => f.events).toEqual([['change', f.file]]);
		writeFileSync(f.file, 'version four');
		await new Promise(resolve => setTimeout(resolve, 10));
		watch.close();
		await new Promise(resolve => setTimeout(resolve, 90));
		expect(f.events).toHaveLength(1);
	});

	it('honors atomic unlink coalescing before treating a replacement as change', async () => {
		const f = fixture();
		f.watcher.options = { atomic: 80, alwaysStat: true };
		let observedStats;
		f.watcher.on('change', (_file, stats) => { observedStats = stats; });
		f.start();
		unlinkSync(f.file);
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(f.events).toEqual([]);
		writeFileSync(f.file, 'replacement');
		await expect.poll(() => f.events).toEqual([['change', f.file]]);
		expect(observedStats.isFile()).toBe(true);
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(f.events).toEqual([['change', f.file]]);
		unlinkSync(f.file);
		await expect.poll(() => f.events).toEqual([['change', f.file], ['unlink', f.file]]);
	});

	it('restores listeners and cancels pending reconciliation on close', async () => {
		const f = fixture();
		const before = f.watcher.rawListeners('change');
		const watch = f.start();
		writeFileSync(f.file, 'version two');
		watch.close();
		watch.close();
		expect(f.watcher.rawListeners('change')).toEqual(before);
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(f.events).toEqual([]);
		f.watcher.emit('change', f.file);
		expect(f.events).toEqual([['change', f.file]]);
	});
});
