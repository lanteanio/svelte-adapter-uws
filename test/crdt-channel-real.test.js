// Real-socket tests for CRDT sync and mount teardown against a live uWS server
// enforcing the 128-mount-per-document cap and both async-guard race orderings
// (close arriving after the server claims the pending mount vs close arriving
// before the server claims it while an async guard is still awaiting).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { hasUWS } from './helpers/real-runtime.js';
import * as client from '../src/client.js';
import { createCrdtChannel } from '../src/plugins/crdt/channel.js';
import { createCrdtAuthority } from '../src/plugins/crdt/replica.js';
import { createCrdtWireCodec, CRDT_TOPIC_PREFIX } from '../src/plugins/crdt/server.js';

const MAX_DOC_MOUNTS = 128;
const DOC = 'shared-doc';

(hasUWS ? describe : describe.skip)('CRDT channel sync over a live socket', () => {
	let test, connection, clientSocket, eventsUnsub;
	const opened = [];
	const authority = createCrdtAuthority();
	const codec = createCrdtWireCodec();

	/** @type {WeakMap<any, Map<string, Set<number>>>} */
	const wsDocs = new WeakMap();
	/** @type {WeakMap<any, Map<string, Map<number, { count: number, current: number, version: number }>>>} */
	const pendingSyncs = new WeakMap();
	/** @type {Map<number, number>} */
	const closeCountsByMount = new Map();
	/** @type {Map<number, { resolve: (value: any) => void, reject: (err: Error) => void }>} */
	const pendingRpcs = new Map();

	let nextRpcId = 0;
	let syncReceived = 0;
	let closeReceived = 0;
	/** @type {Map<string, number>} */
	const updateCountsByDoc = new Map();
	/** @type {Map<string, (frame: any) => { write?: boolean, omitDiff?: boolean } | void>} */
	const syncHooksByDoc = new Map();
	/** @type {{ id: number, mountId: number, stage: 'before-claim' | 'after-claim', release: () => void } | null} */
	let activeGate = null;

	const signalWaiters = new Set();
	function notify() {
		for (const wake of [...signalWaiters]) wake();
	}
	function waitUntil(predicate, label, timeoutMs = 5000) {
		if (predicate()) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				signalWaiters.delete(check);
				reject(new Error(label + ' deadline'));
			}, timeoutMs);
			function check() {
				if (!predicate()) return;
				clearTimeout(timer);
				signalWaiters.delete(check);
				resolve();
			}
			signalWaiters.add(check);
		});
	}

	function activeMountCount(ws, docName) {
		return wsDocs.get(ws)?.get(docName)?.size ?? 0;
	}

	function pendingMountCount(ws, docName) {
		return pendingSyncs.get(ws)?.get(docName)?.size ?? 0;
	}

	function hasMountRoom(ws, docName, mountId) {
		const held = wsDocs.get(ws)?.get(docName);
		const waiting = pendingSyncs.get(ws)?.get(docName);
		if (held?.has(mountId) || waiting?.has(mountId)) return true;
		let perDocument = held ? held.size : 0;
		if (waiting) {
			for (const id of waiting.keys()) {
				if (!held?.has(id)) perDocument++;
			}
		}
		return perDocument < MAX_DOC_MOUNTS;
	}

	function claimSync(ws, docName, mountId) {
		let docs = pendingSyncs.get(ws);
		if (!docs) { docs = new Map(); pendingSyncs.set(ws, docs); }
		let mounts = docs.get(docName);
		if (!mounts) { mounts = new Map(); docs.set(docName, mounts); }
		let entry = mounts.get(mountId);
		if (!entry) { entry = { count: 0, current: 0, version: 0 }; mounts.set(mountId, entry); }
		entry.count++;
		entry.current++;
		const version = entry.version;
		let released = false;
		return {
			valid() {
				return !released && mounts.get(mountId) === entry && entry.version === version;
			},
			release() {
				if (released) return;
				released = true;
				entry.count--;
				if (entry.version === version) entry.current--;
				if (entry.count === 0 && mounts.get(mountId) === entry) mounts.delete(mountId);
				if (mounts.size === 0 && docs.get(docName) === mounts) docs.delete(docName);
				if (docs.size === 0 && pendingSyncs.get(ws) === docs) pendingSyncs.delete(ws);
			}
		};
	}

	function hasPendingOwner(ws, docName) {
		const mounts = pendingSyncs.get(ws)?.get(docName);
		if (!mounts) return false;
		for (const entry of mounts.values()) {
			if (entry.current > 0) return true;
		}
		return false;
	}

	async function handleSync(ws, frame, platform) {
		syncReceived++;
		const docName = frame.doc;
		const mountId = typeof frame.mountId === 'number' && Number.isFinite(frame.mountId) ? frame.mountId : 0;
		if (frame.mode === 'before-claim') {
			await new Promise((resolve) => {
				activeGate = { id: frame.id, mountId, stage: 'before-claim', release: resolve };
				notify();
			});
		}
		if (!hasMountRoom(ws, docName, mountId)) {
			platform.send(ws, 'crdt-rpc', 'reply', { id: frame.id, ok: false, error: 'RATE_LIMITED' });
			notify();
			return;
		}
		const heldAtStart = wsDocs.get(ws)?.get(docName);
		const alreadyHeld = Boolean(heldAtStart && heldAtStart.size > 0);
		const claim = claimSync(ws, docName, mountId);
		let acquired = false;
		try {
			if (!alreadyHeld) {
				await authority.acquire(docName);
				acquired = true;
			}
			if (frame.mode === 'after-claim') {
				await new Promise((resolve) => {
					activeGate = { id: frame.id, mountId, stage: 'after-claim', release: resolve };
					notify();
				});
			}
			if (!claim.valid()) throw new Error('UNAVAILABLE');
			const denial = await platform.subscribe(ws, CRDT_TOPIC_PREFIX + docName);
			if (denial) throw new Error('FORBIDDEN:' + denial);
			if (!claim.valid()) throw new Error('UNAVAILABLE');
			let docs = wsDocs.get(ws);
			if (!docs) { docs = new Map(); wsDocs.set(ws, docs); }
			const held = docs.get(docName);
			if (held) {
				if (acquired) { acquired = false; authority.release(docName); }
				held.add(mountId);
			} else {
				docs.set(docName, new Set([mountId]));
				acquired = false;
			}
			const diff = authority.diff(docName, Array.isArray(frame.sv) ? frame.sv : null);
			const sv = authority.stateVector(docName);
			const hook = syncHooksByDoc.get(docName)?.(frame);
			const canWrite = hook?.write !== undefined ? hook.write : frame.mode !== 'read-only';
			const result = {
				topic: docName,
				access: { read: true, write: canWrite, comment: false },
				sv: sv === null ? [] : Array.from(sv)
			};
			if (!hook?.omitDiff) {
				result.diff = diff === null ? [] : Array.from(diff);
			}
			platform.send(ws, 'crdt-rpc', 'reply', {
				id: frame.id,
				ok: true,
				result
			});
		} catch (error) {
			platform.send(ws, 'crdt-rpc', 'reply', {
				id: frame.id,
				ok: false,
				error: error instanceof Error ? error.message : String(error)
			});
		} finally {
			if (acquired) { acquired = false; authority.release(docName); }
			claim.release();
			if (!wsDocs.get(ws)?.has(docName) && !hasPendingOwner(ws, docName)) {
				platform.unsubscribe(ws, CRDT_TOPIC_PREFIX + docName);
			}
			notify();
		}
	}

	function handleClose(ws, docName, rawMountId, platform) {
		closeReceived++;
		const mountId = typeof rawMountId === 'number' && Number.isFinite(rawMountId) ? rawMountId : 0;
		closeCountsByMount.set(mountId, (closeCountsByMount.get(mountId) || 0) + 1);
		const pending = pendingSyncs.get(ws)?.get(docName)?.get(mountId);
		if (pending) { pending.version++; pending.current = 0; }
		const docs = wsDocs.get(ws);
		const held = docs?.get(docName);
		if (!held) {
			if (pending && !hasPendingOwner(ws, docName)) platform.unsubscribe(ws, CRDT_TOPIC_PREFIX + docName);
			notify();
			return;
		}
		held.delete(mountId);
		if (held.size > 0) {
			notify();
			return;
		}
		docs.delete(docName);
		authority.release(docName);
		if (!hasPendingOwner(ws, docName)) platform.unsubscribe(ws, CRDT_TOPIC_PREFIX + docName);
		notify();
	}

	function handleUpdate(ws, docName, bytes, platform) {
		if (!Array.isArray(bytes) || bytes.length === 0) return;
		if (!wsDocs.get(ws)?.has(docName)) return;
		updateCountsByDoc.set(docName, (updateCountsByDoc.get(docName) || 0) + 1);
		const out = authority.applyUpdate(docName, bytes);
		if (out !== null) {
			platform.publishWire(CRDT_TOPIC_PREFIX + docName, 'crdt', { op: 'update', bytes: Array.from(out) }, codec, { excludeWs: ws, seq: false });
		}
		notify();
	}

	function drainWs(ws) {
		pendingSyncs.delete(ws);
		const docs = wsDocs.get(ws);
		if (!docs) return;
		for (const docName of docs.keys()) authority.release(docName);
		docs.clear();
		notify();
	}

	function makeTransport(mode = 'normal', doc = DOC) {
		return {
			sendUpdate(bytes) {
				connection.send({ type: 'crdt-update', doc, bytes });
			},
			sync(sv, mountId) {
				const id = ++nextRpcId;
				return new Promise((resolve, reject) => {
					pendingRpcs.set(id, { resolve, reject });
					connection.send({ type: 'crdt-sync', id, doc, sv, mountId, mode });
				});
			},
			close(mountId) {
				connection.send({ type: 'crdt-close', doc, mountId });
			}
		};
	}

	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		test = await createTestServer({
			handler: {
				open(ws) {
					opened.push(ws);
					notify();
				},
				async message(ws, { data, isBinary, msg, platform }) {
					if (isBinary) return;
					let frame = msg;
					if (frame === undefined) {
						try { frame = JSON.parse(Buffer.from(data).toString()); } catch { return; }
					}
					if (!frame || typeof frame !== 'object') return;
					if (frame.type === 'crdt-sync') {
						await handleSync(ws, frame, platform);
						return;
					}
					if (frame.type === 'crdt-close') {
						handleClose(ws, frame.doc, frame.mountId, platform);
						return;
					}
					if (frame.type === 'crdt-update') {
						handleUpdate(ws, frame.doc, frame.bytes, platform);
						return;
					}
					if (frame.type === 'crdt-barrier') {
						platform.send(ws, 'crdt-rpc', 'reply', { id: frame.id, ok: true, result: null });
					}
				},
				close(ws) {
					drainWs(ws);
				}
			}
		});
		client.setTopicManaged(CRDT_TOPIC_PREFIX + DOC);
		connection = client.connect({ url: test.wsUrl, maxReconnectAttempts: 0 });
		eventsUnsub = connection.events.subscribe((ev) => {
			if (!ev || ev.topic !== 'crdt-rpc' || ev.event !== 'reply') return;
			const d = ev.data;
			const waiter = pendingRpcs.get(d?.id);
			if (!waiter) return;
			pendingRpcs.delete(d.id);
			if (d.ok) waiter.resolve(d.result);
			else waiter.reject(new Error(d.error || 'sync failed'));
			notify();
		});
		await client.ready();
		await waitUntil(() => opened.length === 1, 'server socket opened');
		clientSocket = opened[0];
	});

	afterAll(async () => {
		activeGate?.release();
		activeGate = null;
		eventsUnsub?.();
		for (const waiter of pendingRpcs.values()) waiter.reject(new Error('closed'));
		pendingRpcs.clear();
		connection?.close();
		authority.destroy();
		await test?.close();
	});

	it('corrects rejected edits on the same facets and keeps their subscriptions live', async () => {
		const name = 'read-only';
		const topic = CRDT_TOPIC_PREFIX + name;
		client.setTopicManaged(topic);
		await authority.acquire(name);
		const book = new Y.Doc();
		book.getMap('root').set('price', 5);
		book.getArray('list').push(['A', 'B']);
		book.getText('title').insert(0, 'Book');
		authority.applyUpdate(name, Y.encodeStateAsUpdate(book));
		const ch = createCrdtChannel({ transport: makeTransport('read-only', name) });
		const map = ch.map(), list = ch.array('list'), text = ch.text('title');
		try {
			map.set('draft', 1);
			list.push('wrong');
			text.insert(0, 'draft');
			const discarded = text.anchorRange(1, 4);
			const changes = [], deltas = [], titles = [];
			map.onChange(keys => changes.push([...keys].sort()));
			list.onChange(delta => deltas.push(delta));
			text.onChange(() => { titles.push(text.toString()); notify(); });
			ch.onState(notify);
			await waitUntil(() => ch.synced, 'read-only sync');
			expect(ch.readOnly).toBe(true);
			expect(map.toJSON()).toEqual({ price: 5 });
			expect(list.toArray()).toEqual(['A', 'B']);
			expect(changes).toEqual([['draft', 'price']]);
			expect(deltas).toEqual([[{ delete: 1 }, { insert: ['A', 'B'] }]]);
			expect(titles).toEqual(['Book']);
			expect(text.resolveRange(discarded)).toBeNull();
			const anchor = text.anchorRange(0, 4);
			const sv = Y.encodeStateVector(book);
			book.getText('title').insert(4, '!');
			const bytes = authority.applyUpdate(name, Y.encodeStateAsUpdate(book, sv));
			test.platform.publishWire(topic, 'crdt', { op: 'update', bytes: Array.from(bytes) }, codec);
			await waitUntil(() => titles.length === 2, 'live update');
			expect(titles[1]).toBe('Book!');
			expect(text.resolveRange(anchor)).toEqual({ start: 0, end: 4 });
		} finally {
			ch.destroy();
			await waitUntil(() => authority.refs(name) === 1, 'read-only close');
			authority.release(name);
			book.destroy();
		}
	});

	it('sends neither sync nor close when destroyed before sync dispatches', async () => {
		const syncBefore = syncReceived;
		const closeBefore = closeReceived;
		const ch = createCrdtChannel({ transport: makeTransport('normal'), reconcileIntervalMs: 0 });
		ch.destroy();
		await Promise.resolve();
		await Promise.resolve();
		const barrierId = ++nextRpcId;
		await new Promise((resolve, reject) => {
			pendingRpcs.set(barrierId, { resolve, reject });
			connection.send({ type: 'crdt-barrier', id: barrierId });
		});
		expect(syncReceived).toBe(syncBefore);
		expect(closeReceived).toBe(closeBefore);
		expect(activeMountCount(clientSocket, DOC)).toBe(0);
	});

	it('releases server mounts across more than 128 mid-sync destroys in both close-after-claim and close-before-claim orderings on one socket', async () => {
		const PER_ORDER = 135;

		// Order A: close arrives after server claimed the pending sync.
		for (let i = 0; i < PER_ORDER; i++) {
			const ch = createCrdtChannel({ transport: makeTransport('after-claim'), reconcileIntervalMs: 0 });
			await waitUntil(() => activeGate !== null && activeGate.stage === 'after-claim', 'after-claim gate ' + i);
			const { mountId, release } = activeGate;
			activeGate = null;
			const closesBefore = closeCountsByMount.get(mountId) || 0;
			ch.destroy();
			await waitUntil(() => (closeCountsByMount.get(mountId) || 0) >= closesBefore + 1, 'after-claim close ' + i);
			release();
			await waitUntil(
				() => activeMountCount(clientSocket, DOC) === 0 && pendingMountCount(clientSocket, DOC) === 0 && pendingRpcs.size === 0,
				'after-claim settle ' + i
			);
		}
		expect(activeMountCount(clientSocket, DOC)).toBe(0);
		expect(pendingMountCount(clientSocket, DOC)).toBe(0);
		expect(authority.refs(DOC)).toBe(0);

		// Order B: close arrives before server runs claimSync (async guard pending).
		for (let i = 0; i < PER_ORDER; i++) {
			const ch = createCrdtChannel({ transport: makeTransport('before-claim'), reconcileIntervalMs: 0 });
			await waitUntil(() => activeGate !== null && activeGate.stage === 'before-claim', 'before-claim gate ' + i);
			const { mountId, release } = activeGate;
			activeGate = null;
			const closesBefore = closeCountsByMount.get(mountId) || 0;
			ch.destroy();
			await waitUntil(() => (closeCountsByMount.get(mountId) || 0) >= closesBefore + 1, 'before-claim early close ' + i);
			release();
			await waitUntil(
				() => (closeCountsByMount.get(mountId) || 0) >= closesBefore + 2
					&& activeMountCount(clientSocket, DOC) === 0
					&& pendingMountCount(clientSocket, DOC) === 0
					&& pendingRpcs.size === 0,
				'before-claim follow-up close ' + i
			);
		}
		expect(activeMountCount(clientSocket, DOC)).toBe(0);
		expect(pendingMountCount(clientSocket, DOC)).toBe(0);
		expect(authority.refs(DOC)).toBe(0);
		expect(opened).toHaveLength(1);

		// Normal mount on the same live socket must still succeed (not RATE_LIMITED)
		// and release back to 0 active mounts on destroy.
		const ch = createCrdtChannel({ transport: makeTransport('normal'), reconcileIntervalMs: 0 });
		ch.onState(() => notify());
		await waitUntil(() => ch.synced, 'normal mount synced');
		expect(activeMountCount(clientSocket, DOC)).toBe(1);
		expect(authority.refs(DOC)).toBe(1);
		expect(test.platform.subscribers(CRDT_TOPIC_PREFIX + DOC)).toBe(1);

		ch.map().set('status', 'ok');
		await waitUntil(() => {
			const full = authority.diff(DOC);
			if (!full) return false;
			const probe = new Y.Doc();
			Y.applyUpdate(probe, full);
			return probe.getMap('root').get('status') === 'ok';
		}, 'normal mount write reached server');

		ch.destroy();
		await waitUntil(
			() => activeMountCount(clientSocket, DOC) === 0 && pendingMountCount(clientSocket, DOC) === 0,
			'normal mount closed'
		);
		expect(authority.refs(DOC)).toBe(0);
		expect(test.platform.subscribers(CRDT_TOPIC_PREFIX + DOC)).toBe(0);
	}, 15000);

	function readAuthorityRoot(docName) {
		const full = authority.diff(docName);
		const probe = new Y.Doc();
		if (full) Y.applyUpdate(probe, full);
		const json = probe.getMap('root').toJSON();
		probe.destroy();
		return json;
	}

	async function barrier() {
		const id = ++nextRpcId;
		await new Promise((resolve, reject) => {
			pendingRpcs.set(id, { resolve, reject });
			connection.send({ type: 'crdt-barrier', id });
		});
	}

	it.each([true, false])('discards rejected draft when write access returns on the [0] recovery reply over a live socket (gc=%s, with and without diff)', async (gc) => {
		for (const omitFirstSnapshotDiff of [false, true]) {
			const name = `rw-recovery-${gc}-${omitFirstSnapshotDiff}`;
			const topic = CRDT_TOPIC_PREFIX + name;
			client.setTopicManaged(topic);
			await authority.acquire(name);
			const seed = new Y.Doc();
			const sFolder = new Y.Map();
			sFolder.set('origin', 'server');
			seed.getMap('root').set('folder', sFolder);
			seed.getMap('root').set('confirmed', 1);
			authority.applyUpdate(name, Y.encodeStateAsUpdate(seed));
			seed.destroy();

			let downgraded = false;
			let omittedOnce = false;
			let fullReplies = 0;
			syncHooksByDoc.set(name, (frame) => {
				if (!downgraded) return { write: true };
				const isFull = Array.isArray(frame.sv) && frame.sv.length === 1 && frame.sv[0] === 0;
				if (!isFull) return { write: false };
				if (omitFirstSnapshotDiff && !omittedOnce) {
					omittedOnce = true;
					return { write: true, omitDiff: true };
				}
				fullReplies++;
				return { write: true };
			});

			// Gate sendUpdate while staging local draft mutations on the live socket
			// so they stay unuploaded until the read-only delta triggers [0] recovery.
			let pauseUploads = false;
			const baseTransport = makeTransport('normal', name);
			const ch = createCrdtChannel({
				transport: {
					...baseTransport,
					sendUpdate(bytes) {
						if (!pauseUploads) baseTransport.sendUpdate(bytes);
					}
				},
				gc,
				reconcileIntervalMs: 0
			});
			const map = ch.map();
			ch.onState(notify);
			try {
				await waitUntil(() => ch.synced, 'initial writable sync');
				map.set('accepted', 'yes');
				await waitUntil(() => readAuthorityRoot(name).accepted === 'yes', 'accepted write landed');
				const uploadsBeforeDraft = updateCountsByDoc.get(name) || 0;

				pauseUploads = true;
				map.set('rejectedDraft', 'must-not-upload');
				map.delete('confirmed');
				map.get('folder').set('nestedDraft', 'must-not-upload');
				pauseUploads = false;

				// Delta sync announces read-only -> [0] snapshot grants write (with or without diff).
				downgraded = true;
				const fullBefore = fullReplies;
				ch.resync();
				if (omitFirstSnapshotDiff) {
					await waitUntil(() => ch.degraded && !ch.synced, 'degraded on omitted diff');
					expect(ch.readOnly).toBe(true);
					await barrier();
					expect(updateCountsByDoc.get(name) || 0).toBe(uploadsBeforeDraft);
					expect(readAuthorityRoot(name)).toEqual({
						confirmed: 1,
						accepted: 'yes',
						folder: { origin: 'server' }
					});
					ch.resync();
				}
				await waitUntil(() => fullReplies > fullBefore && ch.synced && !ch.degraded && !ch.readOnly, 'recovered writable');
				await barrier();

				expect(updateCountsByDoc.get(name) || 0).toBe(uploadsBeforeDraft);
				expect(readAuthorityRoot(name)).toEqual({
					confirmed: 1,
					accepted: 'yes',
					folder: { origin: 'server' }
				});
				expect(map.toJSON()).toEqual({
					confirmed: 1,
					accepted: 'yes',
					folder: { origin: 'server' }
				});

				// New legitimate edits after grant upload cleanly to the live authority.
				map.set('postGrant', 'ok');
				map.get('folder').set('nestedOk', true);
				await waitUntil(() => readAuthorityRoot(name).postGrant === 'ok' && readAuthorityRoot(name).folder.nestedOk === true, 'post-grant edits landed');
				expect(updateCountsByDoc.get(name) || 0).toBe(uploadsBeforeDraft + 2);
			} finally {
				syncHooksByDoc.delete(name);
				ch.destroy();
				await waitUntil(() => authority.refs(name) === 1, 'recovery close');
				authority.release(name);
			}
		}
	});

	it.each([true, false])('blocks nested Y.Map edits during and after read-only correction and preserves malformed initial drafts over a live socket (gc=%s)', async (gc) => {
		const name = `nested-ro-${gc}`;
		const topic = CRDT_TOPIC_PREFIX + name;
		client.setTopicManaged(topic);
		await authority.acquire(name);
		const seed = new Y.Doc();
		const sFolder = new Y.Map();
		sFolder.set('k', 'server');
		seed.getMap('root').set('folder', sFolder);
		authority.applyUpdate(name, Y.encodeStateAsUpdate(seed));
		seed.destroy();

		let canWrite = false;
		syncHooksByDoc.set(name, () => ({ write: canWrite }));

		const ch = createCrdtChannel({ transport: makeTransport('normal', name), gc, reconcileIntervalMs: 0 });
		const map = ch.map();
		map.set('draft', 1);
		let observerRan = 0;
		map.onChange(() => {
			observerRan++;
			const folder = map.get('folder');
			if (folder) folder.set('fromObserver', observerRan);
		});
		ch.onState(notify);
		try {
			await waitUntil(() => ch.synced && ch.readOnly, 'read-only correction complete');
			await barrier();
			expect(observerRan).toBe(1);
			expect(updateCountsByDoc.get(name) || 0).toBe(0);
			expect(map.toJSON()).toEqual({ folder: { k: 'server' } });

			// Direct nested Y.Map edit after correction while still read-only.
			const folder = map.get('folder');
			folder.set('directIllegal', 1);
			folder.delete('k');
			await waitUntil(() => ch.synced && ch.readOnly && map.get('folder')?.get('k') === 'server', 'self-healed read-only nested edit');
			await barrier();
			expect(updateCountsByDoc.get(name) || 0).toBe(0);
			expect(readAuthorityRoot(name)).toEqual({ folder: { k: 'server' } });

			// Another illegal nested edit immediately followed by write grant.
			const folder2 = map.get('folder');
			folder2.set('beforeGrantIllegal', 1);
			canWrite = true;
			ch.resync();
			await waitUntil(() => ch.synced && !ch.readOnly, 'write grant synced');
			await barrier();
			expect(updateCountsByDoc.get(name) || 0).toBe(0);
			expect(readAuthorityRoot(name)).toEqual({ folder: { k: 'server' } });
			expect(map.toJSON()).toEqual({ folder: { k: 'server' } });

			// Stale handles stay detached; fresh nested handle uploads cleanly.
			folder.set('stale1', 1);
			folder2.set('stale2', 2);
			await barrier();
			expect(updateCountsByDoc.get(name) || 0).toBe(0);

			map.get('folder').set('afterGrant', 'saved');
			await waitUntil(() => readAuthorityRoot(name).folder?.afterGrant === 'saved', 'legitimate nested write landed');
			expect(updateCountsByDoc.get(name) || 0).toBe(1);
		} finally {
			syncHooksByDoc.delete(name);
			ch.destroy();
			await waitUntil(() => authority.refs(name) === 1, 'nested-ro close');
			authority.release(name);
		}

		// Negative regression check: malformed initial snapshot preserves offline draft over live socket.
		const malName = `malformed-init-${gc}`;
		const malTopic = CRDT_TOPIC_PREFIX + malName;
		client.setTopicManaged(malTopic);
		await authority.acquire(malName);
		const malSeed = new Y.Doc();
		malSeed.getMap('root').set('server', 1);
		authority.applyUpdate(malName, Y.encodeStateAsUpdate(malSeed));
		malSeed.destroy();

		let firstMalformed = true;
		syncHooksByDoc.set(malName, () => {
			if (firstMalformed) {
				firstMalformed = false;
				return { write: false, omitDiff: true };
			}
			return { write: true };
		});

		const malCh = createCrdtChannel({ transport: makeTransport('normal', malName), gc, reconcileIntervalMs: 0 });
		const malMap = malCh.map();
		malMap.set('offlineDraft', 'keep-me');
		malCh.onState(notify);
		try {
			await waitUntil(() => malCh.degraded && !malCh.synced, 'malformed initial snapshot degraded');
			expect(malMap.toJSON()).toEqual({ offlineDraft: 'keep-me' });
			malCh.resync();
			await waitUntil(() => malCh.synced && !malCh.degraded && !malCh.readOnly, 'recovered writable after malformed initial');
			await waitUntil(() => readAuthorityRoot(malName).offlineDraft === 'keep-me', 'offline draft uploaded');
			expect(readAuthorityRoot(malName)).toEqual({ server: 1, offlineDraft: 'keep-me' });
		} finally {
			syncHooksByDoc.delete(malName);
			malCh.destroy();
			await waitUntil(() => authority.refs(malName) === 1, 'malformed-init close');
			authority.release(malName);
		}
	});
});
