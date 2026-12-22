// WS_DEBUG writes one line per upgrade outcome, carrying the request id and
// the client address class and nothing from the request itself. Each arm boots
// the built entry in its own process (WS_DEBUG is read at module eval) and
// drives real upgrades at it: admitted, deferred then admitted, refused by the
// hook, by a hook error, by the upgrade timeout and by the handshake check
// ahead of every gate, and aborted by the client while the hook was pending.

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hasUWS, freePort, EVAL_TIME_ENV } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { parseDiagnostic } from '../src/runtime/diagnostic.js';

const describeUWS = hasUWS ? describe : describe.skip;
const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const SECRET_COOKIE = 'debug-cookie-value-never-logged';

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
afterEach(() => {
	for (const proc of children) { try { proc.kill('SIGKILL'); } catch { /* gone */ } }
	children.clear();
});

/**
 * @param {Record<string, string>} settings
 * @returns {Promise<{ port: number, output: () => string }>}
 */
async function boot(settings) {
	const env = { ...process.env };
	for (const key of EVAL_TIME_ENV) delete env[key];
	delete env.VITEST; delete env.VITEST_WORKER_ID; delete env.VITEST_POOL_ID;
	if (env.NODE_ENV === 'test') delete env.NODE_ENV;
	const port = await freePort();
	Object.assign(env, { HOST: '127.0.0.1', PORT: String(port) }, settings);
	const entry = path.join(fixtureDir, variantOut('upgradelanes'), 'index.js');
	const proc = spawn(process.execPath, [entry], { cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
	children.add(proc);
	let output = '';
	proc.stdout.on('data', (d) => { output += d.toString(); });
	proc.stderr.on('data', (d) => { output += d.toString(); });
	await waitFor(() => output.includes('Listening on'), () => 'server never listened:\n' + output);
	return { port, output: () => output };
}

/**
 * @param {() => boolean} ready
 * @param {() => string} describeFailure
 * @param {number} [ms]
 */
async function waitFor(ready, describeFailure, ms = 20000) {
	const deadline = Date.now() + ms;
	while (!ready()) {
		if (Date.now() > deadline) throw new Error(describeFailure());
		await new Promise((r) => setTimeout(r, 20));
	}
}

/**
 * A raw upgrade request. Resolves with the status code once the response head
 * arrives, or with 'aborted' when `abortAfterMs` elapses first and the client
 * hangs up.
 *
 * @param {number} port
 * @param {Record<string, string>} headers
 * @param {{ version?: string, key?: string | null, abortAfterMs?: number }} [options]
 * @returns {Promise<string>}
 */
function rawUpgrade(port, headers, { version = '13', key = 'dGhlIHNhbXBsZSBub25jZQ==', abortAfterMs } = {}) {
	return new Promise((resolve, reject) => {
		const lines = [
			'GET /ws HTTP/1.1',
			`Host: 127.0.0.1:${port}`,
			'Connection: Upgrade',
			'Upgrade: websocket',
			`Sec-WebSocket-Version: ${version}`
		];
		if (key !== null) lines.push(`Sec-WebSocket-Key: ${key}`);
		for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
		lines.push('', '');
		const sock = net.connect(port, '127.0.0.1', () => sock.write(lines.join('\r\n')));
		let buf = '';
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(abortTimer);
			sock.resetAndDestroy();
			resolve(value);
		};
		const abortTimer = abortAfterMs === undefined ? undefined : setTimeout(() => finish('aborted'), abortAfterMs);
		sock.on('data', (d) => {
			buf += d.toString('latin1');
			if (buf.includes('\r\n\r\n')) finish(buf.slice(9, 12));
		});
		sock.on('error', (error) => { if (!settled) { settled = true; reject(error); } });
	});
}

/**
 * @param {number} port
 * @param {Record<string, string>} headers
 */
async function openClient(port, headers) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
	await new Promise((resolve, reject) => {
		ws.on('message', (data) => {
			if (!String(data).includes('"welcome"')) return;
			ws.welcome = JSON.parse(String(data));
			resolve(undefined);
		});
		ws.on('error', reject);
	});
	return ws;
}

/** @param {string} output */
function upgradeDebugRecords(output) {
	return output.split(/\r?\n/)
		.map((line) => parseDiagnostic(line))
		.filter((parsed) => parsed !== null && parsed.record.component === 'runtime.websocket-upgrade' && parsed.record.severity === 'debug')
		.map((parsed) => /** @type {any} */ (parsed).record);
}

describeUWS('WS_DEBUG upgrade outcome lines on the built runtime', () => {
	beforeAll(() => { expect(buildFixtureOnce('upgradelanes')).toBe(true); }, 400000);

	describe('subscription diagnostics', () => {
		/** @type {Awaited<ReturnType<typeof boot>>} */
		let server;

		// Starting the child process has its own readiness check. Keep the
		// subscription deadline focused on the connection and both log lines.
		beforeEach(async () => {
			server = await boot({ WS_DEBUG: '1' });
		}, 25000);

		it('uses the same keyed reference for subscribing and unsubscribing', async () => {
			const client = await openClient(server.port, {});
			const topic = 'private-subscription-room';
			try {
				client.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
				await waitFor(() => server.output().includes('runtime.subscription.accepted'), () => server.output());
				client.send(JSON.stringify({ type: 'unsubscribe', topic }));
				await waitFor(() => server.output().includes('runtime.subscription.removed'), () => server.output());
				const records = server.output().split(/\r?\n/).map(line => parseDiagnostic(line)?.record)
					.filter(record => record?.component === 'runtime.subscription' && record.severity === 'debug');
				expect(records.map(record => record.event)).toEqual(['runtime.subscription.accepted', 'runtime.subscription.removed']);
				expect(records[0].attributes.topicRef).toMatch(/^topic:[A-Za-z0-9_-]{16}$/);
				expect(records[1].attributes.topicRef).toBe(records[0].attributes.topicRef);
				expect(server.output()).not.toContain(topic);
			} finally {
				client.terminate();
			}
		});
	});

	it('names a session by one keyed reference when it opens and when it resumes', async () => {
		const server = await boot({ WS_DEBUG: '1' });
		const client = await openClient(server.port, {});
		try {
			const { sessionId } = client.welcome;
			expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
			client.send(JSON.stringify({ type: 'resume', sessionId, lastSeenSeqs: {} }));
			await waitFor(() => /\[ws\] resume .*\n/.test(server.output()), () => server.output());
			const ref = upgradeDebugRecords(server.output())[0].attributes.sessionRef;
			expect(ref).toMatch(/^session:[A-Za-z0-9_-]{16}$/);
			expect(server.output()).toContain('[ws] open connections=1 sessionRef=' + ref);
			expect(server.output()).toContain('[ws] resume sessionRef=' + ref);
			expect(server.output()).not.toContain(sessionId);
		} finally {
			client.terminate();
		}
	}, 30000);

	it('writes exactly one line per upgrade outcome, with the request id and address class', async () => {
		const server = await boot({ WS_DEBUG: '1' });
		const { port } = server;

		const admitted = await openClient(port, { 'x-request-id': 'dbg-admit', cookie: 'session=' + SECRET_COOKIE });
		admitted.terminate();
		const [pairA, pairB] = await Promise.all([
			openClient(port, { 'x-request-id': 'dbg-pair-a', 'x-upgrade-lane': 'pair' }),
			openClient(port, { 'x-request-id': 'dbg-pair-b', 'x-upgrade-lane': 'pair' })
		]);
		pairA.terminate();
		pairB.terminate();
		expect(await rawUpgrade(port, { 'x-request-id': 'dbg-reject', 'x-upgrade-lane': 'reject', cookie: 'session=' + SECRET_COOKIE })).toBe('401');
		expect(await rawUpgrade(port, { 'x-request-id': 'dbg-error', 'x-upgrade-lane': 'error' })).toBe('500');
		expect(await rawUpgrade(port, { 'x-request-id': 'dbg-stall', 'x-upgrade-lane': 'stall' })).toBe('504');
		expect(await rawUpgrade(port, { 'x-request-id': 'dbg-malformed' }, { version: '12' })).toBe('426');
		// uWS hands a handshake whose key is missing or not 24 characters to the
		// GET route on the same path, which refuses it there.
		expect(await rawUpgrade(port, { 'x-request-id': 'dbg-short-key' }, { key: 'abc' })).toBe('400');
		expect(await rawUpgrade(port, { 'x-request-id': 'dbg-no-key' }, { key: null })).toBe('400');
		expect(await rawUpgrade(port, { 'x-request-id': 'dbg-abort', 'x-upgrade-lane': 'hold' }, { abortAfterMs: 300 })).toBe('aborted');

		const ids = ['dbg-admit', 'dbg-pair-a', 'dbg-pair-b', 'dbg-reject', 'dbg-error', 'dbg-stall', 'dbg-malformed', 'dbg-short-key', 'dbg-no-key', 'dbg-abort'];
		await waitFor(
			() => ids.every((id) => upgradeDebugRecords(server.output()).some((r) => r.attributes.requestId === id)),
			() => 'missing upgrade outcome lines:\n' + server.output()
		);
		// The held hook settles three seconds after it was called; nothing it
		// does afterwards may add a second line for the aborted upgrade.
		await new Promise((r) => setTimeout(r, 3300));

		const records = upgradeDebugRecords(server.output());
		const byId = (id) => records.filter((r) => r.attributes.requestId === id);
		for (const id of ids) expect(byId(id), id).toHaveLength(1);
		expect(records).toHaveLength(ids.length);

		const [admit] = byId('dbg-admit');
		expect(admit.event).toBe('runtime.websocket-upgrade.admitted');
		expect(admit.dataClass).toBe('pseudonymous');
		expect(admit.attributes).toEqual({ requestId: 'dbg-admit', sessionRef: expect.stringMatching(/^session:[A-Za-z0-9_-]{16}$/), address: 'loopback', addressSource: 'resolved', deferred: false });

		const pair = [byId('dbg-pair-a')[0], byId('dbg-pair-b')[0]];
		for (const r of pair) expect(r.event).toBe('runtime.websocket-upgrade.admitted');
		expect(pair.map((r) => r.attributes.deferred).sort()).toEqual([false, true]);

		expect(byId('dbg-reject')[0]).toMatchObject({ event: 'runtime.websocket-upgrade.refused', attributes: { requestId: 'dbg-reject', address: 'loopback', addressSource: 'resolved', status: 401, reason: 'auth_rejected' } });
		expect(byId('dbg-error')[0]).toMatchObject({ event: 'runtime.websocket-upgrade.refused', attributes: { status: 500, reason: 'hook_error' } });
		expect(byId('dbg-stall')[0]).toMatchObject({ event: 'runtime.websocket-upgrade.refused', attributes: { status: 504, reason: 'auth_timeout' } });
		expect(byId('dbg-malformed')[0]).toMatchObject({ event: 'runtime.websocket-upgrade.refused', attributes: { address: 'loopback', addressSource: 'transport', status: 426, reason: 'malformed_handshake' } });
		for (const id of ['dbg-short-key', 'dbg-no-key']) {
			expect(byId(id)[0], id).toMatchObject({ event: 'runtime.websocket-upgrade.refused', attributes: { requestId: id, address: 'loopback', addressSource: 'transport', status: 400, reason: 'malformed_handshake' } });
		}
		expect(byId('dbg-abort')[0]).toMatchObject({ event: 'runtime.websocket-upgrade.aborted', attributes: { requestId: 'dbg-abort', address: 'loopback', addressSource: 'resolved', stage: 'hook' } });

		for (const r of records) expect(Object.keys(r.attributes).sort()).not.toContain('headers');
		expect(server.output()).not.toContain(SECRET_COOKIE);
		expect(server.output()).not.toContain('x-upgrade-lane');
	}, 60000);

	// Behind a proxy the two address classes differ for one client: the
	// transport peer is the loopback proxy, the resolved client is public.
	it('reports the class each gate read, transport or resolved, behind a proxy header', async () => {
		const server = await boot({ WS_DEBUG: '1', ADDRESS_HEADER: 'x-forwarded-for' });
		const viaProxy = { 'x-forwarded-for': '8.8.8.8' };
		expect(await rawUpgrade(server.port, { ...viaProxy, 'x-request-id': 'xff-malformed' }, { version: '12' })).toBe('426');
		expect(await rawUpgrade(server.port, { ...viaProxy, 'x-request-id': 'xff-no-key' }, { key: null })).toBe('400');
		expect(await rawUpgrade(server.port, { ...viaProxy, 'x-request-id': 'xff-reject', 'x-upgrade-lane': 'reject' })).toBe('401');
		const admitted = await openClient(server.port, { ...viaProxy, 'x-request-id': 'xff-admit' });
		admitted.terminate();
		const ids = ['xff-malformed', 'xff-no-key', 'xff-reject', 'xff-admit'];
		await waitFor(
			() => ids.every((id) => upgradeDebugRecords(server.output()).some((r) => r.attributes.requestId === id)),
			() => 'missing upgrade outcome lines:\n' + server.output()
		);
		const line = (id) => upgradeDebugRecords(server.output()).find((r) => r.attributes.requestId === id).attributes;
		expect(line('xff-malformed')).toMatchObject({ address: 'loopback', addressSource: 'transport' });
		expect(line('xff-no-key')).toMatchObject({ address: 'loopback', addressSource: 'transport' });
		expect(line('xff-reject')).toMatchObject({ address: 'public', addressSource: 'resolved', status: 401 });
		expect(line('xff-admit')).toMatchObject({ address: 'public', addressSource: 'resolved' });
	}, 60000);

	it('writes no upgrade line without WS_DEBUG', async () => {
		const server = await boot({});
		const admitted = await openClient(server.port, { 'x-request-id': 'quiet-admit' });
		admitted.terminate();
		expect(await rawUpgrade(server.port, { 'x-request-id': 'quiet-reject', 'x-upgrade-lane': 'reject' })).toBe('401');
		expect(await rawUpgrade(server.port, { 'x-request-id': 'quiet-abort', 'x-upgrade-lane': 'hold' }, { abortAfterMs: 300 })).toBe('aborted');
		await new Promise((r) => setTimeout(r, 500));
		expect(upgradeDebugRecords(server.output())).toEqual([]);
		expect(server.output()).not.toContain('quiet-');
	}, 60000);
});
