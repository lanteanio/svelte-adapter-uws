import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createSmoothChannel } from '../src/plugins/smooth/client.js';
import { CELL_TOPIC_PREFIX, createCellWireCodec } from '../src/plugins/smooth/cell-codec.js';
import { renderAppShell } from '../src/dev-dashboard.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/client-runtime.js';
import * as client from '../src/client.js';
import { createTestServer } from '../src/testing.js';
import { hasUWS } from './helpers/real-runtime.js';

const describeUWS = hasUWS ? describe : describe.skip;

describe('smooth discrete cell events, reconnect limits, packaging, and dev dashboard', () => {
	const original = {
		WebSocket: globalThis.WebSocket,
		window: globalThis.window,
		document: globalThis.document
	};

	afterEach(() => {
		resetRuntimeEnv();
		vi.useRealTimers();
		vi.restoreAllMocks();
		Object.assign(globalThis, original);
	});

	describe('smooth discrete cell events on cells: true topics', () => {
		it('delivers JSON event frames from __smoothcell topics and exposes cellEvents: true', async () => {
			class FakeSocket {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				static last = null;
				constructor(url) {
					this.url = url;
					this.readyState = 1;
					this.sent = [];
					FakeSocket.last = this;
					queueMicrotask(() => {
						this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"s1"}' });
					});
				}
				send(v) { this.sent.push(v); }
				close() { this.readyState = 3; }
				deliver(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
			}
			globalThis.WebSocket = /** @type {any} */ (FakeSocket);
			globalThis.window = /** @type {any} */ ({
				location: { protocol: 'http:', host: 'localhost' },
				addEventListener() {},
				removeEventListener() {}
			});
			globalThis.document = /** @type {any} */ ({
				hidden: false,
				addEventListener() {},
				removeEventListener() {}
			});

			const conn = client.connect({ url: 'ws://localhost/ws', maxReconnectAttempts: 0 });
			await new Promise((r) => setTimeout(r, 10));
			const sock = FakeSocket.last;

			const received = [];
			const channel = createSmoothChannel({
				mode: 'pull',
				initial: { x: 0, y: 0 },
				apply: (s) => s,
				transport: {
					sendCommand() {},
					async sync() {
						return {
							topic: 'mega',
							you: 'p1',
							ack: 0,
							t: 1000,
							cells: true,
							states: [{ key: 'p1', state: { x: 0, y: 0 } }]
						};
					}
				}
			});
			expect(channel.cellEvents).toBe(true);
			channel.onEvent((ev) => received.push(ev));
			await new Promise((r) => setTimeout(r, 20));

			// Valid discrete event routed onto a cell topic.
			sock.deliver({
				topic: `${CELL_TOPIC_PREFIX}mega#0:0`,
				event: 'event',
				data: { key: 'cmd-7:0', type: 'grenade', data: { x: 42, y: 12 }, id: 7 }
			});
			// Malformed discrete event on a cell topic is ignored cleanly.
			sock.deliver({
				topic: `${CELL_TOPIC_PREFIX}mega#0:0`,
				event: 'event',
				data: { key: 123, type: 'bad' }
			});

			expect(received).toEqual([
				{ type: 'grenade', key: 'cmd-7:0', data: { x: 42, y: 12 }, id: 7, origin: 'server' }
			]);
			expect(channel.stats().remoteCount).toBe(0);

			channel.destroy();
			conn.close();
		});

		describeUWS('live over createTestServer', () => {
			it('delivers server-published discrete cell events end-to-end (including publishWire JSON fallback)', async () => {
				let peer = null;
				const server = await createTestServer({
					handler: {
						open(ws) { peer = ws; },
						subscribe() { return true; }
					}
				});
				const wire = createCellWireCodec({ numericIds: true, fullTimestamp: false });
				server.platform.registerWireCodec(wire);
				let conn;
				let channel;
				try {
					conn = client.connect({ url: server.wsUrl, maxReconnectAttempts: 0 });
					await client.ready();

					const received = [];
					channel = createSmoothChannel({
						mode: 'pull',
						initial: { x: 0, y: 0 },
						apply: (s) => s,
						transport: {
							sendCommand() {},
							async sync() {
								return {
									topic: 'arena-cells',
									you: 'p1',
									ack: 0,
									t: Date.now(),
									cells: true,
									states: [{ key: 'p1', state: { x: 0, y: 0 } }]
								};
							}
						}
					});
					channel.onEvent((ev) => received.push(ev));
					await new Promise((r) => setTimeout(r, 40));
					const cellTopic = `${CELL_TOPIC_PREFIX}arena-cells#1:2`;
					expect(await server.platform.subscribe(peer, cellTopic)).toBeNull();

					server.platform.publishWire(cellTopic, 'event', {
						key: 'c9:0',
						type: 'knife',
						data: { hit: true },
						id: 9
					}, wire, { seq: false });

					const deadline = Date.now() + 3000;
					while (received.length === 0 && Date.now() < deadline) {
						await new Promise((r) => setTimeout(r, 10));
					}
					expect(received).toEqual([
						{ type: 'knife', key: 'c9:0', data: { hit: true }, id: 9, origin: 'server' }
					]);
				} finally {
					channel?.destroy();
					conn?.close();
					await server.close();
				}
			});
		});
	});

	describe('maxReconnectAttempts enforcement across lifecycle wake paths', () => {
		function setupHarness() {
			vi.useFakeTimers();
			setRuntimeEnv({ rng: { float: () => 0.5 } });
			const sockets = [];
			class ControlledSocket {
				static CONNECTING = 0;
				static OPEN = 1;
				static CLOSING = 2;
				static CLOSED = 3;
				constructor(url) {
					this.url = url;
					this.readyState = 0;
					this.sent = [];
					sockets.push(this);
				}
				send(v) { this.sent.push(v); }
				close() { this.readyState = 2; }
				open() {
					this.readyState = 1;
					this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"s1"}' });
				}
				closed(code = 1006, reason = '') {
					this.readyState = 3;
					this.onclose?.({ code, reason });
				}
			}
			const handlers = new Map();
			const events = {
				addEventListener(name, fn) {
					if (!handlers.has(name)) handlers.set(name, new Set());
					handlers.get(name).add(fn);
				},
				removeEventListener(name, fn) { handlers.get(name)?.delete(fn); }
			};
			globalThis.WebSocket = /** @type {any} */ (ControlledSocket);
			globalThis.window = /** @type {any} */ ({ ...events, location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' } });
			globalThis.document = /** @type {any} */ ({ ...events, hidden: false });
			const emit = (name) => { for (const fn of [...(handlers.get(name) || [])]) fn(); };
			return { sockets, emit };
		}

		it('blocks pageshow, online, and visibilitychange reconnects when maxReconnectAttempts is 0', () => {
			const { sockets, emit } = setupHarness();
			const conn = client.connect({ url: 'ws://localhost/ws?ticket=once', maxReconnectAttempts: 0 });
			const statuses = [];
			const failures = [];
			conn.status.subscribe((s) => statuses.push(s));
			conn.failure.subscribe((f) => failures.push(f));

			sockets[0].open();
			expect(statuses.at(-1)).toBe('open');

			// pagehide -> pageshow must NOT replay the static single-use URL.
			emit('pagehide');
			expect(statuses.at(-1)).toBe('disconnected');
			emit('pageshow');
			expect(sockets).toHaveLength(1);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)?.class).toBe('EXHAUSTED');
			conn.close();
		});

		it('blocks online and visibilitychange reconnects while socket is CLOSING after offline with maxReconnectAttempts: 0', () => {
			const { sockets, emit } = setupHarness();
			const conn = client.connect({ url: 'ws://localhost/ws?ticket=once', maxReconnectAttempts: 0 });
			const statuses = [];
			const failures = [];
			conn.status.subscribe((s) => statuses.push(s));
			conn.failure.subscribe((f) => failures.push(f));

			sockets[0].open();
			emit('offline');
			expect(sockets[0].readyState).toBe(2); // CLOSING, onclose not yet fired
			emit('online');
			emit('visibilitychange');

			expect(sockets).toHaveLength(1);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)?.class).toBe('EXHAUSTED');

			// Late onclose from the old CLOSING socket must not overwrite EXHAUSTED.
			sockets[0].closed(1006);
			expect(sockets).toHaveLength(1);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)?.class).toBe('EXHAUSTED');
			conn.close();
		});

		it('does not reset finite maxReconnectAttempts budget across visibilitychange, online, or pagehide', () => {
			const { sockets, emit } = setupHarness();
			const conn = client.connect({ url: 'ws://localhost/ws', reconnectInterval: 1000, maxReconnectAttempts: 1 });
			const statuses = [];
			const failures = [];
			conn.status.subscribe((s) => statuses.push(s));
			conn.failure.subscribe((f) => failures.push(f));

			// Initial socket drops -> schedules reserved retry #1.
			sockets[0].closed(1006);
			expect(statuses.at(-1)).toBe('disconnected');

			// Visibility wake accelerates retry #1 without wiping attempt count.
			emit('visibilitychange');
			expect(sockets).toHaveLength(2);

			// Retry #1 fails -> exhausted (attempt === 1 >= maxReconnectAttempts).
			sockets[1].closed(1006);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)?.class).toBe('EXHAUSTED');

			// Further online / pageshow events cannot revive an exhausted connection.
			emit('online');
			emit('pagehide');
			emit('pageshow');
			expect(sockets).toHaveLength(2);
			conn.close();
		});

		it('does not disturb an in-flight CONNECTING attempt on online/visibilitychange with maxReconnectAttempts: 0', () => {
			const { sockets, emit } = setupHarness();
			const conn = client.connect({ url: 'ws://localhost/ws', maxReconnectAttempts: 0 });
			const statuses = [];
			conn.status.subscribe((s) => statuses.push(s));

			expect(sockets).toHaveLength(1);
			expect(sockets[0].readyState).toBe(0); // CONNECTING
			emit('online');
			emit('visibilitychange');
			expect(sockets).toHaveLength(1);
			expect(statuses.at(-1)).toBe('connecting');

			sockets[0].open();
			expect(statuses.at(-1)).toBe('open');
			conn.close();
		});

		it('preserves failure: null when a subscriber calls close() during exhaustReconnect()', () => {
			const { sockets, emit } = setupHarness();
			const conn = client.connect({ url: 'ws://localhost/ws', maxReconnectAttempts: 0 });
			let lastFailure = 'unset';
			let lastStatus = 'unset';
			conn.failure.subscribe((f) => {
				lastFailure = f;
				if (f?.class === 'EXHAUSTED') conn.close();
			});
			conn.status.subscribe((s) => { lastStatus = s; });

			sockets[0].open();
			emit('pagehide');
			emit('pageshow');
			expect(lastStatus).toBe('failed');
			expect(lastFailure).toBeNull();
		});

		it('refunds a wake-started retry when interrupted by offline or simulateOffline', () => {
			const { sockets, emit } = setupHarness();
			const conn = client.connect({ url: 'ws://localhost/ws', reconnectInterval: 1000, maxReconnectAttempts: 1 });
			const statuses = [];
			conn.status.subscribe((s) => statuses.push(s));

			// Initial socket drops -> reserves retry #1 on backoff timer.
			sockets[0].closed(1006);
			// Visibility wake accelerates retry #1 -> Socket 2 is now CONNECTING.
			emit('visibilitychange');
			expect(sockets).toHaveLength(2);
			expect(sockets[1].readyState).toBe(0);

			// Interrupt in-flight wake retry via simulateOffline -> resumeOnline:
			// retry #1 must be refunded rather than exhausting immediately.
			conn.simulateOffline();
			conn.resumeOnline();
			expect(sockets).toHaveLength(3);
			expect(statuses.at(-1)).toBe('connecting');
			sockets[2].open();
			expect(statuses.at(-1)).toBe('open');
			conn.close();
		});

		it('does not bypass finite maxReconnectAttempts when pagehide/pageshow repeats during backoff or in-flight retry', () => {
			const { sockets, emit } = setupHarness();
			const conn = client.connect({ url: 'ws://localhost/ws', reconnectInterval: 1000, maxReconnectAttempts: 1 });
			const statuses = [];
			const failures = [];
			conn.status.subscribe((s) => statuses.push(s));
			conn.failure.subscribe((f) => failures.push(f));

			// Initial socket drops -> reserves retry #1 on timer.
			sockets[0].closed(1006);
			// pagehide suspends during backoff, pageshow restores and re-charges retry #1.
			emit('pagehide');
			emit('pageshow');
			expect(sockets).toHaveLength(2);

			// pagehide again while retry #1 is still CONNECTING, then pageshow restores retry #1.
			emit('pagehide');
			emit('pageshow');
			expect(sockets).toHaveLength(3);

			// Restored retry #1 fails -> must exhaust instead of granting another retry.
			sockets[2].closed(1006);
			expect(statuses.at(-1)).toBe('failed');
			expect(failures.at(-1)?.class).toBe('EXHAUSTED');
			expect(sockets).toHaveLength(3);
			conn.close();
		});

		it('allows synchronous simulateOffline then resumeOnline inside a connecting status listener', () => {
			const { sockets, emit } = setupHarness();
			let bounced = false;
			const conn = client.connect({ url: 'ws://localhost/ws', reconnectInterval: 1000 });
			const statuses = [];
			conn.status.subscribe((s) => {
				statuses.push(s);
				if (s === 'connecting' && !bounced) {
					bounced = true;
					conn.simulateOffline();
					conn.resumeOnline();
				}
			});

			// Drop initial socket, then trigger wakeReconnect so doConnect emits 'connecting'.
			sockets[0].closed(1006);
			emit('online');
			expect(sockets.length).toBeGreaterThanOrEqual(2);
			expect(statuses.at(-1)).toBe('connecting');
			sockets.at(-1).open();
			expect(statuses.at(-1)).toBe('open');
			conn.close();
		});
	});

	describe('packaging peerDependencies', () => {
		it('declares vite as an optional peer for src/vite.d.ts', () => {
			const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
			expect(pkg.peerDependencies.vite).toBe('^5.0.0 || ^6.0.0 || ^7.0.0 || ^8.0.0');
			expect(pkg.peerDependenciesMeta.vite).toEqual({ optional: true });
		});

		it('loads vite and esbuild only through the application fallback', () => {
			const indexSrc = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
			expect(indexSrc).not.toMatch(/import\(\s*['"](?:vite|esbuild)['"]\s*\)|from\s+['"](?:vite|esbuild)['"]/);
			expect(indexSrc).toContain("resolveHostModule('vite'");
			expect(indexSrc).toContain("resolveHostModule('esbuild'");
		});
	});

	describe('dev-dashboard in-place DOM updates and semantic tables', () => {
		it.each([
			['the page', true],
			['the report', false]
		])('%s shows only what the dev server measures, in tables with column headers', (_name, live) => {
			const initial = {
				seq: 1,
				at: 1700000000000,
				versions: { adapter: '0.6.0-next.99', protocolRevision: 1 },
				workers: { expected: 1, reporting: 1 },
				introspect: { connections: 1, protection: 'calm', pressure: { active: false, publishRate: 2, memoryMB: 40, backpressuredConnections: 0, droppedFrames: 0, egress: { deliveries: 10, bytes: 100, refusedTopic: 0, refusedTenant: 0 } } },
				topics: [{ topic: 'chat', subscribers: 1 }],
				presence: [],
				cursors: [],
				sections: { custom: { ok: true } }
			};
			const html = renderAppShell(initial, { live, basePath: '/__uws/dashboard' });
			const snapMatch = html.match(/<script type="application\/json" id="uws-dash-snapshot">([\s\S]*?)<\/script>/);
			const cfgMatch = html.match(/<script type="application\/json" id="uws-dash-config">([\s\S]*?)<\/script>/);
			const scriptMatch = html.match(/<script>\n([\s\S]*?)<\/script>/);
			expect(snapMatch && cfgMatch && scriptMatch).toBeTruthy();

			class FakeNode {
				constructor(tag) {
					this.tagName = tag;
					this.children = [];
					this.childNodes = [];
					this.className = '';
					this._text = '';
					this.nodeValue = '';
					this.hidden = false;
					this.href = '';
					this.scope = '';
				}
				get firstChild() { return this.childNodes[0] ?? null; }
				get lastChild() { return this.childNodes.at(-1) ?? null; }
				get textContent() { return this._text; }
				set textContent(v) {
					this._text = String(v);
					if (this._text === '') {
						this.children.length = 0;
						this.childNodes.length = 0;
					}
				}
				appendChild(child) {
					this.childNodes.push(child);
					if (child.tagName !== '#text') this.children.push(child);
					return child;
				}
				removeChild(child) {
					const i = this.childNodes.indexOf(child);
					if (i !== -1) this.childNodes.splice(i, 1);
					const j = this.children.indexOf(child);
					if (j !== -1) this.children.splice(j, 1);
					return child;
				}
			}
			const app = new FakeNode('main');
			let appWipes = 0;
			Object.defineProperty(app, 'textContent', {
				get() { return this._text; },
				set(v) { appWipes++; this._text = String(v); }
			});
			const byId = {
				'uws-dash-snapshot': { textContent: snapMatch[1] },
				'uws-dash-config': { textContent: cfgMatch[1] },
				app
			};
			let esInstance = null;
			class FakeEventSource {
				constructor(url) { this.url = url; esInstance = this; }
			}
			const fakeDocument = {
				getElementById: (id) => byId[id] ?? null,
				createElement: (tag) => new FakeNode(tag),
				createTextNode: (text) => { const n = new FakeNode('#text'); n.nodeValue = String(text); return n; }
			};

			const run = new Function('document', 'EventSource', 'fetch', scriptMatch[1]);
			run(fakeDocument, FakeEventSource, () => Promise.resolve({ ok: false }));

			const findAll = (node, pred, out = []) => {
				if (pred(node)) out.push(node);
				for (const c of node.childNodes) findAll(c, pred, out);
				return out;
			};

			const tables = findAll(app, (n) => n.tagName === 'table');
			expect(tables).toHaveLength(2);
			for (const t of tables) {
				expect(t.children[0].tagName).toBe('thead');
				expect(t.children[1].tagName).toBe('tbody');
				const ths = findAll(t.children[0], (n) => n.tagName === 'th');
				expect(ths.length).toBeGreaterThan(0);
				for (const th of ths) expect(th.scope).toBe('col');
			}
			expect(findAll(app, (n) => n.className === 'k').map((n) => n.textContent)).toEqual(['connections', 'topics', 'protection', 'workers']);
			expect(findAll(app, (n) => n.className === 'v').map((n) => n.textContent)).toEqual(['1', '1', 'calm', '1/1']);
			const named = findAll(app, (n) => /pressure|publish rate|memory|dropped|egress|deliveries/i.test(n.textContent)).map((n) => n.textContent);
			expect(named).toEqual([expect.stringMatching(/measured only in the built server.*platform\.pressure/)]);
			expect(findAll(app, (n) => n.tagName === 'pre')).toHaveLength(1);
			if (!live) {
				expect(findAll(app, (n) => n.tagName === 'a')).toHaveLength(0);
				expect(esInstance).toBeNull();
				return;
			}

			const reportBefore = findAll(app, (n) => n.tagName === 'a')[0];
			expect(reportBefore).toBeTruthy();
			expect(reportBefore.href).toBe('/__uws/dashboard/report');

			// Push a live SSE update (seq: 2): header & report link MUST remain the same DOM instance.
			esInstance.onmessage({
				data: JSON.stringify({
					...initial,
					seq: 2,
					introspect: { ...initial.introspect, connections: 5 },
					topics: [{ topic: 'chat', subscribers: 3 }, { topic: 'news', subscribers: 2 }],
					sections: {}
				})
			});

			const reportAfter = findAll(app, (n) => n.tagName === 'a')[0];
			expect(reportAfter).toBe(reportBefore);
			expect(appWipes).toBe(0);
			const tiles = findAll(app, (n) => n.className === 'v');
			expect(tiles[0].textContent).toBe('5');
			expect(tiles[1].textContent).toBe('2');
			expect(findAll(app, (n) => n.tagName === 'pre')).toHaveLength(0);
		});
	});
});
