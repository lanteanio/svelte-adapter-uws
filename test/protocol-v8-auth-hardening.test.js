import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseExpressionAt } from 'acorn';
import WebSocket from 'ws';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { encodeValue, decodeValueExact } from '../src/runtime/wire-value.js';
import { buildBinaryFrame, buildBinaryGenerationFrame } from '../src/runtime/wire.js';
import { decodeGameFrame, GAME_INGRESS_SCHEMA_VERSION } from '../src/runtime/handler/game-ingress.js';
import { readBinaryFrame } from '../src/client-connection.js';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { createSubscriberIndex } from '../src/runtime/handler/subscriber-index.js';
import { createMessageAdmission } from '../src/runtime/utils/message-admission.js';
import { createTestServer } from '../src/testing.js';

describe('protocol, delivery authorization, V8 hidden classes, and packaging', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('strict game:1 and game.fanout:1 framing', () => {
		it('decodeValueExact rejects trailing bytes and accepts exact values', () => {
			const exact = encodeValue(['move', { x: 1 }]);
			expect(decodeValueExact(exact)).toEqual(['move', { x: 1 }]);
			const withTrailing = new Uint8Array(exact.length + 1);
			withTrailing.set(exact);
			withTrailing[exact.length] = 0x00;
			expect(() => decodeValueExact(withTrailing)).toThrow(RangeError);
		});

		it('decodeGameFrame enforces schemaVersion 1, exact bytes, and 2/3-tuple arity', () => {
			const pair = encodeValue(['move', { x: 1 }]);
			const triple = encodeValue(['move', { x: 1 }, 7]);
			expect(decodeGameFrame(pair, 1)).toEqual({ event: 'move', data: { x: 1 }, id: undefined });
			expect(decodeGameFrame(triple, 1)).toEqual({ event: 'move', data: { x: 1 }, id: 7 });

			// Wrong schemaVersion or trailing bytes -> silent drop (null).
			expect(decodeGameFrame(pair, 0)).toBeNull();
			expect(decodeGameFrame(pair, 2)).toBeNull();
			const trailing = new Uint8Array(pair.length + 1);
			trailing.set(pair);
			expect(decodeGameFrame(trailing, 1)).toBeNull();

			// Wrong tuple arity -> event: undefined so routeGameFrame sends INVALID / FORBIDDEN.
			expect(decodeGameFrame(encodeValue(['only-one']), 1)).toEqual({
				event: undefined,
				data: undefined,
				id: undefined
			});
			expect(decodeGameFrame(encodeValue(['a', 1, 2, 3]), 1)).toEqual({
				event: undefined,
				data: undefined,
				id: undefined
			});
		});

		it('routes game:1 ingress wrong arity to INVALID/FORBIDDEN and silently drops wrong schemaVersion or trailing bytes', async () => {
			const srv = await createTestServer({
				handler: {
					message(ws, { msg, platform }) {
						if (msg?.type === 'grant') platform.grantPublish(ws, 'arena:1');
						if (msg?.type === 'revoke') platform.revokePublish(ws);
					}
				},
				authorizeWireSubscribe: false
			});
			try {
				const ws = new WebSocket(srv.wsUrl);
				const msgs = [];
				ws.on('message', (data, isBinary) => {
					if (!isBinary) msgs.push(JSON.parse(data.toString()));
				});
				await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
				ws.send(JSON.stringify({ type: 'hello', caps: ['wire.ingress:1'] }));
				ws.send(JSON.stringify({ type: 'ingress-bind', id: 1, kind: 'game:1' }));
				await new Promise((r) => setTimeout(r, 40));

				// Ungranted wrong-arity tuple -> FORBIDDEN.
				ws.send(Buffer.from(buildBinaryFrame(GAME_INGRESS_SCHEMA_VERSION, 1, 1, encodeValue(['solo']))));
				await new Promise((r) => setTimeout(r, 30));
				expect(msgs.some((m) => m.type === 'game-denied' && m.reason === 'FORBIDDEN')).toBe(true);

				// Granted wrong-arity tuple -> INVALID; wrong schemaVersion and trailing bytes -> silent drop.
				msgs.length = 0;
				ws.send(JSON.stringify({ type: 'grant' }));
				await new Promise((r) => setTimeout(r, 30));

				const validPayload = encodeValue(['step', 1]);
				const trailingPayload = new Uint8Array(validPayload.length + 1);
				trailingPayload.set(validPayload);
				ws.send(Buffer.from(buildBinaryFrame(2, 1, 2, validPayload)));
				ws.send(Buffer.from(buildBinaryFrame(1, 1, 3, trailingPayload)));
				await new Promise((r) => setTimeout(r, 30));
				expect(msgs.filter((m) => m.type === 'game-denied')).toHaveLength(0);

				ws.send(Buffer.from(buildBinaryFrame(1, 1, 4, encodeValue(['a', 1, 2, 3]))));
				await new Promise((r) => setTimeout(r, 30));
				expect(msgs.some((m) => m.type === 'game-denied' && m.reason === 'INVALID')).toBe(true);
				ws.close();
			} finally {
				await srv.close();
			}
		});

		it('readBinaryFrame enforces 0x04 epoch, schemaVersion 1, exact bytes, arity, and id validity for game.fanout:1', () => {
			const wireIds = new Map([[7, { topic: 'arena:1', cap: 'game.fanout:1', codecVersion: -1, match: null, dropUnknownCap: false }]]);
			const delivered = [];
			const toBuf = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
			const deliver = (ev) => delivered.push(ev);
			const codecFrame = () => {};

			// Valid 0x04 schemaVersion 1 2-tuple / 3-tuple and unsequenced 0x03 (seq === 0).
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(1, 7, 1, 42, encodeValue(['move', { x: 1 }]))), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(1, 7, 2, 42, encodeValue(['move', { x: 2 }, 'id-2']))), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryFrame(1, 7, 0, encodeValue(['tick', { n: 0 }]))), false, deliver, codecFrame);
			expect(delivered).toEqual([
				{ topic: 'arena:1', event: 'move', data: { x: 1 }, seq: 1, epoch: 42 },
				{ topic: 'arena:1', event: 'move', data: { x: 2 }, id: 'id-2', seq: 2, epoch: 42 },
				{ topic: 'arena:1', event: 'tick', data: { n: 0 } }
			]);

			delivered.length = 0;
			const good = encodeValue(['move', { x: 3 }]);
			const trailing = new Uint8Array(good.length + 1);
			trailing.set(good);

			// Rejected: 0x03 (no epoch), schemaVersion 0 / 2, trailing bytes, arity 1 / 4, empty event, invalid id.
			readBinaryFrame(wireIds, toBuf(buildBinaryFrame(1, 7, 3, good)), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(0, 7, 3, 42, good)), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(2, 7, 3, 42, good)), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(1, 7, 3, 42, trailing)), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(1, 7, 3, 42, encodeValue(['only']))), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(1, 7, 3, 42, encodeValue(['a', 1, 2, 3]))), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(1, 7, 3, 42, encodeValue(['', 1]))), false, deliver, codecFrame);
			readBinaryFrame(wireIds, toBuf(buildBinaryGenerationFrame(1, 7, 3, 42, encodeValue(['move', 1, { bad: true }]))), false, deliver, codecFrame);
			expect(delivered).toHaveLength(0);
		});
	});

	describe('delivery authorization room-indexed broadcast and snapshot cache', () => {
		function fakeSocket(id, topics) {
			let subChecks = 0;
			const sent = [];
			return {
				id,
				get subChecks() { return subChecks; },
				sent,
				isSubscribed(t) { subChecks++; return topics.has(t); },
				getBufferedAmount() { return 0; },
				cork(fn) { fn(); },
				send(payload) { sent.push(payload); return 1; },
				end() {}
			};
		}

		it('scans only indexed room members when matched === numSubscribers and falls back cleanly for raw native subscribers', () => {
			const gate = createDeliveryAuthorization();
			gate.configure(() => true);
			const roomA = fakeSocket('a', new Set(['room:1']));
			const bystander = fakeSocket('b', new Set(['room:2']));
			const rawNative = fakeSocket('raw', new Set(['room:1']));
			const allSockets = new Set([roomA, bystander, rawNative]);
			const index = createSubscriberIndex(allSockets);
			const regA = index.createRegistry();
			regA.add('room:1');
			index.attach(roomA, regA);
			const regB = index.createRegistry();
			regB.add('room:2');
			index.attach(bystander, regB);
			const regRaw = index.createRegistry();
			index.attach(rawNative, regRaw);
			const env = JSON.stringify({ topic: 'room:1', event: 'msg', data: { n: 1 } });

			// Case 1: numSubscribers matches indexed count -> bystander is never probed.
			const appExact = { numSubscribers: () => 1, publish: () => true };
			expect(gate.publish(appExact, index.candidates(appExact, 'room:1'), 'room:1', env, false, false, 'room:1', null)).toBe(true);
			expect(roomA.subChecks).toBeGreaterThanOrEqual(1);
			expect(bystander.subChecks).toBe(0);
			expect(roomA.sent).toHaveLength(1);

			// Case 2: raw native subscriber bypassed index (numSubscribers = 2 > matched 1) -> fallback delivers once without double-sending roomA.
			const appWithRaw = { numSubscribers: () => 2, publish: () => true };
			expect(gate.publish(appWithRaw, index.candidates(appWithRaw, 'room:1'), 'room:1', env, false, false, 'room:1', null)).toBe(true);
			expect(roomA.sent).toHaveLength(2);
			expect(rawNative.sent).toHaveLength(1);
			expect(bystander.sent).toHaveLength(0);
		});

		it('skips JSON.parse with pre-populated snapshot cache while detaching mutations and falling back on exotic values', () => {
			const gate = createDeliveryAuthorization();
			const seen = [];
			gate.configure((_ws, delivery) => { seen.push(delivery.data); return true; });
			const ws = fakeSocket('s1', new Set(['room:1']));
			const app = { numSubscribers: () => 1, publish: () => true };

			const parseSpy = vi.spyOn(JSON, 'parse');
			const plain = { count: 1, nested: { ok: true } };
			const snap = gate.snapshot(plain);
			const env = JSON.stringify({ topic: 'room:1', event: 'inc', data: plain });
			// Mutate caller object after snapshot: policy must still see snapshot value.
			plain.count = 999;
			plain.nested.ok = false;
			const cache = gate.cache(env, 'room:1', 'inc', snap);
			gate.publish(app, [ws], 'room:1', env, false, false, 'room:1', cache);
			expect(parseSpy).toHaveBeenCalledTimes(0);
			expect(seen[0]).toEqual({ count: 1, nested: { ok: true } });

			// Exotic values (enumerable & non-enumerable toJSON, getters, Proxies, arrays, Date) bail out to JSON.parse once.
			expect(gate.snapshot({ toJSON() { return 1; } })).toBeNull();
			const nonEnumToJson = { safe: true };
			Object.defineProperty(nonEnumToJson, 'toJSON', {
				value() { return { secret: 'leaked' }; },
				enumerable: false
			});
			expect(gate.snapshot(nonEnumToJson)).toBeNull();
			expect(gate.snapshot({ get x() { return 1; } })).toBeNull();
			expect(gate.snapshot(new Proxy({ a: 1 }, {}))).toBeNull();
			expect(gate.snapshot([1, 2])).toBeNull();
			expect(gate.snapshot(new Date())).toBeNull();

			// Object.prototype setter on a payload key must not intercept snapshotValue own property creation.
			let setterHit = false;
			Object.defineProperty(Object.prototype, '__snapTestKey', {
				configurable: true,
				set() { setterHit = true; },
				get() { return 'polluted'; }
			});
			try {
				const snapPolluted = gate.snapshot({ __snapTestKey: 'clean' });
				expect(setterHit).toBe(false);
				expect(snapPolluted).not.toBeNull();
				const envPolluted = JSON.stringify({ topic: 'room:1', event: 'ev', data: { __snapTestKey: 'clean' } });
				const cachePolluted = gate.cache(envPolluted, 'room:1', 'ev', snapPolluted);
				gate.publish(app, [ws], 'room:1', envPolluted, false, false, 'room:1', cachePolluted);
				expect(seen.at(-1)).toEqual({ __snapTestKey: 'clean' });
			} finally {
				delete Object.prototype.__snapTestKey;
			}

			const envNonEnum = JSON.stringify({ topic: 'room:1', event: 'nonenum', data: nonEnumToJson });
			const cacheNonEnum = gate.cache(envNonEnum, 'room:1', 'nonenum', gate.snapshot(nonEnumToJson));
			gate.publish(app, [ws], 'room:1', envNonEnum, false, false, 'room:1', cacheNonEnum);
			expect(seen.at(-1)).toEqual({ secret: 'leaked' });

			const toJsonObj = { toJSON() { return { serialized: true }; } };
			const env2 = JSON.stringify({ topic: 'room:1', event: 'exotic', data: toJsonObj });
			const cache2 = gate.cache(env2, 'room:1', 'exotic', gate.snapshot(toJsonObj));
			gate.publish(app, [ws], 'room:1', env2, false, false, 'room:1', cache2);
			expect(parseSpy).toHaveBeenCalledTimes(2);
			expect(seen.at(-1)).toEqual({ serialized: true });
		});
	});

	describe('V8 hidden classes, fast userData, and monomorphic message admission', () => {
		it('keeps upgrade data fast and platforms local to each connection', () => {
			const probe = `
				import assert from 'node:assert/strict';
				import { once } from 'node:events';
				import WebSocket from 'ws';
				import { createTestServer } from './src/testing.js';
				import { CARRY_REQUEST_ID, CARRY_TRACE_CONTEXT } from './src/runtime/utils/request-id.js';

				for (const upgrade of [undefined, () => ({ id: 1 }), async () => ({ id: 1 })]) {
					const opened = [];
					const server = await createTestServer({
						upgradeAdmission: { maxConnections: 4 },
						handler: {
							upgrade,
							open(ws, { platform }) {
								const data = ws.getUserData();
								opened.push({ data, platform, fast: %HasFastProperties(data) });
							}
						}
					});
					const peers = [];
					try {
						for (const id of ['one', 'two', 'three', 'four']) {
							const peer = new WebSocket(server.wsUrl, { headers: { 'x-request-id': id } });
							peers.push(peer);
							await once(peer, 'open');
							const { data, platform, fast } = opened.at(-1);
							assert.ok(fast, 'user data must still have fast properties in open');
							assert.equal(Object.hasOwn(data, CARRY_REQUEST_ID), false);
							assert.equal(Object.hasOwn(data, CARRY_TRACE_CONTEXT), false);
							assert.equal(Object.getPrototypeOf(platform), server.platform);
							assert.deepEqual(Object.keys(platform), ['requestId']);
							assert.equal(platform.requestId, id);
							assert.equal(platform.connectionTraceContext, null);
						}
						const [first, second] = opened;
						assert.equal(first.platform.connections, 4);
						assert.equal(first.platform.requestId, 'one');
						assert.ok(%HasFastProperties(first.platform));
						assert.ok(%HaveSameMap(first.platform, second.platform));
						// On a slow machine V8 can give the first connection a second copy of
						// the same hidden class. A shape of its own for each would never match.
						assert.ok(opened.some(({ data }, i) => i > 0 && %HaveSameMap(opened[i - 1].data, data)));
						assert.equal(Object.hasOwn(server.platform, 'connectionTraceContext'), false);
					} finally {
						for (const peer of peers) peer.terminate();
						await server.close();
					}
				}
			`;
			execFileSync(process.execPath, ['--allow-natives-syntax', '--input-type=module', '-e', probe], {
				cwd: new URL('..', import.meta.url),
				stdio: 'pipe'
			});
		});

		it.each([{ variant: 'waitingdefault' }, { variant: 'setupfailure' }])('keeps the built $variant platform local to the socket', ({ variant }) => {
			const probe = `
				import assert from 'node:assert/strict';
				import { variantOut } from './test/fixture/variants.js';
				import { startRealRuntime, connectRealClient } from './test/helpers/real-runtime.js';

				const variant = process.argv[1];
				const runtime = await startRealRuntime({ variant: process.argv[1] });
				const dir = './test/fixture/' + variantOut(variant);
				const { platform } = await import(dir + '/handler/platform.js');
				const { wsConnections } = await import(dir + '/handler/state.js');
				const { WS_PLATFORM, CARRY_REQUEST_ID, CARRY_TRACE_CONTEXT } = await import(dir + '/utils.js');
				let client;
				try {
					const response = await fetch(runtime.httpUrl + '/client-address');
					await response.text();
					assert.equal(response.status, 200);
					assert.equal(Object.hasOwn(platform, 'connectionTraceContext'), false);
					client = await connectRealClient(runtime.wsUrl, { headers: { 'x-request-id': 'native' } });
					assert.ok(await client.waitFor(f => f?.type === 'welcome', 5000));
					const [socket] = wsConnections;
					const data = socket.getUserData();
					assert.ok(%HasFastProperties(data));
					assert.equal(Object.hasOwn(data, CARRY_REQUEST_ID), false);
					assert.equal(Object.hasOwn(data, CARRY_TRACE_CONTEXT), false);
					const connection = data[WS_PLATFORM];
					assert.equal(Object.getPrototypeOf(connection), platform);
					assert.equal(connection.requestId, 'native');
					assert.equal(Object.hasOwn(platform, 'connectionTraceContext'), false);
					assert.equal(Object.getOwnPropertyDescriptor(connection, 'connectionTraceContext').enumerable, false);
				} finally {
					client?.close();
					await runtime.stop();
				}
			`;
			execFileSync(process.execPath, ['--allow-natives-syntax', '--input-type=module', '-e', probe, variant], {
				cwd: new URL('..', import.meta.url),
				stdio: 'pipe'
			});
		}, 60000);

		it('keeps admission and subscription shapes stable through cleanup', () => {
			const probe = `
				import { createMessageAdmission } from './src/runtime/utils/message-admission.js';
				import { observeSubscriptionRemovals, accountClosedLogicalSubscriptions, WS_SUBSCRIPTIONS } from './src/runtime/utils/ws-symbols.js';
				import { LogicalSubscriptionSet } from './src/runtime/utils/subscription-topics.js';

				const gate = createMessageAdmission({ perConnectionRate: 2, perConnectionConcurrent: 1, maxQueue: 2 }, () => 1000);
				const sock = {};
				const d1 = gate.enter(sock);
				const d2 = gate.enter(sock);
				const d3 = gate.enter(sock);
				if (!%HaveSameMap(d1, d2) || !%HaveSameMap(d1, d3)) process.exit(3);
				d1.release();

				const subs = new LogicalSubscriptionSet();
				const ws = { getUserData: () => ({ [WS_SUBSCRIPTIONS]: subs }) };
				const stop = observeSubscriptionRemovals(ws, () => {});
				stop();
				if (!%HasFastProperties(subs)) process.exit(4);
				accountClosedLogicalSubscriptions(subs);
				if (!%HasFastProperties(subs)) process.exit(5);
			`;
			execFileSync(process.execPath, ['--allow-natives-syntax', '--input-type=module', '-e', probe], {
				cwd: new URL('..', import.meta.url),
				stdio: 'pipe'
			});
		});

		it('messageAdmission release() is idempotent and refills buckets in place', () => {
			let t = 1000;
			const gate = createMessageAdmission({ perConnectionRate: 2, rateWindowMs: 1000 }, () => t);
			const ws = {};
			const d1 = gate.enter(ws);
			expect(d1.ok).toBe(true);
			d1.release();
			d1.release(); // idempotent
			expect(gate.active).toBe(0);
			const d2 = gate.enter(ws);
			expect(d2.ok).toBe(true);
			d2.release();
			const d3 = gate.enter(ws);
			expect(d3.ok).toBe(false);
			expect(d3.reason).toBe('rate_limit');
			t += 600;
			const d4 = gate.enter(ws);
			expect(d4.ok).toBe(true);
			d4.release();
		});

		it('rolls back maxConnections permit when res.upgrade returns without invoking open', async () => {
			let wsBehavior = null;
			const fakeApp = {
				ws(_pattern, behavior) { wsBehavior = behavior; return this; },
				any() { return this; },
				get() { return this; },
				head() { return this; },
				post() { return this; },
				listen(...args) { args.at(-1)({ port: 12345 }); return this; },
				publish() { return false; },
				numSubscribers() { return 0; }
			};
			const fakeUws = {
				us_listen_socket_close() {},
				us_socket_local_port() { return 12345; }
			};
			const server = await createTestServer({
				__app: fakeApp,
				__uws: fakeUws,
				upgradeAdmission: { maxConnections: 1 }
			});
			try {
				const headers = {
					host: '127.0.0.1:3000',
					upgrade: 'websocket',
					connection: 'Upgrade',
					'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
					'sec-websocket-version': '13',
					origin: 'http://127.0.0.1:3000'
				};
				const ipBytes = Buffer.from('127.0.0.1');
				const makeReqRes = (onUpgrade) => {
					let status = null;
					return {
						get status() { return status; },
						req: {
							getHeader: (k) => headers[String(k).toLowerCase()] ?? '',
							forEach: (fn) => { for (const [k, v] of Object.entries(headers)) fn(k, v); },
							getUrl: () => '/ws',
							getQuery: () => '',
							getMethod: () => 'get'
						},
						res: {
							cork(fn) { fn(); return this; },
							writeStatus(s) { status = s; return this; },
							writeHeader() { return this; },
							end() { return this; },
							onAborted() { return this; },
							getRemoteAddressAsText() { return ipBytes.buffer.slice(ipBytes.byteOffset, ipBytes.byteOffset + ipBytes.byteLength); },
							getProxiedRemoteAddressAsText() { return new ArrayBuffer(0); },
							upgrade(ud) { onUpgrade?.(ud); }
						}
					};
				};

				// Attempt 1: native res.upgrade returns normally without calling open(ws).
				const silentDrop = makeReqRes(null);
				wsBehavior.upgrade(silentDrop.res, silentDrop.req, {});
				expect(silentDrop.status).toBeNull();

				// Attempt 2: permit must NOT be leaked; upgrade succeeds and opens cleanly.
				let opened = false;
				const next = makeReqRes((ud) => {
					const mockWs = new (class {
						getUserData() { return ud; }
						send() { return 1; }
						end() {}
						close() {}
						getBufferedAmount() { return 0; }
						getTopics() { return []; }
						unsubscribe() { return true; }
					})();
					wsBehavior.open(mockWs);
					opened = true;
					wsBehavior.close(mockWs, 1000, new ArrayBuffer(0));
				});
				wsBehavior.upgrade(next.res, next.req, {});
				expect(next.status).toBeNull();
				expect(opened).toBe(true);
			} finally {
				await server.close();
			}
		});
	});

	describe('packaging hygiene and README browser support note', () => {
		it('removes orphaned peerDependenciesMeta["uWebSockets.js"] and documents browser support in README', () => {
			const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
			expect(pkg.peerDependenciesMeta?.['uWebSockets.js']).toBeUndefined();
			for (const name of Object.keys(pkg.peerDependenciesMeta ?? {})) {
				expect(pkg.peerDependencies, name).toHaveProperty([name]);
			}
			const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
			expect(readme).toContain('Chromium, Firefox and WebKit');
			expect(readme).not.toMatch(/tested in Safari/i);
		});

		it('matches each dependency name literally when externalizing the server bundle', () => {
			// Evaluate the mapper the build hands to rollup, as written in the source.
			const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
			const call = 'Object.keys(pkg.dependencies || {}).map(';
			const at = src.indexOf(call);
			expect(at).toBeGreaterThan(-1);
			const node = parseExpressionAt(src, at + call.length, { ecmaVersion: 'latest', sourceType: 'module' });
			const toPattern = new Function('return (' + src.slice(node.start, node.end) + ')')();
			const external = (name, id) => toPattern(name).test(id);
			expect(external('lodash.merge', 'lodash.merge')).toBe(true);
			expect(external('lodash.merge', 'lodash.merge/fp')).toBe(true);
			expect(external('lodash.merge', 'lodashXmerge')).toBe(false);
			expect(external('a+b', 'aab')).toBe(false);
			expect(external('a(b', 'a(b/sub')).toBe(true);
			expect(external('@scope/pkg', '@scope/pkg/sub')).toBe(true);
			expect(external('@scope/pkg', '@scope/pkg2')).toBe(false);
			// An empty key would otherwise externalize every absolute import.
			expect(external('', '/srv/app/server.js')).toBe(false);
			expect(external('', '')).toBe(false);
		});
	});
});
