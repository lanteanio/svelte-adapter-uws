// Client-side tests for createCrdtChannel: the sync-on-open two-way
// state-vector exchange (server diff applied, offline edits uploaded), local
// write forwarding with origin tagging (no echo), the binary sink path and
// the JSON-envelope path converging on one apply, pre-sync frame buffering,
// the pending-structs loss detector, read-only enforcement, facet change
// notifications, and teardown. The transport is injected (scripted sync
// replies, recorded uploads); inbound frames are driven through the singleton
// connection's mocked socket, the same harness shape as smooth-channel.test.js.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';
import { countMoves, movesDuring } from './helpers/struct-moves.js';

class MockWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor(url) {
		this.url = url;
		this.readyState = MockWebSocket.CONNECTING;
		this._sent = [];
		this.binaryType = 'blob';
		MockWebSocket._last = this;
		queueMicrotask(() => {
			if (this.readyState === MockWebSocket.CONNECTING) {
				this.readyState = MockWebSocket.OPEN;
				this.onmessage?.({ data: '{"type":"welcome","wireRevision":1,"sessionId":"test"}' });
			}
		});
	}
	send(data) {
		this._sent.push(data);
	}
	close(code = 1000, reason = '') {
		this.readyState = MockWebSocket.CLOSED;
		this.onclose?.({ code, reason });
	}
	emit(obj) {
		this.onmessage?.({ data: JSON.stringify(obj) });
	}
	emitBinary(frame) {
		const buf = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
		this.onmessage?.({ data: buf });
	}
}

globalThis.WebSocket = /** @type {any} */ (MockWebSocket);
globalThis.window = /** @type {any} */ ({ location: { protocol: 'http:', host: 'localhost:5173' } });

const clientModule = await import('../src/client.js');
const { createCrdtChannel } = await import('../src/plugins/crdt/channel.js');
const {
	encodeCrdt,
	CRDT_SCHEMA_VERSION,
	CRDT_INGRESS_KIND,
	CRDT_INGRESS_SCHEMA_VERSION,
	decodeCrdtIngressUpdate
} = await import('../src/plugins/crdt/codec.js');
const { CRDT_TOPIC_PREFIX } = await import('../src/plugins/crdt/client.js');
const { createCrdtAuthority } = await import('../src/plugins/crdt/replica.js');
const { buildBinaryFrame, parseBinaryFrame } = await import('../src/runtime/wire.js');

const flush = (ms = 15) => new Promise((r) => setTimeout(r, ms));

let topicCounter = 0;

/**
 * A scripted server: a real Y.Doc replica behind a canned transport. The sync
 * reply carries the missing-structs diff against the client's vector plus the
 * server's own vector, exactly the live wire contract.
 */
function makeServer(overrides = {}) {
	const name = 'doc-' + topicCounter++;
	const doc = new Y.Doc();
	const s = {
		name,
		doc,
		uploads: [],
		syncs: [],
		closed: 0,
		closedMountIds: [],
		access: { read: true, write: true, comment: false },
		transport: {
			sendUpdate(bytes) {
				s.uploads.push(bytes);
				Y.applyUpdate(doc, new Uint8Array(bytes));
			},
			sync(sv, mountId) {
				s.syncs.push(sv);
				if (overrides.sync) return overrides.sync(sv, mountId);
				return Promise.resolve({
					topic: name,
					access: s.access,
					diff: Array.from(Y.encodeStateAsUpdate(doc, new Uint8Array(sv))),
					sv: Array.from(Y.encodeStateVector(doc))
				});
			},
			close(mountId) {
				s.closed++;
				s.closedMountIds.push(mountId);
			}
		}
	};
	return s;
}

const wire = (s) => CRDT_TOPIC_PREFIX + s.name;

/** Encode one update as a binary crdt frame for a known wire id. */
function crdtFrame(wireId, bytes, seq = 1) {
	const payload = encodeCrdt('crdt', { op: 'update', bytes });
	return buildBinaryFrame(CRDT_SCHEMA_VERSION, wireId, seq, payload);
}

/** Capture the incremental update for one transaction on a doc. */
function captureUpdate(doc, fn) {
	let update = null;
	const grab = (u) => { update = u; };
	doc.on('update', grab);
	doc.transact(fn);
	doc.off('update', grab);
	return update;
}

beforeEach(async () => {
	try {
		clientModule.connect().close();
	} catch {
		/* no singleton yet */
	}
	MockWebSocket._last = null;
	await flush(2);
	// Intentional close requires an explicit new connection.
	clientModule.connect();
});

describe('option validation', () => {
	it('rejects a missing or malformed transport', () => {
		expect(() => createCrdtChannel()).toThrow('options object');
		expect(() => createCrdtChannel({})).toThrow('transport');
		expect(() => createCrdtChannel({ transport: { sendUpdate() {} } })).toThrow('transport');
	});
});

describe('sync lifecycle', () => {
	it('syncs on open, applies the server diff, binds the topic, surfaces access', async () => {
		const s = makeServer();
		s.doc.getMap('root').set('title', 'hello');
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		expect(s.syncs.length).toBe(1);
		expect(ch.topic).toBe(wire(s));
		expect(ch.synced).toBe(true);
		expect(ch.degraded).toBe(false);
		expect(ch.access).toEqual({ read: true, write: true, comment: false });
		expect(ch.readOnly).toBe(false);
		expect(ch.map().get('title')).toBe('hello');
		ch.destroy();
	});

	it.each([
		['v2 bytes without a format', Y.encodeStateAsUpdateV2, undefined],
		['v2 bytes as format 1', Y.encodeStateAsUpdateV2, 1],
		['v1 bytes as format 2', Y.encodeStateAsUpdate, 2]
	])('refuses %s instead of showing an empty document', async (_name, encode, format) => {
		const s = makeServer();
		s.doc.getText('t').insert(0, 'the whole document');
		s.doc.getMap('root').set('title', 'hello');
		let named = format;
		s.transport.sync = async () => ({ topic: s.name, access: s.access, format: named, diff: encode(s.doc), sv: Y.encodeStateVector(s.doc) });
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		expect(ch.synced).toBe(false);
		expect(ch.degraded).toBe(true);
		named = encode === Y.encodeStateAsUpdateV2 ? 2 : 1;
		ch.resync();
		await flush();
		expect(ch.synced).toBe(true);
		expect(ch.text('t').toString()).toBe('the whole document');
		expect(s.uploads).toHaveLength(0);
		ch.destroy();
	});

	it.each([['no diff', null], ['an empty diff', Uint8Array.of(0, 0)]])('accepts an answer with %s and a newer state vector', async (_name, diff) => {
		const s = makeServer();
		s.doc.getMap('root').set('title', 'set after the diff was made');
		s.transport.sync = async () => ({ topic: s.name, access: s.access, diff, sv: Y.encodeStateVector(s.doc) });
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		expect(ch.synced).toBe(true);
		expect(ch.degraded).toBe(false);
		ch.destroy();
	});

	describe.each([['a server that knows only Yjs', false], ['an authority', true]])('deletions, which no state vector covers, with %s', (_name, real) => {
		/** A document with deletions by two editors, and a synced channel. */
		async function open({ format = 1, edits = 60 } = {}) {
			const s = makeServer();
			for (const id of [7, 9]) {
				s.doc.clientID = id;
				for (let i = 0; i < edits; i++) s.doc.getText('t').insert(i, 'x');
				for (let i = 0; i < edits * 2 / 3; i++) s.doc.getText('t').delete(i, 1);
			}
			s.diffs = [];
			s.transport.sync = async (sv) => {
				s.syncs.push(sv);
				let answer;
				if (real) {
					const authority = createCrdtAuthority({ persist: { load: () => Y.encodeStateAsUpdate(s.doc) } });
					await authority.acquire('d');
					answer = authority.answerSync('d', sv, format === 2);
					authority.destroy();
				} else {
					const v2 = format === 2 && sv.length === 1;
					answer = { format: v2 ? 2 : 1, diff: (v2 ? Y.encodeStateAsUpdateV2 : Y.encodeStateAsUpdate)(s.doc, new Uint8Array(sv)) };
				}
				s.diffs.push(answer.diff.length);
				return { topic: s.name, access: s.access, ...answer, sv: Y.encodeStateVector(s.doc) };
			};
			const ch = createCrdtChannel({ transport: s.transport });
			const exchange = async () => { ch.resync(); await flush(); expect(ch.synced).toBe(true); };
			await flush();
			expect(ch.synced).toBe(true);
			return { s, ch, exchange };
		}
		const text = (s) => s.doc.getText('t').toString();
		const all = (s) => Y.encodeStateAsUpdate(s.doc, Y.encodeStateVector(s.doc)).length;

		it.each([1, 2])('uploads nothing for a document nobody changed, first answer in format %s', async (format) => {
			const { s, ch, exchange } = await open({ format });
			await exchange();
			await exchange();
			expect(all(s)).toBeGreaterThan(32);
			expect(s.diffs.slice(1)).toEqual(real ? [0, 0] : [all(s), all(s)]);
			expect(s.uploads).toHaveLength(0);
			ch.destroy();
		});

		it('sends the plain state vector when the deletions are short', async () => {
			const { s, ch, exchange } = await open({ edits: 6 });
			await exchange();
			expect(s.syncs[1]).toEqual(Array.from(Y.encodeStateVector(s.doc)));
			expect(s.diffs[1]).toBe(all(s));
			expect(s.uploads).toHaveLength(0);
			ch.destroy();
		});

		it('gets a deletion whose frame got lost', async () => {
			const { s, ch, exchange } = await open();
			s.doc.getText('t').delete(0, 5);
			await exchange();
			expect(ch.text('t').toString()).toBe(text(s));
			await exchange();
			expect(s.diffs[2]).toBe(real ? 0 : all(s));
			expect(s.uploads).toHaveLength(0);
			ch.destroy();
		});

		it('uploads nothing after edits of others in a document without deletions', async () => {
			const { s, ch, exchange } = await open({ edits: 0 });
			for (let i = 0; i < 2; i++) {
				s.doc.getText('t').insert(0, 'more');
				await exchange();
			}
			expect(ch.text('t').toString()).toBe('moremore');
			expect(s.uploads).toHaveLength(0);
			ch.destroy();
		});

		it('gets the edits of a writer who takes the id that names the deletions, once', async () => {
			const { s, ch, exchange } = await open();
			await exchange();
			const id = Math.max(...Y.decodeStateVector(Uint8Array.from(s.syncs[1])).keys());
			expect(id).toBeGreaterThanOrEqual(2 ** 52);
			s.doc.clientID = id;
			for (let i = 0; i < 2; i++) {
				s.doc.getText('t').insert(0, 'more'.repeat(1000));
				await exchange();
				expect(ch.text('t').toString()).toBe(text(s));
			}
			// Only the saving is gone: the deletions come down, the text does not.
			s.uploads.length = 0;
			await exchange();
			expect(s.diffs.at(-1)).toBe(all(s));
			expect(s.uploads).toHaveLength(0);
			ch.destroy();
		});

		it('uploads a deletion made while the server answers and lost on the way', async () => {
			const { s, ch, exchange } = await open();
			const { sendUpdate, sync } = s.transport;
			s.transport.sync = async (sv) => {
				const reply = await sync(sv);
				s.transport.sendUpdate = () => {};
				ch.text('t').delete(0, 1);
				s.transport.sendUpdate = sendUpdate;
				return reply;
			};
			await exchange();
			expect(s.uploads).toHaveLength(1);
			expect(text(s)).toBe(ch.text('t').toString());
			ch.destroy();
		});

		it('uploads a deletion that got lost on the way, once', async () => {
			const { s, ch, exchange } = await open();
			const { sendUpdate } = s.transport;
			s.transport.sendUpdate = () => {};
			ch.text('t').delete(0, 1);
			s.transport.sendUpdate = sendUpdate;
			expect(text(s)).not.toBe(ch.text('t').toString());
			await exchange();
			expect(s.uploads).toHaveLength(1);
			expect(text(s)).toBe(ch.text('t').toString());
			await exchange();
			expect(s.uploads).toHaveLength(1);
			ch.destroy();
		});

		it('gives a deletion of somebody else back to a server that lost it', async () => {
			const { s, ch, exchange } = await open();
			const before = Y.encodeStateAsUpdate(s.doc);
			s.doc.getText('t').delete(0, 5);
			await exchange();
			expect(s.uploads).toHaveLength(0);
			s.doc = new Y.Doc();
			Y.applyUpdate(s.doc, before);
			s.transport.sendUpdate = (bytes) => { s.uploads.push(bytes); Y.applyUpdate(s.doc, new Uint8Array(bytes)); };
			await exchange();
			expect(s.uploads).toHaveLength(1);
			expect(text(s)).toBe(ch.text('t').toString());
			ch.destroy();
		});

		it('uploads what a callback deletes during the first answer', async () => {
			const s = makeServer();
			s.doc.getText('t').insert(0, 'one two');
			const ch = createCrdtChannel({ transport: s.transport });
			const t = ch.text('t');
			const off = t.onChange(() => { off(); t.delete(0, 4); });
			await flush();
			expect(t.toString()).toBe('two');
			expect(text(s)).toBe('two');
			ch.destroy();
		});
	});

	it.each([
		['an edit', 'buffered', (t) => t.insert(7, 'edit')],
		['a deletion', 'buffered', (t) => t.delete(3, 4)],
		['an edit', 'waiting for a lost one', (t) => t.insert(7, 'edit')],
		['a deletion', 'waiting for a lost edit', (t) => t.delete(3, 4)]
	])('gives %s that was %s back to a server that restarted without it', async (_what, how, change) => {
		const s = makeServer(), peer = new Y.Doc(), text = peer.getText('t'), waits = how !== 'buffered';
		const stored = captureUpdate(peer, () => text.insert(0, 'stored '));
		const frame = captureUpdate(peer, () => change(text));
		const { sync } = s.transport, restarted = Promise.withResolvers();
		s.transport.sync = async (sv) => {
			if (!waits) await restarted.promise;
			return sync(sv);
		};
		const ch = createCrdtChannel({ transport: s.transport });
		await flush(2);
		expect(ch.synced).toBe(waits);
		MockWebSocket._last.emit({ type: 'wire-id', topic: wire(s), id: 3 });
		MockWebSocket._last.emitBinary(crdtFrame(3, frame));
		Y.applyUpdate(s.doc, stored);
		restarted.resolve();
		if (waits) ch.resync();
		await flush();
		expect(s.syncs).toHaveLength(waits ? 2 : 1);
		expect(ch.text('t').toString()).toBe(text.toString());
		expect(s.doc.getText('t').toString()).toBe(text.toString());
		ch.destroy();
	});

	it('uploads pre-sync local edits as one diff (the offline flush)', async () => {
		const s = makeServer();
		s.doc.getMap('root').set('server', 1);
		const ch = createCrdtChannel({ transport: s.transport });
		// Edit before the first sync resolves: no individual frame may be
		// sent; the sync exchange uploads everything the server lacks.
		ch.map().set('local', 2);
		await flush();
		expect(ch.map().get('server')).toBe(1);
		expect(s.doc.getMap('root').get('local')).toBe(2);
		expect(s.uploads.length).toBe(1); // exactly the one merged exchange blob
		ch.destroy();
	});

	it.each([
		['when an answer confirms it', async (s, ch) => {
			ch.resync();
			await vi.waitFor(() => expect(s.syncs).toHaveLength(2));
		}],
		['when the document is replaced', async (s, ch) => {
			s.access = { read: true, write: false, comment: false };
			ch.resync();
			await vi.waitFor(() => expect(ch.readOnly && ch.synced).toBe(true));
		}],
		['when the connection is gone', () => MockWebSocket._last.close()]
	])('lets go of the bytes of an upload %s', async (_name, settle) => {
		setFlagsFromString('--expose-gc');
		const gc = runInNewContext('gc');
		const buffers = async () => {
			await flush();
			gc();
			gc();
			return process.memoryUsage().arrayBuffers;
		};
		const s = makeServer();
		const before = await buffers();
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		ch.text('t').insert(0, 'x'.repeat(2_000_000));
		await vi.waitFor(() => expect(s.uploads).toHaveLength(1));
		// Until then it is there to compare with the next answer.
		expect(await buffers() - before).toBeGreaterThan(1_900_000);
		await settle(s, ch);
		expect(await buffers() - before).toBeLessThan(500_000);
		ch.destroy();
	});

	it('skips the upload entirely when the server lacks nothing', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		expect(s.uploads.length).toBe(0); // empty diff is not sent
		ch.destroy();
	});

	it('reports degraded on a failed sync and recovers on the next resync', async () => {
		let fail = true;
		const s = makeServer({
			sync(sv) {
				if (fail) return Promise.reject(new Error('boom'));
				return Promise.resolve({
					topic: s.name,
					access: s.access,
					diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))),
					sv: Array.from(Y.encodeStateVector(s.doc))
				});
			}
		});
		const states = [];
		const ch = createCrdtChannel({ transport: s.transport });
		ch.onState((st) => states.push({ ...st }));
		await flush();
		expect(ch.degraded).toBe(true);
		expect(ch.synced).toBe(false);
		fail = false;
		ch.resync();
		await flush();
		expect(ch.degraded).toBe(false);
		expect(ch.synced).toBe(true);
		expect(states.some((st) => st.degraded)).toBe(true);
		expect(states[states.length - 1]).toMatchObject({ synced: true, degraded: false });
		ch.destroy();
	});

	/** A page that a test hides with `emit(true)` and shows with `emit(false)`. */
	function mockPage() {
		const listeners = new Map();
		let hidden = false;
		const previousDocument = globalThis.document;
		globalThis.document = /** @type {any} */ ({
			get hidden() { return hidden; },
			addEventListener(type, fn) {
				if (!listeners.has(type)) listeners.set(type, new Set());
				listeners.get(type).add(fn);
			},
			removeEventListener(type, fn) { listeners.get(type)?.delete(fn); }
		});
		return {
			emit(next) {
				hidden = next;
				for (const fn of [...(listeners.get('visibilitychange') || [])]) fn();
			},
			restore() {
				if (previousDocument === undefined) delete globalThis.document;
				else globalThis.document = previousDocument;
			}
		};
	}

	it('sends the parts of a large upload while the page is hidden', async () => {
		const page = mockPage();
		clientModule.connect().close();
		await flush(2);
		clientModule.connect();
		const s = makeServer();
		const { sync } = s.transport, synced = [];
		s.transport.sync = async (sv) => {
			// Hidden from the second part on.
			if (s.uploads.length === 2) page.emit(true);
			synced.push(ch.synced);
			return { ...await sync(sv), maxUpdateBytes: 1000 };
		};
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		try {
			for (let i = 0; i < 20; i++) ch.text('t').insert(0, String(i % 10).repeat(500));
			await vi.waitFor(() => expect(ch.synced).toBe(true));
			expect(synced).not.toContain(true);
			expect(s.uploads).toHaveLength(20);
			expect(s.doc.getText('t').toString()).toBe(ch.text('t').toString());
			ch.text('t').insert(0, 'hidden');
			expect(s.uploads).toHaveLength(21);
			page.emit(false);
			await flush();
			expect(s.syncs).toHaveLength(20);
		} finally {
			ch.destroy();
			page.restore();
		}
	});

	it('sends a part again that got lost while the page is hidden', async () => {
		const page = mockPage();
		clientModule.connect().close();
		await flush(2);
		clientModule.connect();
		const s = makeServer();
		const { sync, sendUpdate } = s.transport;
		let sent = 0;
		s.transport.sync = async (sv) => ({ ...await sync(sv), maxUpdateBytes: 1000 });
		s.transport.sendUpdate = (bytes) => {
			if (++sent === 2) page.emit(true);
			if (sent !== 3) sendUpdate(bytes);
		};
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		try {
			for (let i = 0; i < 6; i++) ch.text('t').insert(0, String(i).repeat(500));
			await vi.waitFor(() => expect(ch.synced).toBe(true), 3000);
			expect(sent).toBe(7);
			expect(s.doc.getText('t').toString()).toBe(ch.text('t').toString());
		} finally {
			ch.destroy();
			page.restore();
		}
	});

	it('sends no part twice on a line so slow that the questions behind it time out', async () => {
		const s = makeServer();
		const { sync, sendUpdate } = s.transport;
		const after = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
		let line = Promise.resolve(), timeouts = 0;
		s.transport.sendUpdate = (bytes) => { line = line.then(() => after(1500)).then(() => sendUpdate(bytes)); };
		s.transport.sync = (sv) => Promise.race([
			line.then(() => sync(sv)).then((reply) => ({ ...reply, maxUpdateBytes: 1000 })),
			after(200).then(() => { timeouts++; throw new Error('timeout'); })
		]);
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		for (let i = 0; i < 3; i++) ch.text('t').insert(0, String(i).repeat(600));
		await vi.waitFor(() => expect(s.doc.getText('t').toString()).toBe(ch.text('t').toString()), 9000);
		expect(s.uploads).toHaveLength(3);
		expect(timeouts).toBeGreaterThan(3);
		ch.destroy();
	}, 12_000);

	it('sends what is typed after a late answer to a connection that is gone', async () => {
		const s = makeServer();
		const { sync } = s.transport, waiting = [];
		let late = true;
		s.transport.sync = async (sv) => {
			if (late) await new Promise((resolve) => { waiting.push(resolve); });
			return { ...await sync(sv), maxUpdateBytes: 1000 };
		};
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		const type = () => { for (let i = 0; i < 4; i++) ch.text('t').insert(ch.text('t').length, String(i).repeat(500)); };
		await vi.waitFor(() => expect(waiting).toHaveLength(1));
		type();
		clientModule.connect().close();
		await flush(2);
		clientModule.connect();
		await vi.waitFor(() => expect(waiting).toHaveLength(2));
		waiting[0]();
		await flush();
		expect(ch.synced).toBe(false);
		type();
		late = false;
		waiting[1]();
		await vi.waitFor(() => expect(ch.synced).toBe(true));
		expect(s.doc.getText('t').toString()).toBe(ch.text('t').toString());
		ch.destroy();
	});

	it('leaves no hole between its edits for a server that loses the document', async () => {
		let doc = new Y.Doc(), dropNext = false, restartAfterNext = false, restart = false;
		const ch = createCrdtChannel({
			reconcileIntervalMs: 0,
			transport: {
				sendUpdate(bytes) {
					if (!dropNext) Y.applyUpdate(doc, Uint8Array.from(bytes));
					dropNext = false;
					restart = restartAfterNext;
					restartAfterNext = false;
				},
				async sync(sv) {
					if (restart) doc = new Y.Doc();
					restart = false;
					return { topic: 'holes', access: { read: true, write: true }, diff: Y.encodeStateAsUpdate(doc, Uint8Array.from(sv)), sv: Y.encodeStateVector(doc), maxUpdateBytes: 1000 };
				}
			}
		});
		await vi.waitFor(() => expect(ch.synced).toBe(true));
		const text = ch.text('t');
		text.insert(0, 'abc');
		dropNext = true;
		text.delete(1, 1);
		// After so many the channel makes one edit of the lost one and its neighbours.
		for (let i = 0; i < 1022; i++) text.insert(text.length, String(i % 10));
		expect(doc.getText('t').toString()).toBe('ab' + text.toString().slice(1));
		clientModule.connect().close();
		await flush(2);
		// Small enough to go up in one part with the edit from above.
		for (let i = 0; i < 4; i++) text.insert(text.length, String(i).repeat(400));
		// That part arrives. Then the server starts from nothing.
		restartAfterNext = true;
		clientModule.connect();
		await vi.waitFor(() => expect(ch.synced).toBe(true), 4000);
		expect(doc.getText('t').toString()).toBe(text.toString());
		ch.destroy();
	});

	it('reads the deletes of an answer once, however many edits wait for it', async () => {
		const reads = [];
		for (const count of [1, 100]) {
			const s = makeServer();
			const { sync } = s.transport;
			s.doc.getText('t').insert(0, 'ab'.repeat(500));
			s.doc.transact(() => { for (let i = 400; i > 0; i--) s.doc.getText('t').delete(i * 2 - 1, 1); });
			let read = 0;
			s.transport.sync = async (sv) => {
				const reply = await sync(sv), diff = Uint8Array.from(reply.diff), { length } = diff;
				// Yjs asks for the length with every number it reads.
				Object.defineProperty(diff, 'length', { get() { read++; return length; } });
				return { ...reply, diff, maxUpdateBytes: 262144 };
			};
			const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
			await vi.waitFor(() => expect(ch.synced).toBe(true));
			clientModule.connect().close();
			for (let i = 0; i < count; i++) ch.text('t').delete(ch.text('t').length - 1, 1);
			read = 0;
			clientModule.connect();
			await vi.waitFor(() => expect(ch.synced).toBe(true));
			expect(s.doc.getText('t').toString()).toBe(ch.text('t').toString());
			reads.push(read);
			ch.destroy();
		}
		expect(reads[0]).toBeGreaterThan(400);
		expect(reads[1]).toBeLessThan(reads[0] * 2);
	});

	it('heals pending and degraded state on refocus but skips a healthy exchange', async () => {
		const { emit, restore } = mockPage();
		clientModule.connect().close();
		await flush(2);
		clientModule.connect();
		const s = makeServer();
		let failNext = false;
		const sync = s.transport.sync;
		s.transport.sync = sv => {
			if (failNext) {
				s.syncs.push(sv);
				failNext = false;
				return Promise.reject(new Error('transient'));
			}
			return sync(sv);
		};
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		try {
			await flush();
			expect(s.syncs).toHaveLength(1);
			emit(true);
			expect(ch.synced).toBe(true);
			emit(false);
			await flush();
			expect(s.syncs).toHaveLength(1);

			emit(true);
			const peer = new Y.Doc();
			Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.doc));
			const u1 = captureUpdate(peer, () => peer.getMap('root').set('pending-refocus', 1));
			const u2 = captureUpdate(peer, () => peer.getMap('root').set('pending-refocus', 2));
			Y.applyUpdate(s.doc, u1);
			Y.applyUpdate(s.doc, u2);
			MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: Array.from(u2) } });
			await flush(2);
			expect(ch.map().get('pending-refocus')).toBeUndefined();
			expect(s.syncs).toHaveLength(1);
			emit(false);
			await flush();
			expect(s.syncs).toHaveLength(2);
			expect(ch.map().get('pending-refocus')).toBe(2);

			failNext = true;
			ch.resync();
			await flush();
			expect(ch.degraded).toBe(true);
			expect(s.syncs).toHaveLength(3);
			emit(true);
			emit(false);
			await flush();
			expect(ch.degraded).toBe(false);
			expect(ch.synced).toBe(true);
			expect(s.syncs).toHaveLength(4);

			// The server lacks the first of these two as well. Asked once, then not at every return.
			const other = new Y.Doc();
			captureUpdate(other, () => other.getMap('root').set('never', 1));
			const orphan = captureUpdate(other, () => other.getMap('root').set('never', 2));
			Y.applyUpdate(s.doc, orphan);
			MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: Array.from(orphan) } });
			for (let i = 0; i < 3; i++) {
				emit(true);
				emit(false);
				await flush();
				expect(s.syncs).toHaveLength(5);
			}
		} finally {
			ch.destroy();
			restore();
		}
	});

	it('dedupes a second resync while one is in flight, and re-fires after it settles', async () => {
		let hang = false;
		let resolveHang;
		const s = makeServer({
			sync(sv) {
				if (hang) return new Promise((r) => { resolveHang = r; });
				return Promise.resolve({
					topic: s.name,
					access: s.access,
					diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))),
					sv: Array.from(Y.encodeStateVector(s.doc))
				});
			}
		});
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		expect(s.syncs.length).toBe(1); // the open sync
		// A manual resync issues sync #2 (which hangs); a second resync while
		// it is in flight on the same connection is deduped, NOT a third call.
		hang = true;
		ch.resync();
		ch.resync();
		await flush();
		expect(s.syncs.length).toBe(2);
		// Settling the in-flight sync clears the per-generation guard, so the
		// next resync fires again - the channel is never wedged behind a
		// completed (or slow) request.
		hang = false;
		resolveHang({ topic: s.name, access: s.access, diff: [], sv: [] });
		await flush();
		ch.resync();
		await flush();
		expect(s.syncs.length).toBe(3);
		ch.destroy();
	});
});

describe('steady state', () => {
	it('forwards each local transaction upstream and never echoes a remote apply', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const before = s.uploads.length;
		ch.map().set('a', 1);
		expect(s.uploads.length).toBe(before + 1);
		expect(s.doc.getMap('root').get('a')).toBe(1);

		// A remote update applies to the local replica but is NOT re-sent.
		MockWebSocket._last.emit({ type: 'wire-id', topic: wire(s), id: 9 });
		const peer = new Y.Doc();
		Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.doc));
		const u = captureUpdate(peer, () => peer.getMap('root').set('b', 2));
		const sent = s.uploads.length;
		MockWebSocket._last.emitBinary(crdtFrame(9, u));
		await flush(2);
		expect(ch.map().get('b')).toBe(2);
		expect(s.uploads.length).toBe(sent);
		ch.destroy();
	});

	it('applies the JSON envelope path identically (poisoned/non-binary tier)', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const peer = new Y.Doc();
		const u = captureUpdate(peer, () => peer.getMap('root').set('via-json', true));
		MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: Array.from(u) } });
		await flush(2);
		expect(ch.map().get('via-json')).toBe(true);
		ch.destroy();
	});

	it('batches transact() mutations into one wire update', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const before = s.uploads.length;
		const m = ch.map();
		ch.transact(() => {
			m.set('x', 1);
			m.set('y', 2);
		});
		expect(s.uploads.length).toBe(before + 1);
		expect(s.doc.getMap('root').toJSON()).toMatchObject({ x: 1, y: 2 });
		ch.destroy();
	});

	it('buffers frames that race the first sync and replays only its own topic', async () => {
		let release;
		const s = makeServer({
			sync(sv) {
				return new Promise((resolve) => {
					release = () =>
						resolve({
							topic: s.name,
							access: s.access,
							diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))),
							sv: Array.from(Y.encodeStateVector(s.doc))
						});
				});
			}
		});
		const ch = createCrdtChannel({ transport: s.transport });
		await flush(2); // sync now in flight, topic unknown
		// A frame for OUR topic and one for a stranger topic arrive early.
		MockWebSocket._last.emit({ type: 'wire-id', topic: wire(s), id: 3 });
		MockWebSocket._last.emit({ type: 'wire-id', topic: CRDT_TOPIC_PREFIX + 'stranger', id: 4 });
		const peer = new Y.Doc();
		const mine = captureUpdate(peer, () => peer.getMap('root').set('early', 'yes'));
		const strangerDoc = new Y.Doc();
		const strangers = captureUpdate(strangerDoc, () => strangerDoc.getMap('root').set('not-ours', 1));
		MockWebSocket._last.emitBinary(crdtFrame(3, mine));
		MockWebSocket._last.emitBinary(crdtFrame(4, strangers));
		release();
		await flush();
		expect(ch.map().get('early')).toBe('yes');
		expect(ch.map().get('not-ours')).toBe(undefined);
		ch.destroy();
	});

	it('detects a dependency gap (lost frame) and resyncs', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		expect(s.syncs.length).toBe(1);
		MockWebSocket._last.emit({ type: 'wire-id', topic: wire(s), id: 5 });
		// Two sequential edits from one peer; deliver only the SECOND - its
		// dependency is missing, so the channel must schedule a resync.
		const peer = new Y.Doc();
		Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.doc));
		const u1 = captureUpdate(peer, () => peer.getMap('root').set('step', 1));
		const u2 = captureUpdate(peer, () => peer.getMap('root').set('step', 2));
		Y.applyUpdate(s.doc, u1);
		Y.applyUpdate(s.doc, u2);
		MockWebSocket._last.emitBinary(crdtFrame(5, u2, 2));
		await flush(2);
		expect(ch.map().get('step')).toBe(undefined); // pending, not applied
		await flush(300); // past the pending-resync debounce
		expect(s.syncs.length).toBe(2);
		expect(ch.map().get('step')).toBe(2); // the sync diff healed the gap
		ch.destroy();
	});
});

describe('a gap the server cannot fill', () => {
	/** Two edits of one client, the second on top of the first. @param {(root: Y.Map<any>) => void} first @param {(root: Y.Map<any>) => void} second */
	const pair = (first, second) => {
		const peer = new Y.Doc();
		return [first, second].map((edit) => captureUpdate(peer, () => edit(peer.getMap('root'))));
	};
	const send = (s, update) => MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: Array.from(update) } });
	const kinds = [
		['an edit', () => pair((root) => root.set('late', 'secret'), (root) => root.set('late', 'secret 2')), 'secret 2'],
		['a delete', () => pair((root) => root.set('late', 'secret'), (root) => root.delete('late')), undefined]
	];
	let warnings;
	beforeEach(() => {
		warnings = [];
		vi.spyOn(console, 'warn').mockImplementation((line) => { warnings.push(line); });
	});
	afterEach(() => { vi.restoreAllMocks(); });

	it.each(kinds)('asks once for %s without its predecessor, reports it once, and heals when it comes', async (_, edits, healed) => {
		const s = makeServer();
		const [lost, waits] = edits();
		Y.applyUpdate(s.doc, waits);
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		try {
			await flush(600);
			expect(s.syncs).toHaveLength(1);
			// Somebody else goes on typing. Each frame leaves the same gap.
			for (let i = 0; i < 3; i++) {
				const typed = captureUpdate(s.doc, () => s.doc.getMap('root').set('typed', i));
				send(s, typed);
				await flush(300);
				expect(ch.map().get('typed')).toBe(i);
			}
			expect(s.syncs).toHaveLength(1);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain('event=client.crdt.gap');
			expect(warnings[0]).toContain(JSON.stringify({ topic: wire(s) }));
			expect(warnings[0]).not.toContain('secret');

			send(s, lost);
			await flush(2);
			expect(ch.map().get('late')).toBe(healed);
			await flush(300);
			expect(s.syncs).toHaveLength(1);
			expect(warnings).toHaveLength(1);
		} finally {
			ch.destroy();
		}
	});

	it.each(kinds)('still asks at once for a frame that got lost beside %s', async (_, edits) => {
		const s = makeServer();
		Y.applyUpdate(s.doc, edits()[1]);
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		try {
			await flush(300);
			expect(s.syncs).toHaveLength(1);
			for (let round = 1; round <= 2; round++) {
				// The first frame of a new client is lost, then a later one of the same client.
				const updates = pair((root) => root.set('step' + round, 'first'), (root) => root.set('step' + round, 'second'));
				for (const update of updates) Y.applyUpdate(s.doc, update);
				send(s, updates[1]);
				await flush(300);
				expect(ch.map().get('step' + round)).toBe('second');
				expect(s.syncs).toHaveLength(1 + round);
			}
			for (let i = 0; i < 2; i++) {
				// And again for a client whose frames were lost before.
				captureUpdate(s.doc, () => s.doc.getMap('root').set('own', 'lost ' + i));
				send(s, captureUpdate(s.doc, () => s.doc.getMap('root').set('own', i)));
				await flush(300);
				expect(ch.map().get('own')).toBe(i);
				expect(s.syncs).toHaveLength(4 + i);
			}
		} finally {
			ch.destroy();
		}
	});

	it('asks at once when the edit reaches the server but its frame got lost, and not for edits on top of the gap', async () => {
		const s = makeServer();
		const peer = new Y.Doc();
		const root = peer.getMap('root');
		const [known, late] = ['known', 'late'].map((key) => captureUpdate(peer, () => root.set(key, 1)));
		const other = new Y.Doc();
		Y.applyUpdate(other, Y.encodeStateAsUpdate(peer));
		for (const update of [known, captureUpdate(other, () => other.getMap('root').set('late', 2))]) Y.applyUpdate(s.doc, update);
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		const edit = async (doc, key, value) => {
			const update = captureUpdate(doc, () => doc.getMap('root').set(key, value));
			Y.applyUpdate(s.doc, update);
			send(s, update);
			await flush(300);
		};
		try {
			await flush(300);
			expect(ch.map().toJSON()).toEqual({ known: 1 });
			// Every one of these also deletes the value before it, which waits as well.
			for (let i = 3; i < 6; i++) await edit(other, 'late', i);
			expect(s.syncs).toHaveLength(1);

			Y.applyUpdate(s.doc, late);
			await edit(peer, 'more', 1);
			expect(s.syncs).toHaveLength(2);
			expect(ch.map().toJSON()).toEqual({ known: 1, late: 5, more: 1 });
			await edit(peer, 'more', 2);
			expect(s.syncs).toHaveLength(2);
		} finally {
			ch.destroy();
		}
	});

	it('asks again when the frame got lost after the server had answered', async () => {
		let hold = null;
		const s = makeServer({
			sync(sv) {
				const reply = { topic: s.name, access: s.access, diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))), sv: Array.from(Y.encodeStateVector(s.doc)) };
				return hold ? hold.then(() => reply) : Promise.resolve(reply);
			}
		});
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		try {
			await flush();
			let answer;
			hold = new Promise((resolve) => { answer = resolve; });
			ch.resync();
			await flush(2);
			expect(s.syncs).toHaveLength(2);
			const [lost, later] = pair((root) => root.set('step', 1), (root) => root.set('step', 2));
			for (const update of [lost, later]) Y.applyUpdate(s.doc, update);
			send(s, later);
			await flush(2);
			hold = null;
			answer();
			await flush(300);
			expect(s.syncs).toHaveLength(3);
			expect(ch.map().get('step')).toBe(2);
			expect(warnings).toEqual([]);
		} finally {
			ch.destroy();
		}
	});

	it('asks at the interval of the background reconcile', async () => {
		const s = makeServer();
		Y.applyUpdate(s.doc, kinds[0][1]()[1]);
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 400 });
		try {
			await flush(1000);
			expect(s.syncs.length).toBeGreaterThanOrEqual(2);
			expect(s.syncs.length).toBeLessThanOrEqual(3);
		} finally {
			ch.destroy();
		}
	});
});

describe('read-only mounts', () => {
	it('throws on mutation, surfaces readOnly, and skips the sync upload', async () => {
		const s = makeServer();
		s.access = { read: true, write: false, comment: false };
		const ch = createCrdtChannel({ transport: s.transport });
		// a pre-sync local edit exists, but the reply says write: false - the
		// exchange must NOT upload it.
		ch.map().set('local', 1);
		await flush();
		expect(ch.readOnly).toBe(true);
		expect(s.uploads.length).toBe(0);
		expect(ch.map().has('local')).toBe(false);
		expect(() => ch.map().set('x', 1)).toThrow('read-only');
		expect(() => ch.array('list').push(1)).toThrow('read-only');
		expect(() => ch.text('t').insert(0, 'a')).toThrow('read-only');
		expect(() => ch.transact(() => {})).toThrow('read-only');
		ch.destroy();
	});

	it('restores a local deletion on downgrade, retaining frames that race the full snapshot', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport, gc: false });
		const map = ch.map();
		let mounted;
		ch.transact(tx => {
			mounted = tx.doc;
			map.set('confirmed', 1);
		});
		expect(mounted).toBeInstanceOf(Y.Doc);
		await flush();
		expect(s.doc.getMap('root').get('confirmed')).toBe(1);
		clientModule.connect().close();
		map.delete('confirmed');
		s.access.write = false;
		const exchange = s.transport.sync;
		let resume;
		s.transport.sync = async (sv, id) => {
			const reply = await exchange(sv, id);
			if (sv.length === 1) await new Promise(resolve => { resume = resolve; });
			return reply;
		};
		clientModule.connect();
		await flush();
		expect(ch.readOnly).toBe(true);
		expect(ch.synced).toBe(false);
		expect(s.syncs.at(-1)).toEqual([0]);
		const ws = MockWebSocket._last;
		const update = captureUpdate(s.doc, () => s.doc.getMap('root').set('live', 2));
		ws.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: [...update] } });
		resume();
		await flush();
		expect(map.toJSON()).toEqual({ confirmed: 1, live: 2 });
		expect(mounted.getMap('root').toJSON()).toEqual({ confirmed: 1, live: 2 });
		expect(s.uploads).toHaveLength(1);
		s.access.write = true;
		s.transport.sync = exchange;
		ch.resync();
		await flush();
		ch.transact(tx => {
			expect(tx.doc).toBe(mounted);
			map.set('later', 3);
		});
		expect(s.doc.getMap('root').toJSON()).toEqual({ confirmed: 1, live: 2, later: 3 });
		ch.destroy();
	});

	it.each([1, 2])('takes back what a callback edits while an answer in format %s corrects the document', async (format) => {
		const s = makeServer();
		s.doc.getMap('root').set('card', new Y.Map([['title', 'server']]));
		s.transport.sendUpdate = () => {};
		s.transport.sync = async (sv) => ({
			topic: s.name, access: s.access, format,
			diff: (format === 2 ? Y.encodeStateAsUpdateV2 : Y.encodeStateAsUpdate)(s.doc, new Uint8Array(sv)),
			sv: Y.encodeStateVector(s.doc)
		});
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const map = ch.map();
		const callback = vi.fn(() => map.get('card').set('title', 'edited by the callback'));
		s.access.write = false;
		map.set('rejected', 1);
		map.onChange(callback);
		ch.resync();
		await flush();
		expect(callback).toHaveBeenCalled();
		expect(ch.synced).toBe(true);
		expect(map.has('rejected')).toBe(false);
		expect(map.get('card').get('title')).toBe('server');
		ch.destroy();
	});

	it('refreshes text anchors when a correction preserves the displayed text', async () => {
		const s = makeServer();
		s.access.write = false;
		s.doc.getText('title').insert(0, 'first');
		const ch = createCrdtChannel({ transport: s.transport });
		const title = ch.text('title');
		title.insert(0, 'first');
		const anchor = title.anchorRange(1, 3);
		expect(title.resolveRange(anchor)).toEqual({ start: 1, end: 3 });
		const seen = [];
		title.onChange(() => seen.push(title.resolveRange(anchor)));
		await flush();
		expect(ch.synced && ch.readOnly).toBe(true);
		expect(title.toString()).toBe('first');
		expect(title.resolveRange(anchor)).toBeNull();
		expect(seen).toEqual([null]);
		ch.destroy();
	});

	it('forwards nested edits from the corrected document after write access returns', async () => {
		const s = makeServer();
		s.access.write = false;
		const folder = new Y.Map();
		s.doc.getMap('root').set('folder', folder);
		folder.set('list', new Y.Array());
		folder.get('list').push([new Y.Text('title')]);
		folder.set('attachment', new Y.Doc({ guid: 'attachment' }));
		const ch = createCrdtChannel({ transport: s.transport });
		const map = ch.map();
		let mounted;
		ch.transact(tx => {
			mounted = tx.doc;
			map.set('draft', 1);
		});
		await flush();
		expect(ch.synced && ch.readOnly).toBe(true);
		expect(map.has('draft')).toBe(false);
		expect(s.uploads).toHaveLength(0);
		s.access.write = true;
		ch.resync();
		await flush();
		const restored = map.get('folder');
		restored.set('done', true);
		expect(folder.get('done')).toBe(true);
		const list = restored.get('list');
		list.get(0).insert(5, '!');
		list.push(['append']);
		expect(folder.get('list').toJSON()).toEqual(['title!', 'append']);
		expect(s.uploads).toHaveLength(3);
		expect(mounted.getSubdocs().has(restored.get('attachment'))).toBe(true);
		ch.destroy();
	});

	it('keeps discarded nested handles detached after a write grant', async () => {
		const s = makeServer();
		s.access.write = false;
		const ch = createCrdtChannel({ transport: s.transport });
		const discarded = new Y.Map();
		ch.map().set('local', discarded);
		await flush();
		expect(ch.synced && ch.readOnly).toBe(true);
		s.access.write = true;
		ch.resync();
		await flush();
		discarded.set('stale', true);
		expect(s.uploads).toHaveLength(0);
		ch.map().set('live', true);
		expect(s.doc.getMap('root').toJSON()).toEqual({ live: true });
		ch.destroy();
	});

	it('accepts a complete server state vector in either client order', async () => {
		const s = makeServer();
		s.doc.clientID = 7;
		s.doc.getMap('root').set('one', 7);
		const peer = new Y.Doc();
		peer.clientID = 3;
		peer.getMap('root').set('two', 3);
		Y.applyUpdate(s.doc, Y.encodeStateAsUpdate(peer));
		peer.destroy();
		s.access.write = false;
		const exchange = s.transport.sync;
		s.transport.sync = async (sv, id) => ({
			...await exchange(sv, id),
			sv: Uint8Array.of(2, 3, 1, 7, 1)
		});
		const ch = createCrdtChannel({ transport: s.transport });
		const map = ch.map();
		map.set('draft', 1);
		await flush();
		expect(map.toJSON()).toEqual({ one: 7, two: 3 });
		expect(ch.synced && ch.readOnly).toBe(true);
		expect(ch.degraded).toBe(false);
		expect(s.uploads).toHaveLength(0);
		ch.destroy();
	});

	it.each(['missing', 'unnamed', 'partial', 'wrong vector', 'trailing bytes', 'invalid access'])('keeps the draft on a %s snapshot and retries', async problem => {
		const s = makeServer();
		const serverMap = s.doc.getMap('root');
		serverMap.set('accepted', 1);
		const basis = Y.encodeStateVector(s.doc);
		serverMap.set('other', 2);
		s.access.write = false;
		const exchange = s.transport.sync;
		s.transport.sync = async (sv, id) => {
			const reply = await exchange(sv, id);
			if (problem === 'missing') reply.diff = null;
			if (problem === 'unnamed') reply.topic = '';
			if (problem === 'invalid access') reply.access = { read: true, write: 0 };
			if (problem === 'wrong vector') reply.sv = basis;
			if (problem === 'trailing bytes') reply.sv.push(0);
			if (problem === 'partial') {
				reply.diff = Y.encodeStateAsUpdate(s.doc, basis);
				reply.sv = undefined;
			}
			return reply;
		};
		const ch = createCrdtChannel({ transport: s.transport });
		const map = ch.map();
		map.set('draft', 3);
		await flush();
		expect(ch.degraded).toBe(true);
		expect(ch.synced).toBe(false);
		expect(map.toJSON()).toEqual({ draft: 3 });
		s.transport.sync = exchange;
		s.access.write = true;
		ch.resync();
		await flush();
		expect(ch.synced).toBe(true);
		expect(serverMap.toJSON()).toEqual({ accepted: 1, other: 2, draft: 3 });
		expect(s.uploads).toHaveLength(1);
		ch.destroy();
	});

	it('honors unsubscribe and teardown during a correction', async () => {
		const s = makeServer();
		s.access.write = false;
		const ch = createCrdtChannel({ transport: s.transport });
		const map = ch.map();
		map.set('draft', 1);
		const calls = [];
		map.onChange(() => { calls.push('first'); stop(); });
		const stop = map.onChange(() => calls.push('removed'));
		map.onChange(() => { calls.push('last'); ch.destroy(); });
		map.onChange(() => calls.push('destroyed'));
		await flush();
		expect(calls).toEqual(['first', 'last']);
		expect(ch.synced).toBe(false);
		expect(s.uploads).toHaveLength(0);
	});

	it.each([true, false])('completes a read-only delta replacement even when the [0] reply grants writes (gc=%s)', async (gc) => {
		const s = makeServer();
		const sFolder = new Y.Map();
		sFolder.set('keep', 'server');
		s.doc.getMap('root').set('folder', sFolder);
		s.doc.getMap('root').set('confirmed', 1);
		const ch = createCrdtChannel({ transport: s.transport, gc, reconcileIntervalMs: 0 });
		const map = ch.map();
		await flush();
		expect(ch.synced && !ch.readOnly).toBe(true);

		// Confirm one local write so localWrites is set, then disconnect and draft rejected edits.
		map.set('accepted', 'yes');
		expect(s.uploads).toHaveLength(1);
		clientModule.connect().close();
		map.delete('confirmed');
		map.set('draft', 'rejected');
		map.get('folder').set('nestedDraft', 'rejected');

		// Reconnect gets a valid read-only delta, then write access returns before the [0] snapshot replies.
		s.access.write = false;
		const exchange = s.transport.sync;
		s.transport.sync = async (sv, id) => {
			if (sv.length === 1 && sv[0] === 0) s.access.write = true;
			return exchange(sv, id);
		};
		clientModule.connect();
		await flush();

		expect(s.syncs.at(-1)).toEqual([0]);
		expect(ch.synced).toBe(true);
		expect(ch.readOnly).toBe(false);
		expect(ch.degraded).toBe(false);
		expect(s.uploads).toHaveLength(1);
		expect(s.doc.getMap('root').toJSON()).toEqual({
			confirmed: 1,
			accepted: 'yes',
			folder: { keep: 'server' }
		});
		expect(map.toJSON()).toEqual({
			confirmed: 1,
			accepted: 'yes',
			folder: { keep: 'server' }
		});

		// Subsequent legitimate edits after the grant upload cleanly.
		map.set('legit', 42);
		map.get('folder').set('nestedLegit', true);
		expect(s.uploads).toHaveLength(3);
		expect(s.doc.getMap('root').toJSON()).toEqual({
			confirmed: 1,
			accepted: 'yes',
			legit: 42,
			folder: { keep: 'server', nestedLegit: true }
		});
		ch.destroy();
	});

	it.each([
		[true, undefined],
		[true, null],
		[true, []],
		[false, undefined],
		[false, null],
		[false, []]
	])('refuses a diff-less writable [0] reply after a read-only delta without uploading the rejected draft (gc=%s, diff=%s)', async (gc, omittedDiff) => {
		const s = makeServer();
		s.doc.getMap('root').set('confirmed', 1);
		const ch = createCrdtChannel({ transport: s.transport, gc, reconcileIntervalMs: 0 });
		const map = ch.map();
		await flush();

		map.set('accepted', 1);
		expect(s.uploads).toHaveLength(1);
		clientModule.connect().close();
		map.delete('confirmed');
		map.set('rejected', 'draft');

		s.access.write = false;
		const exchange = s.transport.sync;
		let omitOnce = true;
		s.transport.sync = async (sv, id) => {
			if (sv.length === 1 && sv[0] === 0) {
				s.access.write = true;
				const reply = await exchange(sv, id);
				if (omitOnce) {
					omitOnce = false;
					if (omittedDiff === undefined) delete reply.diff;
					else reply.diff = omittedDiff;
				}
				return reply;
			}
			return exchange(sv, id);
		};

		clientModule.connect();
		await flush();
		expect(ch.degraded).toBe(true);
		expect(ch.synced).toBe(false);
		expect(ch.readOnly).toBe(true);
		expect(() => map.set('blocked', 1)).toThrow('read-only');
		expect(s.uploads).toHaveLength(1);
		expect(s.doc.getMap('root').toJSON()).toEqual({ confirmed: 1, accepted: 1 });

		// Retry delivers the full writable snapshot: rejected draft is discarded, never uploaded.
		ch.resync();
		await flush();
		expect(ch.degraded).toBe(false);
		expect(ch.synced).toBe(true);
		expect(ch.readOnly).toBe(false);
		expect(s.uploads).toHaveLength(1);
		expect(s.doc.getMap('root').toJSON()).toEqual({ confirmed: 1, accepted: 1 });
		expect(map.toJSON()).toEqual({ confirmed: 1, accepted: 1 });

		map.set('after', 'ok');
		expect(s.uploads).toHaveLength(2);
		expect(s.doc.getMap('root').get('after')).toBe('ok');
		ch.destroy();
	});

	it.each([true, false])('never uploads nested shared-type edits made while read-only or inside a correction observer (gc=%s)', async (gc) => {
		const s = makeServer();
		s.access.write = false;
		const sFolder = new Y.Map();
		sFolder.set('a', 1);
		const sList = new Y.Array();
		sList.push(['item']);
		const sText = new Y.Text('hello');
		sFolder.set('list', sList);
		sFolder.set('text', sText);
		s.doc.getMap('root').set('folder', sFolder);

		const ch = createCrdtChannel({ transport: s.transport, gc, reconcileIntervalMs: 0 });
		const map = ch.map();
		map.set('draft', 1);

		// Unconditional observer mutating a nested Y.Map during correction must not loop or leak.
		let observerHits = 0;
		map.onChange(() => {
			observerHits++;
			const folder = map.get('folder');
			if (folder) folder.set('fromObserver', observerHits);
		});

		await flush();
		expect(observerHits).toBe(1);
		expect(ch.synced && ch.readOnly).toBe(true);
		expect(s.uploads).toHaveLength(0);
		expect(map.get('folder').toJSON()).toEqual({ a: 1, list: ['item'], text: 'hello' });

		// Direct nested Y.Map / Y.Array / Y.Text mutations while read-only must never send or survive.
		const restoredFolder = map.get('folder');
		restoredFolder.set('illegal', 'nope');
		restoredFolder.delete('a');
		restoredFolder.get('list').push(['bad']);
		restoredFolder.get('text').insert(0, 'bad-');
		expect(s.uploads).toHaveLength(0);

		// Grant write access: pending correction discards all read-only nested mutations.
		s.access.write = true;
		ch.resync();
		await flush();
		expect(ch.synced && !ch.readOnly).toBe(true);
		expect(s.uploads).toHaveLength(0);
		expect(s.doc.getMap('root').toJSON()).toEqual({
			folder: { a: 1, list: ['item'], text: 'hello' }
		});
		expect(map.toJSON()).toEqual({
			folder: { a: 1, list: ['item'], text: 'hello' }
		});

		// Old reference captured before the second correction stays detached.
		restoredFolder.set('staleAfterGrant', 1);
		expect(s.uploads).toHaveLength(0);

		// Fresh nested handle after write grant uploads cleanly.
		map.get('folder').set('legit', 'yes');
		expect(s.uploads).toHaveLength(1);
		expect(s.doc.getMap('root').get('folder').get('legit')).toBe('yes');
		ch.destroy();
	});

	it.each([
		['a reader', 'a root', false],
		['a reader', 'a nested', false],
		['a writer', 'a nested', true]
	])('shows %s what comes after Yjs cleaned up the formatting of %s text, without another sync', async (_, kind, write) => {
		const s = makeServer();
		const get = (doc) => kind === 'a root' ? doc.getText('t') : doc.getMap('root').get('text');
		s.doc.getMap('root').set('text', new Y.Text());
		get(s.doc).insert(0, 'one two');
		s.access.write = write;
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		const map = ch.map();
		ch.text('t');
		try {
			await flush();
			// One editor makes a word bold while another one deletes it. That leaves marks without effect, and everybody's Yjs deletes them.
			for (const edit of [(doc) => get(doc).format(0, 3, { bold: true }), (doc) => get(doc).delete(0, 3), (doc) => doc.getMap('root').set('next', 1)]) {
				const editor = new Y.Doc();
				Y.applyUpdate(editor, Y.encodeStateAsUpdate(s.doc));
				const update = captureUpdate(editor, () => edit(editor));
				MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: Array.from(update) } });
				await flush(5);
			}
			expect(map.get('next')).toBe(1);
			expect(ch.synced).toBe(true);
			expect(s.syncs).toHaveLength(1);
			expect(s.uploads).toHaveLength(write ? 1 : 0);
		} finally {
			ch.destroy();
		}
	});

	it('takes back what a reader\'s callback edits when a remote update arrives', async () => {
		const s = makeServer();
		s.doc.getMap('root').set('folder', new Y.Map());
		s.access.write = false;
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		const map = ch.map();
		try {
			await flush();
			map.onChange(() => { map.get('folder').set('seen', true); });
			const update = captureUpdate(s.doc, () => s.doc.getMap('root').set('next', 1));
			MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: Array.from(update) } });
			expect(ch.synced).toBe(false);
			await flush();
			expect(ch.synced).toBe(true);
			expect(s.syncs).toHaveLength(2);
			expect(s.syncs[1]).toEqual([0]);
			expect(map.toJSON()).toEqual({ folder: {}, next: 1 });
			expect(s.uploads).toHaveLength(0);
		} finally {
			ch.destroy();
		}
	});

	it.each([true, false])('detaches deleted nested handles before correction and survives multiple access flips and reconnects (gc=%s)', async (gc) => {
		const s = makeServer();
		const sFolder = new Y.Map();
		sFolder.set('v', 1);
		s.doc.getMap('root').set('folder', sFolder);

		const ch = createCrdtChannel({ transport: s.transport, gc, reconcileIntervalMs: 0 });
		const map = ch.map();
		await flush();

		// Capture server-originated nested map, disconnect, delete it (triggers GC when gc=true),
		// and also create+delete a nested draft container tree.
		const oldServerFolder = map.get('folder');
		const localOuter = new Y.Map();
		const localInner = new Y.Map();
		localOuter.set('inner', localInner);
		clientModule.connect().close();
		map.set('temp', localOuter);
		map.delete('temp');
		map.delete('folder');

		// Downgrade to read-only, then disconnect mid-[0] snapshot and reconnect with write access restored.
		s.access.write = false;
		const exchange = s.transport.sync;
		let holdSnapshot = true;
		let snapshotHeld = false;
		let releaseSnapshot;
		s.transport.sync = async (sv, id) => {
			if (sv.length === 1 && sv[0] === 0 && holdSnapshot) {
				holdSnapshot = false;
				snapshotHeld = true;
				return new Promise(resolve => {
					releaseSnapshot = () => resolve(exchange(sv, id));
				});
			}
			return exchange(sv, id);
		};
		clientModule.connect();
		await flush();
		expect(ch.readOnly).toBe(true);
		expect(ch.synced).toBe(false);
		expect(snapshotHeld).toBe(true);

		// Disconnect while [0] is in flight; grant write access before reconnect.
		clientModule.connect().close();
		s.access.write = true;
		releaseSnapshot?.();
		clientModule.connect();
		await flush();

		expect(ch.synced && !ch.readOnly).toBe(true);
		expect(s.uploads).toHaveLength(0);
		expect(s.doc.getMap('root').toJSON()).toEqual({ folder: { v: 1 } });
		expect(map.toJSON()).toEqual({ folder: { v: 1 } });

		// Mutating previously deleted/GC'd handles must NEVER emit or upload.
		oldServerFolder.set('ghost', 1);
		localOuter.set('ghost', 2);
		localInner.set('ghost', 3);
		expect(s.uploads).toHaveLength(0);

		// Second cycle: write -> downgrade -> nested edit during in-flight delta -> re-grant.
		map.get('folder').set('v', 2);
		expect(s.uploads).toHaveLength(1);
		s.access.write = false;
		ch.resync();
		await flush();
		expect(ch.synced && ch.readOnly).toBe(true);

		let releaseDelta;
		s.transport.sync = async (sv, id) => {
			if (sv.length !== 1 || sv[0] !== 0) {
				return new Promise(resolve => {
					releaseDelta = () => resolve(exchange(sv, id));
				});
			}
			return exchange(sv, id);
		};
		ch.resync();
		await flush(5);
		// Mutate nested map while read-only and delta is in flight, then server grants write.
		map.get('folder').set('race', 'bad');
		expect(s.uploads).toHaveLength(1);
		s.access.write = true;
		releaseDelta();
		await flush();

		expect(ch.synced && !ch.readOnly).toBe(true);
		expect(s.uploads).toHaveLength(1);
		expect(s.doc.getMap('root').toJSON()).toEqual({ folder: { v: 2 } });
		expect(map.toJSON()).toEqual({ folder: { v: 2 } });
		ch.destroy();
	});

	it('detaches a nested handle that a callback deletes while a remote update is applied', async () => {
		const s = makeServer();
		s.doc.getMap('root').set('folder', new Y.Map([['inner', new Y.Map([['v', 1]])]]));
		s.access.write = false;
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		const map = ch.map();
		await flush();
		const inner = map.get('folder').get('inner');
		const off = map.onChange(() => { off(); map.get('folder').delete('inner'); });
		const update = captureUpdate(s.doc, () => s.doc.getMap('root').set('other', 1));
		MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: Array.from(update) } });
		s.access.write = true;
		await flush();
		expect(ch.synced && !ch.readOnly).toBe(true);
		inner.set('v', 'old handle');
		inner.set('ghost', 1);
		expect(s.uploads).toHaveLength(0);
		expect(s.doc.getMap('root').toJSON()).toEqual({ folder: { inner: { v: 1 } }, other: 1 });
		ch.destroy();
	});

	it.each([true, false])('preserves offline draft after a malformed initial snapshot for gc=%s', async (gc) => {
		const s = makeServer();
		s.doc.getMap('root').set('server', 'ok');
		s.access.write = false;
		const exchange = s.transport.sync;
		let malformed = true;
		s.transport.sync = async (sv, id) => {
			const reply = await exchange(sv, id);
			if (malformed) {
				malformed = false;
				reply.diff = null;
			}
			return reply;
		};
		const ch = createCrdtChannel({ transport: s.transport, gc, reconcileIntervalMs: 0 });
		const map = ch.map();
		const draftFolder = new Y.Map();
		draftFolder.set('k', 'v');
		map.set('draftFolder', draftFolder);
		await flush();
		expect(ch.degraded).toBe(true);
		expect(ch.synced).toBe(false);
		expect(map.toJSON()).toEqual({ draftFolder: { k: 'v' } });

		s.access.write = true;
		ch.resync();
		await flush();
		expect(ch.synced && !ch.readOnly && !ch.degraded).toBe(true);
		expect(s.uploads).toHaveLength(1);
		expect(s.doc.getMap('root').toJSON()).toEqual({
			server: 'ok',
			draftFolder: { k: 'v' }
		});
		ch.destroy();
	});
});

describe('facets', () => {
	it('map onChange delivers the changed keys; reads are local-first', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const m = ch.map();
		const changes = [];
		const off = m.onChange((keys) => changes.push([...keys].sort()));
		m.set('a', 1);
		m.set('b', { nested: true });
		m.delete('a');
		expect(changes).toEqual([['a'], ['b'], ['a']]);
		expect(m.get('b')).toEqual({ nested: true });
		expect(m.has('a')).toBe(false);
		expect(m.size).toBe(1);
		expect(m.toJSON()).toEqual({ b: { nested: true } });
		off();
		m.set('c', 3);
		expect(changes.length).toBe(3);
		ch.destroy();
	});

	it('array facet keeps order and reports positional deltas', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const a = ch.array('list');
		const deltas = [];
		a.onChange((d) => deltas.push(d));
		a.push('one', 'two');
		a.insert(1, 'between');
		a.delete(0, 1);
		expect(a.toArray()).toEqual(['between', 'two']);
		expect(a.length).toBe(2);
		expect(a.at(0)).toBe('between');
		expect(deltas.length).toBe(3);
		expect(deltas[0][0]).toMatchObject({ insert: ['one', 'two'] });
		ch.destroy();
	});

	it('text facet supports character-level edits', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('title');
		let fired = 0;
		t.onChange(() => fired++);
		t.insert(0, 'helo');
		t.insert(2, 'l');
		t.delete(0, 1);
		expect(t.toString()).toBe('ello');
		expect(t.length).toBe(4);
		expect(fired).toBe(3);
		ch.destroy();
	});

	it('fails fast on a container kind conflict', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		ch.map('shared');
		expect(() => ch.array('shared')).toThrow('one name, one kind');
		ch.destroy();
	});

	it('a text range anchor survives a concurrent insert before it (offsets shift, same characters)', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		t.insert(0, 'hello world');
		const anchor = t.anchorRange(6, 11); // "world"
		expect(t.resolveRange(anchor)).toEqual({ start: 6, end: 11 });
		t.insert(0, 'XX '); // three chars inserted before the range
		expect(t.resolveRange(anchor)).toEqual({ start: 9, end: 14 });
		expect(t.toString().slice(9, 14)).toBe('world');
		ch.destroy();
	});

	it('a text range anchor survives a delete before it', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		t.insert(0, 'hello world');
		const anchor = t.anchorRange(6, 11); // "world"
		t.delete(0, 6); // remove "hello "
		const r = t.resolveRange(anchor);
		expect(t.toString().slice(r.start, r.end)).toBe('world');
		ch.destroy();
	});

	it('an interior insert grows the range to keep covering the original characters', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		t.insert(0, 'ABCD');
		const anchor = t.anchorRange(1, 3); // "BC"
		t.insert(2, 'X'); // strictly inside the range, between B and C
		const r = t.resolveRange(anchor);
		expect(t.toString().slice(r.start, r.end)).toBe('BXC');
		ch.destroy();
	});

	it('an insert exactly at an edge stays outside the range (boundary-stable)', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		t.insert(0, 'ABCD');
		const anchor = t.anchorRange(1, 3); // "BC"
		t.insert(3, 'X'); // exactly at the end edge (after C)
		const r = t.resolveRange(anchor);
		expect(t.toString().slice(r.start, r.end)).toBe('BC');
		ch.destroy();
	});

	it.each([
		['a caret in the middle', 'hello world', [5, 5], [5, ', dear'], [5, 5]],
		['a caret at the start', 'hello', [0, 0], [0, 'Oh, '], [0, 0]],
		['a caret at the end', 'hello', [5, 5], [5, '. How are you?'], [5, 5]],
		['a caret in an empty text', '', [0, 0], [0, 'hi'], [0, 0]],
		['a caret with text inserted before it', 'hello', [5, 5], [0, 'Oh, '], [9, 9]],
		['two offsets behind the end', 'hello', [7, 9], [5, '!'], [5, 5]],
		['a backward range, insert at its start', 'hello world', [11, 6], [6, 'big '], [10, 15]],
		['a backward range, insert at its end', 'hello world', [5, 0], [5, '!!'], [0, 5]]
	])('anchors %s', async (_name, text, [start, end], [at, inserted], expected) => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		if (text) t.insert(0, text);
		const anchor = t.anchorRange(start, end);
		t.insert(at, inserted);
		expect(t.resolveRange(anchor)).toEqual({ start: expected[0], end: expected[1] });
		ch.destroy();
	});

	it('collapses the range to a caret when the anchored text is deleted', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		t.insert(0, 'hello world');
		const anchor = t.anchorRange(6, 11); // "world"
		t.delete(6, 5); // delete the anchored text
		// yjs anchors stay sticky: the range collapses to a zero-width caret at the
		// deletion point rather than vanishing - sane selection UX (a caret, not a ghost).
		expect(t.resolveRange(anchor)).toEqual({ start: 6, end: 6 });
		ch.destroy();
	});

	it('resolveRange returns null for a malformed or empty blob (fail-safe)', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		t.insert(0, 'hello');
		expect(t.resolveRange(new Uint8Array(0))).toBeNull();
		expect(t.resolveRange(new Uint8Array([0]))).toBeNull();
		expect(t.resolveRange(/** @type {any} */ ('not-bytes'))).toBeNull();
		ch.destroy();
	});

	it('resolveRange returns null (never throws) for a framing-valid blob with a garbage position payload', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const t = ch.text('body');
		t.insert(0, 'hello');
		// 4-byte LE length prefix = 2, then two start bytes + an empty end run: this
		// passes the framing guard but the inner bytes are not a decodable position, so
		// the yjs decode would throw. The contract is to drop to null, never throw.
		const framingValidGarbage = new Uint8Array([2, 0, 0, 0, 0, 0]);
		expect(() => t.resolveRange(framingValidGarbage)).not.toThrow();
		expect(t.resolveRange(framingValidGarbage)).toBeNull();
		// A real anchor truncated to lose its end run (a mid-transmission cut) also drops.
		const full = t.anchorRange(1, 4);
		const truncated = full.subarray(0, full.length - 1);
		expect(() => t.resolveRange(truncated)).not.toThrow();
		ch.destroy();
	});

	it('a range anchor survives a concurrent edit from another replica', async () => {
		const s = makeServer();
		const chA = createCrdtChannel({ transport: s.transport });
		await flush();
		const tA = chA.text('body');
		tA.insert(0, 'hello world');
		await flush();
		const anchor = tA.anchorRange(6, 11); // "world"
		// A second replica of the same document edits before A's selection.
		const sB = {
			transport: {
				sendUpdate(bytes) { Y.applyUpdate(s.doc, new Uint8Array(bytes)); },
				sync(sv) {
					return Promise.resolve({
						topic: s.name + '-b',
						access: s.access,
						diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))),
						sv: Array.from(Y.encodeStateVector(s.doc))
					});
				}
			}
		};
		const chB = createCrdtChannel({ transport: sB.transport });
		await flush();
		const tB = chB.text('body');
		expect(tB.toString()).toBe('hello world');
		tB.insert(0, 'XX '); // B types before A's selection
		await flush();
		chA.resync(); // A pulls B's edit and converges
		await flush();
		const r = tA.resolveRange(anchor);
		expect(tA.toString()).toBe('XX hello world');
		expect(tA.toString().slice(r.start, r.end)).toBe('world');
		chA.destroy();
		chB.destroy();
	});

	it('two channels over two transports converge through the server', async () => {
		const s = makeServer();
		const chA = createCrdtChannel({ transport: s.transport });
		await flush();
		// second client of the same document: its own transport, same doc
		const sB = {
			uploads: 0,
			transport: {
				sendUpdate(bytes) {
					sB.uploads++;
					Y.applyUpdate(s.doc, new Uint8Array(bytes));
				},
				sync(sv) {
					return Promise.resolve({
						topic: s.name + '-b', // distinct wire topic name (other connection)
						access: s.access,
						diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))),
						sv: Array.from(Y.encodeStateVector(s.doc))
					});
				}
			}
		};
		chA.map().set('from-a', 1);
		const chB = createCrdtChannel({ transport: sB.transport });
		await flush();
		expect(chB.map().get('from-a')).toBe(1); // B's first sync carried A's edit
		chA.destroy();
		chB.destroy();
	});
});

describe('a delete over a long list built in small pieces', () => {
	const PAIRS = 2000;
	/** A synced channel on such a list, a value and bytes per entry, the next entry in front. */
	async function open() {
		const s = makeServer();
		s.doc.transact(() => { for (let i = 0; i < PAIRS; i++) s.doc.getArray('l').insert(0, [Uint8Array.of(1), i]); });
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		expect(ch.array('l').length).toBe(2 * PAIRS);
		return { s, ch };
	}
	const deleteAll = (s) => captureUpdate(s.doc, () => s.doc.getArray('l').delete(0, 2 * PAIRS));

	// Yjs alone moves about PAIRS * PAIRS entries for it.
	it('does not hold up the page when the frame of somebody else arrives', async () => {
		const { s, ch } = await open();
		const update = Array.from(deleteAll(s));
		const moves = movesDuring(() => MockWebSocket._last.emit({ topic: wire(s), event: 'crdt', data: { op: 'update', bytes: update } }));
		expect(ch.array('l').length).toBe(0);
		expect(moves).toBeLessThan(20 * PAIRS);
		ch.destroy();
	});

	it('does not hold up the page when a sync answer brings it', async () => {
		const { s, ch } = await open();
		deleteAll(s);
		let moves = Infinity;
		const { sync } = s.transport;
		s.transport.sync = async (sv) => {
			const reply = await sync(sv);
			moves = 0;
			return reply;
		};
		const stop = countMoves((n) => { moves += n; });
		ch.resync();
		await flush();
		stop();
		expect(ch.array('l').length).toBe(0);
		expect(moves).toBeLessThan(20 * PAIRS);
		ch.destroy();
	});

	it('does not hold up the page when its own user deletes the list', async () => {
		const { s, ch } = await open();
		const seen = [];
		ch.array('l').onChange((delta) => seen.push(delta));
		s.transport.sendUpdate = (bytes) => { s.uploads.push(bytes); };
		const moves = movesDuring(() => ch.array('l').delete(0, 2 * PAIRS));
		expect(seen).toEqual([[{ delete: 2 * PAIRS }]]);
		expect(moves).toBeLessThan(20 * PAIRS);
		expect(s.uploads).toHaveLength(1);
		Y.applyUpdate(s.doc, new Uint8Array(s.uploads[0]));
		expect(s.doc.getArray('l').length).toBe(0);
		ch.destroy();
	});
});

describe('teardown', () => {
	it('releases the server reference and stops applying', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const m = ch.map();
		ch.destroy();
		expect(s.closed).toBe(1);
		MockWebSocket._last.emit({ type: 'wire-id', topic: wire(s), id: 6 });
		const peer = new Y.Doc();
		const u = captureUpdate(peer, () => peer.getMap('root').set('late', 1));
		MockWebSocket._last.emitBinary(crdtFrame(6, u));
		await flush(2);
		expect(m.toJSON()).toEqual({});
	});

	it('does not call close when the channel never synced', async () => {
		const s = makeServer({ sync: () => Promise.reject(new Error('down')) });
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		ch.destroy();
		expect(s.closed).toBe(0);
	});

	it('does not call sync or close when destroyed before sync is dispatched', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport });
		ch.destroy();
		ch.resync();
		await flush();
		expect(s.syncs.length).toBe(0);
		expect(s.closed).toBe(0);
		// A later reconnect on the singleton socket must not start a sync either.
		clientModule.connect().close();
		await flush(2);
		clientModule.connect();
		await flush();
		expect(s.syncs.length).toBe(0);
		expect(s.closed).toBe(0);
	});

	it('calls close immediately when destroyed mid-sync and does not re-close on rejection', async () => {
		let rejectSync;
		let syncedMountId;
		const s = makeServer({
			sync(_sv, mountId) {
				syncedMountId = mountId;
				return new Promise((_resolve, reject) => { rejectSync = reject; });
			}
		});
		const ch = createCrdtChannel({ transport: s.transport });
		await flush(5);
		expect(s.syncs.length).toBe(1);
		ch.destroy();
		expect(s.closed).toBe(1);
		expect(s.closedMountIds).toEqual([syncedMountId]);
		rejectSync(new Error('UNAVAILABLE'));
		await flush(5);
		expect(s.closed).toBe(1);
		expect(s.syncs.length).toBe(1);
	});

	it('sends a follow-up close when an in-flight sync resolves after destroy', async () => {
		let resolveSync;
		let syncedMountId;
		const s = makeServer({
			sync(_sv, mountId) {
				syncedMountId = mountId;
				return new Promise((resolve) => { resolveSync = resolve; });
			}
		});
		const ch = createCrdtChannel({ transport: s.transport });
		ch.map().set('local', 1);
		await flush(5);
		expect(s.syncs.length).toBe(1);
		ch.destroy();
		expect(s.closed).toBe(1);
		expect(s.closedMountIds).toEqual([syncedMountId]);
		resolveSync({
			topic: s.name,
			access: s.access,
			diff: [],
			sv: Array.from(Y.encodeStateVector(s.doc))
		});
		await flush(5);
		expect(s.closed).toBe(2);
		expect(s.closedMountIds).toEqual([syncedMountId, syncedMountId]);
		expect(s.uploads.length).toBe(0);
		expect(ch.synced).toBe(false);
	});

	it('sends a follow-up close when an already-synced channel is destroyed mid-reconcile', async () => {
		let hang = false;
		let resolveReconcile;
		let syncedMountId;
		const s = makeServer({
			sync(sv, mountId) {
				syncedMountId = mountId;
				if (hang) return new Promise((resolve) => { resolveReconcile = resolve; });
				return Promise.resolve({
					topic: s.name,
					access: s.access,
					diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))),
					sv: Array.from(Y.encodeStateVector(s.doc))
				});
			}
		});
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		await flush();
		expect(ch.synced).toBe(true);
		hang = true;
		ch.resync();
		await flush(5);
		expect(s.syncs.length).toBe(2);
		ch.destroy();
		expect(s.closed).toBe(1);
		resolveReconcile({ topic: s.name, access: s.access, diff: [], sv: [] });
		await flush(5);
		expect(s.closed).toBe(2);
		expect(s.closedMountIds).toEqual([syncedMountId, syncedMountId]);
	});

	it('swallows transport.close errors on both destroy and late sync settlement', async () => {
		let resolveSync;
		let closeCalls = 0;
		const s = makeServer({
			sync() {
				return new Promise((resolve) => { resolveSync = resolve; });
			}
		});
		s.transport.close = () => {
			closeCalls++;
			throw new Error('socket already closed');
		};
		const ch = createCrdtChannel({ transport: s.transport });
		await flush(5);
		expect(() => ch.destroy()).not.toThrow();
		expect(closeCalls).toBe(1);
		resolveSync({ topic: s.name, access: s.access, diff: [], sv: [] });
		await flush(5);
		expect(closeCalls).toBe(2);
	});

	it('closes mount and stops further sync work on re-entrant destroy from initial-sync onChange', async () => {
		let resolveSync;
		let syncedMountId;
		const s = makeServer({
			sync(_sv, mountId) {
				syncedMountId = mountId;
				return new Promise((resolve) => { resolveSync = resolve; });
			}
		});
		s.doc.getMap('root').set('from-server', 1);
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		// Local edit that would otherwise be uploaded via sendUpdate after diff apply.
		ch.map().set('local-offline', 1);
		const observedKeys = [];
		ch.map().onChange((keys) => {
			observedKeys.push(...keys);
			if (keys.has('from-server')) ch.destroy();
		});
		await flush(5);
		// Buffer a presync binary frame while the initial sync is in flight.
		MockWebSocket._last.emit({ type: 'wire-id', topic: wire(s), id: 17 });
		const peer = new Y.Doc();
		const bufferedUpdate = captureUpdate(peer, () => peer.getMap('root').set('buffered-key', 2));
		MockWebSocket._last.emitBinary(crdtFrame(17, bufferedUpdate));

		resolveSync({
			topic: s.name,
			access: s.access,
			diff: Array.from(Y.encodeStateAsUpdate(s.doc)),
			sv: Array.from(Y.encodeStateVector(s.doc))
		});
		await flush(5);
		expect(s.closed).toBe(1);
		expect(s.closedMountIds).toEqual([syncedMountId]);
		expect(ch.synced).toBe(false);
		expect(s.uploads.length).toBe(0);
		expect(observedKeys).toEqual(['from-server']);
	});

	it('closes mount on destroy after an open -> suspended stale-epoch reply on the same live socket', async () => {
		const listeners = new Map();
		const fakeDocument = {
			hidden: false,
			addEventListener(type, fn) { listeners.set(type, fn); },
			removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); }
		};
		const prevDoc = globalThis.document;
		globalThis.document = /** @type {any} */ (fakeDocument);
		try {
			clientModule.connect().close();
			await flush(2);
			clientModule.connect();
			await flush(5);
			const liveWs = MockWebSocket._last;

			let resolveSync;
			let syncedMountId;
			const s = makeServer({
				sync(_sv, mountId) {
					syncedMountId = mountId;
					return new Promise((resolve) => { resolveSync = resolve; });
				}
			});
			const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
			await flush(5);
			expect(s.syncs.length).toBe(1);

			let currentStatus = '';
			const stopStatus = clientModule.status.subscribe((value) => { currentStatus = value; });
			fakeDocument.hidden = true;
			listeners.get('visibilitychange')?.();
			stopStatus();
			expect(currentStatus).toBe('suspended');
			expect(MockWebSocket._last).toBe(liveWs);
			expect(liveWs.readyState).toBe(MockWebSocket.OPEN);

			resolveSync({ topic: s.name, access: s.access, diff: [], sv: [] });
			await flush(5);
			expect(ch.synced).toBe(false);
			expect(s.closed).toBe(0);

			ch.destroy();
			expect(s.closed).toBe(1);
			expect(s.closedMountIds).toEqual([syncedMountId]);
		} finally {
			clientModule.connect().close();
			if (prevDoc === undefined) delete globalThis.document;
			else globalThis.document = prevDoc;
		}
	});

	it('unsubscribes the JSON tap when synchronous initial store delivery calls destroy', async () => {
		const s = makeServer();
		const topic = wire(s);
		const preUnsub = clientModule.on(topic).subscribe(() => {});
		await flush(2);
		const peer = new Y.Doc();
		const u = captureUpdate(peer, () => peer.getMap('root').set('from-tap', 1));
		MockWebSocket._last.emit({ topic, event: 'crdt', data: { op: 'update', bytes: Array.from(u) } });

		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		ch.map().onChange(() => { ch.destroy(); });
		await flush(5);
		expect(s.closed).toBe(1);
		expect(ch.synced).toBe(false);

		// Dropping our pre-existing subscriber must bring the local topic
		// refcount back to 0 and tear down the topic store - proving bindTap()
		// released its subscription instead of leaking it. Re-subscribing to a
		// fresh store then receives null rather than the cached 'from-tap' frame.
		preUnsub();
		await flush(5);
		let cachedAfterRelease = /** @type {any} */ ('unset');
		const checkUnsub = clientModule.on(topic).subscribe((v) => { cachedAfterRelease = v; });
		checkUnsub();
		expect(cachedAfterRelease).toBeNull();
	});
});

describe('background reconcile (terminal drop)', () => {
	// The pending-structs detector needs a causally-LATER struct to arrive and
	// reference the missing one. A TERMINAL drop - the lost fan-out frame was
	// the last edit to reach this replica - leaves pendingStructs null, so
	// only the healthy-channel background reconcile can converge it short of a
	// reconnect. These tests drop the frame by simply never delivering one:
	// the server doc advances, the client hears nothing.

	it('converges a terminally-dropped update without any reconnect or later edit', async () => {
		// The reconcile tick is held by an injected timer and fired by hand, so
		// "stale until the tick, converged after it" holds however slowly the
		// machine runs. On the real clock a loaded run let the 40 ms tick fire
		// inside the flush that is meant to show the replica still stale.
		const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/client-runtime.js');
		const RECONCILE_MS = 40;
		/** @type {Array<() => void>} */
		const heldTicks = [];
		setRuntimeEnv({
			timers: {
				set: (cb, ms, ...a) => {
					if (ms !== RECONCILE_MS) return setTimeout(cb, ms, ...a);
					const handle = { held: true };
					heldTicks.push(() => cb(...a));
					return handle;
				},
				clear: (h) => { if (!(h && h.held)) clearTimeout(h); }
			}
		});
		try {
			const s = makeServer();
			const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: RECONCILE_MS });
			await flush();
			expect(ch.synced).toBe(true);
			expect(s.syncs.length).toBe(1);

			// A peer edit reaches the server; the fan-out frame to THIS client is
			// dropped (backpressure, poisoned wire state, anything) and the peer
			// goes idle - no causally-later update will ever flag the gap.
			s.doc.getText('root').insert(0, 'x');
			expect(ch.text().toString()).toBe(''); // stale, and pendingStructs is null
			await flush(5);
			expect(ch.text().toString()).toBe(''); // the loss detector cannot see it

			// The background reconcile re-runs the state-vector exchange and the
			// server diff supplies the missing struct. Red without the reconcile:
			// no tick is ever scheduled, and the replica stays stale forever
			// (only a reconnect would heal it).
			expect(heldTicks.length, 'a reconcile tick is scheduled on the healthy channel').toBe(1);
			heldTicks.shift()();
			await flush(20);
			expect(s.syncs.length).toBeGreaterThan(1);
			expect(ch.text().toString()).toBe('x');
			ch.destroy();
		} finally {
			resetRuntimeEnv();
		}
	});

	it('stays quiet while in sync: no uploads, no redundant state callbacks', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 40 });
		const states = [];
		ch.onState((st) => states.push({ ...st }));
		await flush();
		const settledStates = states.length;
		await flush(250);
		expect(s.syncs.length).toBeGreaterThan(1); // ticks ran...
		expect(s.uploads.length).toBe(0);          // ...but an empty diff is never uploaded
		expect(states.length).toBe(settledStates); // ...and consumers hear nothing new
		ch.destroy();
	});

	it('reconcileIntervalMs: 0 disables the background exchange', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 0 });
		await flush();
		s.doc.getText('root').insert(0, 'x');
		await flush(250);
		expect(s.syncs.length).toBe(1);         // only the open sync ever ran
		expect(ch.text().toString()).toBe(''); // the terminal drop stands, as opted into
		ch.destroy();
	});

	it('destroy stops the reconcile ticks', async () => {
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 40 });
		await flush();
		ch.destroy();
		const after = s.syncs.length;
		await flush(250);
		expect(s.syncs.length).toBe(after); // no tick outlives the channel
	});

	it('a failed reconcile does not latch degraded: the retry loop clears it without a reconnect', async () => {
		// The trap: a reconcile-triggered sync fails once (server blip), degraded
		// latches, and - because synced stays true (outbound edits must not pause
		// on a healthy socket) - neither the retry loop nor the reconcile chain
		// (which skips while degraded) would ever run another exchange. The
		// terminal-drop protection would be silently off until a reconnect, and
		// downstream health surfaces would read degraded on an open connection
		// indefinitely.
		let failOnce = false;
		const s = makeServer({
			sync(sv) {
				if (failOnce) {
					failOnce = false;
					return Promise.reject(new Error('blip'));
				}
				return Promise.resolve({
					topic: s.name,
					access: s.access,
					diff: Array.from(Y.encodeStateAsUpdate(s.doc, new Uint8Array(sv))),
					sv: Array.from(Y.encodeStateVector(s.doc))
				});
			}
		});
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 40 });
		await flush();
		expect(ch.synced).toBe(true);

		failOnce = true;
		await flush(120); // a reconcile tick hits the blip
		expect(ch.degraded).toBe(true);
		expect(ch.synced).toBe(true); // never paused outbound on the healthy socket

		// The 1s retry owns recovery: degraded clears with no reconnect involved.
		await flush(1300);
		expect(ch.degraded).toBe(false);
		expect(ch.synced).toBe(true);
		ch.destroy();
	}, 10000);

	it('a mid-session access change arriving on a healthy reconcile reaches onState', async () => {
		// The server re-runs the guard on every sync, so the background reconcile
		// is the standard delivery path for a revocation. The quiet-in-sync
		// suppression must not swallow it: internal access flips (mutators start
		// throwing) and the UI must hear about it in the same tick.
		const s = makeServer();
		const ch = createCrdtChannel({ transport: s.transport, reconcileIntervalMs: 40 });
		const states = [];
		ch.onState((st) => states.push({ ...st }));
		await flush();
		expect(ch.readOnly).toBe(false);
		const settled = states.length;

		s.access = { read: true, write: false, comment: false }; // guard downgraded us
		await flush(250);
		expect(ch.readOnly).toBe(true);
		expect(states.length).toBeGreaterThan(settled); // the change was notified...
		expect(states[states.length - 1].access).toEqual({ read: true, write: false, comment: false });
		expect(states[states.length - 1].synced).toBe(true);
		ch.destroy();
	});

	it('invalid reconcileIntervalMs is refused before scheduling; 0 schedules no reconcile timer', async () => {
		// Injected recording timers (passthrough to the real clock) make the
		// scheduled delays observable, so "disabled" is distinguishable from
		// "invalid value silently fell back" without waiting 30 seconds.
		const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/client-runtime.js');
		const scheduled = [];
		const cleared = [];
		setRuntimeEnv({
			timers: {
				set: (cb, ms, ...a) => { const h = setTimeout(cb, ms, ...a); scheduled.push({ ms, h }); return h; },
				clear: (h) => { cleared.push(h); clearTimeout(h); }
			}
		});
		try {
			for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, /** @type {any} */ ('20')]) {
				scheduled.length = 0;
				const s = makeServer();
				expect(() => createCrdtChannel({ transport: s.transport, reconcileIntervalMs: bad })).toThrow(/reconcileIntervalMs/);
				expect(scheduled, `no timer for ${String(bad)}`).toEqual([]);
			}

			for (const value of [2147483648, Number.MAX_VALUE]) {
				scheduled.length = 0;
				const server = makeServer();
				expect(() => createCrdtChannel({ transport: server.transport, reconcileIntervalMs: value })).toThrow(/2147483647/);
				expect(scheduled).toEqual([]);
			}

			for (const value of [2147483647]) {
				scheduled.length = 0;
				const server = makeServer();
				const channel = createCrdtChannel({ transport: server.transport, reconcileIntervalMs: value });
				try {
					expect(scheduled.some((t) => t.ms === 2147483647), `bounded delay for ${value}`).toBe(true);
					expect(scheduled.every((t) => t.ms <= 2147483647)).toBe(true);
				} finally {
					channel.destroy();
				}
			}

			scheduled.length = 0;
			const s2 = makeServer();
			const ch2 = createCrdtChannel({ transport: s2.transport, reconcileIntervalMs: 0 });
			expect(scheduled.some((t) => t.ms === 30000)).toBe(false); // no fallback...
			expect(scheduled.some((t) => t.ms === 0)).toBe(false);     // ...and no zero-delay chain
			ch2.destroy();

			// And destroy genuinely CLEARS the pending reconcile timer (not just
			// suppresses its tick): the handle scheduled with the reconcile
			// cadence shows up in the cleared list.
			scheduled.length = 0;
			cleared.length = 0;
			const s3 = makeServer();
			const ch3 = createCrdtChannel({ transport: s3.transport, reconcileIntervalMs: 7777 });
			const timer = scheduled.find((t) => t.ms === 7777);
			expect(timer).toBeTruthy();
			ch3.destroy();
			expect(cleared).toContain(timer.h);
		} finally {
			resetRuntimeEnv();
		}
	});
});

describe('CRDT binary upstream ingress (crdt.update:1)', () => {
	function ingressBindsOf(mock) {
		return mock._sent
			.filter((f) => typeof f === 'string')
			.map((f) => JSON.parse(f))
			.filter((m) => m.type === 'ingress-bind');
	}

	function binaryFramesOf(mock) {
		return mock._sent.filter((f) => f instanceof Uint8Array);
	}

	it('binds crdt.update:1, uses JSON while unbound, and switches to binary ingress once bound', async () => {
		const s = makeServer();
		const target = { path: 'docs.notes', args: ['doc-1'] };
		s.transport.ingress = target;
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const mock = MockWebSocket._last;

		// Before ingress-ok / ingress-bound, updates fall back cleanly to JSON.
		ch.map().set('a', 1);
		expect(s.uploads.length).toBe(1);
		expect(binaryFramesOf(mock).length).toBe(0);

		// Server confirms ingress support -> client announces the crdt.update:1 binding.
		mock.emit({ type: 'ingress-ok' });
		const binds = ingressBindsOf(mock);
		expect(binds.length).toBe(1);
		expect(binds[0].kind).toBe(CRDT_INGRESS_KIND);
		expect(binds[0].target).toEqual(target);

		// Server acknowledges binding -> live updates travel as 0x03 binary ingress frames.
		mock.emit({ type: 'ingress-bound', id: binds[0].id });
		const uploadsBefore = s.uploads.length;
		ch.map().set('b', 2);

		expect(s.uploads.length).toBe(uploadsBefore);
		const frames = binaryFramesOf(mock);
		expect(frames.length).toBe(1);
		const parsed = parseBinaryFrame(frames[0]);
		expect(parsed.topicId).toBe(binds[0].id);
		expect(parsed.schemaVersion).toBe(CRDT_INGRESS_SCHEMA_VERSION);
		const decoded = decodeCrdtIngressUpdate(parsed.payload, parsed.schemaVersion);
		expect(decoded).not.toBeNull();
		expect(Number.isInteger(decoded.mountId)).toBe(true);
		Y.applyUpdate(s.doc, decoded.bytes);
		expect(s.doc.getMap('root').get('b')).toBe(2);

		ch.destroy();
	});

	it('never silently drops reliable CRDT binary ingress frames under high socket bufferedAmount', async () => {
		const s = makeServer();
		s.transport.ingress = { path: 'docs.reliable', args: [] };
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const mock = MockWebSocket._last;

		mock.emit({ type: 'ingress-ok' });
		const bind = ingressBindsOf(mock)[0];
		mock.emit({ type: 'ingress-bound', id: bind.id });

		// Exceed the 4 MiB volatile ingress backpressure ceiling: reliable
		// CRDT updates (`volatile: false`) must STILL be sent, never dropped.
		mock.bufferedAmount = 8 * 1024 * 1024;
		ch.text().insert(0, 'must-not-drop');

		const frames = binaryFramesOf(mock);
		expect(frames.length).toBe(1);
		const decoded = decodeCrdtIngressUpdate(parseBinaryFrame(frames[0]).payload);
		Y.applyUpdate(s.doc, decoded.bytes);
		expect(s.doc.getText('root').toString()).toBe('must-not-drop');

		// Contrast: default volatile bindIngress still drops silently above 4 MiB.
		const vol = clientModule.bindIngress('smooth.command:1', { path: 'x' });
		const volBind = ingressBindsOf(mock).find((b) => b.kind === 'smooth.command:1');
		mock.emit({ type: 'ingress-bound', id: volBind.id });
		const framesBefore = binaryFramesOf(mock).length;
		expect(vol.send(1, new Uint8Array([1, 2, 3]))).toBe(true);
		expect(binaryFramesOf(mock).length).toBe(framesBefore);

		vol.dispose();
		ch.destroy();
	});

	it('honors transport.canSendBinaryUpdate and falls back to JSON when it returns false', async () => {
		const s = makeServer();
		const sizes = [];
		let allow = false;
		s.transport.ingress = { path: 'docs.guarded', args: [] };
		s.transport.canSendBinaryUpdate = (byteLength) => {
			sizes.push(byteLength);
			return allow;
		};
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const mock = MockWebSocket._last;

		mock.emit({ type: 'ingress-ok' });
		const bind = ingressBindsOf(mock)[0];
		mock.emit({ type: 'ingress-bound', id: bind.id });

		ch.map().set('via', 'json');
		expect(sizes.length).toBe(1);
		expect(sizes[0]).toBeGreaterThan(0);
		expect(s.uploads.length).toBe(1);
		expect(binaryFramesOf(mock).length).toBe(0);

		allow = true;
		ch.map().set('via', 'binary');
		expect(sizes.length).toBe(2);
		expect(s.uploads.length).toBe(1);
		expect(binaryFramesOf(mock).length).toBe(1);

		ch.destroy();
	});

	it('flushes offline edits through binary ingress when live, reannounces on resync when unbound, and disposes on destroy', async () => {
		const s = makeServer();
		s.transport.ingress = { path: 'docs.offline', args: [] };
		const ch = createCrdtChannel({ transport: s.transport });
		await flush();
		const mock = MockWebSocket._last;

		// Server sent ingress-ok, initial announce happened, but server has not bound yet.
		mock.emit({ type: 'ingress-ok' });
		expect(ingressBindsOf(mock).length).toBe(1);

		// A manual resync settles while still unbound -> channel reannounces!
		ch.resync();
		await flush();
		const binds = ingressBindsOf(mock);
		expect(binds.length).toBe(2);
		expect(binds[1].id).toBe(binds[0].id);

		// Bind becomes live; now simulate a resync where the client has edits
		// the server lacks (offline flush path).
		mock.emit({ type: 'ingress-bound', id: binds[0].id });
		const emptySv = Array.from(Y.encodeStateVector(new Y.Doc()));
		const origSync = s.transport.sync;
		s.transport.sync = (sv, mountId) => origSync(sv, mountId).then((r) => ({ ...r, sv: emptySv }));
		ch.map().set('k', 'v');
		const binBefore = binaryFramesOf(mock).length;
		const uploadsBefore = s.uploads.length;

		ch.resync();
		await flush();
		expect(s.uploads.length).toBe(uploadsBefore);
		expect(binaryFramesOf(mock).length).toBe(binBefore + 1);

		// Destroy disposes the binding so a subsequent ingress-ok does not reannounce it.
		const bindsBeforeDestroy = ingressBindsOf(mock).length;
		ch.destroy();
		mock.emit({ type: 'ingress-ok' });
		expect(ingressBindsOf(mock).length).toBe(bindsBeforeDestroy);
	});
});
