// What the posture export does with whatever is already at its path. Real files,
// real sockets, and a killed process for the socket a crash leaves behind.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';

/** What somebody else does right before the exporter's next call. */
const before = { renameSync: null, linkSync: null };
vi.mock('node:fs', async (original) => {
	const fs = /** @type {any} */ (await original());
	const hooked = (name) => (...args) => { const run = before[name]; before[name] = null; run?.(); return fs[name](...args); };
	return { ...fs, renameSync: hooked('renameSync'), linkSync: hooked('linkSync') };
});
const { startPostureExport } = await import('../src/runtime/utils/posture-export.js');

vi.setConfig({ testTimeout: 20_000 });

const posix = describe.skipIf(process.platform === 'win32');
const WAIT = { timeout: 10_000, interval: 20 };

let dir;
let path;
let warn;
let log;
/** @type {Array<{ close(): void }>} */
let open;
/** How often an exporter waited for its next attempt. */
let waits;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'posture-path-'));
	path = join(dir, 'p.sock');
	open = [];
	waits = 0;
	setRuntimeEnv({ timers: { set: (run, ms) => { waits++; return setTimeout(run, ms / 40); } } });
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	for (const one of open) one.close();
	resetRuntimeEnv();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

function start(name, at = path) {
	const exporter = startPostureExport(at, () => ({ name }));
	open.push(exporter);
	return exporter;
}

/** Who answers at the path: the name on the first line, or the error code. */
function answer(at = path) {
	return new Promise((resolve) => {
		const socket = connect(at);
		socket.once('data', (chunk) => { socket.destroy(); resolve(JSON.parse(chunk.toString()).name); });
		socket.once('error', (err) => resolve(/** @type {any} */ (err).code));
	});
}

const served = (name, at) => vi.waitFor(async () => expect(await answer(at)).toBe(name), WAIT);
const lines = () => warn.mock.calls.map((call) => String(call[0]));
const warned = (text) => vi.waitFor(() => expect(lines().join('\n')).toContain(text), WAIT);

/** A socket whose process was killed, old enough to count as settled. */
async function leaveDeadSocket() {
	const child = spawn(process.execPath, ['-e',
		`require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`]);
	await once(child.stdout, 'data');
	child.kill('SIGKILL');
	await once(child, 'exit');
	expect(await answer()).toBe('ECONNREFUSED');
	const past = new Date(Date.now() - 60_000);
	utimesSync(path, past, past);
}

posix('something else is at the posture export path', () => {
	const cases = {
		file: () => writeFileSync(path, 'keep me'),
		folder: () => { mkdirSync(path); writeFileSync(join(path, 'inside'), 'keep me'); },
		link: () => { writeFileSync(join(dir, 'target'), 'keep me'); symlinkSync(join(dir, 'target'), path); }
	};
	const kept = {
		file: () => expect(readFileSync(path, 'utf8')).toBe('keep me'),
		folder: () => expect(readFileSync(join(path, 'inside'), 'utf8')).toBe('keep me'),
		link: () => expect(readlinkSync(path)).toBe(join(dir, 'target'))
	};
	for (const kind of /** @type {const} */ (['file', 'folder', 'link'])) {
		it(`leaves a ${kind} alone, says so once, and comes up when the path is free`, async () => {
			cases[kind]();
			start('late');
			await warned(`listen on ${path} failed: a ${kind} is already there and is left alone`);
			await vi.waitFor(() => expect(waits).toBeGreaterThan(3), WAIT);
			expect(lines()).toHaveLength(1);
			kept[kind]();

			renameSync(path, join(dir, 'moved'));
			await served('late');
			expect(log.mock.calls.flat()).toEqual([`[ws] posture export listening on ${path}`]);
		});

		it(`leaves a ${kind} that replaced its socket when it closes`, async () => {
			const exporter = start('gone');
			await served('gone');
			unlinkSync(path);
			cases[kind]();
			exporter.close();
			kept[kind]();
			expect(readdirSync(dir).sort()).toEqual(kind === 'link' ? ['p.sock', 'target'] : ['p.sock']);
		});
	}

	it('leaves a link to a dead socket and the socket', async () => {
		await leaveDeadSocket();
		renameSync(path, join(dir, 'real.sock'));
		symlinkSync(join(dir, 'real.sock'), path);
		start('late');
		await warned('a link is already there');
		expect(readlinkSync(path)).toBe(join(dir, 'real.sock'));
		expect(lstatSync(join(dir, 'real.sock')).isSocket()).toBe(true);
	});

	it('names a folder that is missing and comes up once it exists', async () => {
		path = join(dir, 'missing', 'p.sock');
		start('late');
		await warned('its folder does not exist');
		mkdirSync(join(dir, 'missing'));
		await served('late');
	});

	it.skipIf(process.getuid?.() === 0)('says that it cannot remove a dead socket from a read-only folder', async () => {
		await leaveDeadSocket();
		chmodSync(dir, 0o500);
		try {
			start('never');
			await warned('the socket of an earlier process cannot be removed (EACCES');
			expect(lstatSync(path).isSocket()).toBe(true);
		} finally {
			chmodSync(dir, 0o700);
		}
	});
});

posix('another server at the posture export path', () => {
	it('replaces the socket a killed process left behind', async () => {
		await leaveDeadSocket();
		start('new');
		await served('new');
		expect(lines()).toEqual([]);
		expect(readdirSync(dir)).toEqual(['p.sock']);
	});

	it('two servers that find the same dead socket do not remove each other', async () => {
		await leaveDeadSocket();
		// Both probe in the same turn, so one still holds "dead" when the other
		// has bound the path already.
		const both = [start('a'), start('b')];
		await warned('failed: another process');
		const winner = await answer();
		expect(['a', 'b']).toContain(winner);
		expect(readdirSync(dir)).toEqual(['p.sock']);

		both[winner === 'a' ? 0 : 1].close();
		await served(winner === 'a' ? 'b' : 'a');
	});

	it('puts a server back that took the path in the last moment', async () => {
		await leaveDeadSocket();
		before.renameSync = () => {
			unlinkSync(path);
			start('other');
		};
		start('new');
		await warned('another process');
		expect(before.renameSync).toBe(null);
		expect(await answer()).toBe('other');
		expect(readdirSync(dir)).toEqual(['p.sock']);
	});

	it('puts a file back that took the path in the last moment', async () => {
		await leaveDeadSocket();
		before.renameSync = () => {
			unlinkSync(path);
			writeFileSync(path, 'keep me');
		};
		start('new');
		await warned('a file is already there');
		expect(before.renameSync).toBe(null);
		expect(readFileSync(path, 'utf8')).toBe('keep me');
		expect(readdirSync(dir)).toEqual(['p.sock']);
	});

	it('keeps both files and says where when the path is taken again before the first is back', async () => {
		await leaveDeadSocket();
		before.renameSync = () => {
			unlinkSync(path);
			writeFileSync(path, 'first');
		};
		before.linkSync = () => writeFileSync(path, 'second');
		start('new');
		await warned('what was there is at ' + path + '.');
		const aside = readdirSync(dir).find((name) => name !== 'p.sock');
		expect(lines().join('\n')).toContain(join(dir, aside));
		expect(readFileSync(join(dir, aside), 'utf8')).toBe('first');
		expect(readFileSync(path, 'utf8')).toBe('second');
	});

	it('waits for the process it replaces, which stays reachable until it closes', async () => {
		const old = start('old');
		await served('old');
		start('new');
		await warned('another process is listening there');
		expect(await answer()).toBe('old');
		old.close();
		await served('new');
	});

	it('does not take a socket that was bound a moment ago for a dead one', async () => {
		await leaveDeadSocket();
		const just = new Date();
		utimesSync(path, just, just);
		start('new');
		await warned('another process has just bound it');
		await served('new');
	});

	it('does not remove the server that took its place when it closes', async () => {
		const first = start('first');
		await served('first');
		unlinkSync(path);
		start('second');
		await served('second');
		first.close();
		expect(await answer()).toBe('second');
		expect(readdirSync(dir)).toEqual(['p.sock']);
	});

	it('stops trying when it closes', async () => {
		writeFileSync(path, 'keep me');
		const exporter = start('never');
		await warned('a file is already there');
		exporter.close();
		unlinkSync(path);
		const tried = waits;
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(waits).toBe(tried);
		expect(readdirSync(dir)).toEqual([]);
	});
});

describe.runIf(process.platform === 'win32')('the posture export path on Windows', () => {
	it('leaves a file alone when the path is no pipe', async () => {
		const file = join(dir, 'app.txt');
		writeFileSync(file, 'keep me');
		start('never', file).close();
		start('never', file);
		await warned(`listen on ${file} failed: `);
		expect(readFileSync(file, 'utf8')).toBe('keep me');
	});

	it('takes a pipe over when the process that has it stops', async () => {
		const pipe = '\\\\.\\pipe\\posture-path-' + process.pid;
		const holder = createServer((socket) => socket.end('{"name":"old"}\n'));
		holder.listen(pipe);
		await once(holder, 'listening');
		start('new', pipe);
		await warned('another process is listening there');
		expect(await answer(pipe)).toBe('old');
		await new Promise((resolve) => holder.close(resolve));
		await served('new', pipe);
	});
});
