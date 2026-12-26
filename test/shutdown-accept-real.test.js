// Requests that arrive while the built server stops listening.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { variantOut } from './fixture/variants.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { takeWaitingConnections } from '../src/runtime/utils/accept-queue.js';
import { EVAL_TIME_ENV, freePort, hasUWS, REAL_BOOT_BUDGET_MS, startRealRuntime } from './helpers/real-runtime.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));

function dial(port) {
	const socket = connect(port, '127.0.0.1');
	let text = '';
	socket.on('data', (chunk) => { text += chunk; });
	socket.on('error', (error) => { text += error.code; });
	return {
		socket,
		text: () => text,
		connected: once(socket, 'connect'),
		answer: new Promise((resolve) => socket.on('close', () => resolve(text))),
		post: (body = 'form') => socket.write(`POST /ssr-echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
	};
}

// Runs in the main thread of the server. It holds the loop until the test has
// connected, so the kernel has the connection and the server has not seen it. The
// server is told to stop in the first of these turns, and gets a new connection in
// each one. This also works where there are no signals.
const holdTurns = `
import { isMainThread } from 'node:worker_threads';
import { readSync, writeSync } from 'node:fs';
const pause = new Int32Array(new SharedArrayBuffer(4));
function hold(turn, turns) {
	writeSync(1, 'held ' + turn + ';');
	for (;;) {
		try { readSync(0, Buffer.alloc(1)); break; }
		catch (error) {
			if (error.code !== 'EAGAIN') throw error;
			Atomics.wait(pause, 0, 0, 5);
		}
	}
	if (turn === 1) process.emit('SIGTERM');
	if (turn < turns) setImmediate(hold, turn + 1, turns);
}
if (isMainThread) process.on('message', (turns) => turns > 0 ? hold(1, turns) : process.emit('SIGTERM'));
if (process.env.CLEANUP_MS) process.on('sveltekit:shutdown', async () => {
	await new Promise((resolve) => setTimeout(resolve, process.env.CLEANUP_MS));
	console.log('cleanup finished');
});`;

describe.skipIf(!hasUWS)('a stop of the built server', () => {
	let child, runtime;
	beforeAll(() => { expect(buildFixtureOnce()).toBe(true); }, 400000);
	afterEach(async () => {
		if (child?.exitCode === null) child.kill('SIGKILL');
		await runtime?.stop();
		child = runtime = undefined;
	});

	async function startBuilt(settings, up) {
		const env = { ...process.env };
		for (const key of [...EVAL_TIME_ENV, 'SHUTDOWN_DELAY_MS', 'SHUTDOWN_TIMEOUT', 'VITEST']) delete env[key];
		child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(holdTurns), path.join(fixtureDir, variantOut('default'), 'index.js')], {
			env: { ...env, HOST: '127.0.0.1', PORT: '0', ...settings }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true
		});
		let output = '';
		child.stdout.on('data', (chunk) => { output += chunk; });
		child.stderr.on('data', (chunk) => { output += chunk; });
		const exited = once(child, 'exit');
		const early = exited.then(() => { throw new Error('the server ended early:\n' + output); });
		early.catch(() => {}); // at the end it does exit
		const printed = async (text) => { while (!output.includes(text)) await Promise.race([once(child.stdout, 'data'), early]); };
		await printed(up);
		return { port: Number(/istening on \S+:(\d+)/.exec(output)[1]), printed, exited, output: () => output };
	}

	it.each([
		['one process', {}, 'Ready for traffic', 6],
		// The primary only passes connections on, and does not hear of them.
		['workers behind an acceptor', { CLUSTER_WORKERS: '1', CLUSTER_MODE: 'acceptor' }, 'Acceptor listening', 1]
	])('answers the requests the kernel still holds, %s', async (_name, settings, up, turns) => {
		const { port, printed, exited, output } = await startBuilt(settings, up);
		child.send(turns);
		const answers = [];
		for (let turn = 1; turn <= turns; turn++) {
			await printed(`held ${turn};`);
			const queued = dial(port);
			await queued.connected;
			queued.post();
			answers.push(queued.answer);
			child.stdin.write('.');
		}

		for (const answer of await Promise.all(answers)) expect(answer, output()).toMatch(/^HTTP\/1\.1 200[^]*form$/);
		expect(await exited, output()).toEqual([0, null]);
	}, REAL_BOOT_BUDGET_MS * 2);

	// Windows resets a connection that is still open when its process ends, and the
	// client then loses what it has not read.
	it.each([4, 40000])('leaves an answer of %i bytes to a client that reads it after the end', async (size) => {
		const body = 'form'.repeat(size / 4);
		const { port, printed, exited, output } = await startBuilt({}, 'Ready for traffic');
		const late = async () => {
			const client = dial(port);
			client.socket.pause();
			await client.connected;
			client.post(body);
			return client;
		};
		const before = await late();
		// Answered behind the first one, so that one has been written.
		const other = dial(port);
		other.post(body);
		while (!other.text().endsWith(body)) await once(other.socket, 'data');
		child.send(1);
		await printed('held 1;');
		const during = await late();
		child.stdin.write('.');
		expect(await exited, output()).toEqual([0, null]);

		for (const client of [before, during]) {
			client.socket.resume();
			const answer = await client.answer;
			expect(answer.slice(0, 12) + answer.slice(-body.length - 4), output()).toBe('HTTP/1.1 200\r\n\r\n' + body);
		}
	}, REAL_BOOT_BUDGET_MS * 2);

	it('leaves the cleanup its time when new connections keep coming', async () => {
		const { port, printed, exited, output } = await startBuilt({ SHUTDOWN_TIMEOUT: '2', CLEANUP_MS: '500' }, 'Ready for traffic');
		child.send(1e9);
		// A new connection in every turn, so none of them is a quiet one.
		const busy = (async () => {
			for (let turn = 1; ; turn++) {
				await printed(`held ${turn};`);
				await dial(port).connected.catch(() => {});
				child.stdin.write('.');
			}
		})();
		busy.catch(() => {}); // ends with the server

		expect(await exited, output()).toEqual([0, null]);
		expect(output()).toContain('cleanup finished');
		// A quarter of the budget for the connections, then the cleanup.
		expect(Number(/Shutdown complete in (\d+)ms/.exec(output())?.[1]), output()).toBeGreaterThan(950);
	}, REAL_BOOT_BUDGET_MS * 2);

	it.each([
		['one process', '/ssr-echo', {}, /form$/],
		['one process', '/upload-digest', {}, /"bytes":4,"sha256":"[0-9a-f]{64}"}$/],
		...process.platform === 'linux' ? [['workers sharing the port', '/ssr-echo', { CLUSTER_WORKERS: '1' }, /form$/]] : [],
		['workers behind an acceptor', '/ssr-echo', { CLUSTER_WORKERS: '1', CLUSTER_MODE: 'acceptor' }, /form$/]
	])('answers a request whose body ends while the stop waits for it, %s, %s', async (_name, route, settings, body) => {
		const { port, exited, output } = await startBuilt({ PORT: String(await freePort()), ...settings },
			settings.CLUSTER_MODE ? 'Acceptor listening' : 'Ready for traffic');
		const { socket, answer } = dial(port);
		// One write, so the first answer says that the server has seen the second request.
		socket.write('GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n' +
			`POST ${route} HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\n\r\nfo`);
		await once(socket, 'data');

		child.send(0);
		while (await dial(port).connected.then(() => true, () => false)) await new Promise(setImmediate);
		// The server does not show when nothing but this request keeps it. If it is
		// slower than this, the test proves less, but it does not fail.
		await new Promise((resolve) => setTimeout(resolve, 200));
		socket.write('rm');

		expect(await answer, output()).toMatch(body);
		expect(await exited, output()).toEqual([0, null]);
	}, REAL_BOOT_BUDGET_MS * 2);

	it('waits for the request of a connection it has just accepted', async () => {
		runtime = await startRealRuntime();
		const { handler, port } = runtime;
		const accepted = dial(port);
		await accepted.connected;

		const stopping = handler.shutdown();
		while (handler.lifecycleState() !== 'closed') await new Promise(setImmediate);
		accepted.post();
		// The rest of what the process does on a signal.
		await stopping;
		await handler.drain();
		handler.forceCloseApp();

		expect(await accepted.answer).toMatch(/^HTTP\/1\.1 200[^]*form$/);
	}, REAL_BOOT_BUDGET_MS);
});

it('stops taking connections when the shutdown budget is spent', async () => {
	const budget = new AbortController();
	let taken = 0;
	await takeWaitingConnections({ signal: budget.signal }, () => {
		if (++taken === 5) budget.abort();
		return taken;
	});
	expect(taken).toBe(5);
});
