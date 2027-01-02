// What the developer waits for: a build, its size, and the first page of the
// development server. node develop.mjs --work bench/paths/work --rounds 3

import { execFileSync, spawn } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { size } from './prepare.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({ options: { work: { type: 'string', default: path.join(here, 'work') }, arms: { type: 'string', default: path.join(here, 'arms.mjs') }, rounds: { type: 'string', default: '3' }, port: { type: 'string', default: '27790' } } });
/** @type {any[]} */
const arms = (await import(pathToFileURL(path.resolve(args.arms)).href)).arms.filter((/** @type {any} */ arm) => arm.program === undefined && arm.entry === undefined);
const median = (/** @type {number[]} */ values) => values.toSorted((a, b) => a - b)[values.length >> 1];
/** @type {Map<string, Record<string, number[]>>} */
const all = new Map(arms.map((arm) => [arm.name, {}]));
const note = (/** @type {string} */ arm, /** @type {string} */ what, /** @type {number} */ value) => { const row = /** @type {Record<string, number[]>} */ (all.get(arm)); (row[what] ??= []).push(value); };

/** The scripts a browser loads for the first page, compressed. @param {string} folder @returns {number} */
const scripts = (folder) => readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
	.reduce((sum, entry) => sum + gzipSync(readFileSync(path.join(entry.parentPath, entry.name)), { level: 9 }).length, 0);

for (let round = 0; round < Number(args.rounds); round++) for (let i = 0; i < arms.length; i++) {
	const arm = arms[(i + round) % arms.length], cwd = path.join(args.work, arm.again ?? arm.name), env = { ...process.env, ADAPTER: arm.adapter, BUILD: 'plain', OUT: 'build-time' };
	let begun = performance.now();
	const output = execFileSync('sh', ['-c', `perf stat -x ';' -e instructions "${process.execPath}" node_modules/vite/bin/vite.js build 2>&1 >/dev/null | grep instructions`], { cwd, env: { ...env, NODE_ENV: 'production' }, encoding: 'utf8' });
	note(arm.name, 'build, seconds', (performance.now() - begun) / 1e3);
	note(arm.name, 'build, billion instructions', Number(output.split(';')[0]) / 1e9);
	note(arm.name, 'server files, KB', size(path.join(cwd, 'build-time')) / 1024);
	note(arm.name, 'browser scripts, gzip, KB', scripts(path.join(cwd, 'build-time', 'client')) / 1024);
	rmSync(path.join(cwd, 'build-time'), { recursive: true });
	rmSync(path.join(cwd, 'node_modules', '.vite'), { recursive: true, force: true });
	begun = performance.now();
	const child = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'dev', '--port', args.port, '--strictPort', '--host', '127.0.0.1'], { cwd, env, stdio: 'ignore' });
	const exited = new Promise((resolve) => child.once('exit', resolve));
	for (let tries = 0; ; tries++) {
		const answer = await fetch(`http://127.0.0.1:${args.port}/`).catch(() => null);
		if (answer?.ok) { await answer.text(); break; }
		if (tries > 2000 || child.exitCode !== null) throw new Error(arm.name + ': the development server did not answer');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	note(arm.name, 'development server to the first page, seconds', (performance.now() - begun) / 1e3);
	child.kill();
	await exited;
}
for (const what of Object.keys(/** @type {Record<string, number[]>} */ (all.get(arms[0].name)))) {
	console.log(what.padEnd(46), [...all].map(([name, row]) => `${name} ${median(row[what]).toFixed(2)} (${Math.min(...row[what]).toFixed(2)}-${Math.max(...row[what]).toFixed(2)})`).join('  '));
}
