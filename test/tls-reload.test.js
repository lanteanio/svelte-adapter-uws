import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, copyFileSync, readFileSync, openSync, closeSync, fstatSync, statSync, chmodSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSniHosts, readCertIdentity, applyServerNames, createCertWatcher, reloadClusterTls } from '../src/runtime/utils/tls-reload.js';
import { findOpenssl } from './helpers/openssl.js';

// Cert parsing / server-name reconciliation needs a real X.509 cert with a SAN.
// We generate a couple at setup with openssl; if none is found, those cases skip
// while the injected-deps watcher test still runs. The binary must be resolved at
// module scope: describe-vs-skip is decided at collection time, so a beforeAll
// discovery would register the cert suites before learning openssl is missing.
const openssl = findOpenssl();
const hasOpenssl = openssl !== null;
let dir;
const certs = {};

function gen(name, cn, san, subj) {
	const key = join(dir, name + '.key');
	const crt = join(dir, name + '.crt');
	execFileSync(openssl, [
		'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes',
		'-keyout', key, '-out', crt, '-subj', subj || ('/CN=' + cn), '-addext', 'subjectAltName=' + san
	], { stdio: 'ignore' });
	return { key, crt };
}

beforeAll(() => {
	if (!hasOpenssl) return;
	dir = mkdtempSync(join(tmpdir(), 'tls-reload-'));
	// A: a.example.com + a wildcard. B: a.example.com + c.example.com (b/wildcard
	// gone, c new, a shared). D: CN only, no SAN DNS.
	certs.A = gen('a', 'a.example.com', 'DNS:a.example.com,DNS:*.api.example.com');
	certs.B = gen('b', 'a.example.com', 'DNS:a.example.com,DNS:c.example.com');
	certs.CN = gen('cn', 'legacy.example.com', 'IP:10.0.0.1'); // no DNS SAN -> CN fallback
	// CN-trap: an earlier RDN value literally contains "CN=", CN is last, no SAN DNS.
	certs.CNTRAP = gen('cntrap', null, 'IP:10.0.0.2', '/O=Foo CN=Corp/CN=host.example.com');
	// Neither a DNS SAN nor a CN: nothing to register without an override.
	certs.NONAME = gen('noname', null, 'IP:10.0.0.3', '/O=No Name');
});

function readPem(p) { return readFileSync(p, 'utf8'); }

function mockApp() {
	const calls = { add: [], remove: [] };
	return {
		calls,
		addServerName(host, options) { calls.add.push({ host, options }); },
		removeServerName(host) { calls.remove.push(host); }
	};
}

const describeSsl = () => (hasOpenssl ? describe : describe.skip);

describeSsl()('parseSniHosts', () => {
	it('returns the SAN DNS names (incl. wildcards), sorted + de-duplicated', () => {
		const hosts = parseSniHosts(readPem(certs.A.crt));
		expect(hosts).toEqual(['*.api.example.com', 'a.example.com']);
	});

	it('falls back to the subject CN when the cert has no SAN DNS name', () => {
		const hosts = parseSniHosts(readPem(certs.CN.crt));
		expect(hosts).toEqual(['legacy.example.com']);
	});

	it('anchors the CN fallback at an RDN boundary (ignores a literal CN= inside another RDN)', () => {
		// Subject: O="Foo CN=Corp", CN=host.example.com. An unanchored /CN=.../ would
		// capture 'Corp' from the O value; matching only a line starting with CN= wins.
		const hosts = parseSniHosts(readPem(certs.CNTRAP.crt));
		expect(hosts).toEqual(['host.example.com']);
	});
});

describeSsl()('readCertIdentity', () => {
	it('returns the cert fingerprint and its SAN hosts without touching any app', () => {
		const id = readCertIdentity(certs.A.crt);
		expect(id.hosts).toEqual(['*.api.example.com', 'a.example.com']);
		expect(id.fingerprint).toMatch(/^([0-9A-F]{2}:)+[0-9A-F]{2}$/);
		// Different cert bytes -> different fingerprint (the change-detection key).
		expect(readCertIdentity(certs.B.crt).fingerprint).not.toBe(id.fingerprint);
	});

	it('honors an explicit host override instead of SAN discovery', () => {
		const id = readCertIdentity(certs.A.crt, ['override.example.com']);
		expect(id.hosts).toEqual(['override.example.com']);
	});

	it('throws on an unreadable cert so boot can disable hot-reload loudly', () => {
		expect(() => readCertIdentity(join(dir, 'nope.crt'))).toThrow();
	});
});

describeSsl()('applyServerNames', () => {
	it('skips untouched (changed: false) when the disk cert fingerprint matches prev', () => {
		// The lazy-activation core: boot state carries the boot cert's fingerprint
		// and NO registered hosts; a watcher double-fire / unchanged-cert broadcast
		// must leave the app exactly as it was.
		const app = mockApp();
		const bootFp = readCertIdentity(certs.A.crt).fingerprint;
		const result = applyServerNames(app, { certPath: certs.A.crt, keyPath: certs.A.key }, { hosts: [], fingerprint: bootFp });
		expect(result).toEqual({ hosts: [], fingerprint: bootFp, changed: false });
		expect(app.calls.add).toEqual([]);
		expect(app.calls.remove).toEqual([]);
	});

	it('registers every served host on the first genuine change (empty prev hosts)', () => {
		// Boot state fingerprint belongs to a DIFFERENT cert than the one now on
		// disk -> the overlay activates and registers all hosts fresh.
		const app = mockApp();
		const bootFp = readCertIdentity(certs.B.crt).fingerprint;
		const result = applyServerNames(app, { certPath: certs.A.crt, keyPath: certs.A.key }, { hosts: [], fingerprint: bootFp });
		expect(result.changed).toBe(true);
		expect(result.hosts).toEqual(['*.api.example.com', 'a.example.com']);
		expect(result.fingerprint).toBe(readCertIdentity(certs.A.crt).fingerprint);
		expect(app.calls.add.map((c) => c.host).sort()).toEqual(['*.api.example.com', 'a.example.com']);
		expect(app.calls.remove).toEqual([]);
		// The add carries the file paths so uWS reads the current cert bytes.
		expect(app.calls.add[0].options).toMatchObject({ cert_file_name: certs.A.crt, key_file_name: certs.A.key });
	});

	it('diffs on reload: removes gone hosts, reloads shared, adds new', () => {
		// Swap cert A's files for cert B's content in place, then reconcile from A's state.
		const app = mockApp();
		copyFileSync(certs.B.crt, join(dir, 'live.crt'));
		copyFileSync(certs.B.key, join(dir, 'live.key'));
		const prev = { hosts: ['*.api.example.com', 'a.example.com'], fingerprint: readCertIdentity(certs.A.crt).fingerprint };
		const result = applyServerNames(app, { certPath: join(dir, 'live.crt'), keyPath: join(dir, 'live.key') }, prev);
		expect(result.changed).toBe(true);
		expect(result.hosts).toEqual(['a.example.com', 'c.example.com']);
		// *.api gone -> removed; a shared -> reloaded (remove+add); c new -> added.
		expect(app.calls.remove).toContain('*.api.example.com'); // gone
		expect(app.calls.remove).toContain('a.example.com');     // reloaded
		expect(app.calls.add.map((c) => c.host)).toContain('a.example.com'); // re-added
		expect(app.calls.add.map((c) => c.host)).toContain('c.example.com'); // new
		expect(app.calls.add.map((c) => c.host)).not.toContain('*.api.example.com');
	});

	it('honors an explicit host override instead of SAN discovery', () => {
		const app = mockApp();
		const result = applyServerNames(app, { certPath: certs.A.crt, keyPath: certs.A.key, hosts: ['override.example.com'] }, { hosts: [], fingerprint: null });
		expect(result.hosts).toEqual(['override.example.com']);
		expect(app.calls.add.map((c) => c.host)).toEqual(['override.example.com']);
	});

	it('throws and does not touch the app on an unparseable (half-written) cert', () => {
		const app = mockApp();
		const badCrt = join(dir, 'bad.crt');
		writeFileSync(badCrt, '-----BEGIN CERTIFICATE-----\nnot a real cert\n-----END CERTIFICATE-----\n');
		expect(() => applyServerNames(app, { certPath: badCrt, keyPath: certs.A.key }, { hosts: ['a.example.com'], fingerprint: 'AA:BB' })).toThrow();
		expect(app.calls.add).toEqual([]);
		expect(app.calls.remove).toEqual([]);
	});

	it('throws on a cert/key mismatch (never registers a broken pair)', () => {
		const app = mockApp();
		expect(() => applyServerNames(app, { certPath: certs.A.crt, keyPath: certs.B.key }, { hosts: [], fingerprint: null })).toThrow(/do not match/);
		expect(app.calls.add).toEqual([]);
	});

	it('names the host override setting as the operator spells it when the cert names no host', () => {
		const app = mockApp();
		const source = { certPath: certs.NONAME.crt, keyPath: certs.NONAME.key };
		expect(() => applyServerNames(app, source, { hosts: [], fingerprint: null })).toThrow(/and no SSL_SNI_HOSTS override$/);
		expect(() => applyServerNames(app, { ...source, hostsSetting: 'MY_APP_SSL_SNI_HOSTS' }, { hosts: [], fingerprint: null }))
			.toThrow(/and no MY_APP_SSL_SNI_HOSTS override$/);
		expect(app.calls.add).toEqual([]);
	});

	it('marks a mid-apply throw with tlsAppTouched so callers can tell a partial swap from an untouched app', () => {
		// Validation throws leave the app untouched (asserted above) and carry no
		// marker; a throw from the mutation loop means the swap is PARTIAL and the
		// caller must escalate + force a retry instead of claiming the previous
		// cert was kept.
		const app = mockApp();
		app.addServerName = () => { throw new Error('native add failed'); };
		let caught = null;
		try {
			applyServerNames(app, { certPath: certs.A.crt, keyPath: certs.A.key }, { hosts: [], fingerprint: null });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeTruthy();
		expect(caught.tlsAppTouched).toBe(true);

		// A non-Error throw from the native layer is normalized so it cannot
		// dodge the marker.
		const rawApp = mockApp();
		rawApp.addServerName = () => { throw 'native string throw'; };
		let normalized = null;
		try {
			applyServerNames(rawApp, { certPath: certs.A.crt, keyPath: certs.A.key }, { hosts: [], fingerprint: null });
		} catch (err) {
			normalized = err;
		}
		expect(normalized).toBeInstanceOf(Error);
		expect(normalized.tlsAppTouched).toBe(true);
		expect(normalized.message).toContain('native string throw');

		// The pre-mutation counterpart: a key mismatch throws WITHOUT the marker.
		let validation = null;
		try {
			applyServerNames(mockApp(), { certPath: certs.A.crt, keyPath: certs.B.key }, { hosts: [], fingerprint: null });
		} catch (err) {
			validation = err;
		}
		expect(validation).toBeTruthy();
		expect(validation.tlsAppTouched).toBeUndefined();
	});
});

describe('createCertWatcher (injected clock + fs)', () => {
	function fakeTimers() {
		let seq = 0;
		const pending = new Map();
		return {
			setTimer: (cb, ms) => { const id = ++seq; pending.set(id, { cb, at: ms }); return id; },
			clearTimer: (id) => { pending.delete(id); },
			fireAll: () => { const cbs = [...pending.values()].map((p) => p.cb); pending.clear(); cbs.forEach((cb) => cb()); },
			size: () => pending.size
		};
	}

	it('coalesces a burst of fs events into a single debounced onChange', () => {
		const t = fakeTimers();
		let fsCallback;
		const watchFs = (_dir, _opts, cb) => { fsCallback = cb; return { close() {} }; };
		let reloads = 0;
		const w = createCertWatcher({ certPath: '/certs/live.crt', debounceMs: 500, onChange: () => { reloads++; }, watchFs, setTimer: t.setTimer, clearTimer: t.clearTimer });
		w.start();

		// Five rapid events - each reschedules; only the last timer survives.
		for (let i = 0; i < 5; i++) fsCallback('change', 'live.crt');
		expect(t.size()).toBe(1);
		expect(reloads).toBe(0);
		t.fireAll();
		expect(reloads).toBe(1);
		w.stop();
	});

	it('start() is idempotent and stop() clears a pending debounce timer', () => {
		const t = fakeTimers();
		let watchers = 0;
		const watchFs = () => { watchers++; return { close() {} }; };
		let reloads = 0;
		const w = createCertWatcher({ certPath: '/certs/live.crt', onChange: () => { reloads++; }, watchFs, setTimer: t.setTimer, clearTimer: t.clearTimer });
		w.start();
		w.start(); // idempotent - no second watcher
		expect(watchers).toBe(1);
		w.stop();
		expect(t.size()).toBe(0);
		expect(() => w.stop()).not.toThrow(); // safe repeat
	});

	// A watch can fail two ways and they arrive differently. Failing to START is
	// a throw, which the cases around this one cover. Failing AFTER it started
	// is an `error` EVENT on the FSWatcher - and an `error` event with no
	// listener is rethrown by EventEmitter, which for a certificate watcher is
	// an uncaught exception on a healthy serving process. On a cluster primary
	// that is the whole fleet.
	function emitterWatcher() {
		const w = new EventEmitter();
		w.closed = 0;
		w.close = () => { w.closed++; };
		return w;
	}

	it('rethrows an error event when nothing listens, which is what the listener exists to prevent', () => {
		// The EventEmitter contract this depends on, asserted against a bare
		// emitter rather than against the watcher - so it cannot pass because
		// of the very code it justifies.
		const bare = new EventEmitter();
		expect(() => bare.emit('error', new Error('watch died'))).toThrow(/watch died/);
	});

	it('reports an error event after start through onError instead of throwing', () => {
		const t = fakeTimers();
		const fake = emitterWatcher();
		const watchFs = () => fake;
		const seen = [];
		const w = createCertWatcher({
			certPath: '/certs/live.crt', onChange: () => {}, onError: (err) => seen.push(err),
			watchFs, setTimer: t.setTimer, clearTimer: t.clearTimer
		});
		w.start();

		const err = Object.assign(new Error('watch died'), { code: 'EPERM' });
		expect(() => fake.emit('error', err)).not.toThrow();
		expect(seen).toEqual([err]);
		// The watch is dead and nothing re-arms it, so it is closed rather than
		// left to fire again - and a second error is not a second report.
		expect(fake.closed).toBe(1);
		fake.emit('error', new Error('again'));
		expect(seen.length).toBe(1);
	});

	it('contains a throwing lost-watch reporter and closes the watcher once', () => {
		const fake = emitterWatcher();
		let reports = 0;
		const watcher = createCertWatcher({
			certPath: '/certs/live.crt', onChange: () => {}, watchFs: () => fake,
			onError: () => { reports++; throw new Error('report failed'); }
		});
		watcher.start();
		expect(() => fake.emit('error', new Error('watch died'))).not.toThrow();
		expect(() => fake.emit('error', new Error('watch died again'))).not.toThrow();
		expect(fake.closed).toBe(1);
		expect(reports).toBe(1);
		watcher.stop();
	});

	it('does not throw on an error event when no onError is configured', () => {
		// The listener is attached unconditionally: not crashing is the point,
		// and being told is the option. A caller that passes no onError still
		// must not take an uncaught exception from its certificate watcher.
		const fake = emitterWatcher();
		const w = createCertWatcher({ certPath: '/certs/live.crt', onChange: () => {}, watchFs: () => fake });
		w.start();
		expect(() => fake.emit('error', new Error('watch died'))).not.toThrow();
		expect(fake.closed).toBe(1);
	});

	it('drops a pending debounce when the watch dies, and reports nothing after stop()', () => {
		const t = fakeTimers();
		const fake = emitterWatcher();
		let reloads = 0;
		const seen = [];
		let fsCallback;
		const w = createCertWatcher({
			certPath: '/certs/live.crt', debounceMs: 500, onChange: () => { reloads++; },
			onError: (err) => seen.push(err),
			watchFs: (_dir, _opts, cb) => { fsCallback = cb; return fake; },
			setTimer: t.setTimer, clearTimer: t.clearTimer
		});
		w.start();
		fsCallback('change', 'live.crt');
		expect(t.size()).toBe(1);
		// The reload that was about to run would read a directory the watch just
		// lost; it is dropped rather than fired into that.
		fake.emit('error', new Error('watch died'));
		expect(t.size()).toBe(0);
		t.fireAll();
		expect(reloads).toBe(0);

		// An error from a watcher this instance has already let go is not this
		// watch any more.
		const second = emitterWatcher();
		const w2 = createCertWatcher({
			certPath: '/certs/live.crt', onChange: () => {}, onError: (err) => seen.push(err),
			watchFs: () => second, setTimer: t.setTimer, clearTimer: t.clearTimer
		});
		w2.start();
		w2.stop();
		second.emit('error', new Error('after stop'));
		expect(seen.length).toBe(1);
	});

	it('surfaces a watchFs error from start() (fs.watch throws ENOENT on a missing dir) so the caller must guard it', () => {
		// Node's fs.watch throws synchronously when the watched directory is absent.
		// The watcher does not swallow it - callers (lifecycle.js, index.js primary)
		// wrap start() to degrade gracefully instead of crashing the process.
		const watchFs = () => { const e = new Error("ENOENT: no such file or directory, watch '/no/such/dir'"); e.code = 'ENOENT'; throw e; };
		const w = createCertWatcher({ certPath: '/no/such/dir/live.crt', onChange: () => {}, watchFs });
		expect(() => w.start()).toThrow(/ENOENT/);
	});
});

describe('createCertWatcher: the check of the files every minute', () => {
	function setup(extra = {}) {
		const status = { 'certs/site.pem': 1n, 'private/site.key': 1n };
		const asked = [];
		let hangs = false;
		const timers = new Map();
		let id = 0;
		const s = { status, asked, timers, reloads: 0, fake: new EventEmitter(), hang() { hangs = true; } };
		s.fake.close = () => {};
		s.watcher = createCertWatcher({
			certPath: 'certs/site.pem', keyPath: 'private/site.key', debounceMs: 7,
			watchFs: () => s.fake, statFs: () => ({ dev: 1n, ino: 1n }),
			statFile(path, options, done) {
				if (path === '/') return done(null, {});
				asked.push(path);
				if (hangs) return;
				if (status[path] === null) done(Object.assign(new Error('gone'), { code: 'ENOENT' }));
				else done(null, { dev: 1n, ino: 1n, size: 1n, mtimeNs: status[path], ctimeNs: status[path] });
			},
			onChange() { s.reloads++; },
			setTimer(run, ms) { timers.set(++id, { run, ms }); return id; },
			clearTimer(handle) { timers.delete(handle); },
			...extra
		});
		s.due = (ms) => {
			for (const [handle, timer] of [...timers]) if (timer.ms === ms) { timers.delete(handle); timer.run(); }
		};
		return s;
	}

	it.each([
		['the key', (s) => { s.status['private/site.key'] = 2n; }],
		['the certificate', (s) => { s.status['certs/site.pem'] = 2n; }],
		['a file that goes away', (s) => { s.status['private/site.key'] = null; }]
	])('reloads once after a change of %s, and not without one', (_what, change) => {
		const s = setup();
		s.watcher.start();
		for (let i = 0; i < 3; i++) { s.due(60000); s.due(7); }
		expect(s.reloads).toBe(0);
		change(s);
		for (let i = 0; i < 3; i++) { s.due(60000); s.due(7); }
		expect(s.reloads).toBe(1);
		s.watcher.stop();
		expect(s.timers.size).toBe(0);
	});

	it.each([
		['could not start', { watchFs() { throw new Error('ENOSPC'); } }],
		['stopped', {}]
	])('goes on when the watch %s', (_what, extra) => {
		const s = setup(extra);
		if (extra.watchFs) expect(() => s.watcher.start()).toThrow('ENOSPC');
		else { s.watcher.start(); s.fake.emit('error', new Error('lost')); }
		s.status['certs/site.pem'] = 2n;
		s.due(60000); s.due(7);
		expect(s.reloads).toBe(1);
		s.watcher.stop();
		expect(s.timers.size).toBe(0);
	});

	it('starts no second request while one has not returned', () => {
		const s = setup();
		s.watcher.start();
		s.hang();
		s.asked.length = 0;
		for (let i = 0; i < 3; i++) s.due(60000);
		expect(s.asked).toEqual(['certs/site.pem']);
		s.watcher.stop();
	});

	it.skipIf(process.platform === 'win32')('does not hold up process.exit() while a request never returns', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cert-hang-'));
		try {
			const pipe = join(dir, 'pipe');
			execFileSync('mkfifo', [pipe]);
			// Opening a pipe nobody writes to blocks a thread of the pool, as a
			// share that hangs does.
			const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
				import { open, stat } from 'node:fs';
				import { createCertWatcher } from ${JSON.stringify(new URL('../src/runtime/utils/tls-reload.js', import.meta.url).href)};
				createCertWatcher({ certPath: ${JSON.stringify(join(dir, 'c.pem'))}, onChange() {}, statFile: (path, options, done) => path === '/' ? stat(path, options, done) : open(${JSON.stringify(pipe)}, done) }).start();
				setTimeout(() => process.exit(0), 1500);
			`], { timeout: 10000, encoding: 'utf8' });
			expect(run.error, run.stderr).toBeUndefined();
			expect(run.signal).toBe('SIGKILL');
			expect(run.stderr).toContain("c.pem' does not return");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('leaves exit code and error alone while other work fills the thread pool', () => {
		const run = spawnSync(process.execPath, ['--input-type=module', '-e', `
			import { pbkdf2 } from 'node:crypto';
			import { createCertWatcher } from ${JSON.stringify(new URL('../src/runtime/utils/tls-reload.js', import.meta.url).href)};
			let done = 0;
			for (let i = 0; i < 16; i++) pbkdf2('a', 'b', 2e6, 64, 'sha512', () => { done++; });
			createCertWatcher({ certPath: 'package.json', keyPath: 'package.json', onChange() {} }).start();
			setTimeout(() => { throw new Error('no database, jobs done: ' + (done < 16 ? 'some' : 'all')); }, 1500);
		`], { env: { ...process.env, UV_THREADPOOL_SIZE: '2' }, timeout: 60000, encoding: 'utf8' });
		expect([run.signal, run.status]).toEqual([null, 1]);
		expect(run.stderr).toContain('no database, jobs done: some');
	}, 60000);

	it.each([
		['in that turn', (block, fail) => block + fail],
		// Due while the loop is blocked, so it runs before the answers are read.
		['in a timer', (block, fail) => `setTimeout(() => { ${fail} }, 1400); ${block}`]
	])('leaves exit code and error alone when the start blocks the loop and fails %s', (_where, script) => {
		const start = (fail) => spawnSync(process.execPath, ['--input-type=module', '-e', `
			import { createCertWatcher } from ${JSON.stringify(new URL('../src/runtime/utils/tls-reload.js', import.meta.url).href)};
			createCertWatcher({ certPath: 'package.json', keyPath: 'package.json', onChange() {} }).start();
			${script('Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);', fail)}
		`], { timeout: 10000, encoding: 'utf8' });
		const thrown = start("throw new Error('no database');");
		expect([thrown.signal, thrown.status]).toEqual([null, 1]);
		expect(thrown.stderr).toContain('no database');
		const left = start('process.exit(3);');
		expect([left.signal, left.status]).toEqual([null, 3]);
	});
});

describe('createCertWatcher directory descriptor ownership', () => {
	const live = { dev: 7n, ino: 100n };
	const next = { dev: 7n, ino: 101n };
	function setup(extra = {}) {
		const open = new Set();
		const closed = [];
		const handles = [];
		const callbacks = [];
		const pending = new Map();
		let fd = 10;
		let timer = 0;
		let current = live;
		let watcher;
		const defaults = {
			certPath: '/certs/live.crt', onChange() {},
			openFs() { const value = fd++; open.add(value); return value; },
			fstatFs() { return current; },
			closeFs(value) { expect(open.delete(value)).toBe(true); closed.push(value); },
			statFs() { return current; },
			watchFs(_dir, _options, callback) {
				callbacks.push(callback);
				const handle = new EventEmitter();
				handle.closed = 0;
				handle.close = () => { handle.closed++; };
				handles.push(handle);
				return handle;
			},
			setTimer(callback) { const id = ++timer; pending.set(id, callback); return id; },
			clearTimer(id) { pending.delete(id); }
		};
		watcher = createCertWatcher({ ...defaults, ...extra });
		return { watcher, open, closed, handles, callbacks, pending, defaults, replace() { current = next; } };
	}

	it('retains one descriptor until idempotent stop', () => {
		const s = setup(); s.watcher.start(); s.watcher.start();
		expect([...s.open]).toEqual([10]);
		expect(s.handles).toHaveLength(1);
		s.watcher.stop(); s.watcher.stop();
		expect(s.closed).toEqual([10]);
		expect(s.handles[0].closed).toBe(1);
	});

	it('clears a previous final read before starting a new watch', () => {
		const s = setup();
		s.watcher.start(); s.replace(); s.callbacks[0]('rename', 'certs');
		expect(s.pending.size).toBe(1);
		s.watcher.start();
		expect(s.pending.size).toBe(0);
		expect([...s.open]).toEqual([11]);
		s.watcher.stop();
		expect(s.closed).toEqual([10, 11]);
	});

	it('releases the descriptor even if timer cleanup throws', () => {
		let reloads = 0;
		const s = setup({ onChange() { reloads++; }, clearTimer() { throw new Error('cannot clear'); } });
		s.watcher.start(); s.callbacks[0]('change', 'live.crt');
		expect(() => s.watcher.stop()).not.toThrow();
		expect(s.closed).toEqual([10]);
		for (const callback of s.pending.values()) callback();
		expect(reloads).toBe(0);
	});
	it('releases the descriptor when watch establishment fails', () => {
		const s = setup({ watchFs() { throw new Error('cannot watch'); } });
		expect(() => s.watcher.start()).toThrow('cannot watch');
		expect(s.closed).toEqual([10]);
		expect(s.open.size).toBe(0);
		s.watcher.stop();
		expect(s.closed).toEqual([10]);
	});

	it('releases the descriptor when its identity cannot be read', () => {
		const s = setup({ fstatFs() { throw new Error('cannot fstat'); } });
		expect(() => s.watcher.start()).toThrow('cannot fstat');
		expect(s.closed).toEqual([10]);
		expect(s.handles).toHaveLength(0);
	});

	it('keeps the path-stat fallback when directory descriptors are unsupported', () => {
		const s = setup({ openFs() { throw Object.assign(new Error('unsupported'), { code: 'EISDIR' }); } });
		s.watcher.start();
		expect(s.handles).toHaveLength(1);
		s.watcher.stop();
		expect(s.closed).toEqual([]);
	});

	it('does not hide descriptor exhaustion behind an unpinned watch', () => {
		const s = setup({ openFs() { throw Object.assign(new Error('too many descriptors'), { code: 'EMFILE' }); } });
		expect(() => s.watcher.start()).toThrow('too many descriptors');
		expect(s.handles).toHaveLength(0);
	});

	it('releases the descriptor before reporting a lost watch', () => {
		let s;
		s = setup({ onError() { expect(s.open.size).toBe(0); } });
		s.watcher.start();
		s.handles[0].emit('error', new Error('lost'));
		s.handles[0].emit('error', new Error('late'));
		expect(s.closed).toEqual([10]);
		expect(s.handles[0].closed).toBe(1);
		s.watcher.stop();
	});

	it('does not schedule an old replacement read after its reporter stops and restarts', () => {
		let s;
		s = setup({ onError() { s.watcher.stop(); s.watcher.start(); } });
		s.watcher.start(); s.replace();
		s.callbacks[0]('rename', 'certs');
		expect(s.closed).toEqual([10]);
		expect([...s.open]).toEqual([11]);
		expect(s.pending.size).toBe(0);
		s.callbacks[0]('change', 'live.crt');
		expect(s.pending.size).toBe(0);
		s.callbacks[1]('change', 'live.crt');
		expect(s.pending.size).toBe(1);
		s.watcher.stop();
		expect(s.closed).toEqual([10, 11]);
	});

	it('closes a descriptor returned after a reentrant stop without replacing the new owner', () => {
		let s;
		let entered = false;
		s = setup({ openFs() {
			const fd = s.defaults.openFs();
			if (!entered) { entered = true; s.watcher.stop(); s.watcher.start(); }
			return fd;
		} });
		s.watcher.start();
		expect(s.closed).toEqual([10]);
		expect([...s.open]).toEqual([11]);
		expect(s.handles).toHaveLength(1);
		s.watcher.stop();
		expect(s.closed).toEqual([10, 11]);
	});

	it('closes a watcher returned after its startup was cancelled', () => {
		let s;
		s = setup({ watchFs(...args) { const handle = s.defaults.watchFs(...args); s.watcher.stop(); return handle; } });
		s.watcher.start();
		expect(s.closed).toEqual([10]);
		expect(s.handles[0].closed).toBe(1);
		expect(s.open.size).toBe(0);
	});

	it('contains synchronous startup events until the descriptor and watch are owned', () => {
		let s;
		s = setup({ watchFs(...args) { const handle = s.defaults.watchFs(...args); args[2]('change', 'live.crt'); return handle; } });
		s.watcher.start();
		expect(s.pending.size).toBe(1);
		s.watcher.stop();
		expect(s.closed).toEqual([10]);
	});
});

describe('createCertWatcher paired directory ownership', () => {
	const identity = { dev: 5n, ino: 40n };
	function setup(extra = {}) {
		const events = [], handles = [], fds = new Set(), closed = [], pending = new Map(), reports = [];
		let current = identity, sequence = 0, watcher;
		const make = (kind, callback) => {
			const handle = new EventEmitter(); handle.closed = 0;
			handle.close = () => { handle.closed++; };
			handles.push({ kind, handle, callback });
			return handle;
		};
		const defaults = {
			certPath: '/certs/live.crt', onChange() { events.push('read'); }, onError(err) { reports.push(err); },
			openFs() { const fd = ++sequence; fds.add(fd); return fd; },
			fstatFs() { return current instanceof Error ? identity : current; },
			closeFs(fd) { expect(fds.delete(fd)).toBe(true); closed.push(fd); },
			statFs() { if (current instanceof Error) throw current; return current; },
			watchParentFs(_dir, _opts, callback) { return make('parent', callback); },
			watchFs(_dir, _opts, callback) { return make('target', callback); },
			setTimer(callback) { const id = ++sequence; pending.set(id, callback); return id; },
			clearTimer(id) { pending.delete(id); }
		};
		watcher = createCertWatcher({ ...defaults, ...extra });
		return { watcher, defaults, handles, fds, closed, pending, reports, events, replace(value = { dev: 5n, ino: 41n }) { current = value; }, fire(kind, type, name) { handles.find(entry => entry.kind === kind).callback(type, name); } };
	}

	it('owns the parent before the target and closes both before releasing the pin', () => {
		const s = setup(); s.watcher.start(); s.watcher.start();
		expect(s.handles.map(entry => entry.kind)).toEqual(['parent', 'target']);
		expect(s.fds.size).toBe(1); s.watcher.stop(); s.watcher.stop();
		expect(s.handles.map(entry => entry.handle.closed)).toEqual([1, 1]);
		expect(s.fds.size).toBe(0); expect(s.closed).toHaveLength(1);
	});

	it.each(['parent', 'target'])('closes both handles on an error from the %s watch', kind => {
		const s = setup(); s.watcher.start();
		s.handles.find(entry => entry.kind === kind).handle.emit('error', new Error('lost'));
		expect(s.reports).toHaveLength(1); expect(s.fds.size).toBe(0);
		expect(s.handles.map(entry => entry.handle.closed)).toEqual([1, 1]);
		s.fire('parent', 'rename', 'certs'); s.fire('target', 'change', 'live.crt');
		expect(s.reports).toHaveLength(1); expect(s.pending.size).toBe(0);
	});

	it('uses a target entry rename when a directory cannot be pinned', () => {
		const s = setup({ openFs() { throw Object.assign(new Error('unsupported'), { code: 'EISDIR' }); } }); s.watcher.start(); s.fire('parent', 'rename', 'certs');
		expect(s.reports).toHaveLength(1); expect(s.pending.size).toBe(1);
		expect(s.handles.map(entry => entry.handle.closed)).toEqual([1, 1]);
		for (const callback of s.pending.values()) callback();
		expect(s.events).toEqual(['read']);
	});

	it('keeps a pinned directory live when parent metadata is reported as rename', () => {
		const s = setup(); s.watcher.start(); s.fire('parent', 'rename', 'certs');
		expect(s.reports).toEqual([]); expect(s.pending.size).toBe(1);
		expect(s.fds.size).toBe(1); expect(s.handles.map(entry => entry.handle.closed)).toEqual([0, 0]);
		s.watcher.stop(); expect(s.fds.size).toBe(0);
	});

	it('ignores parent siblings and preserves ordinary entry and chmod reloads', () => {
		let stats = 0;
		const s = setup({ statFs() { stats++; return identity; } }); s.watcher.start();
		const initial = stats;
		s.fire('parent', 'rename', 'other'); s.fire('parent', 'change', 'other');
		s.fire('target', 'rename', 'live.crt');
		expect(stats).toBe(initial); expect(s.pending.size).toBe(1);
		s.fire('parent', 'change', 'certs');
		expect(stats).toBe(initial + 1); expect(s.reports).toEqual([]);
		expect(s.handles.map(entry => entry.handle.closed)).toEqual([0, 0]);
		s.watcher.stop();
	});

	it('observes ancestor movement through a parent self event', () => {
		const s = setup(); s.watcher.start(); s.replace(Object.assign(new Error('gone'), { code: 'ENOENT' }));
		s.fire('parent', 'rename', null);
		expect(s.reports[0].code).toBe('ENOENT'); expect(s.pending.size).toBe(0);
		expect(s.fds.size).toBe(0);
	});

	it('cleans up when parent watch allocation fails', () => {
		const s = setup({ watchParentFs() { throw new Error('cannot watch parent'); } });
		expect(() => s.watcher.start()).toThrow('cannot watch parent');
		expect(s.fds.size).toBe(0); expect(s.handles).toEqual([]);
	});

	it('cleans up the parent and descriptor when target watch allocation fails', () => {
		const s = setup({ watchFs() { throw new Error('cannot watch target'); } });
		expect(() => s.watcher.start()).toThrow('cannot watch target');
		expect(s.fds.size).toBe(0); expect(s.handles[0].handle.closed).toBe(1);
	});

	it.each(['parent', 'target'])('rejects a directory replacement during %s allocation', kind => {
		let s;
		const property = kind === 'parent' ? 'watchParentFs' : 'watchFs';
		s = setup({ [property](...args) { const handle = s.defaults[property](...args); s.replace(); return handle; } });
		expect(() => s.watcher.start()).toThrow(/replaced/);
		expect(s.fds.size).toBe(0); expect(s.handles.every(entry => entry.handle.closed === 1)).toBe(true);
	});

	it.each(['parent', 'target'])('closes a handle returned after reentrant stop during %s allocation', kind => {
		let s;
		const property = kind === 'parent' ? 'watchParentFs' : 'watchFs';
		s = setup({ [property](...args) { const handle = s.defaults[property](...args); s.watcher.stop(); return handle; } });
		s.watcher.start();
		expect(s.fds.size).toBe(0); expect(s.handles.every(entry => entry.handle.closed === 1)).toBe(true);
	});

	it('queues synchronous parent notifications until both handles are owned', () => {
		let s;
		s = setup({ watchParentFs(...args) { const handle = s.defaults.watchParentFs(...args); args[2]('rename', 'certs'); return handle; } });
		s.watcher.start();
		expect(s.reports).toEqual([]); expect(s.fds.size).toBe(1); expect(s.pending.size).toBe(1);
		expect(s.handles.map(entry => entry.handle.closed)).toEqual([0, 0]);
		s.watcher.stop(); expect(s.handles.map(entry => entry.handle.closed)).toEqual([1, 1]);
	});

	it('does not let an old parent callback or final read reach a restarted owner', () => {
		let s;
		s = setup({ onError() { s.watcher.stop(); s.watcher.start(); } });
		s.watcher.start(); const old = s.handles.slice(); s.replace();
		s.fire('parent', 'rename', 'certs');
		expect(s.pending.size).toBe(0); expect(s.fds.size).toBe(1);
		old[0].callback('rename', 'certs'); old[1].callback('change', 'live.crt');
		expect(s.pending.size).toBe(0); expect(s.fds.size).toBe(1);
		expect(old.map(entry => entry.handle.closed)).toEqual([1, 1]);
		s.watcher.stop(); expect(s.fds.size).toBe(0);
	});
});

describe('createCertWatcher native directory pin', () => {
	it.skipIf(process.platform === 'win32')('holds the removed inode until loss closes its descriptor', async () => {
		const root = mkdtempSync(join(tmpdir(), 'tls-watch-pin-'));
		const dir = join(root, 'certs');
		mkdirSync(dir);
		writeFileSync(join(dir, 'live.crt'), 'boot');
		let fd = null;
		const closed = [];
		const seen = [];
		const watcher = createCertWatcher({
			certPath: join(dir, 'live.crt'), debounceMs: 20, onChange() {}, onError: err => seen.push(err),
			openFs(...args) { fd = openSync(...args); return fd; },
			closeFs(value) { closed.push(value); closeSync(value); },
			setTimer: (callback, ms) => setTimeout(callback, ms), clearTimer: value => clearTimeout(value)
		});
		try {
			watcher.start();
			const old = fstatSync(fd, { bigint: true });
			rmSync(dir, { recursive: true, force: true });
			mkdirSync(dir);
			writeFileSync(join(dir, 'live.crt'), 'renewed');
			const replacement = statSync(dir, { bigint: true });
			expect(replacement.dev !== old.dev || replacement.ino !== old.ino).toBe(true);
			expect(fstatSync(fd, { bigint: true }).ino).toBe(old.ino);
			await expect.poll(() => seen.length, { timeout: 5000 }).toBe(1);
			expect(closed).toEqual([fd]);
			expect(() => fstatSync(fd)).toThrow();
			watcher.stop();
			expect(closed).toEqual([fd]);
		} finally {
			watcher.stop();
			expect(root.startsWith(join(tmpdir(), 'tls-watch-pin-'))).toBe(true);
			rmSync(root, { recursive: true, force: true });
		}
	});
});

// A watched directory that is removed or replaced (or, on Linux, moved) is a
// dead watch, and no platform reports it through `error`: inotify drops
// the watch with the inode and says nothing more, and a Windows directory
// handle narrates its own deletion at ~100k events a second for as long as
// the process runs. What every platform does deliver is an event that names
// the watched directory ITSELF (inotify as its basename, Windows as its full
// path) rather than an entry inside it. These cases drive that spelling
// through the injected seams and pin what the watcher decides from the
// directory's identity; the two real-filesystem cases below them prove the
// spelling is what the platform actually sends.
describe('createCertWatcher: a directory that goes away under the watch', () => {
	function fakeTimers() {
		let seq = 0;
		const pending = new Map();
		return {
			setTimer: (cb, ms) => { const id = ++seq; pending.set(id, { cb, at: ms }); return id; },
			clearTimer: (id) => { pending.delete(id); },
			fireAll: () => { const cbs = [...pending.values()].map((p) => p.cb); pending.clear(); cbs.forEach((cb) => cb()); },
			size: () => pending.size
		};
	}
	const ALIVE = { dev: 7n, ino: 100n };
	const enoent = () => Object.assign(new Error("ENOENT: no such file or directory, stat '/certs'"), { code: 'ENOENT' });

	/** A watcher over injected seams; `stats` is the queue of identity answers. */
	function build(stats, extra = {}) {
		const t = fakeTimers();
		let fsCallback = null;
		let closed = 0;
		let statCalls = 0;
		const seen = [];
		let reloads = 0;
		const w = createCertWatcher({
			certPath: '/certs/live.crt', debounceMs: 500,
			onChange: () => { reloads++; },
			onError: (err) => seen.push(err),
			watchFs: (_dir, _opts, cb) => { fsCallback = cb; return { close() { closed++; } }; },
			statFs: () => {
				statCalls++;
				const next = stats.length > 1 ? stats.shift() : stats[0];
				if (next instanceof Error) throw next;
				return next;
			},
			setTimer: t.setTimer, clearTimer: t.clearTimer,
			...extra
		});
		return { w, t, event: (type, name) => fsCallback(type, name), closed: () => closed, statCalls: () => statCalls, seen, reloads: () => reloads };
	}

	it('an event naming an entry never stats, and reloads as before', () => {
		// The one stat is the identity taken at start. Renewal bursts are
		// entry events, so the reload path costs nothing new.
		const s = build([ALIVE]);
		s.w.start();
		expect(s.statCalls()).toBe(1);
		s.event('rename', 'live.crt');
		s.event('change', 'live.crt');
		s.event('rename', 'privkey.pem');
		expect(s.statCalls()).toBe(1);
		expect(s.t.size()).toBe(1);
		s.t.fireAll();
		expect(s.reloads()).toBe(1);
		expect(s.seen).toEqual([]);
		expect(s.closed()).toBe(0);
	});

	it('closes the watch and reports it lost when the directory named in the event is gone', () => {
		// Windows spelling: the directory's own long path, and no error event
		// ever. This is the first event of the storm, and the close is what
		// ends the storm.
		const s = build([ALIVE, enoent()]);
		s.w.start();
		s.event('rename', '\\\\?\\C:\\certs');
		expect(s.closed()).toBe(1);
		expect(s.seen.length).toBe(1);
		expect(s.seen[0].code).toBe('ENOENT');
		// Nothing to read: no reload is scheduled into a directory that is not there.
		expect(s.t.size()).toBe(0);
		// The storm keeps arriving; this watch is no longer listening.
		s.event('rename', '\\\\?\\C:\\certs');
		s.event('rename', 'live.crt');
		expect(s.closed()).toBe(1);
		expect(s.seen.length).toBe(1);
		expect(s.t.size()).toBe(0);
	});

	it('the inotify spelling is the basename, and a moved directory is gone the same way', () => {
		const s = build([ALIVE, enoent()]);
		s.w.start();
		s.event('rename', 'certs');
		expect(s.closed()).toBe(1);
		expect(s.seen.length).toBe(1);
		expect(s.t.size()).toBe(0);
	});

	it('a directory replaced by a new one at the same path is reported lost and read once more', () => {
		// The path still resolves, so a stat that only asked "does it exist"
		// would keep a dead watch alive forever. The inode is what changed.
		const s = build([ALIVE, { dev: 7n, ino: 101n }]);
		s.w.start();
		s.event('rename', 'certs');
		expect(s.closed()).toBe(1);
		expect(s.seen.length).toBe(1);
		expect(s.seen[0].message).toMatch(/replaced by a different directory/);
		// What replaced it is very often the renewal, so it gets the read a
		// live watch would have given it - once, debounced, after the report.
		expect(s.t.size()).toBe(1);
		s.t.fireAll();
		expect(s.reloads()).toBe(1);
		// And that is the last thing this watch does.
		s.event('rename', 'live.crt');
		expect(s.t.size()).toBe(0);
		expect(s.reloads()).toBe(1);
	});

	it('a directory-level event on a live directory is an ordinary reload', () => {
		// chmod on the directory, or a subdirectory appearing, is spelled the
		// same way as a deletion on inotify. Same inode: alive, reload.
		const s = build([ALIVE]);
		s.w.start();
		s.event('change', 'certs');
		s.event('rename', null);
		s.event('rename', '');
		expect(s.statCalls()).toBe(4);
		expect(s.closed()).toBe(0);
		expect(s.seen).toEqual([]);
		expect(s.t.size()).toBe(1);
		s.t.fireAll();
		expect(s.reloads()).toBe(1);
	});

	it('a filesystem that reports no inode still detects a removed directory, and never a replaced one', () => {
		const s = build([{ dev: 7n, ino: 0n }, { dev: 7n, ino: 0n }, enoent()]);
		s.w.start();
		s.event('rename', 'certs');
		expect(s.closed()).toBe(0);
		expect(s.t.size()).toBe(1);
		s.event('rename', 'certs');
		expect(s.closed()).toBe(1);
		expect(s.seen[0].code).toBe('ENOENT');
	});

	it('a pending reload is dropped when the directory is gone, and stop() clears the final read of a replaced one', () => {
		const gone = build([ALIVE, enoent()]);
		gone.w.start();
		gone.event('rename', 'live.crt');
		expect(gone.t.size()).toBe(1);
		gone.event('rename', 'certs');
		expect(gone.t.size()).toBe(0);
		gone.t.fireAll();
		expect(gone.reloads()).toBe(0);

		const replaced = build([ALIVE, { dev: 7n, ino: 101n }]);
		replaced.w.start();
		replaced.event('rename', 'certs');
		expect(replaced.t.size()).toBe(1);
		replaced.w.stop();
		expect(replaced.t.size()).toBe(0);
		replaced.t.fireAll();
		expect(replaced.reloads()).toBe(0);
	});

	it('an identity that cannot be taken at start does not fail the start', () => {
		// The directory vanished between the watch and the stat; the watch is
		// already dead and its first event says so.
		const s = build([enoent()]);
		expect(() => s.w.start()).not.toThrow();
		s.event('rename', 'certs');
		expect(s.closed()).toBe(1);
		expect(s.seen.length).toBe(1);
	});
});

// The same two outcomes against the real filesystem and the real fs.watch, so
// the spelling the mocked cases assume is the one the platform sends. These
// wait on real events; the debounce is short so a replaced directory's final
// read is observed too.
describe('createCertWatcher against a real directory', () => {
	async function until(predicate, ms = 5000) {
		const deadline = Date.now() + ms;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error('condition not met within ' + ms + 'ms');
			await new Promise((r) => setTimeout(r, 10));
		}
	}

	function scratch() {
		const root = mkdtempSync(join(tmpdir(), 'tls-watch-dir-'));
		const dir = join(root, 'certs');
		mkdirSync(dir);
		writeFileSync(join(dir, 'live.crt'), 'boot');
		return { root, dir };
	}

	it('removing the watched directory ends the watch with one report', async () => {
		const { root, dir } = scratch();
		const seen = [];
		let reloads = 0;
		const w = createCertWatcher({
			certPath: join(dir, 'live.crt'), debounceMs: 20,
			onChange: () => { reloads++; }, onError: (err) => seen.push(err),
			setTimer: (cb, ms) => setTimeout(cb, ms), clearTimer: (t) => clearTimeout(t)
		});
		w.start();
		try {
			rmSync(dir, { recursive: true, force: true });
			await until(() => seen.length > 0);
			expect(seen.length).toBe(1);
			expect(seen[0].code).toBe('ENOENT');
			// Whatever the platform keeps sending, the report stays at one and
			// nothing reads a directory that is not there.
			await new Promise((r) => setTimeout(r, 150));
			expect(seen.length).toBe(1);
			expect(reloads).toBe(0);
		} finally {
			w.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('replacing the watched directory ends the watch with one report and one final read', async () => {
		const { root, dir } = scratch();
		const seen = [];
		let reloads = 0;
		const w = createCertWatcher({
			certPath: join(dir, 'live.crt'), debounceMs: 20,
			onChange: () => { reloads++; }, onError: (err) => seen.push(err),
			setTimer: (cb, ms) => setTimeout(cb, ms), clearTimer: (t) => clearTimeout(t)
		});
		w.start();
		try {
			// Removed and rebuilt in one synchronous stretch, so the platform's
			// events for the removal are delivered against the replacement -
			// the shape a restore or a volume remount lands in. (Moving the
			// directory aside instead is silent on Windows: no event, no
			// storm, and nothing for any watcher to decide on.)
			rmSync(dir, { recursive: true, force: true });
			mkdirSync(dir);
			writeFileSync(join(dir, 'live.crt'), 'renewed');
			await until(() => seen.length > 0);
			expect(seen.length).toBe(1);
			await until(() => reloads > 0);
			expect(reloads).toBe(1);
			// The watch is closed: a write into the new directory reaches nothing.
			writeFileSync(join(dir, 'live.crt'), 'renewed again');
			await new Promise((r) => setTimeout(r, 150));
			expect(reloads).toBe(1);
			expect(seen.length).toBe(1);
		} finally {
			w.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('createCertWatcher native parent notifications', () => {
	function setup(empty = false) {
		const root = mkdtempSync(join(tmpdir(), 'tls-watch-parent-'));
		const dir = join(root, 'certs'); mkdirSync(dir);
		if (!empty) writeFileSync(join(dir, 'live.crt'), 'boot');
		const reports = []; let reads = 0;
		const watcher = createCertWatcher({ certPath: join(dir, 'live.crt'), debounceMs: 20,
			onError(err) { reports.push(err); }, onChange() { reads++; },
			setTimer: (callback, ms) => setTimeout(callback, ms), clearTimer: value => clearTimeout(value) });
		return { root, dir, reports, watcher, get reads() { return reads; }, close() { watcher.stop(); expect(root.startsWith(join(tmpdir(), 'tls-watch-parent-'))).toBe(true); rmSync(root, { recursive: true, force: true }); } };
	}

	it.each([true, false])('detects removal with an empty directory: %s', async empty => {
		const s = setup(empty);
		try {
			s.watcher.start(); rmSync(s.dir, { recursive: true, force: true });
			await expect.poll(() => s.reports.length, { timeout: 5000 }).toBe(1);
			expect(s.reports[0].code).toBe('ENOENT'); expect(s.reads).toBe(0);
		} finally { s.close(); }
	});

	it.each([true, false])('detects rapid replacement with an empty directory: %s', async empty => {
		const s = setup(empty);
		try {
			s.watcher.start(); rmSync(s.dir, { recursive: true, force: true }); mkdirSync(s.dir);
			await expect.poll(() => s.reports.length, { timeout: 5000 }).toBe(1);
			await expect.poll(() => s.reads, { timeout: 5000 }).toBe(1);
			writeFileSync(join(s.dir, 'live.crt'), 'replacement');
			await new Promise(resolve => setTimeout(resolve, 60));
			expect(s.reports).toHaveLength(1); expect(s.reads).toBe(1);
		} finally { s.close(); }
	});

	it('detects movement of the certificate directory', async () => {
		const s = setup();
		try {
			s.watcher.start(); renameSync(s.dir, join(s.root, 'moved'));
			await expect.poll(() => s.reports.length, { timeout: 5000 }).toBe(1);
			expect(s.reports[0].code).toBe('ENOENT'); expect(s.reads).toBe(0);
		} finally { s.close(); }
	});

	it('retains live watches through ordinary entry and directory metadata changes', async () => {
		const s = setup();
		try {
			s.watcher.start(); writeFileSync(join(s.dir, 'live.crt'), 'renewed');
			await expect.poll(() => s.reads, { timeout: 5000 }).toBe(1);
			chmodSync(s.dir, statSync(s.dir).mode);
			writeFileSync(join(s.dir, 'live.crt'), 'renewed again');
			await expect.poll(() => s.reads, { timeout: 5000 }).toBe(2);
			expect(s.reports).toEqual([]);
		} finally { s.close(); }
	});
});

// The cluster-primary reload action: an UNCONDITIONAL broadcast to every worker
// (each worker fingerprint-gates its own apply), plus an observability refresh
// of the primary's view of the disk cert. The primary terminates no TLS, so no
// app is ever touched here. The broadcast paths need no certs; the identity
// refresh uses a real cert (openssl-gated).
function mockWorker() {
	const posted = [];
	return { posted, postMessage(msg) { posted.push(msg); } };
}

describe('reloadClusterTls (cluster broadcast)', () => {
	it('broadcasts {type:tls-reload} to every worker (no source to read)', () => {
		const workers = [mockWorker(), mockWorker(), mockWorker()];
		const state = reloadClusterTls({ workers, state: { hosts: ['prev.example.com'], fingerprint: 'AA:BB' } });
		for (const w of workers) expect(w.posted).toEqual([{ type: 'tls-reload' }]);
		// No source -> the primary's cert-identity state is returned unchanged.
		expect(state).toEqual({ hosts: ['prev.example.com'], fingerprint: 'AA:BB' });
	});

	it('does not let one exiting worker (postMessage throws) stop the broadcast', () => {
		const good1 = mockWorker();
		const bad = { postMessage() { throw new Error('worker exiting'); } };
		const good2 = mockWorker();
		expect(() => reloadClusterTls({ workers: [good1, bad, good2] })).not.toThrow();
		expect(good1.posted).toEqual([{ type: 'tls-reload' }]);
		expect(good2.posted).toEqual([{ type: 'tls-reload' }]);
	});

	it('still broadcasts and keeps the prior state when its error reporter throws', () => {
		const workers = [mockWorker(), mockWorker()];
		const previous = { hosts: ['kept.example.com'], fingerprint: 'AA:BB' };
		let reports = 0;
		const state = reloadClusterTls({
			workers, state: previous, source: { certPath: '/no/such/cert.crt' },
			onError: () => { reports++; throw new Error('report failed'); }
		});
		expect(reports).toBe(1);
		expect(state).toBe(previous);
		for (const worker of workers) expect(worker.posted).toEqual([{ type: 'tls-reload' }]);
	});

	it('reports an unreadable cert via onError but still broadcasts and keeps the prior state', () => {
		const workers = [mockWorker()];
		let errored = null;
		const state = reloadClusterTls({
			workers,
			source: { certPath: '/no/such/cert.crt' },
			state: { hosts: ['kept.example.com'], fingerprint: 'AA:BB' },
			onError: (err) => { errored = err; }
		});
		expect(errored).toBeTruthy(); // onError fired with the thrown cert-read error
		expect(String(errored.message || errored)).toMatch(/ENOENT|no such file/);
		expect(state).toEqual({ hosts: ['kept.example.com'], fingerprint: 'AA:BB' }); // read threw -> prior state kept
		expect(workers[0].posted).toEqual([{ type: 'tls-reload' }]); // workers still notified
	});
});

describeSsl()('reloadClusterTls (identity refresh with a real cert)', () => {
	it('refreshes the primary state from the disk cert and broadcasts to workers', () => {
		const workers = [mockWorker(), mockWorker()];
		const state = reloadClusterTls({
			workers,
			source: { certPath: certs.A.crt },
			state: { hosts: [], fingerprint: null }
		});
		// The primary now reflects the cert on disk...
		expect(state.hosts).toEqual(['*.api.example.com', 'a.example.com']);
		expect(state.fingerprint).toBe(readCertIdentity(certs.A.crt).fingerprint);
		// ...and every worker was told to reload its own context.
		for (const w of workers) expect(w.posted).toEqual([{ type: 'tls-reload' }]);
	});
});
