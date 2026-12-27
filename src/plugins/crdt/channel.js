/**
 * Client-side channel for one CRDT document topic: the local replica every
 * read hits, the wire glue that keeps it converged with the server's, and
 * the container facets (map / array / text) a reactive layer wraps.
 *
 * The TRANSPORT is injected (the smooth-channel discipline): the caller
 * supplies `sendUpdate(bytes)` (a reliable no-reply upstream send),
 * `sync(stateVector)` (an awaited request returning the access record, the
 * resolved wire topic, the missing-structs diff, and the server's own state
 * vector), and optionally `close()` (tells the server this mount is gone).
 * Injection keeps this module free of any framework above the adapter and
 * makes the channel drivable by a deterministic harness with a scripted
 * transport.
 *
 * Convergence model - one idempotent commutative merge everywhere:
 *
 *   - A local write applies to the local replica synchronously (there is no
 *     pending state) and emits one opaque update on the wire per transaction.
 *   - A remote update applies with a remote origin, so it is never echoed
 *     back out.
 *   - On initial open and every reconnect the channel syncs: it sends its state
 *     vector, applies the server's diff, and uploads
 *     `encodeStateAsUpdate(localDoc, serverStateVector)` - so the local replica
 *     IS the offline queue and a two-hour offline session reconnects with one
 *     bounded blob, no frame bookkeeping. A healthy suspended -> open refocus
 *     skips that exchange; degraded or causally pending state still heals there.
 *   - When the reply names `maxUpdateBytes` and an upload is larger, it goes
 *     up in parts, and so does one edit that is larger. There is one part on
 *     the way at a time. The channel asks for the server's state after each, and
 *     that decides what comes next, so a part that got lost leaves no hole.
 *     Edits made meanwhile wait and go along. A part is made of whole local
 *     transactions, so the document is as the user had it after every part.
 *     Only a transaction that is too large by itself is cut.
 *   - Frames that arrive while the FIRST sync is in flight (before the wire
 *     topic is known) are buffered and replayed after the reply names the
 *     topic; replaying overlap is a no-op because the merge is idempotent.
 *   - After every apply the channel checks the replica's pending-structs
 *     gauge: a dependency gap means a frame was lost somewhere (backpressure,
 *     a dropped JSON fallback, anything) and schedules a debounced resync -
 *     the CRDT analog of ack-famine recovery. A gap that the server's answer
 *     leaves open is one the server has too, so it is not asked for again
 *     until the background reconcile. The detector needs a causally
 *     LATER struct to arrive and reference the missing one, so it cannot see
 *     a TERMINAL drop (the lost update was the last edit to reach this
 *     replica); a low-frequency background reconcile on the healthy channel
 *     re-runs the same state-vector exchange and closes that path too, so
 *     every silent drop converges without waiting for a reconnect.
 *
 * Read-only mounts: when the access record says `write: false`, the facet
 * mutators throw. A complete snapshot corrects optimistic edits in place,
 * including local deletions an ordinary merge cannot undo. An edit through a
 * handle of a nested type does not pass the mutators; it is never sent and is
 * corrected the same way, also when write access returns in the meantime.
 *
 * @module svelte-adapter-uws/plugins/crdt/channel
 */

import * as Y from 'yjs';
import { MergingDoc } from './merge.js';
import { restoreSnapshot, detachTypeTree } from './rollback.js';
import { relayRoom, writeUpdate } from './order.js';
import { beyond, contentBytes, cut, lacks, pack, settled, waiting } from './parts.js';
import { applySyncAnswer } from './sync.js';
import { on, status, bindIngress, registerWireCodec } from '../../client.js';
import { formatDiagnostic } from '../../client-diagnostic.js';
import { randomU32, setTimer, clearTimer } from '../../client-runtime.js';
import { onCrdtFrame, CRDT_TOPIC_PREFIX } from './client.js';
import { CRDT_INGRESS_KIND, CRDT_INGRESS_SCHEMA_VERSION, CRDT_SYNC_V2_CAPABILITY, deletionsId, encodeCrdtIngressUpdate, toBytes } from './decode.js';

import { readPluginOptions, assertBooleanOption, assertTimerCeiling } from '../_shared/options.js';

/** Whether a channel has told the server that it reads a v2 sync answer. */
let announced = false;

const OPTION_KEYS = /* @__PURE__ */ new Set(['transport', 'gc', 'reconcileIntervalMs']);

/** Transaction origin for updates applied from the wire (never re-sent). */
const REMOTE_ORIGIN = /* @__PURE__ */ Object.freeze({ crdt: 'remote' });

/** How long a dependency gap may stand before the channel resyncs (ms). */
const PENDING_RESYNC_DEBOUNCE_MS = 250;

/** Retry cadence for a failed sync while the connection stays open (ms). */
const SYNC_RETRY_MS = 1000;

/**
 * Cadence of the healthy-channel background reconcile (ms). The
 * pending-structs detector only sees a loss when a causally-later struct
 * arrives referencing it, so a TERMINAL drop (the lost update had no
 * successor) would otherwise stand until the next reconnect; the reconcile
 * re-runs the state-vector exchange at this cadence to close that path. An
 * in-sync exchange costs one tiny request and an empty diff.
 */
const HEALTHY_RECONCILE_MS = 30000;

/** Pre-sync frame buffer bound; overflow drops oldest (pending-structs heals). */
const PRESYNC_BUFFER_CAP = 256;

/**
 * What a channel keeps of its local edits until a sync confirms them. After
 * so many, neighbours become one of up to so many bytes. Past the total it
 * forgets them, and the parts of a large upload are cut from the document.
 */
const KEPT_EDITS = 1024;
const KEPT_EDIT_BYTES = 4096;
const KEPT_BYTES = 8388608;

const EMPTY_UPDATE = /* @__PURE__ */ Uint8Array.of(0, 0);

/** A limit from the server, or none. @param {any} value */
const limitOf = (value) => (Number.isSafeInteger(value) && value > 0 ? value : Infinity);

/**
 * Pack two encoded relative positions into one opaque blob (a 4-byte little-endian
 * length prefix for the first, then the two byte runs). Keeps a range anchor a single
 * Uint8Array, consistent with the plugin's opaque-bytes surface. The 4-byte prefix
 * cannot overflow for any real position (an item-based position is a handful of bytes;
 * even a position into an empty type carrying an inline container name stays well under
 * 4 GiB), so the length is always exact - no silent wrap.
 * @param {Uint8Array} startBytes @param {Uint8Array} endBytes @returns {Uint8Array}
 */
function packRangeAnchor(startBytes, endBytes) {
	const out = new Uint8Array(4 + startBytes.length + endBytes.length);
	const n = startBytes.length;
	out[0] = n & 0xff;
	out[1] = (n >>> 8) & 0xff;
	out[2] = (n >>> 16) & 0xff;
	out[3] = (n >>> 24) & 0xff;
	out.set(startBytes, 4);
	out.set(endBytes, 4 + n);
	return out;
}

/**
 * Reverse of packRangeAnchor. Returns null for a malformed blob so a garbage anchor
 * resolves to "no selection" rather than throwing.
 * @param {any} bytes @returns {{ start: Uint8Array, end: Uint8Array } | null}
 */
function unpackRangeAnchor(bytes) {
	if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
	const startLen = (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0;
	if (4 + startLen > bytes.length) return null;
	return { start: bytes.subarray(4, 4 + startLen), end: bytes.subarray(4 + startLen) };
}

/** @param {Uint8Array} a @param {Uint8Array | null} b */
const sameBytes = (a, b) => a.length === b?.length && a.every((byte, i) => byte === b[i]);

/**
 * Create the channel for one CRDT document topic.
 *
 * @param {{
 *   transport: {
 *     sendUpdate: (bytes: number[]) => void,
 *     sync: (stateVector: number[], mountId: number) => Promise<{ topic?: string, access?: any, diff?: number[] | Uint8Array, format?: 1 | 2, sv?: number[] | Uint8Array, maxUpdateBytes?: number, maxFrameBytes?: number, maxDocumentBytes?: number } | null | undefined>,
 *     close?: (mountId: number) => void,
 *     ingress?: Record<string, unknown>,
 *     canSendBinaryUpdate?: (byteLength: number) => boolean
 *   },
 *   gc?: boolean,
 *   reconcileIntervalMs?: number
 * }} options
 */
export function createCrdtChannel(options) {
	if (options === null || typeof options !== 'object') {
		throw new Error('crdt: an options object with a transport is required');
	}

	options = readPluginOptions(options ?? {}, {
		factory: 'createCrdtChannel', types: 'createCrdtChannel options in svelte-adapter-uws/plugins/crdt/channel', known: OPTION_KEYS
	});
	assertBooleanOption('crdt: gc', options.gc);
	const transport = options.transport;
	if (!transport || typeof transport.sendUpdate !== 'function' || typeof transport.sync !== 'function') {
		throw new Error('crdt: transport with sendUpdate and sync is required');
	}
	// Zero disables background reconciliation; an absent interval uses the default.
	const reconcileIntervalMs = options.reconcileIntervalMs ?? HEALTHY_RECONCILE_MS;
	if (typeof reconcileIntervalMs !== 'number' || !Number.isFinite(reconcileIntervalMs) || reconcileIntervalMs < 0) {
		throw new Error('crdt: reconcileIntervalMs must be a non-negative finite number');
	}
	assertTimerCeiling('crdt: reconcileIntervalMs', reconcileIntervalMs);

	if (!announced) {
		announced = true;
		// Only a channel reads such an answer. It comes over the transport of the
		// application: no topic has this prefix.
		registerWireCodec('__crdt.sync:', { capability: CRDT_SYNC_V2_CAPABILITY, decode: () => null });
	}

	/** Takes over nested types deleted here: a snapshot can bring them back, and a kept handle must not write into it. @type {Y.Doc | null} */
	let detached = null;
	let applying = false;
	/** The bytes that the local transaction in progress deletes, without replaced map values: those go when the new ones arrive. */
	let deletedBytes = 0;
	/** The same with replaced map values: how much smaller the document gets. */
	let goneBytes = 0;
	/** Both for each local edit, but for one key press. @type {WeakMap<Uint8Array, [number, number]>} */
	const deletedBy = new WeakMap();
	const doc = new MergingDoc({
		gc: options.gc !== false,
		gcFilter(item) {
			if (applying) return true;
			const nested = item.content instanceof Y.ContentType ? detachTypeTree(item.content.type, detached ??= new Y.Doc()) : 0;
			const bytes = nested + contentBytes(item);
			goneBytes += bytes;
			if (item.parentSub === null || item.right === null) deletedBytes += bytes;
			return true;
		}
	});
	// Route the replica's actor id through the injectable RNG so a
	// deterministic harness reproduces identical struct ids run to run.
	doc.clientID = randomU32();
	// This mount's identity on the server: several channels on one connection
	// can resolve to the SAME document (two declarations sharing a topic, or
	// two argument tuples normalizing to one name), and the server counts
	// mounts - not syncs - so one mount's close never severs the others.
	const mountId = randomU32();
	// Binary upstream ingress: when the transport declares an ingress target,
	// bind `crdt.update:1` so updates travel as raw `0x03` frames with zero
	// `Array.from` / JSON serialization overhead. Reliable (`volatile: false`):
	// frames are never silently dropped under client socket backpressure, and
	// any not-yet-live or over-cap update falls back cleanly to JSON.
	const ingressTarget = transport.ingress && typeof transport.ingress === 'object' ? transport.ingress : null;
	const ingressHandle = ingressTarget !== null ? bindIngress(CRDT_INGRESS_KIND, ingressTarget) : null;
	// A JSON frame holds the name of a call and its arguments besides the bytes,
	// which is what the ingress target is made of.
	const frameOverhead = 256 + 3 * JSON.stringify(ingressTarget).length;

	let destroyed = false;
	let synced = false;
	let everSynced = false;
	// State vectors do not acknowledge deletes. Even after an upload, a
	// later downgrade needs one full exchange to confirm local edits.
	let localWrites = false;
	/**
	 * Local edits that the server may lack, one update each, the oldest first.
	 * They are the parts of an upload that is too large for one update.
	 * @type {Uint8Array[]}
	 */
	let edits = [];
	let editBytes = 0;
	/** What the server takes, as its last answer said. */
	let maxUpdateBytes = Infinity, maxFrameBytes = Infinity, maxDocumentBytes = Infinity;
	/** The size of a part. It fits into a JSON frame too, where a byte takes up to four characters. */
	let partBytes = Infinity;
	/** An upload in parts is under way. Local edits wait in `edits` meanwhile. */
	let uploading = false;
	/** Whether the next sync asks about a part that was just sent. */
	let askPart = false;
	/** What went up last, and how long it waits when the server does not take it. @type {Uint8Array | null} */
	let sent = null;
	let partRetryMs = SYNC_RETRY_MS;
	// Edits were rejected: only a complete snapshot removes them, whatever the
	// access is by the time it arrives.
	let rejected = false;
	let restoring = false;
	let degraded = false;
	/** Dispatched transport.sync calls that have not settled yet. */
	let inFlightSyncs = 0;
	/**
	 * Connection-epoch generation: bumped on every status transition. A sync
	 * is stamped with the generation it was issued under; a settle from an
	 * older generation is discarded (its reply describes a connection that no
	 * longer exists) and never blocks the current generation's sync - so a
	 * transport whose doomed request never settles cannot wedge the channel.
	 */
	let syncGen = 0;
	/** Generation of the in-flight sync, or -1 when none is in flight. */
	let syncInFlightGen = -1;
	let lastStatus = '';
	/** @type {{ read: boolean, write: boolean, comment: boolean } | null} */
	let access = null;
	const replacing = () => rejected || restoring || (localWrites && access?.write === false);
	/** The resolved wire topic, learned from the first sync reply. */
	let wireTopic = null;
	/** @type {(() => void) | null} */
	let tapUnsub = null;
	/** @type {any} */
	let retryTimer = null;
	/** @type {any} */
	let pendingResyncTimer = null;
	/** What the server's last answer left open. @type {Set<string>} */
	let unanswered = new Set();
	let gapReported = false;
	/** @type {any} */
	let reconcileTimer = null;
	/**
	 * Frames received while waiting for the topic or a replacement snapshot.
	 * @type {Array<{ topic: string, bytes: Uint8Array }>}
	 */
	let presyncBuffer = [];
	/** @type {((state: { synced: boolean, degraded: boolean, access: { read: boolean, write: boolean, comment: boolean } | null }) => void) | null} */
	let stateCb = null;
	// All handles for a name follow the same root when a snapshot replaces it.
	const facets = new Map();

	function notifyState() {
		if (stateCb === null || destroyed) return;
		try {
			stateCb({ synced, degraded, access: access === null ? null : { ...access } });
		} catch { /* the reactive layer's callback must not break the channel */ }
	}

	function setDegraded(value) {
		if (degraded === value) return;
		degraded = value;
		notifyState();
	}

	/** Whether an update of this size can go through the binary ingress now. @param {number} length */
	const canSendBinary = (length) => ingressHandle !== null && ingressHandle.live() &&
		(typeof transport.canSendBinaryUpdate !== 'function' || transport.canSendBinaryUpdate(length));

	/** Whether the server takes this update as it is. @param {Uint8Array} u8 */
	const fits = (u8) => u8.length <= partBytes || (u8.length <= maxUpdateBytes && (
		(u8.length + 16 <= maxFrameBytes && canSendBinary(u8.length)) ||
		JSON.stringify(Array.from(u8)).length + frameOverhead <= maxFrameBytes));

	/** @param {Uint8Array[]} list the local edits that the server may lack */
	function keep(list) {
		edits = list;
		editBytes = list.reduce((sum, edit) => sum + edit.length, 0);
	}

	/** Make one of small edits that follow each other. */
	function packEdits() {
		keep(pack(edits, Math.min(KEPT_EDIT_BYTES, partBytes)));
	}

	/**
	 * Send one local update upstream via binary ingress when live and within
	 * the transport's binary size guard, otherwise fall back to JSON.
	 * @param {Uint8Array} u8
	 */
	function sendUpstream(u8) {
		if (canSendBinary(u8.byteLength)) {
			const payload = encodeCrdtIngressUpdate(u8, mountId);
			if (payload !== null && ingressHandle.send(CRDT_INGRESS_SCHEMA_VERSION, payload, { volatile: false })) {
				return;
			}
		}
		transport.sendUpdate(Array.from(u8));
	}

	// Forward every locally-originated update upstream. Updates applied from
	// the wire carry REMOTE_ORIGIN and are never re-sent (no echo storm). An
	// update emitted before the channel is synced is deliberately NOT sent:
	// the next sync's two-way state-vector exchange uploads everything the
	// server lacks in one merged blob, so nothing is lost and nothing needs a
	// queue.
	function onDocUpdate(update, origin, _doc, transaction) {
		if (goneBytes > 0 && Math.max(goneBytes, update.length) > 64) deletedBy.set(update, [deletedBytes, goneBytes]);
		deletedBytes = goneBytes = 0;
		if (destroyed || origin === REMOTE_ORIGIN) return;
		if (restoring || access?.write === false) {
			if (transaction.meta.has(REMOTE_ORIGIN)) return;
			localWrites = rejected = true;
			if (restoring) return;
			const wasSynced = synced;
			synced = false;
			if (wasSynced) notifyState();
			if (lastStatus === 'open') resync();
			return;
		}
		localWrites = true;
		// The first answer that counts names the limits and the topic.
		if (wireTopic === null || partBytes < Infinity) {
			edits.push(update);
			editBytes += update.length;
			if (editBytes > KEPT_BYTES) keep([]);
			else if (edits.length % KEPT_EDITS === 0) packEdits();
		}
		if (!synced || uploading) return;
		if (fits(update)) return sendUpstream(update);
		uploading = true;
		setDegraded(true);
		resync();
	}
	doc.on('update', onDocUpdate);

	// After a remote update Yjs deletes the formatting marks it left without
	// effect, in a transaction of its own that starts between the first and the
	// last of these events. A writer passes that on. For a reader it is no edit.
	let cleaning = false;
	const cleanupEvents = Object.entries({
		// A callback's own transaction in there is not a remote one.
		afterTransaction(transaction) { applying = cleaning = transaction.origin === REMOTE_ORIGIN; },
		beforeTransaction(transaction) { if (cleaning) transaction.meta.set(REMOTE_ORIGIN, true); },
		afterTransactionCleanup() { cleaning = false; }
	});

	function bufferFrame(topic, bytes) {
		if (presyncBuffer.length >= PRESYNC_BUFFER_CAP) presyncBuffer.shift();
		presyncBuffer.push({ topic, bytes: new Uint8Array(bytes) });
	}

	/**
	 * Apply remote bytes; a malformed update drops without corrupting the doc.
	 */
	function applyRemote(u8, apply = Y.applyUpdate) {
		if (u8.length === 0) return; // an empty diff carries nothing
		if (replacing()) return bufferFrame(wireTopic, u8);
		const events = access?.write === false ? cleanupEvents : [];
		applying = true;
		for (const [name, mark] of events) doc.on(name, mark);
		try {
			apply(doc, u8, REMOTE_ORIGIN);
		} catch {
			return; // drop; the pending-structs detector or next sync reconciles
		} finally {
			for (const [name, mark] of events) doc.off(name, mark);
			applying = false;
		}
		checkPending();
	}

	/**
	 * What shows that something is missing: the start of each parked run of a
	 * client, and each parked delete behind what that client has parked. Edits on
	 * top of a parked run leave this as it is, a hole behind the run adds to it.
	 * @returns {Set<string>}
	 */
	function gaps() {
		const found = new Set();
		/** @type {Map<number, number>} */
		const ends = new Map();
		for (const update of [doc.store.pendingStructs?.update, doc.store.pendingDs]) {
			if (!update) continue;
			const { structs, ds } = Y.decodeUpdateV2(update);
			for (const { id: { client, clock }, length, constructor } of structs) {
				if (constructor === Y.Skip) continue;
				if (ends.get(client) !== clock) found.add(client + ':' + clock);
				ends.set(client, clock + length);
			}
			for (const [client, ranges] of ds.clients) {
				for (const { clock, len } of ranges) {
					// The end of a range: its start moves with every struct that arrives.
					if (!(clock + len <= ends.get(client))) found.add(client + '-' + (clock + len));
				}
			}
		}
		return found;
	}

	/** Whether something is missing that the server's last answer did not leave open. @param {Set<string>} found */
	const isNewGap = (found) => [...found].some((gap) => !unanswered.has(gap));

	/**
	 * A non-null pending set after an apply means a dependency gap: some
	 * earlier update never arrived. Schedule one debounced resync; the
	 * state-vector diff supplies the missing structs regardless of what was
	 * lost or where, unless the server lacks them too.
	 */
	function checkPending() {
		if (destroyed || pendingResyncTimer !== null) return;
		if (!doc.store.pendingStructs && !doc.store.pendingDs) return;
		pendingResyncTimer = setTimer(() => {
			pendingResyncTimer = null;
			if (destroyed) return;
			const found = gaps();
			if (found.size === 0) return;
			if (isNewGap(found)) return resync();
			if (gapReported) return;
			gapReported = true;
			console.warn(formatDiagnostic('warn', 'client.crdt', 'client.crdt.gap', 'A shared document refers to an edit that the server does not have. What depends on it stays hidden.', { topic: wireTopic }));
		}, PENDING_RESYNC_DEBOUNCE_MS);
	}

	// Binary frames arrive through the sink codec's global observer; route by
	// topic once known, buffer (bounded, copied - the frame's bytes are a view
	// into the socket message) while the first sync is still resolving it.
	const frameUnsub = onCrdtFrame((frame) => {
		if (destroyed) return;
		if (frame.op !== 'update' && frame.op !== 'snapshot') return;
		if (wireTopic !== null) {
			if (frame.topic === wireTopic) applyRemote(frame.bytes);
			return;
		}
		if (syncInFlightGen === -1) return;
		bufferFrame(frame.topic, frame.bytes);
	});

	/**
	 * The JSON tap: a connection without the binary capability - or one whose
	 * crdt wire state was poisoned by a backpressure drop - receives the same
	 * frames as JSON envelopes `{ op, bytes: number[] }`. Both paths converge
	 * on the same apply.
	 */
	function bindTap() {
		if (tapUnsub !== null || wireTopic === null) return;
		const unsub = on(wireTopic).subscribe((ev) => {
			if (destroyed || ev === null || typeof ev !== 'object') return;
			if (ev.event !== 'crdt') return;
			const d = ev.data;
			if (d === null || typeof d !== 'object') return;
			if (d.op !== 'update' && d.op !== 'snapshot') return;
			const u8 = toBytes(d.bytes);
			if (u8 !== null) applyRemote(u8);
		});
		if (destroyed) {
			unsub();
			return;
		}
		tapUnsub = unsub;
	}

	function clearRetry() {
		if (retryTimer !== null) {
			clearTimer(retryTimer);
			retryTimer = null;
		}
	}

	function scheduleRetry(ms = SYNC_RETRY_MS) {
		if (destroyed || retryTimer !== null) return;
		retryTimer = setTimer(() => {
			retryTimer = null;
			// A page that is hidden meanwhile goes on with an upload in parts.
			if (destroyed || (lastStatus !== 'open' && !(lastStatus === 'suspended' && uploading))) return;
			// Retry while un-synced, degraded, OR while a dependency gap stands.
			// The degraded case covers a failed exchange on an otherwise-synced
			// channel (a background reconcile hitting a server blip): synced stays
			// true there - outbound edits must not pause on a healthy socket - so
			// without this clause nothing would ever clear the degraded latch and
			// the reconcile chain (which skips while degraded) would be disabled
			// until an unrelated reconnect.
			if (!synced || degraded || doc.store.pendingStructs || doc.store.pendingDs) resync();
		}, ms);
	}

	function closeMount() {
		if (typeof transport.close !== 'function') return;
		try { transport.close(mountId); } catch { /* never throw out of destroy or sync settle */ }
	}

	/**
	 * Make parts of the edits: small ones become one, one that is too large several.
	 * @returns {number} the size of the document without the edits, if one was too large
	 */
	function divideEdits() {
		let size = 0;
		if (!edits.every(fits)) {
			// The size of the document with an edit, but without those after it.
			size = Y.encodeStateAsUpdate(doc).length;
			const parts = [];
			for (let i = edits.length - 1; i >= 0; i--) {
				const edit = edits[i], [deleted, gone] = deletedBy.get(edit) ?? [0, 0];
				// Nothing of an edit goes up that the document has no room for beside what it deletes.
				const own = fits(edit) || size + deleted > maxDocumentBytes - relayRoom(maxDocumentBytes) ? null : cut(edit, partBytes, undefined, fits);
				parts.push(...(own?.left === null ? own.parts.reverse() : [edit]));
				size += gone - edit.length;
			}
			edits = parts.reverse();
		}
		packEdits();
		keep(pack(edits, partBytes));
		return size;
	}

	/**
	 * Send what the server lacks. If that is too large for one update, send a
	 * part of it and ask then what the server has.
	 * @param {Uint8Array} mine all that this replica has beyond the server's state
	 * @param {Uint8Array} vector the server's state
	 * @param {() => Map<number, Array<{ clock: number, len: number }>>} known the server's deletes
	 * @param {boolean} asked whether this answer is about the part that was sent last
	 * @param {number} confirmed up to which of its own clocks the server must have everything
	 * @param {boolean} told whether the answer names the server's deletes
	 * @returns {boolean} whether nothing is left to send
	 */
	function upload(mine, vector, known, asked, confirmed, told) {
		const clocks = Y.decodeStateVector(vector);
		// Without the server's deletes, its clocks still show which inserts it lacks.
		const missing = (/** @type {Uint8Array} */ update) => lacks(update, clocks, told ? known : null);
		// The server has not taken what was sent before it was asked.
		const refused = sent !== null && missing(sent);
		const again = refused || (clocks.get(doc.clientID) ?? 0) < confirmed;
		if (!refused) partRetryMs = SYNC_RETRY_MS;
		// Those after it stay as well: a server that is restarted later can lack
		// any of them, and a hole between two edits would never close.
		const first = edits.findIndex(missing);
		keep(first < 0 ? [] : edits.slice(first));
		// What waits here for a lost edit can wait on the server too, for ever,
		// and its state does not tell. So it goes up last, and nothing waits for it.
		const apart = doc.store.pendingStructs || doc.store.pendingDs;
		const own = apart ? settled(doc, vector) : mine;
		const last = (/** @type {Uint8Array[]} */ ...rest) => {
			const updates = fits(mine) ? [mine] : [...rest, ...(apart ? waiting(doc, partBytes, fits) : [])];
			for (const each of updates) if (!destroyed && each[1] !== 0) sendUpstream(each);
			return true;
		};
		/** From the document as it is now, without regard to what was one edit. */
		const fromDocument = () => cut(own, partBytes, known(), fits);
		let next = own, more = false;
		if (!fits(own)) {
			if (!told && own[0] === 0) {
				// Only deletes are left, and asking would not show which of them arrived.
				sent = null;
				return last(...cut(own, partBytes).parts);
			}
			// A server that was restarted can lack more than the last edits.
			const lost = beyond(own, edits, known());
			let left = null;
			if (lost.structs) {
				const { parts, left: value } = fromDocument();
				keep(parts);
				left = value;
			} else if (told && lost.deletes.size > 0) keep([...cut(writeUpdate([], lost.deletes), partBytes).parts, ...edits]);
			const before = divideEdits();
			if (edits.length > 0 && !fits(edits[0]) && before + own.length <= maxDocumentBytes - relayRoom(maxDocumentBytes)) {
				// What was too large in it can be gone from the document by now.
				const now = fromDocument();
				if (now.left === null) keep(now.parts);
			}
			next = edits[0] ?? left ?? EMPTY_UPDATE;
			more = edits.length > 1 || (edits.length === 1 && left !== null) || (!told && lost.deletes.size > 0);
		}
		/** The server does not have it, and asking again at once would change nothing. */
		const wait = () => {
			sent = next;
			uploading = true;
			setDegraded(true);
			// Later each time: a check in front of the document can refuse it for good.
			scheduleRetry(partRetryMs);
			partRetryMs = Math.min(partRetryMs * 2, HEALTHY_RECONCILE_MS);
			return false;
		};
		if (!fits(next)) {
			// Everything before it has arrived. The transport refuses it, once for a
			// connection. The binary way gets a second to open if that would do.
			const early = ingressHandle !== null && !ingressHandle.live() && next.length <= maxUpdateBytes && next.length + 16 <= maxFrameBytes;
			if (early) ingressHandle.reannounce();
			if (partRetryMs === (early ? 2 : 1) * SYNC_RETRY_MS) last(next);
			return destroyed || wait();
		}
		if (refused && asked) return wait();
		sent = next;
		// One that was refused before is asked about, any other is taken to arrive.
		if (!more && !again) return last(next);
		sendUpstream(next);
		if (destroyed) return true;
		uploading = true;
		if (synced) setDegraded(true);
		if (ingressHandle !== null && !ingressHandle.live()) ingressHandle.reannounce();
		askPart = true;
		resync();
		return false;
	}

	/** Sentinel: a sync discarded before its request was sent. */
	const SYNC_DISCARDED = Object.freeze({});

	function resync() {
		if (destroyed) return;
		// Dedupe only against an in-flight sync of the CURRENT generation: a
		// doomed sync from a previous connection epoch must never block the
		// new one, however (or whether) it settles.
		if (syncInFlightGen === syncGen) return;
		const gen = syncGen;
		syncInFlightGen = gen;
		const askedPart = askPart;
		askPart = false;
		// All that was typed by now has been sent, and arrives before the question.
		const confirmed = synced && !uploading ? Y.getState(doc.store, doc.clientID) : 0;
		const snapshot = wireTopic === null || replacing();
		let sv, deletions = 0;
		/** The deletes of this replica as an update. @type {Uint8Array | null} */
		let own = null;
		try {
			sv = [0];
			if (!snapshot) {
				let vector = Y.encodeStateVector(doc);
				own = Y.encodeStateAsUpdate(doc, vector);
				// Fewer deletions are shorter than the entry in JSON.
				if (own.length > 32) {
					const clocks = Y.decodeStateVector(vector), id = deletionsId(own);
					if (!clocks.has(id)) vector = Y.encodeStateVector(clocks.set(deletions = id, 0));
				}
				sv = Array.from(vector);
			}
		} catch {
			sv = [];
		}
		const asked = gaps();
		let dispatched = false;
		Promise.resolve()
			.then(() => {
				// Re-check before the request leaves: a destroy (or an epoch
				// flip) in the same task must not send a sync the server would
				// pair with a reference no close will ever release.
				if (destroyed || gen !== syncGen) return SYNC_DISCARDED;
				dispatched = true;
				inFlightSyncs++;
				return transport.sync(sv, mountId);
			})
			.then((reply) => {
				if (dispatched) {
					dispatched = false;
					inFlightSyncs--;
				}
				if (syncInFlightGen === gen) syncInFlightGen = -1;
				if (reply === SYNC_DISCARDED) return;
				const hasReply = reply !== null && reply !== undefined && typeof reply === 'object';
				if (destroyed) {
					// Destroyed while this sync was in flight: if the server
					// claimed the mount only after destroy()'s close arrived
					// (for example after an async guard), close now so the
					// mount does not stay pinned on the socket. Server close is
					// idempotent when the destroy-time close already won.
					if (hasReply) closeMount();
					return;
				}
				// Record that the server answered before any epoch discard or
				// synchronous callback: a stale-epoch reply on the same live
				// socket (for example 'open' -> 'suspended') or a re-entrant
				// destroy() during initial-sync callbacks must still release
				// the mount on destroy().
				if (hasReply) everSynced = true;
				if (gen !== syncGen) return; // a stale epoch's reply: discard
				// Bind once. An unnamed initial sync or a reply for another
				// topic must never replace this replica.
				const name = reply?.topic;
				const topic = name == null ? wireTopic : typeof name === 'string' && name && CRDT_TOPIC_PREFIX + name;
				const record = reply?.access;
				const invalid = record != null && (typeof record !== 'object' || Array.isArray(record)
					|| [record.read, record.write, record.comment].some(v => v !== undefined && typeof v !== 'boolean'));
				const diff = toBytes(reply?.diff);
				const vector = toBytes(reply?.sv);
				// v1 starts with the number of clients, v2 with a zero. An answer
				// with the wrong format would else read as an empty document.
				const misread = sv.length === 1 && vector?.[0] && diff?.length > 2 && (diff[0] === 0) !== (reply.format === 2);
				if (!hasReply || invalid || misread || !topic || (wireTopic && topic !== wireTopic)) {
					setDegraded(true);
					scheduleRetry();
					return;
				}
				// The server re-runs the guard on every sync (a mid-session
				// downgrade takes effect through this reply), and the background
				// reconcile makes this exchange the standard delivery path for a
				// revocation - so an access CHANGE must always reach the state
				// callback, even on an otherwise-silent healthy reconcile, or the
				// UI keeps inputs enabled while the mutators throw.
				let accessChanged = false;
				let next = access;
				if (record != null) {
					next = {
						read: !!record.read,
						write: !!record.write,
						comment: !!record.comment
					};
					accessChanged = access === null
						|| access.read !== next.read
						|| access.write !== next.write
						|| access.comment !== next.comment;
					// A grant has to wait until the rejected edits are gone.
					if (!rejected || !next.write) access = next;
				}
				maxUpdateBytes = limitOf(reply.maxUpdateBytes);
				maxFrameBytes = limitOf(reply.maxFrameBytes);
				maxDocumentBytes = limitOf(reply.maxDocumentBytes);
				partBytes = Math.min(maxUpdateBytes, Math.floor((maxFrameBytes - frameOverhead) / 4));
				if (wireTopic === null) {
					wireTopic = topic;
					bindTap();
					if (destroyed) return;
				}
				const answer = { diff, format: reply.format, pieces: reply.pieces };
				const apply = (to, _diff, origin) => applySyncAnswer(to, answer, origin);
				let before = new Set();
				// Frames that wait or are buffered can be from a server that has lost
				// them since.
				const empty = !doc.store.clients.size && !doc.store.pendingStructs && !doc.store.pendingDs && !presyncBuffer.length;
				const replaced = replacing();
				if (replaced) {
					const changed = synced || accessChanged;
					synced = false;
					if (!snapshot) {
						// A delta omits structs already present in the local vector.
						rejected = true;
						if (changed) notifyState();
						if (lastStatus === 'open') resync();
						return;
					}
					const notify = reply.sv != null && !vector ? null : restoreSnapshot(doc, diff, vector, facets, apply);
					if (notify === null) {
						if (degraded && changed) notifyState();
						setDegraded(true);
						scheduleRetry();
						return;
					}
					localWrites = rejected = uploading = false;
					sent = null;
					keep([]);
					restoring = true;
					for (const emit of notify) {
						try { emit(); } catch { /* isolate consumers */ }
					}
					restoring = false;
					// A callback edited a nested type. Its next call would do the
					// same, so this goes without another round of callbacks.
					if (rejected && !destroyed) {
						restoreSnapshot(doc, diff, vector, facets, apply);
						localWrites = rejected = false;
					}
					if (destroyed || gen !== syncGen) return;
					checkPending();
				} else if (diff !== null) {
					before = gaps();
					applyRemote(diff, apply);
					if (destroyed) return;
				}
				if (diff !== null) {
					// The server lacks what it was asked for and did not send, and
					// what its own answer waits for. A frame that got lost since
					// the question is neither.
					unanswered = new Set([...gaps()].filter((gap) => asked.has(gap) || !before.has(gap)));
				}
				// Replay anything that raced past the diff while the topic was
				// unknown; overlap is a no-op (idempotent merge).
				if (presyncBuffer.length > 0) {
					const buffered = presyncBuffer;
					presyncBuffer = [];
					for (let i = 0; i < buffered.length; i++) {
						if (destroyed) return;
						if (buffered[i].topic === wireTopic) applyRemote(buffered[i].bytes);
					}
					if (destroyed) return;
				}
				// A callback edited a nested type on a read-only mount.
				if (rejected) return;
				access = next;
				// Upload exactly what the server lacks (the offline flush). A
				// read-only mount skips it: the server would reject the bytes. One
				// that was just replaced has nothing of its own.
				if (vector?.length && access?.write !== false && !replaced) {
					let mine = null;
					try {
						mine = Y.encodeStateAsUpdate(doc, vector);
					} catch { /* malformed server vector: skip the upload, stay correct */ }
					// The answer holds all deletes of the server. It is empty when the
					// request named the same ones.
					let held;
					const known = () => held ??= (diff?.length
						? (reply.format === 2 ? Y.decodeUpdateV2 : Y.decodeUpdate)(diff)
						: Y.decodeUpdate(diff && deletions && own ? own : EMPTY_UPDATE)).ds.clients;
					// A state vector does not cover deletions, so `mine` always has all
					// of the document, and so has the answer, unless it is empty
					// because the hash was right. Nothing goes up when they are the
					// same, or when all this replica has came with this answer. In
					// doubt it does: applying it again changes nothing.
					if (mine !== null && mine[1] !== 0 && (localWrites || !empty)
						&& !(diff?.length === 0 ? deletions === deletionsId(mine) : sameBytes(mine, diff))) {
						const done = upload(mine, vector, known, askedPart, confirmed, diff !== null);
						if (destroyed) return;
						if (!done) {
							if (accessChanged) notifyState();
							return;
						}
					} else if (mine !== null) {
						sent = null;
						keep([]);
					}
					if (partBytes === Infinity) keep([]);
				}
				if (lastStatus !== 'open' && !(lastStatus === 'suspended' && (synced || uploading))) {
					// Settled while disconnected (or pre-sync hidden): the data applied
					// (correct either way), but the connection it described is gone -
					// outbound sends stay paused and the next open resyncs.
					return;
				}
				const wasSynced = synced;
				synced = true;
				uploading = false;
				clearRetry();
				if (ingressHandle !== null && !ingressHandle.live()) ingressHandle.reannounce();
				if (degraded) {
					setDegraded(false); // notifies with the fresh synced + access values
				} else if (!wasSynced || accessChanged) {
					notifyState();
				}
				// else: a healthy background reconcile that changed nothing - no
				// redundant state callback every cadence tick.
			})
			.catch(() => {
				if (dispatched) {
					dispatched = false;
					inFlightSyncs--;
				}
				if (syncInFlightGen === gen) syncInFlightGen = -1;
				if (destroyed || gen !== syncGen) return;
				// A failed sync (offline, server restarting, version skew)
				// leaves the replica on its current basis - still readable,
				// still writable-locally; retry while the connection is open.
				setDegraded(true);
				scheduleRetry();
			});
	}

	// The status store delivers the current value on subscribe, so a channel
	// constructed on an already-open connection syncs immediately. A healthy
	// tab-visibility toggle (`open -> suspended -> open`) keeps the same live
	// socket and preserves `synced = true` so refocus skips a redundant full
	// state-vector resync (still healing if degraded or if pending causal gaps
	// accumulated). Any real disconnect or pre-sync hide bumps `syncGen`,
	// marks the channel un-synced, and resyncs on the next `open`.
	const statusUnsub = status.subscribe((s) => {
		const prev = lastStatus;
		const changed = s !== prev;
		lastStatus = s;
		if (destroyed) return;
		if (s === 'suspended') {
			if (prev === 'open' && (synced || uploading)) return;
			if (changed) syncGen++;
			if (synced) {
				synced = false;
				notifyState();
			}
			return;
		}
		// A part that was not taken goes up again with the next connection, not at the end of its wait.
		sent = null;
		if (s === 'open') {
			if (uploading) clearRetry();
			if (prev === 'suspended' && synced) {
				if (degraded || isNewGap(gaps())) {
					syncGen++;
					resync();
				}
				return;
			}
			if (changed) syncGen++;
			synced = false;
			resync();
			return;
		}
		if (changed) syncGen++;
		if (synced) {
			synced = false;
			notifyState();
		}
	});

	/**
	 * The healthy-channel background reconcile: a self-rescheduling tick that
	 * re-runs the sync exchange while the channel is open and synced. This is
	 * what converges a TERMINAL drop - a lost fan-out frame with no causal
	 * successor leaves pendingStructs null, so the loss detector never fires
	 * and, without this, the replica would stay behind until the next
	 * reconnect. Skips itself while un-synced or degraded (the retry loop owns
	 * recovery there) and while a sync is already in flight; each in-sync tick
	 * costs one state-vector request, answered without a diff.
	 */
	function scheduleReconcile() {
		if (destroyed || reconcileIntervalMs === 0 || reconcileTimer !== null) return;
		reconcileTimer = setTimer(() => {
			reconcileTimer = null;
			if (destroyed) return;
			if (lastStatus === 'open' && synced && !degraded && syncInFlightGen === -1) resync();
			scheduleReconcile();
		}, reconcileIntervalMs);
	}
	scheduleReconcile();

	function assertWritable() {
		if (access?.write === false) {
			throw new Error(
				'crdt: this document is read-only for this connection (the guard returned write: false); ' +
				'check .readOnly before mutating'
			);
		}
	}

	function facet(name, kind, Type) {
		let root = facets.get(name);
		if (!root) {
			root = { kind, type: doc.get(name, Type), listeners: new Map() };
			facets.set(name, root);
		} else if (root.kind !== kind) {
			throw new Error('crdt: container "' + name + '" is already a ' + root.kind + '; one name, one kind');
		}
		return root;
	}

	/**
	 * Wire one observer to a Yjs type, isolating reactive-layer callbacks.
	 * @param {any} root
	 * @param {(event: any) => any} translate
	 */
	function makeOnChange(root, translate) {
		return (cb) => {
			if (typeof cb !== 'function') throw new TypeError('crdt: onChange callback must be a function');
			if (destroyed) return () => {};
			const observer = (event) => {
				if (destroyed) return;
				try { cb(translate(event)); } catch { /* isolate consumers */ }
			};
			root.listeners.set(observer, cb);
			root.type.observe(observer);
			return () => {
				if (root.listeners.delete(observer)) root.type.unobserve(observer);
			};
		};
	}

	return {
		/**
		 * A keyed container facet. Values are plain JSON values with
		 * replace-on-write semantics (`m.set(k, { ...m.get(k), title })`);
		 * nested collaborative structures are sibling named containers on the
		 * same document, not nested values.
		 * @param {string} [name]
		 */
		map(name = 'root') {
			const root = facet(name, 'map', Y.Map);
			return {
				get(key) { return root.type.get(key); },
				has(key) { return root.type.has(key); },
				get size() { return root.type.size; },
				keys() { return root.type.keys(); },
				values() { return root.type.values(); },
				entries() { return root.type.entries(); },
				toJSON() { return root.type.toJSON(); },
				set(key, value) {
					assertWritable();
					doc.transact(() => { root.type.set(key, value); });
				},
				delete(key) {
					assertWritable();
					doc.transact(() => { root.type.delete(key); });
				},
				clear() {
					assertWritable();
					doc.transact(() => { root.type.clear(); });
				},
				/** cb receives the Set of changed keys (read back what you need). */
				onChange: makeOnChange(root, (event) => new Set(event.keysChanged))
			};
		},

		/**
		 * An ordered container facet. Positions are stable under concurrent
		 * insert/delete (each element carries a CRDT identity).
		 * @param {string} [name]
		 */
		array(name = 'root') {
			const root = facet(name, 'array', Y.Array);
			return {
				at(i) { return root.type.get(i); },
				get length() { return root.type.length; },
				toArray() { return root.type.toArray(); },
				toJSON() { return root.type.toJSON(); },
				push(...items) {
					assertWritable();
					if (items.length === 0) return;
					doc.transact(() => { root.type.push(items); });
				},
				insert(index, ...items) {
					assertWritable();
					if (items.length === 0) return;
					doc.transact(() => { root.type.insert(index, items); });
				},
				delete(index, length = 1) {
					assertWritable();
					doc.transact(() => { root.type.delete(index, length); });
				},
				/** cb receives the positional delta ({retain}/{insert}/{delete} steps). */
				onChange: makeOnChange(root, (event) => event.changes.delta)
			};
		},

		/**
		 * A collaborative text facet (character-level concurrent insert).
		 * @param {string} [name]
		 */
		text(name = 'root') {
			const root = facet(name, 'text', Y.Text);
			const clampIndex = (i) => {
				const n = Math.floor(Number(i));
				if (!Number.isFinite(n) || n < 0) return 0;
				return n > root.type.length ? root.type.length : n;
			};
			return {
				toString() { return root.type.toString(); },
				get length() { return root.type.length; },
				insert(index, content) {
					assertWritable();
					doc.transact(() => { root.type.insert(index, content); });
				},
				delete(index, length = 1) {
					assertWritable();
					doc.transact(() => { root.type.delete(index, length); });
				},
				/**
				 * Encode a [start, end) range as a position anchor that survives concurrent
				 * edits: a selection highlight stays on the same characters as other users
				 * insert and delete around it. Returns opaque bytes (a packed pair of encoded
				 * relative positions); pass them to resolveRange on any converged replica.
				 * The start binds right and the end binds left, so an insert exactly at
				 * either edge stays outside the range while an insert strictly inside it
				 * extends the range to keep covering the original characters. The offsets
				 * may come in either order. Two equal ones are a caret, which stays in
				 * front of text that others insert there. A read - no write access required.
				 * @param {number} start @param {number} end @returns {Uint8Array}
				 */
				anchorRange(start, end) {
					const a = clampIndex(start), b = clampIndex(end);
					const at = (index, assoc) => Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(root.type, index, assoc));
					const last = at(Math.max(a, b), -1);
					// The two bindings of a caret would point away from each other, and
					// text inserted there would become a selection.
					return packRangeAnchor(a === b ? last : at(Math.min(a, b), 0), last);
				},
				/**
				 * Resolve range anchor bytes (from anchorRange) to current { start, end }
				 * offsets against this replica's text, normalized so start <= end. Returns
				 * null if the blob is malformed or a position cannot be resolved against this
				 * replica (e.g. a different document, or before the first sync), so a stale
				 * selection drops rather than throws. If the anchored text was deleted the
				 * range collapses to a zero-width caret at the deletion point (a caret, not a
				 * ghost).
				 * @param {Uint8Array} bytes @returns {{ start: number, end: number } | null}
				 */
				resolveRange(bytes) {
					const parts = unpackRangeAnchor(bytes);
					if (parts === null) return null;
					// The framing check above validates only the length prefix, not that the
					// two runs are decodable positions. A truncated / mangled / stale-format
					// payload makes yjs decode throw, so guard it and drop to null - the
					// documented fail-safe (never throws on a garbage anchor).
					try {
						const as = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(parts.start), doc);
						const ae = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(parts.end), doc);
						if (as === null || ae === null) return null;
						return as.index <= ae.index
							? { start: as.index, end: ae.index }
							: { start: ae.index, end: as.index };
					} catch {
						return null;
					}
				},
				/** cb fires after each change; read `toString()` for the value. */
				onChange: makeOnChange(root, () => undefined)
			};
		},

		/**
		 * Batch several mutations into ONE transaction = one wire update (the
		 * multi-field atomic edit). Opt-in; each mutator is its own
		 * transaction by default.
		 * @param {() => void} fn
		 */
		transact(fn) {
			if (typeof fn !== 'function') throw new TypeError('crdt: transact requires a function');
			assertWritable();
			doc.transact(fn);
		},

		/** Observe channel state: `{ synced, degraded, access }`. One consumer. */
		onState(cb) {
			if (typeof cb !== 'function') throw new TypeError('crdt: onState callback must be a function');
			stateCb = cb;
			notifyState();
		},

		/** Re-run now. Initial open, reconnect and recovery-driven refocus also sync. */
		resync,

		/** The current access record, or null before the first sync reply. */
		get access() {
			return access === null ? null : { ...access };
		},

		/** True when the guard granted read but not write. */
		get readOnly() {
			return access?.write === false;
		},

		/** True after a successful sync on the CURRENT connection. */
		get synced() {
			return synced;
		},

		/** True while the last sync attempt failed, an upload goes on in parts, or the server does not take an edit. */
		get degraded() {
			return degraded;
		},

		/** The resolved wire topic, or null before the first sync reply. */
		get topic() {
			return wireTopic;
		},

		destroy() {
			if (destroyed) return;
			// The rest of an upload in parts goes out now. Nobody asks for the
			// server's state after each of them any more.
			if (uploading && (lastStatus === 'open' || lastStatus === 'suspended')) {
				try {
					divideEdits();
					for (const edit of edits) {
						if (!fits(edit)) break;
						sendUpstream(edit);
					}
				} catch { /* never throw out of destroy */ }
			}
			destroyed = true;
			// Tell the server this mount is gone so its reference releases
			// now, not at socket close. Cover in-flight syncs so a mount
			// already claimed on the server releases immediately; if the
			// server had not claimed yet, the late sync reply sends a
			// follow-up close once it settles. Lossy by contract: a lost
			// close frame self-heals when the connection drops.
			if (everSynced || inFlightSyncs > 0) closeMount();
			ingressHandle?.dispose();
			statusUnsub();
			frameUnsub();
			if (tapUnsub !== null) tapUnsub();
			tapUnsub = null;
			clearRetry();
			if (pendingResyncTimer !== null) {
				clearTimer(pendingResyncTimer);
				pendingResyncTimer = null;
			}
			if (reconcileTimer !== null) {
				clearTimer(reconcileTimer);
				reconcileTimer = null;
			}
			presyncBuffer = [];
			stateCb = null;
			for (const { type, listeners } of facets.values()) {
				for (const observer of listeners.keys()) type.unobserve(observer);
				listeners.clear();
			}
			doc.off('update', onDocUpdate);
			try { doc.destroy(); } catch { /* ignore */ }
			detached?.destroy();
		}
	};
}
