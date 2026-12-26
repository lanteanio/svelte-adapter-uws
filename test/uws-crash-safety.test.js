// Native uWebSockets.js crash-safety tests covering four runtime failure modes:
//   1. Synchronous `onAborted` firing inside `res.write()` / `res.tryEnd()`
//      (backpressure.js, ssr.js, static-assets.js) must never fall through to
//      `res.onWritable()` or leave dangling drain timers.
//   2. Exceptions thrown inside `res.cork()` AFTER `res.writeStatus()` or
//      `res.upgrade()` (admin.js, handler.js upgrade + /__ws/auth) must not
//      cause `.catch()` to write a second 500 response onto an invalidated res.
//   3. Sockets closing mid-await in `subscribe`, `subscribe-batch`, and
//      `closeEnrolment` (handler.js, ws-symbols.js) must settle pending tokens
//      and exit cleanly without calling `wsModule.resume`, `ws.subscribe`,
//      `unwindRevokedMembership`, or `runUnsubscribeHook` on closed handles.
//   4. A closed socket must not abort gap signalling for healthy sockets.
//      Live relay delivery with a closed peer is in batch-membership.test.js.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeChunkWithBackpressure } from '../src/runtime/utils/backpressure.js';
import {
	WS_SUBSCRIPTIONS,
	WS_PLATFORM,
	WS_CAPS,
	WS_REVOKED_UNSUBSCRIBE,
	createUnaccountedSubscriptionRegistry,
	accountClosedLogicalSubscriptions,
	authorizeDerivedSubscribe,
	pendingSubscribe,
	pendingSubscribeTotal,
	tombstonePendingSubscribe
} from '../src/runtime/utils/ws-symbols.js';
import { upgradeResponse } from '../src/upgrade-response.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS } from './helpers/real-runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const describeUWS = hasUWS ? describe : describe.skip;

/** @returns {Promise<void>} */
const flushAsync = async (turns = 6) => {
	for (let i = 0; i < turns; i++) {
		await new Promise((resolve) => setImmediate(resolve));
	}
};

afterEach(() => {
	vi.useRealTimers();
});

describe('1. writeChunkWithBackpressure aborts cleanly on synchronous onAborted', () => {
	it('does not call res.onWritable or arm a drain timer when res.write triggers onAborted synchronously', async () => {
		vi.useFakeTimers();
		const state = { aborted: false, cancelResponse: null };
		const onWritable = vi.fn();
		const res = {
			cork(fn) { fn(); },
			write() {
				// Simulate uWS synchronously invoking the abort callback during write().
				state.aborted = true;
				return false;
			},
			onWritable
		};

		const result = writeChunkWithBackpressure(res, Buffer.from('chunk'), 30000, state);
		expect(onWritable).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		await expect(Promise.resolve(result)).resolves.toBe(false);
	});

	it('short-circuits before res.cork when state is already aborted', async () => {
		vi.useFakeTimers();
		const state = { aborted: true, cancelResponse: null };
		const cork = vi.fn((fn) => fn());
		const write = vi.fn(() => false);
		const onWritable = vi.fn();
		const res = { cork, write, onWritable };

		const result = writeChunkWithBackpressure(res, Buffer.from('chunk'), 30000, state);
		expect(cork).not.toHaveBeenCalled();
		expect(write).not.toHaveBeenCalled();
		expect(onWritable).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
		await expect(Promise.resolve(result)).resolves.toBe(false);
	});
});

describe('3. closeEnrolment guards settled/closed sockets (ws-symbols.js)', () => {
	it('returns false without unwinding or invoking unsubscribe hooks when subs settles mid-await (deny path)', async () => {
		const subs = createUnaccountedSubscriptionRegistry();
		subs.add('room:1');
		const revokedUnsub = vi.fn();
		const unsubscribe = vi.fn();
		const ud = {
			[WS_SUBSCRIPTIONS]: subs,
			[WS_PLATFORM]: { [WS_REVOKED_UNSUBSCRIBE]: revokedUnsub }
		};
		const ws = {
			getUserData: () => ud,
			unsubscribe
		};

		let releaseAuth;
		const authDone = new Promise((resolve) => { releaseAuth = resolve; });
		const promise = authorizeDerivedSubscribe(ws, 'room:1', async () => {
			// Revoke and then close the connection mid-await so a naive
			// settleDeniedSubscribe would choose 'deny-unwind'.
			tombstonePendingSubscribe(ud, 'room:1');
			accountClosedLogicalSubscriptions(subs);
			await authDone;
			return 'FORBIDDEN';
		});

		releaseAuth();
		await expect(promise).resolves.toBe(false);
		expect(unsubscribe).not.toHaveBeenCalled();
		expect(revokedUnsub).not.toHaveBeenCalled();
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('returns false without unwinding or acking when subs settles mid-await (allow path)', async () => {
		const subs = createUnaccountedSubscriptionRegistry();
		subs.add('room:2');
		const revokedUnsub = vi.fn();
		const unsubscribe = vi.fn();
		const ud = {
			[WS_SUBSCRIPTIONS]: subs,
			[WS_PLATFORM]: { [WS_REVOKED_UNSUBSCRIBE]: revokedUnsub }
		};
		const ws = {
			getUserData: () => ud,
			unsubscribe
		};

		const result = await authorizeDerivedSubscribe(ws, 'room:2', async () => {
			accountClosedLogicalSubscriptions(subs);
			return null;
		});

		expect(result).toBe(false);
		expect(unsubscribe).not.toHaveBeenCalled();
		expect(revokedUnsub).not.toHaveBeenCalled();
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});

	it('pendingSubscribe settles cleanly and reports live:false when subs settles mid-await', async () => {
		const subs = createUnaccountedSubscriptionRegistry();
		subs.add('room:3');
		const revokedUnsub = vi.fn();
		const unsubscribe = vi.fn();
		const ud = {
			[WS_SUBSCRIPTIONS]: subs,
			[WS_PLATFORM]: { [WS_REVOKED_UNSUBSCRIBE]: revokedUnsub }
		};
		const ws = {
			getUserData: () => ud,
			unsubscribe
		};

		const outcome = await pendingSubscribe(ws, 'room:3', async () => {
			tombstonePendingSubscribe(ud, 'room:3');
			accountClosedLogicalSubscriptions(subs);
			return false;
		});

		expect(outcome).toEqual({ allowed: false, live: false });
		expect(unsubscribe).not.toHaveBeenCalled();
		expect(revokedUnsub).not.toHaveBeenCalled();
		expect(pendingSubscribeTotal(ud)).toBe(0);
	});
});

describeUWS('built production runtime crash-safety invariants', () => {
	const tmpDir = path.join(ROOT, 'test/fixture', 'build-crash-safety-probe');
	let wsModule;
	let hooks;
	let writeResponse;
	let serveStatic;
	let handleAdminRequest;
	let lifecycle;
	let stateMod;
	let addLogicalSubscription;
	let capturedWsBehavior = null;
	let capturedAuthHandler = null;
	let appRef = null;

	beforeAll(async () => {
		expect(buildFixtureOnce('default')).toBe(true);
		const srcBuild = path.join(ROOT, 'test/fixture', variantOut('default'));
		rmSync(tmpDir, { recursive: true, force: true });
		cpSync(srcBuild, tmpDir, { recursive: true });

		// Replace ws-handler-bridge.js in the isolated temp copy with a mutable
		// hook container so each test drives exact async/error paths through the
		// real built handler.js, admin.js, ssr.js, static-assets.js, and lifecycle.js.
		writeFileSync(
			path.join(tmpDir, 'ws-handler-bridge.js'),
			[
				"import './_init.js';",
				'export const hooks = { authenticate: null, admin: null, upgrade: null };',
				'export const wsModule = {',
				'	authenticate: (...args) => hooks.authenticate?.(...args),',
				'	admin: (...args) => hooks.admin?.(...args),',
				'	upgrade: (...args) => hooks.upgrade?.(...args),',
				'	subscribe: undefined,',
				'	subscribeBatch: undefined,',
				'	resume: undefined,',
				'	unsubscribe: undefined,',
				'	open: undefined,',
				'	close: undefined,',
				'	message: undefined',
				'};',
				''
			].join('\n')
		);

		const configMod = await import(pathToFileURL(path.join(tmpDir, 'handler/config.js')).href);
		appRef = configMod.app;
		const origWs = appRef.ws.bind(appRef);
		appRef.ws = (pattern, behavior) => {
			capturedWsBehavior = behavior;
			return origWs(pattern, behavior);
		};
		const origPost = appRef.post.bind(appRef);
		appRef.post = (pattern, handler) => {
			if (pattern === '/__ws/auth') capturedAuthHandler = handler;
			return origPost(pattern, handler);
		};

		({ wsModule, hooks } = await import(pathToFileURL(path.join(tmpDir, 'ws-handler-bridge.js')).href));
		({ writeResponse } = await import(pathToFileURL(path.join(tmpDir, 'handler/ssr.js')).href));
		({ serveStatic } = await import(pathToFileURL(path.join(tmpDir, 'handler/static-assets.js')).href));
		({ handleAdminRequest } = await import(pathToFileURL(path.join(tmpDir, 'handler/admin.js')).href));
		lifecycle = await import(pathToFileURL(path.join(tmpDir, 'handler/lifecycle.js')).href);
		stateMod = await import(pathToFileURL(path.join(tmpDir, 'handler/state.js')).href);
		({ addLogicalSubscription } = await import(pathToFileURL(path.join(tmpDir, 'utils/ws-symbols.js')).href));

		await import(pathToFileURL(path.join(tmpDir, 'handler.js')).href);
		expect(capturedWsBehavior).not.toBeNull();
		expect(capturedAuthHandler).not.toBeNull();
	}, 400000);

	afterEach(() => {
		if (hooks) {
			hooks.authenticate = null;
			hooks.admin = null;
			hooks.upgrade = null;
		}
		if (wsModule) {
			wsModule.subscribe = undefined;
			wsModule.subscribeBatch = undefined;
			wsModule.resume = undefined;
			wsModule.unsubscribe = undefined;
			wsModule.open = undefined;
			wsModule.close = undefined;
			wsModule.message = undefined;
		}
		if (stateMod) {
			stateMod.wsConnections.clear();
		}
	});

	afterAll(() => {
		try { lifecycle?.forceCloseApp?.(); } catch {}
		rmSync(tmpDir, { recursive: true, force: true });
	});

	function createFakeWs(userData = {}) {
		const subscribed = new Set();
		const sent = [];
		const subscribeSpy = vi.fn((topic) => { subscribed.add(topic); return true; });
		const unsubscribeSpy = vi.fn((topic) => subscribed.delete(topic));
		const sendSpy = vi.fn((payload, isBinary, compress) => { sent.push({ payload, isBinary, compress }); return 1; });
		class FakeUwsSocket {
			getUserData() { return userData; }
			getBufferedAmount() { return 0; }
			getRemoteAddressAsText() { return Buffer.from('127.0.0.1'); }
			subscribe(topic) { return subscribeSpy(topic); }
			unsubscribe(topic) { return unsubscribeSpy(topic); }
			isSubscribed(topic) { return subscribed.has(topic); }
			getTopics() { return [...subscribed]; }
			send(payload, isBinary, compress) { return sendSpy(payload, isBinary, compress); }
			end() {}
			close() {}
		}
		const ws = new FakeUwsSocket();
		return { ws, subscribed, sent, subscribeSpy, unsubscribeSpy, sendSpy };
	}

	async function openConnectedWs() {
		hooks.upgrade = () => ({ userId: 'u1' });
		let upgradedUd = null;
		let conn = null;
		const headers = {
			host: '127.0.0.1:3000',
			upgrade: 'websocket',
			connection: 'Upgrade',
			'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
			'sec-websocket-version': '13',
			origin: 'http://127.0.0.1:3000'
		};
		const req = {
			getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
			forEach: (cb) => { for (const [k, v] of Object.entries(headers)) cb(k, v); },
			getUrl: () => '/ws',
			getQuery: () => '',
			getMethod: () => 'get'
		};
		const res = {
			cork(fn) { fn(); return this; },
			writeStatus() { return this; },
			writeHeader() { return this; },
			end() { return this; },
			onAborted() { return this; },
			getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
			getProxiedRemoteAddressAsText: () => Buffer.alloc(0),
			upgrade(ud) {
				upgradedUd = ud;
				conn = createFakeWs(ud);
				capturedWsBehavior.open(conn.ws);
			}
		};
		capturedWsBehavior.upgrade(res, req, {});
		await flushAsync();
		expect(upgradedUd).not.toBeNull();
		expect(conn).not.toBeNull();
		conn.sendSpy.mockClear();
		conn.subscribeSpy.mockClear();
		conn.unsubscribeSpy.mockClear();
		return { ...conn, ud: upgradedUd };
	}

	it('drains a partial first chunk before sending a ready second chunk of a declared response', async () => {
		const state = { aborted: false, responseStarted: false, closedByServer: false, cancelResponse: null };
		const attempts = [];
		let wire = '';
		let writable;
		const res = {
			cork(fn) { fn(); return this; },
			writeStatus() { return this; },
			writeHeader() { return this; },
			tryEnd(bytes, total) {
				const chunk = Buffer.from(bytes).toString();
				attempts.push([chunk, total]);
				if (attempts.length === 1) {
					wire += chunk.slice(0, 2);
					return [false, false];
				}
				wire += chunk;
				return [true, wire.length === total];
			},
			onWritable(callback) { writable = callback; return this; },
			close: vi.fn()
		};
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(Buffer.from('hello '));
				controller.enqueue(Buffer.from('world!'));
				controller.close();
			}
		});
		const done = writeResponse(res, new Response(stream, { headers: { 'content-type': 'text/event-stream', 'content-length': '12' } }), state);
		await new Promise((resolve) => setImmediate(resolve));
		const beforeDrain = attempts.slice();
		expect(writable(2)).toBe(true);
		await done;
		expect(beforeDrain).toEqual([['hello ', 12]]);
		expect(wire).toBe('hello world!');
		expect(res.close).not.toHaveBeenCalled();
	});

	// uWS keeps a write under 16 KiB in its cork buffer and reports it as sent.
	it('never ends a file from disk with a piece that small', async () => {
		const dir = mkdtempSync(path.join(tmpdir(), 'uws-disk-static-'));
		try {
			const bytes = randomBytes(5 * 65536 + 6000);
			const filePath = path.join(dir, 'file.bin');
			writeFileSync(filePath, bytes);
			const pieces = [];
			let sent = 0;
			await new Promise((resolve) => serveStatic({
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				onAborted() { return this; },
				tryEnd(piece, total) {
					pieces.push(Buffer.from(piece));
					sent += piece.byteLength;
					if (sent === total) resolve(undefined);
					return [true, sent === total];
				}
			}, { buffer: null, filePath, fileStat: statSync(filePath), byteLength: bytes.length, contentType: 'application/octet-stream', etag: 'W/"3"', headers: [], revalidationHeaders: [] }, '', ''));
			expect(Buffer.concat(pieces).equals(bytes)).toBe(true);
			expect(pieces.at(-1).length).toBeGreaterThan(16384);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	it.each([['chunked', {}, 40000], ['with a length', { 'content-length': '40000' }, 39999]])('sends what the socket refused of a small chunk while the source pauses, %s', async (_, headers, all) => {
		const state = { aborted: false, responseStarted: false, closedByServer: false, cancelResponse: null };
		const body = [];
		let event, enqueue, corked = 0, sent = 0, free = 0, left = 0;
		const flush = () => {
			const bytes = Math.min(left, free);
			left -= bytes;
			free -= bytes;
			sent += bytes;
			return left === 0;
		};
		// Within a cork a write succeeds as soon as everything before it is out.
		// write() keeps the bytes in any case, tryEnd() only when it succeeds.
		const write = (bytes, optional) => {
			const ok = flush();
			if (ok || !optional) {
				body.push(Buffer.from(bytes));
				left += bytes.byteLength;
			}
			return ok;
		};
		const res = {
			cork(fn) { corked++; fn(); if (--corked === 0) flush(); return this; },
			writeStatus() { return this; },
			writeHeader() { return this; },
			write: (bytes) => write(bytes, false),
			tryEnd: (bytes) => [write(bytes, true), false],
			onWritable(fn) { event = fn; return this; },
			end: vi.fn(),
			close: vi.fn()
		};
		const writable = (room) => { free = room; expect(event(Buffer.concat(body).length)).toBe(true); };
		const stream = new ReadableStream({ start(controller) { enqueue = () => controller.enqueue(new Uint8Array(10000)); } });
		void writeResponse(res, new Response(stream, { status: 200, headers }), state);
		const next = async (room) => { free = room; enqueue(); await new Promise((resolve) => setTimeout(resolve, 5)); };
		await next(4000);
		writable(1e6);
		expect(sent).toBe(10000);
		await next(0);
		await next(0); // the first one that fails, and waits
		writable(1e6);
		await next(0);
		writable(1e6);
		expect(sent).toBe(all); // the last byte of a length waits for the end
		state.aborted = true;
		state.cancelResponse?.();
	});

	describe('1. synchronous onAborted inside res.write / res.tryEnd never calls res.onWritable', () => {
		it('ssr.js startBoundedBody/endBoundedBody does not call res.onWritable when tryEnd aborts synchronously', async () => {
			vi.useFakeTimers();
			const body = Buffer.alloc(80 * 1024, 0x61);
			const state = { aborted: false, responseStarted: false, closedByServer: false, cancelResponse: null };
			const onWritable = vi.fn();
			const res = {
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				tryEnd() {
					state.aborted = true;
					state.cancelResponse?.();
					return [false, false];
				},
				onWritable,
				end: vi.fn(),
				close: vi.fn()
			};

			await writeResponse(res, new Response(body, { status: 200 }), state);
			expect(onWritable).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it('ssr.js FramedBody.send does not call res.onWritable or arm a drain timer when tryEnd aborts synchronously', async () => {
			vi.useFakeTimers();
			const state = { aborted: false, responseStarted: false, closedByServer: false, cancelResponse: null };
			const onWritable = vi.fn();
			let tryEndCalls = 0;
			const res = {
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				tryEnd() {
					tryEndCalls++;
					state.aborted = true;
					state.cancelResponse?.();
					return [false, false];
				},
				onWritable,
				end: vi.fn(),
				close: vi.fn()
			};

			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue(Buffer.from('hello '));
					controller.enqueue(Buffer.from('world!'));
					controller.close();
				}
			});
			await writeResponse(res, new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'content-length': '12' } }), state);
			expect(tryEndCalls).toBe(1);
			expect(onWritable).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it('ssr.js chunked streaming stops without calling res.onWritable or arming a drain timer when write aborts synchronously', async () => {
			vi.useFakeTimers();
			const state = { aborted: false, responseStarted: false, closedByServer: false, cancelResponse: null };
			const onWritable = vi.fn();
			const end = vi.fn();
			let writes = 0;
			const res = {
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				write() {
					writes++;
					if (writes === 2) {
						state.aborted = true;
						state.cancelResponse?.();
						return false;
					}
					return true;
				},
				onWritable,
				end,
				close: vi.fn()
			};

			let pushThird;
			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue(Buffer.from('first'));
					pushThird = () => {
						controller.enqueue(Buffer.from('second'));
						controller.close();
					};
				}
			});

			const done = writeResponse(res, new Response(stream, { status: 200 }), state);
			await vi.advanceTimersByTimeAsync(1);
			expect(onWritable).toHaveBeenCalledOnce(); // for a first chunk that did not fit
			pushThird();
			await done;

			expect(writes).toBe(2);
			expect(onWritable).toHaveBeenCalledOnce();
			expect(end).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		});

		it('ssr.js chunked prefix write does not write secondBytes if firstBytes aborts synchronously', async () => {
			const state = { aborted: false, responseStarted: false, closedByServer: false, cancelResponse: null };
			const write = vi.fn(() => {
				state.aborted = true;
				return false;
			});
			const onWritable = vi.fn();
			const res = {
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				write,
				onWritable,
				end: vi.fn(),
				close: vi.fn()
			};

			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue(Buffer.from('a'));
					controller.enqueue(Buffer.from('b'));
					controller.close();
				}
			});
			await writeResponse(res, new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }), state);
			expect(write).toHaveBeenCalledTimes(1);
			expect(onWritable).not.toHaveBeenCalled();
		});

		it('static-assets.js endStaticBody does not call res.onWritable when tryEnd triggers onAborted synchronously', () => {
			const large = Buffer.alloc(80 * 1024, 0x78);
			const entry = {
				buffer: large,
				contentType: 'application/octet-stream',
				etag: 'W/"1"',
				headers: [['cache-control', 'no-cache']],
				revalidationHeaders: []
			};
			let abortCb = null;
			const onWritable = vi.fn();
			const res = {
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				onAborted(cb) { abortCb = cb; return this; },
				tryEnd() {
					abortCb?.();
					return [false, false];
				},
				onWritable,
				end: vi.fn()
			};

			serveStatic(res, entry, '', '');
			expect(onWritable).not.toHaveBeenCalled();
		});

		it('static-assets.js onWritable returns true cleanly when tryEnd triggers onAborted synchronously', () => {
			const large = Buffer.alloc(80 * 1024, 0x79);
			const entry = {
				buffer: large,
				contentType: 'application/octet-stream',
				etag: 'W/"2"',
				headers: [['cache-control', 'no-cache']],
				revalidationHeaders: []
			};
			let abortCb = null;
			let writableCb = null;
			let calls = 0;
			const res = {
				cork(fn) { fn(); return this; },
				writeStatus() { return this; },
				writeHeader() { return this; },
				onAborted(cb) { abortCb = cb; return this; },
				tryEnd() {
					calls++;
					if (calls === 2) abortCb?.();
					return [false, false];
				},
				onWritable(cb) { writableCb = cb; return this; },
				end: vi.fn()
			};

			serveStatic(res, entry, '', '');
			expect(writableCb).toBeTypeOf('function');
			expect(writableCb(4096)).toBe(true);
		});
	});

	describe('2. throwing inside res.cork after res.writeStatus never writes a second 500', () => {
		it('admin.js does not write a second 500 when writeHeader throws after writeStatus', async () => {
			hooks.admin = async () => new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
			const statuses = [];
			const req = {
				getMethod: () => 'get',
				getUrl: () => '/__realtime/introspect',
				getQuery: () => '',
				forEach: (cb) => { cb('host', '127.0.0.1:3000'); }
			};
			const res = {
				onAborted() { return this; },
				getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
				getProxiedRemoteAddressAsText: () => Buffer.alloc(0),
				cork(fn) { fn(); return this; },
				writeStatus(s) { statuses.push(s); return this; },
				writeHeader() { throw new Error('native cork writeHeader fault'); },
				end() { return this; },
				endWithoutBody() { return this; }
			};

			handleAdminRequest(res, req);
			await flushAsync();
			expect(statuses).toEqual(['200']);
		});

		it('admin.js does not write a second 500 when non-Response error branch throws after writeStatus', async () => {
			hooks.admin = async () => ({ notAResponse: true });
			const statuses = [];
			const req = {
				getMethod: () => 'get',
				getUrl: () => '/__realtime/introspect',
				getQuery: () => '',
				forEach: (cb) => { cb('host', '127.0.0.1:3000'); }
			};
			const res = {
				onAborted() { return this; },
				getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
				getProxiedRemoteAddressAsText: () => Buffer.alloc(0),
				cork(fn) { fn(); return this; },
				writeStatus(s) { statuses.push(s); return this; },
				writeHeader() { throw new Error('native 500 writeHeader fault'); },
				end() { return this; },
				endWithoutBody() { return this; }
			};

			handleAdminRequest(res, req);
			await flushAsync();
			expect(statuses).toEqual(['500']);
		});

		it('handler.js WebSocket upgrade .catch() does not write 500 when 401 refusal throws after writeStatus', async () => {
			hooks.upgrade = async () => false;
			const statuses = [];
			const headers = {
				host: '127.0.0.1:3000',
				upgrade: 'websocket',
				connection: 'Upgrade',
				'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
				'sec-websocket-version': '13',
				origin: 'http://127.0.0.1:3000'
			};
			const req = {
				getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
				forEach: (cb) => { for (const [k, v] of Object.entries(headers)) cb(k, v); },
				getUrl: () => '/ws',
				getQuery: () => '',
				getMethod: () => 'get'
			};
			const res = {
				onAborted() { return this; },
				getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
				getProxiedRemoteAddressAsText: () => Buffer.alloc(0),
				cork(fn) { fn(); return this; },
				writeStatus(s) { statuses.push(s); return this; },
				writeHeader() { throw new Error('native 401 writeHeader fault'); },
				end() { return this; },
				upgrade() {}
			};

			capturedWsBehavior.upgrade(res, req, {});
			await flushAsync();
			expect(statuses).toEqual(['401 Unauthorized']);
		});

		it('handler.js WebSocket upgrade .catch() does not write 500 after writeStatus(101) throws inside res.cork', async () => {
			hooks.upgrade = async () => upgradeResponse({ userId: 'u1' }, { 'x-test': '1' });
			const statuses = [];
			const headers = {
				host: '127.0.0.1:3000',
				upgrade: 'websocket',
				connection: 'Upgrade',
				'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
				'sec-websocket-version': '13',
				origin: 'http://127.0.0.1:3000'
			};
			const req = {
				getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
				forEach: (cb) => { for (const [k, v] of Object.entries(headers)) cb(k, v); },
				getUrl: () => '/ws',
				getQuery: () => '',
				getMethod: () => 'get'
			};
			const res = {
				onAborted() { return this; },
				getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
				getProxiedRemoteAddressAsText: () => Buffer.alloc(0),
				cork(fn) { fn(); return this; },
				writeStatus(s) { statuses.push(s); return this; },
				writeHeader() { throw new Error('native 101 writeHeader fault'); },
				end() { return this; },
				upgrade() {}
			};

			capturedWsBehavior.upgrade(res, req, {});
			await flushAsync();
			expect(statuses).toEqual(['101 Switching Protocols']);
		});

		it('handler.js WebSocket upgrade .catch() does not write 500 when res.upgrade throws after writeStatus(101)', async () => {
			hooks.upgrade = async () => upgradeResponse({ userId: 'u1' }, { 'x-test': '1' });
			const statuses = [];
			const headers = {
				host: '127.0.0.1:3000',
				upgrade: 'websocket',
				connection: 'Upgrade',
				'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
				'sec-websocket-version': '13',
				origin: 'http://127.0.0.1:3000'
			};
			const req = {
				getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
				forEach: (cb) => { for (const [k, v] of Object.entries(headers)) cb(k, v); },
				getUrl: () => '/ws',
				getQuery: () => '',
				getMethod: () => 'get'
			};
			const res = {
				onAborted() { return this; },
				getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
				getProxiedRemoteAddressAsText: () => Buffer.alloc(0),
				cork(fn) { fn(); return this; },
				writeStatus(s) { statuses.push(s); return this; },
				writeHeader() { return this; },
				end() { return this; },
				upgrade() { throw new Error('native res.upgrade fault'); }
			};

			capturedWsBehavior.upgrade(res, req, {});
			await flushAsync();
			expect(statuses).toEqual(['101 Switching Protocols']);
		});

		it('handler.js /__ws/auth .catch() does not write a second 500 after writeStatus(200) throws inside res.cork', async () => {
			hooks.authenticate = async () => new Response('ok', { status: 200, headers: { 'x-auth': '1' } });
			const statuses = [];
			const headers = {
				host: '127.0.0.1:3000',
				origin: 'http://127.0.0.1:3000'
			};
			const req = {
				getMethod: () => 'post',
				getUrl: () => '/__ws/auth',
				getQuery: () => '',
				getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
				forEach: (cb) => { for (const [k, v] of Object.entries(headers)) cb(k, v); }
			};
			const res = {
				onAborted() { return this; },
				getRemoteAddressAsText: () => Buffer.from('127.0.0.1'),
				getProxiedRemoteAddressAsText: () => Buffer.alloc(0),
				cork(fn) { fn(); return this; },
				writeStatus(s) { statuses.push(s); return this; },
				writeHeader() { throw new Error('native auth writeHeader fault'); },
				end() { return this; },
				endWithoutBody() { return this; }
			};

			capturedAuthHandler(res, req);
			await flushAsync();
			expect(statuses).toEqual(['200']);
		});
	});

	describe('3. post-await closed-ws landings skip resume/subscribe/unsubscribe hooks', () => {
		it('single subscribe skips wsModule.resume, ws.subscribe, and unsubscribe hook when ws closes mid-subscribe-hook', async () => {
			const { ws, ud, subscribeSpy, unsubscribeSpy, sendSpy } = await openConnectedWs();
			let markEntered;
			const entered = new Promise((resolve) => { markEntered = resolve; });
			let releaseSubscribe;
			const resumeHook = vi.fn();
			const unsubHook = vi.fn();
			wsModule.subscribe = () => {
				markEntered();
				return new Promise((resolve) => { releaseSubscribe = resolve; });
			};
			wsModule.resume = resumeHook;
			wsModule.unsubscribe = unsubHook;

			const frame = Buffer.from(JSON.stringify({
				type: 'subscribe',
				topic: 'chat:single-close',
				ref: 'r1',
				recover: { offset: 1 }
			}));
			const pending = capturedWsBehavior.message(ws, frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength), false);
			await entered;

			// Close the socket while the subscribe hook is still parked.
			capturedWsBehavior.close(ws, 1001, new ArrayBuffer(0));
			releaseSubscribe(true);
			await pending;

			expect(resumeHook).not.toHaveBeenCalled();
			expect(subscribeSpy).not.toHaveBeenCalled();
			expect(unsubscribeSpy).not.toHaveBeenCalled();
			expect(unsubHook).not.toHaveBeenCalled();
			expect(sendSpy).not.toHaveBeenCalled();
			expect(pendingSubscribeTotal(ud)).toBe(0);
		});

		it('single subscribe skips ws.subscribe and unsubscribe hook when ws closes mid-resume-hook', async () => {
			const { ws, ud, subscribeSpy, unsubscribeSpy, sendSpy } = await openConnectedWs();
			let markEntered;
			const entered = new Promise((resolve) => { markEntered = resolve; });
			let releaseResume;
			const unsubHook = vi.fn();
			wsModule.subscribe = async () => true;
			wsModule.resume = () => {
				markEntered();
				return new Promise((resolve) => { releaseResume = resolve; });
			};
			wsModule.unsubscribe = unsubHook;

			const frame = Buffer.from(JSON.stringify({
				type: 'subscribe',
				topic: 'chat:single-resume-close',
				ref: 'r2',
				recover: { offset: 1 }
			}));
			const pending = capturedWsBehavior.message(ws, frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength), false);
			await entered;

			// Close the socket while wsModule.resume is parked.
			capturedWsBehavior.close(ws, 1001, new ArrayBuffer(0));
			releaseResume();
			await pending;

			expect(subscribeSpy).not.toHaveBeenCalled();
			expect(unsubscribeSpy).not.toHaveBeenCalled();
			expect(unsubHook).not.toHaveBeenCalled();
			expect(sendSpy).not.toHaveBeenCalled();
			expect(pendingSubscribeTotal(ud)).toBe(0);
		});

		it('subscribe-batch skips wsModule.resume, ws.subscribe, and unsubscribe hook when ws closes mid-subscribeBatch-hook', async () => {
			const { ws, ud, subscribeSpy, unsubscribeSpy, sendSpy } = await openConnectedWs();
			let markEntered;
			const entered = new Promise((resolve) => { markEntered = resolve; });
			let releaseBatch;
			const resumeHook = vi.fn();
			const unsubHook = vi.fn();
			wsModule.subscribeBatch = () => {
				markEntered();
				return new Promise((resolve) => { releaseBatch = resolve; });
			};
			wsModule.resume = resumeHook;
			wsModule.unsubscribe = unsubHook;

			const frame = Buffer.from(JSON.stringify({
				type: 'subscribe-batch',
				topics: ['batch:a', 'batch:b'],
				ref: 'b1',
				recover: { 'batch:a': { offset: 1 } }
			}));
			const pending = capturedWsBehavior.message(ws, frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength), false);
			await entered;

			capturedWsBehavior.close(ws, 1001, new ArrayBuffer(0));
			releaseBatch({});
			await pending;

			expect(resumeHook).not.toHaveBeenCalled();
			expect(subscribeSpy).not.toHaveBeenCalled();
			expect(unsubscribeSpy).not.toHaveBeenCalled();
			expect(unsubHook).not.toHaveBeenCalled();
			expect(sendSpy).not.toHaveBeenCalled();
			expect(pendingSubscribeTotal(ud)).toBe(0);
		});

		it('subscribe-batch skips wsModule.resume, ws.subscribe, and unsubscribe hook when ws closes mid-per-topic-subscribe-hook', async () => {
			const { ws, ud, subscribeSpy, unsubscribeSpy, sendSpy } = await openConnectedWs();
			let markEntered;
			const entered = new Promise((resolve) => { markEntered = resolve; });
			let releaseSub;
			const resumeHook = vi.fn();
			const unsubHook = vi.fn();
			wsModule.subscribe = () => {
				markEntered();
				return new Promise((resolve) => { releaseSub = resolve; });
			};
			wsModule.resume = resumeHook;
			wsModule.unsubscribe = unsubHook;

			const frame = Buffer.from(JSON.stringify({
				type: 'subscribe-batch',
				topics: ['batch:per-a'],
				ref: 'b2',
				recover: { 'batch:per-a': { offset: 1 } }
			}));
			const pending = capturedWsBehavior.message(ws, frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength), false);
			await entered;

			capturedWsBehavior.close(ws, 1001, new ArrayBuffer(0));
			releaseSub(true);
			await pending;

			expect(resumeHook).not.toHaveBeenCalled();
			expect(subscribeSpy).not.toHaveBeenCalled();
			expect(unsubscribeSpy).not.toHaveBeenCalled();
			expect(unsubHook).not.toHaveBeenCalled();
			expect(sendSpy).not.toHaveBeenCalled();
			expect(pendingSubscribeTotal(ud)).toBe(0);
		});

		it('subscribe-batch skips ws.subscribe and unsubscribe hook when ws closes mid-resume-hook', async () => {
			const { ws, ud, subscribeSpy, unsubscribeSpy, sendSpy } = await openConnectedWs();
			let markEntered;
			const entered = new Promise((resolve) => { markEntered = resolve; });
			let releaseResume;
			const unsubHook = vi.fn();
			wsModule.subscribeBatch = async () => ({});
			wsModule.resume = () => {
				markEntered();
				return new Promise((resolve) => { releaseResume = resolve; });
			};
			wsModule.unsubscribe = unsubHook;

			const frame = Buffer.from(JSON.stringify({
				type: 'subscribe-batch',
				topics: ['batch:resume-a', 'batch:resume-b'],
				ref: 'b3',
				recover: { 'batch:resume-a': { offset: 1 } }
			}));
			const pending = capturedWsBehavior.message(ws, frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength), false);
			await entered;

			capturedWsBehavior.close(ws, 1001, new ArrayBuffer(0));
			releaseResume();
			await pending;

			expect(subscribeSpy).not.toHaveBeenCalled();
			expect(unsubscribeSpy).not.toHaveBeenCalled();
			expect(unsubHook).not.toHaveBeenCalled();
			expect(sendSpy).not.toHaveBeenCalled();
			expect(pendingSubscribeTotal(ud)).toBe(0);
		});

		it('single subscribe skips unwindRevokedMembership and unsubscribe hook when ws closes before denial lands', async () => {
			const { ws, ud, subscribeSpy, unsubscribeSpy, sendSpy } = await openConnectedWs();
			let markEntered;
			const entered = new Promise((resolve) => { markEntered = resolve; });
			let releaseSubscribe;
			const unsubHook = vi.fn();
			wsModule.subscribe = () => {
				// Simulate a plugin installing tracked membership before the hook denies,
				// followed by revocation + socket close mid-await.
				addLogicalSubscription(ud[WS_SUBSCRIPTIONS], 'chat:deny-close');
				tombstonePendingSubscribe(ud, 'chat:deny-close');
				markEntered();
				return new Promise((resolve) => { releaseSubscribe = resolve; });
			};
			wsModule.unsubscribe = unsubHook;

			const frame = Buffer.from(JSON.stringify({
				type: 'subscribe',
				topic: 'chat:deny-close',
				ref: 'r3'
			}));
			const pending = capturedWsBehavior.message(ws, frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength), false);
			await entered;

			capturedWsBehavior.close(ws, 1001, new ArrayBuffer(0));
			releaseSubscribe(false);
			await pending;

			expect(subscribeSpy).not.toHaveBeenCalled();
			expect(unsubscribeSpy).not.toHaveBeenCalled();
			expect(unsubHook).not.toHaveBeenCalled();
			expect(sendSpy).not.toHaveBeenCalled();
			expect(pendingSubscribeTotal(ud)).toBe(0);
		});
	});

	describe('4. throwing ws.getUserData() in lifecycle.js relay loops does not abort healthy sockets', () => {
		it('signalRelayGaps skips a stale socket whose getUserData() throws and signals a healthy socket', () => {
			const staleWs = {
				getUserData() { throw new Error('Invalid access of closed uWS.WebSocket'); }
			};
			const healthySubs = new Set(['gap:room']);
			const healthyUd = {
				[WS_SUBSCRIPTIONS]: healthySubs,
				[WS_CAPS]: new Set([lifecycle.RELAY_RESYNC_CAP])
			};
			const healthyWs = {
				getUserData: () => healthyUd,
				getBufferedAmount: () => 0,
				send: vi.fn(() => 1),
				end: vi.fn()
			};

			stateMod.wsConnections.add(staleWs);
			stateMod.wsConnections.add(healthyWs);
			stateMod.maxSeenSeq.set('gap:room', 5);

			const outcomes = lifecycle.signalRelayGaps([{ topic: 'gap:room', count: 2 }]);
			expect(outcomes.get('gap:room')?.signalled).toBe(1);
			expect(healthyWs.send).toHaveBeenCalledTimes(1);
			const payload = JSON.parse(healthyWs.send.mock.calls[0][0]);
			expect(payload.topic).toBe('__replay:gap:room');
			expect(payload.event).toBe('gap');
			expect(payload.data).toEqual({ lost: 2 });
		});
	});
});
