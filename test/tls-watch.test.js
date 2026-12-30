// TLS hot-reload regression, driven against the REAL built runtime with real
// TLS handshakes. The bug: uWS `addServerName` creates an empty per-domain HTTP
// router, and every request on a connection whose handshake SNI matched that
// name routes through the domain router instead of the app's main router - a
// route miss force-closes the socket. The old code registered the cert's SNI
// hosts at boot, so with SSL_WATCH=1 (the default) every real-world client
// (browsers and curl send SNI matching the cert host) had its first request
// force-closed: a 100% TLS outage that local smokes missed because they hit
// localhost by IP with non-matching SNI.
//
// The fix is a lazy fingerprint-gated overlay: boot registers nothing (serving
// is byte-identical to SSL_WATCH=0), and only a genuine cert change activates
// the SNI server names - each swap followed by a full route mirror onto the
// fresh domain routers (route-registry.js). This test proves the whole ladder:
//   1. SNI-matched HTTPS at boot is served (RED without the fix: ECONNRESET),
//   2. a cert swapped on disk is picked up by the directory watch and served to
//      NEW SNI-matched handshakes without a restart (fingerprint flips),
//   3. HTTP and the WebSocket upgrade still work through the mirrored domain
//      router after the swap,
//   4. a non-SNI client keeps the boot cert (the uWS default context is
//      static - the documented caveat).
//
// Every HTTP request uses `agent: false`: the default agent's keep-alive would
// reuse a connection whose handshake predates the reload and false-negative
// the assertions (the trap that hid the original outage from the node repro).
//
// Gated on a loadable uWS binding + an openssl binary (self-signed certs for
// SAN localhost are generated at setup); skips where either is missing.

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, copyFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { connect as tlsConnect } from 'node:tls';
import { Agent, request as httpsRequest } from 'node:https';
import path from 'node:path';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { freePort } from './helpers/free-port.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const builtEntry = path.join(fixtureDir, 'build', 'index.js');

function bindingLoads() {
	try {
		createRequire(import.meta.url).resolve('uWebSockets.js');
		return true;
	} catch {
		return false;
	}
}

function findOpenssl() {
	const candidates = ['openssl'];
	if (process.platform === 'win32') {
		const roots = new Set([process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(Boolean));
		for (const root of roots) {
			candidates.push(join(root, 'Git', 'usr', 'bin', 'openssl.exe'));
			candidates.push(join(root, 'Git', 'mingw64', 'bin', 'openssl.exe'));
		}
	}
	for (const bin of candidates) {
		try {
			execFileSync(bin, ['version'], { stdio: 'ignore' });
			return bin;
		} catch {}
	}
	return null;
}

const openssl = findOpenssl();
const canRun = bindingLoads() && openssl !== null;
const describeMaybe = canRun ? describe : describe.skip;

let built = false;
let dir;
const certs = {};

function gen(name) {
	const key = join(dir, name + '.key');
	const crt = join(dir, name + '.crt');
	execFileSync(openssl, [
		'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes',
		'-keyout', key, '-out', crt, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'
	], { stdio: 'ignore' });
	const fingerprint = new X509Certificate(readFileSync(crt, 'utf8')).fingerprint256;
	return { key, crt, fingerprint };
}

/**
 * One fresh HTTPS GET (no keep-alive, no reuse). `sni: true` sends
 * servername=localhost - the SNI the cert serves, i.e. what every real-world
 * client sends; `sni: false` connects by bare IP (no SNI at all).
 */
function httpsGet(port, pathName, sni) {
	return new Promise((resolve, reject) => {
		const req = httpsRequest({
			host: '127.0.0.1',
			port,
			path: pathName,
			method: 'GET',
			agent: false,
			rejectUnauthorized: false,
			...(sni ? { servername: 'localhost' } : {})
		}, (res) => {
			let body = '';
			res.on('data', (c) => { body += c; });
			res.on('end', () => resolve({ status: res.statusCode, body }));
		});
		req.on('error', reject);
		req.end();
	});
}

/** The fingerprint256 a FRESH handshake is served (sni as in httpsGet). */
function servedFingerprint(port, sni) {
	return new Promise((resolve, reject) => {
		const socket = tlsConnect({
			host: '127.0.0.1',
			port,
			rejectUnauthorized: false,
			...(sni ? { servername: 'localhost' } : {})
		}, () => {
			const fp = socket.getPeerCertificate().fingerprint256;
			socket.destroy();
			resolve(fp);
		});
		socket.on('error', reject);
	});
}

function wssUpgrades(port) {
	return new Promise((resolve) => {
		const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, {
			servername: 'localhost',
			rejectUnauthorized: false
		});
		const done = (ok) => { try { ws.terminate(); } catch {} resolve(ok); };
		ws.on('open', () => done(true));
		ws.on('error', () => done(false));
		setTimeout(() => done(false), 5000);
	});
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Child env for the spawned fixture: ambient adapter knobs are stripped so the
 * mode under test is pinned by the overrides alone (an inherited
 * CLUSTER_WORKERS would silently flip the topology; an inherited SSL_WATCH=0
 * would defeat the whole "the default must be safe" point).
 */
function childEnv(overrides) {
	const env = { ...process.env, ...overrides };
	for (const key of ['CLUSTER_WORKERS', 'CLUSTER_MODE', 'SSL_WATCH', 'SSL_SNI_HOSTS', 'SSL_RELOAD_DEBOUNCE_MS']) {
		if (!(key in overrides)) delete env[key];
	}
	return env;
}

describeMaybe('TLS hot-reload (SSL_WATCH default): real server, real handshakes', () => {
	/** @type {import('node:child_process').ChildProcess | null} */
	let child = null;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'tls-watch-'));
		certs.A = gen('boot');
		certs.B = gen('renewed');
		expect(certs.A.fingerprint).not.toBe(certs.B.fingerprint);
		// Serialized + reused across the suites that boot the built fixture (the
		// acceptor-init suite builds the same directory).
		built = buildFixtureOnce();
	}, 400000);

	afterEach(() => {
		if (child && !child.killed) {
			try { child.kill('SIGKILL'); } catch { /* already gone */ }
		}
		child = null;
	});

	it.each([
		['SSL_CERT', 'missing', 'ENOENT'],
		['SSL_KEY', 'missing', 'ENOENT'],
		['SSL_CERT', 'invalid', 'PEM certificate'],
		['SSL_KEY', 'invalid', 'PEM private key'],
		['SSL_KEY', 'mismatch', 'does not match']
	])('rejects %s (%s) before constructing a listener', (name, problem, reason) => {
		const file = problem === 'mismatch' ? certs.B.key : join(dir, problem + '.pem');
		if (problem === 'invalid') writeFileSync(file, 'invalid-file-content-never-log');
		for (const workers of ['', '2']) {
			const result = spawnSync(process.execPath, [builtEntry], {
				cwd: fixtureDir, windowsHide: true, timeout: 15000, encoding: 'utf8',
				env: {
					...process.env, HOST: '127.0.0.1', PORT: '0',
					CLUSTER_WORKERS: workers, CLUSTER_MODE: 'acceptor',
					SSL_CERT: certs.A.crt, SSL_KEY: certs.A.key, [name]: file
				}
			});
			expect(result.error).toBeUndefined();
			expect(result.status).toBe(1);
			expect(result.stderr).toContain('ADAPTER-ERR-TLS-FILES');
			expect(result.stderr).toContain(name);
			expect(result.stderr).toContain(JSON.stringify(file));
			expect(result.stderr).toContain(reason);
			expect(result.stderr).not.toMatch(/invalid-file-content-never-log|App construction failed|at .*config\.js/);
			expect(result.stdout).not.toContain('Listening on');
		}
	}, 35000);

	it.each(['SSL_CERT', 'SSL_KEY'])('never repeats key text pasted into %s', (name) => {
		const body = 'MIGH' + 'c2VjcmV0'.repeat(20);
		const pem = '-----BEGIN PRIVATE KEY-----\n' + body + '\n-----END PRIVATE KEY-----\n';
		for (const value of [
			pem, pem.repeat(30), body, '/' + body.slice(5, 68), '/' + body.slice(5, 68) + ' ', '/' + body.slice(5, 68) + '\\n', '/' + body.slice(5, 30) + '==', body + '\n-----END PRIVATE KEY-----', pem.replaceAll('\n', '\\n'),
			Buffer.from(pem).toString('base64'), 'data:application/x-pem-file;base64,' + body
		]) {
			const result = spawnSync(process.execPath, [builtEntry], {
				cwd: fixtureDir, windowsHide: true, timeout: 15000, encoding: 'utf8',
				env: childEnv({ HOST: '127.0.0.1', PORT: '0', SSL_CERT: certs.A.crt, SSL_KEY: certs.A.key, [name]: value })
			});
			expect(result.status).toBe(1);
			expect(result.stderr).toContain('[ADAPTER-ERR-TLS-FILES]');
			expect(result.stderr).toMatch(new RegExp(name + ' cannot read the file it names \\(\\w+\\)\\. Set it to the path of a PEM file, not to the text\\.'));
			expect(result.stdout + result.stderr).not.toMatch(/c2VjcmV0|LS0tLS1CRUdJTi|BEGIN PRIVATE/);
		}
	}, 60000);

	it.skipIf(process.platform === 'win32').each(['SSL_CERT', 'SSL_KEY'])('refuses a named pipe in %s instead of waiting for a writer', (name) => {
		const pipe = join(dir, name + '-pipe');
		const link = pipe + '-link';
		execFileSync('mkfifo', [pipe]);
		symlinkSync(pipe, link);
		for (const file of [pipe, link]) for (const workers of ['', '2']) {
			const result = spawnSync(process.execPath, [builtEntry], {
				cwd: fixtureDir, timeout: 15000, encoding: 'utf8',
				env: childEnv({ HOST: '127.0.0.1', PORT: '0', CLUSTER_WORKERS: workers, SSL_CERT: certs.A.crt, SSL_KEY: certs.A.key, [name]: file })
			});
			expect(result.error).toBeUndefined();
			expect(result.status).toBe(1);
			expect(result.stderr).toContain(`${name} at ${JSON.stringify(file)} is a named pipe. It is opened more than once, so a regular file is needed.`);
		}
	}, 60000);

	// A pipe gives its bytes once, so the check must leave them to the listener.
	it.skipIf(process.platform === 'win32')('starts from a certificate and key handed over as pipes', async () => {
		const port = await freePort();
		let out = '';
		child = spawn('bash', ['-c', 'SSL_CERT=<(cat "$CRT") SSL_KEY=<(cat "$KEY") exec "$NODE_BIN" "$ENTRY"'], {
			cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'],
			env: childEnv({ HOST: '127.0.0.1', PORT: String(port), CRT: certs.A.crt, KEY: certs.A.key, NODE_BIN: process.execPath, ENTRY: builtEntry })
		});
		await new Promise((resolve) => {
			const scan = (chunk) => { out += chunk; if (out.includes('Listening on https://')) resolve(); };
			child.stdout.on('data', scan);
			child.stderr.on('data', scan);
			child.on('exit', resolve);
		});
		expect(out).toContain('Listening on https://');
		expect(await servedFingerprint(port, true)).toBe(certs.A.fingerprint);
	}, 20000);

	it('serves SNI-matched clients at boot, hot-swaps a renewed cert, and keeps routes + WS through the swap', async () => {
		expect(built, 'fixture build must succeed for this integration test').toBe(true);

		// The live cert files the server watches; boot with cert A.
		const liveCrt = join(dir, 'live.crt');
		const liveKey = join(dir, 'live.key');
		copyFileSync(certs.A.crt, liveCrt);
		copyFileSync(certs.A.key, liveKey);

		const port = await freePort();
		let out = '';
		const listening = await new Promise((resolve) => {
			child = spawn(process.execPath, [builtEntry], {
				cwd: fixtureDir,
				stdio: ['ignore', 'pipe', 'pipe'],
				// SSL_WATCH deliberately unset - the DEFAULT must be safe.
				env: childEnv({
					HOST: '127.0.0.1',
					PORT: String(port),
					SSL_CERT: liveCrt,
					SSL_KEY: liveKey,
					SSL_RELOAD_DEBOUNCE_MS: '100'
				})
			});
			const scan = (buf) => {
				out += buf.toString();
				if (out.includes('Listening on https://')) resolve(true);
			};
			child.stdout.on('data', scan);
			child.stderr.on('data', scan);
			child.on('exit', () => resolve(false));
			setTimeout(() => resolve(false), 15000);
		});
		expect(listening, `server never reached listening.\n--- server output ---\n${out}`).toBe(true);

		// 1. Boot: an SNI-matched request is served. RED without the fix - the
		// boot-time addServerName left an empty domain router that force-closed
		// this exact request (ECONNRESET, zero response bytes).
		const bootSni = await httpsGet(port, '/healthz', true);
		expect(bootSni.status).toBe(200);
		// A non-SNI (bare-IP) client is served by the default context.
		const bootPlain = await httpsGet(port, '/healthz', false);
		expect(bootPlain.status).toBe(200);
		// Both handshake flavors serve the boot cert.
		expect(await servedFingerprint(port, true)).toBe(certs.A.fingerprint);
		expect(await servedFingerprint(port, false)).toBe(certs.A.fingerprint);

		// 2. Renew: swap the cert on disk (certbot-style overwrite; two writes
		// coalesced by the debounce) and poll FRESH handshakes until the served
		// fingerprint flips. No restart, no re-bind.
		copyFileSync(certs.B.crt, liveCrt);
		copyFileSync(certs.B.key, liveKey);
		let flipped = false;
		const deadline = Date.now() + 15000;
		while (Date.now() < deadline) {
			if (await servedFingerprint(port, true).catch(() => null) === certs.B.fingerprint) {
				flipped = true;
				break;
			}
			await sleep(200);
		}
		expect(flipped, `renewed cert was never served to new SNI handshakes.\n--- server output ---\n${out}`).toBe(true);

		// 3. The overlay's domain router must carry the full route set: HTTP and
		// the WebSocket upgrade both work for SNI-matched connections post-swap.
		const postSwap = await httpsGet(port, '/healthz', true);
		expect(postSwap.status).toBe(200);
		expect(await wssUpgrades(port)).toBe(true);

		// 4. The documented caveat: a non-SNI client stays on the uWS default
		// context, which is static - it keeps the boot cert until a restart (and
		// keeps being served).
		expect(await servedFingerprint(port, false)).toBe(certs.A.fingerprint);
		const plainPostSwap = await httpsGet(port, '/healthz', false);
		expect(plainPostSwap.status).toBe(200);
	}, 90000);

	// The check every minute runs every 200 ms here. The boot deadline of a
	// worker is a minute as well and is moved out of the way.
	const hurried = 'const start = setTimeout; globalThis.setTimeout = (run, ms, ...rest) => start(run, ms === 60000 ? 200 : ms, ...rest);';

	/** Start with these certificate settings and resolve once each process has armed its reload. */
	async function boot(settings, workers) {
		const port = await freePort();
		let out = '';
		child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hurried), builtEntry], {
			cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'],
			env: childEnv({
				HOST: '127.0.0.1', PORT: String(port), SSL_RELOAD_DEBOUNCE_MS: '50', WORKER_BOOT_TIMEOUT_MS: '59000',
				...settings, ...(workers > 1 && { CLUSTER_WORKERS: String(workers) })
			})
		});
		child.stdout.on('data', (chunk) => { out += chunk; });
		child.stderr.on('data', (chunk) => { out += chunk; });
		const output = () => out;
		const count = (text) => out.split(text).length - 1;
		await expect.poll(() => httpsGet(port, '/readyz', true).then((r) => r.status, () => 0), { timeout: 30000 }).toBe(200);
		if (workers > 1) await expect.poll(() => out.match(/Worker thread \d+ (?:registered|listening on )/g)?.length ?? 0, { timeout: 30000 }).toBeGreaterThanOrEqual(workers);
		return { port, output, count };
	}

	/** New connections on every worker get this certificate. */
	async function expectServed(server, cert) {
		let run = 0;
		await expect.poll(async () => {
			run = await servedFingerprint(server.port, true).catch(() => null) === cert.fingerprint ? run + 1 : 0;
			return run;
		}, { timeout: 20000, interval: 20, message: server.output() }).toBeGreaterThanOrEqual(10);
	}

	it.each([1, 2])('serves a renewal whose key arrives later in another directory (%i workers)', async (workers) => {
		const root = mkdtempSync(join(dir, 'split-'));
		for (const name of ['certs', 'private']) mkdirSync(join(root, name));
		const [crt, key] = [join(root, 'certs/site.pem'), join(root, 'private/site.key')];
		copyFileSync(certs.A.crt, crt);
		copyFileSync(certs.A.key, key);
		const server = await boot({ SSL_CERT: crt, SSL_KEY: key }, workers);
		const refused = () => server.count('event=tls.reload-skipped');

		copyFileSync(certs.B.crt, crt);
		await expect.poll(refused, { timeout: 20000 }).toBeGreaterThanOrEqual(workers);
		// Taking the pair back ends the degraded state.
		copyFileSync(certs.A.crt, crt);
		await expect.poll(() => server.count('certificate reload recovered (was: '), { timeout: 20000 }).toBe(workers);
		const before = refused();
		copyFileSync(certs.B.crt, crt);
		await expect.poll(refused, { timeout: 20000 }).toBeGreaterThanOrEqual(before + workers);
		await expectServed(server, certs.A);

		copyFileSync(certs.B.key, key);
		await expectServed(server, certs.B);
	}, 120000);

	// Opening a pipe waits for a writer, so reading it would stop the whole server.
	it.skipIf(process.platform === 'win32').each([
		['SSL_CERT', 1], ['SSL_KEY', 1], ['SSL_CERT', 2]
	])('keeps the old certificate and warns once when %s becomes a named pipe (%i workers)', async (name, workers) => {
		const root = mkdtempSync(join(dir, 'pipe-'));
		const paths = { SSL_CERT: join(root, 'site.pem'), SSL_KEY: join(root, 'site.key') };
		const replace = (setting, file) => {
			copyFileSync(file, join(root, 'new'));
			renameSync(join(root, 'new'), paths[setting]);
		};
		replace('SSL_CERT', certs.A.crt);
		replace('SSL_KEY', certs.A.key);
		const server = await boot(paths, workers);
		const refused = () => server.count('event=tls.reload-skipped');

		execFileSync('mkfifo', [join(root, 'pipe')]);
		renameSync(join(root, 'pipe'), paths[name]);
		// The key is read only for a certificate that is new.
		if (name === 'SSL_KEY') replace('SSL_CERT', certs.B.crt);
		await expect.poll(refused, { timeout: 20000 }).toBe(workers);
		expect(server.output()).toContain(`'${paths[name]}' is not a regular file`);
		await expectServed(server, certs.A);
		// Five more checks of the files.
		await sleep(1000);
		expect(refused()).toBe(workers);

		replace('SSL_CERT', certs.B.crt);
		replace('SSL_KEY', certs.B.key);
		await expectServed(server, certs.B);

		execFileSync('mkfifo', [join(root, 'pipe')]);
		const before = refused();
		renameSync(join(root, 'pipe'), paths.SSL_CERT);
		await expect.poll(refused, { timeout: 20000 }).toBeGreaterThan(before);
		const exited = once(child, 'exit');
		child.kill('SIGTERM');
		expect(await exited).toEqual([0, null]);
	}, 60000);

	it.skipIf(process.platform === 'win32').each([1, 2])('serves a renewal behind links into another directory (%i workers)', async (workers) => {
		const root = mkdtempSync(join(dir, 'links-'));
		for (const name of ['certs', 'live']) mkdirSync(join(root, name));
		const names = [['site.pem', 'crt'], ['site.key', 'key']];
		for (const [name, half] of names) {
			copyFileSync(certs.A[half], join(root, 'live', name));
			symlinkSync('../live/' + name, join(root, 'certs', name));
		}
		const server = await boot({ SSL_CERT: join(root, 'certs/site.pem'), SSL_KEY: join(root, 'certs/site.key') }, workers);
		await expectServed(server, certs.A);
		for (const [name, half] of names) {
			copyFileSync(certs.B[half], join(root, 'live/new'));
			renameSync(join(root, 'live/new'), join(root, 'live', name));
		}
		await expectServed(server, certs.B);
	}, 120000);

	/** A client that asks twice a second and stays on its connection as long as the server lets it. */
	async function steadyClient(port, sni) {
		const agent = new Agent({ keepAlive: true, maxSockets: 1 });
		const sockets = new Set();
		const get = (pathName) => new Promise((resolve, reject) => {
			const req = httpsRequest({ host: '127.0.0.1', port, path: pathName, agent, rejectUnauthorized: false, servername: sni ? 'localhost' : '' }, (res) => {
				res.resume();
				res.on('end', () => resolve(res.statusCode));
				res.on('error', reject);
			});
			req.on('socket', (socket) => sockets.add(socket));
			req.on('error', reject);
			req.end();
		});
		expect(await get('/healthz')).toBe(200);
		const timer = setInterval(() => get('/healthz').catch(() => {}), 500);
		const [first] = sockets;
		return { get, ended: () => first.destroyed, stop() { clearInterval(timer); agent.destroy(); } };
	}

	it.each([1, 2])('ends the HTTP connections of a server name before a later renewal removes it, and no others (%i workers)', async (workers) => {
		const root = mkdtempSync(join(dir, 'again-'));
		const paths = { crt: join(root, 'site.pem'), key: join(root, 'site.key') };
		const renew = (cert) => {
			for (const half of ['key', 'crt']) {
				copyFileSync(cert[half], join(root, 'new'));
				renameSync(join(root, 'new'), paths[half]);
			}
		};
		renew(certs.A);
		const server = await boot({ SSL_CERT: paths.crt, SSL_KEY: paths.key }, workers);
		const clients = [];
		const some = async (sni) => {
			const added = await Promise.all(Array.from({ length: 6 }, () => steadyClient(server.port, sni)));
			clients.push(...added);
			return added;
		};
		const ended = (list) => list.map((client) => client.ended());
		const all = (value) => Array(6).fill(value);
		const holding = (client, ms) => {
			const begun = server.count('[slow-hold] holding');
			const answer = client.get('/slow-hold?ms=' + ms);
			answer.catch(() => {});
			return expect.poll(() => server.count('[slow-hold] holding'), { timeout: 5000 }).toBeGreaterThan(begun).then(() => ({ answer }));
		};
		const ws = new WebSocket(`wss://127.0.0.1:${server.port}/ws`, { servername: 'localhost', rejectUnauthorized: false });
		let later = null;
		try {
			// The first renewal removes nothing, so nobody notices it.
			await once(ws, 'open');
			const old = await some(true);
			const waiting = await steadyClient(server.port, true);
			clients.push(waiting);
			const download = await holding(waiting, 3000);
			renew(certs.B);
			await expectServed(server, certs.B);
			expect(await download.answer).toBe(200);

			later = new WebSocket(`wss://127.0.0.1:${server.port}/ws`, { servername: 'localhost', rejectUnauthorized: false });
			await once(later, 'open');
			const talks = async (socket, topic) => {
				const reply = once(socket, 'message');
				socket.send(JSON.stringify({ type: 'subscribe', topic, ref: 1 }));
				expect(String((await reply)[0])).toContain('subscribed');
			};
			const named = await some(true);
			const plain = await some(false);
			// Names are not removed in the first 16 seconds after the first renewal.
			await sleep(17000);
			expect(ended([...named, ...plain, ...old])).toEqual([...all(false), ...all(false), ...all(false)]);

			// One that ends soon is waited for.
			const page = await holding(named[0], 2000);
			renew(certs.A);
			expect(await page.answer).toBe(200);
			await expectServed(server, certs.A);
			await expect.poll(() => ended(named), { timeout: 5000 }).toEqual(all(true));

			const next = await some(true);
			// One that lasts longer than 10 seconds is not.
			const endless = await holding(next[0], 40000);
			const started = Date.now();
			renew(certs.B);
			await expect(endless.answer).rejects.toThrow();
			expect(Date.now() - started).toBeGreaterThan(9000);
			await expectServed(server, certs.B);
			await expect.poll(() => ended(next), { timeout: 5000 }).toEqual(all(true));

			expect(ended([...plain, ...old])).toEqual([...all(false), ...all(false)]);
			await talks(ws, 'first');
			await talks(later, 'second');
			expect(await httpsGet(server.port, '/', true).then((r) => r.status)).toBe(200);
			expect([child?.exitCode, child?.signalCode], server.output()).toEqual([null, null]);
		} finally {
			for (const client of clients) client.stop();
			ws.terminate();
			later?.terminate();
		}
	}, 120000);

	it('acceptor cluster mode: the broadcast reload swaps the cert on the worker contexts that terminate TLS', async () => {
		// The primary registers NO server names and never touches its acceptor
		// app's TLS context - the design depends on the handshakes terminating on
		// the CHILD worker app contexts. This proves that empirically: if the
		// acceptor app terminated TLS, the fingerprint below could never flip
		// (nothing reloads the acceptor context anymore).
		expect(built, 'fixture build must succeed for this integration test').toBe(true);

		const liveCrt = join(dir, 'live-acceptor.crt');
		const liveKey = join(dir, 'live-acceptor.key');
		copyFileSync(certs.A.crt, liveCrt);
		copyFileSync(certs.A.key, liveKey);

		const port = await freePort();
		let out = '';
		const listening = await new Promise((resolve) => {
			child = spawn(process.execPath, [builtEntry], {
				cwd: fixtureDir,
				stdio: ['ignore', 'pipe', 'pipe'],
				// SSL_WATCH again unset: the cluster default must be safe too.
				env: childEnv({
					HOST: '127.0.0.1',
					PORT: String(port),
					SSL_CERT: liveCrt,
					SSL_KEY: liveKey,
					SSL_RELOAD_DEBOUNCE_MS: '100',
					CLUSTER_WORKERS: '2',
					CLUSTER_MODE: 'acceptor'
				})
			});
			// 'Acceptor listening' prints when the FIRST worker registers; wait for
			// BOTH workers' registration lines too, so the cert swap below cannot
			// land while worker 2 is still pre-arm - the pass/fail boundary must be
			// the design, not scheduler luck.
			const ready = (s) => s.includes('Acceptor listening on https://')
				&& (s.match(/Worker thread \d+ registered/g) || []).length >= 2;
			const scan = (buf) => {
				out += buf.toString();
				if (ready(out)) resolve(true);
			};
			child.stdout.on('data', scan);
			child.stderr.on('data', scan);
			child.on('exit', () => resolve(ready(out)));
			setTimeout(() => resolve(ready(out)), 20000);
		});
		expect(listening, `cluster never reached listening with both workers registered.\n--- server output ---\n${out}`).toBe(true);

		// Boot: SNI-matched requests are served (nothing registered - lazy), and
		// the boot cert is what the child contexts serve.
		const bootSni = await httpsGet(port, '/healthz', true);
		expect(bootSni.status).toBe(200);
		expect(await servedFingerprint(port, true)).toBe(certs.A.fingerprint);

		// Renew on disk: the primary's directory watch fires the cluster
		// broadcast; every worker fingerprint-gates and swaps its own context.
		copyFileSync(certs.B.crt, liveCrt);
		copyFileSync(certs.B.key, liveKey);
		// The acceptor distributes connections across both workers and each swaps
		// independently on the broadcast, so require a RUN of consecutive fresh
		// handshakes on the renewed cert - every worker swapped, not just the one
		// a single probe happened to land on.
		let consecutive = 0;
		const deadline = Date.now() + 20000;
		while (consecutive < 6 && Date.now() < deadline) {
			if (await servedFingerprint(port, true).catch(() => null) === certs.B.fingerprint) {
				consecutive++;
			} else {
				consecutive = 0;
				await sleep(200);
			}
		}
		expect(consecutive, `renewed cert was never served by every worker.\n--- server output ---\n${out}`).toBe(6);

		const postSwap = await httpsGet(port, '/healthz', true);
		expect(postSwap.status).toBe(200);
		expect(await wssUpgrades(port)).toBe(true);
	}, 120000);
});
