import { parentPort, threadId } from 'node:worker_threads';
import { clearImmediateTimer, setImmediateTimer } from '../runtime.js';
import { createRelayOrdinalStreams } from '../utils/relay-streams.js';
import { envelopePrefixCache, streamTracking } from './state.js';
import { activeTraceContext, normalizeTraceContext } from '../tracing.js';
import { appendRelayTrace, encodePublishFrameScratch, encodePublishBatchedFrameScratch, encodePublishCoalescedFrameScratch } from '../relay-ring.js';

/**
 * Per-topic outbound relay streams: what this worker has handed to the relay.
 *
 * `ord` counts the frames sent for a topic and `birth` is when the first one was
 * sent. A separate generation identifies reopenings even at the same physical
 * instant. Together with this worker's thread id they let a RECEIVER check the
 * stream for holes (see handler/state.js `recordOriginStream`) - the frames it
 * should have received from us, numbered densely, plus the instant the stream
 * began so it can tell "I lost the prefix" from "this was already running before
 * I attached".
 *
 * Why a separate counter rather than reusing the publish seq: the seq is not
 * dense over THIS path. A topic also published locally-only (`{ relay: false }`,
 * or the game lane) advances the seq without sending anything, so a receiver
 * would see a jump and cry wolf; an explicit `{ seq: n }` authority interleaves
 * values from several workers, so per-origin contiguity is meaningless; and a
 * `{ seq: false }` topic has no number at all. This counter has exactly one
 * meaning - frames we relayed for this topic - so a hole in it is a lost frame
 * and never anything else.
 *
 * At most 4096 topics. Returning after eviction opens a new generation, which
 * invalidates the receiver's previous continuity instead of reusing ordinals.
 */
const relayStreams = createRelayOrdinalStreams();

/**
 * Allocate this worker's next relay ordinal for `topic`, opening the stream (and
 * dating it) on first use.
 *
 * MUST be called at the moment the frame is handed to the wire, never when it is
 * queued. The two senders here reach the wire on different schedules - batchRelay
 * defers a tick, relayBatched goes out synchronously. With queue-time numbers
 * a later batch could deliver higher ordinals before the queued single arrives,
 * temporarily leaving a hole in the receiver's view.
 * Allocating at the wire makes ordinal order and arrival order the same order by
 * construction, for every sender and every schedule.
 *
 * Returns null when nothing will read the numbering (every worker in a cluster
 * runs one config, so a receiver would discard it), which keeps both the map and
 * the 28 bytes per frame out of the default deployment entirely.
 * @param {string} topic
 * @returns {{ ord: number, birth: number, generation: number } | null}
 */
function nextRelayOrdinal(topic) {
	if (!streamTracking.enabled) return null;
	return relayStreams.next(topic);
}

/**
 * One queued relay message. A coalesced entry (`coalesced: true`) carries the
 * caller's key and the value's JSON instead of an envelope; the primary
 * forwards it as `publish-coalesced` and it takes no stream ordinal.
 * @typedef {{topic: string, envelope?: string, compress?: boolean, seq?: number | null, epoch?: number | null, capability?: string, event?: string, data?: any, origin?: number, ord?: number, birth?: number, generation?: number, coalesced?: true, key?: string, json?: string, traceContext?: ReturnType<typeof activeTraceContext>}} RelayQueued
 */

/** @type {Array<RelayQueued> | null} */
let relayBatch = null;

/** @type {ReturnType<typeof setImmediate> | null} */
let relayTimer = null;

/**
 * The shared-memory ring writer toward the primary, when the cluster runs with
 * the relay ring enabled (see runtime/index.js). Null -> every relay rides
 * postMessage exactly as before.
 * @type {import('../relay-ring.js').RingWriter | null}
 */
let ringWriter = null;
let relayClosed = false;

/** Wired once at worker startup by runtime/index.js. */
export function setRelayRingWriter(writer) {
	ringWriter = writer;
	relayClosed = false;
}

/**
 * Stop relaying: close the outbound ring writer (if any), drop any queued
 * per-tick relay batch and refuse every later one, so no `Atomics.waitAsync`
 * flush wait, age timer, or pending flush timer remains alive during worker
 * teardown. Idempotent and safe before init.
 */
export function closeRelayRingWriter() {
	if (relayTimer !== null) {
		clearImmediateTimer(relayTimer);
		relayTimer = null;
	}
	relayBatch = null;
	if (relayClosed) return;
	relayClosed = true;
	try { ringWriter?.close?.(); } catch { /* best-effort teardown */ }
}

/**
 * Largest serialized envelope this worker will hand to the cluster relay, and
 * the sink that reports a refusal. Infinity -> no ceiling, which is the shape
 * every deployment had before this existed.
 *
 * WHY THE SENDER OWNS THIS. The ring's own ceilings describe a PEER's failure to
 * drain, so they cannot also police the size of what is being sent - that was
 * the conflation which let one large publish quarantine every healthy sibling at
 * once. Size is a property of the frame, known here, identical for every peer;
 * deciding it once at the sender is also the only way every peer gets the SAME
 * answer, so no sibling is left silently one frame behind the others.
 *
 * It is deliberately checked ABOVE the ring/postMessage split: `CLUSTER_RELAY_RING_KB=0`
 * is a documented configuration, and it must not forfeit the ceiling.
 *
 * Measured in encoded BYTES, with the free `String.prototype.length` read as
 * the fast path: UTF-8 never encodes below one byte per UTF-16 code unit and
 * never above three (an astral pair is four bytes for two units), so an
 * envelope whose code units times three fit under the ceiling is admitted
 * without a walk, and only the band above that measures with
 * `Buffer.byteLength`. Bytes are the unit every neighboring ceiling uses -
 * the per-peer spill ceilings and the reader's reassembly cap - and a
 * code-unit admission was breachable: a ceiling-sized multibyte envelope
 * passed the sender, fit the reader's headroom, and landed over every peer's
 * byte-measured backlog ceiling at once when the ring was behind - the
 * mass quarantine this ceiling exists to prevent, reopened through the unit
 * mismatch.
 * @type {number}
 */
let maxRelayEnvelopeBytes = Infinity;

/**
 * The byte size of `envelope` when it is over the ceiling, 0 when admitted.
 * Walks the string only in the band the fast path cannot decide, and on a
 * refusal - where the sink deserves the exact byte size it names.
 * @param {string} envelope
 * @returns {number}
 */
function envelopeBytesOverCeiling(envelope) {
	if (envelope.length * 3 <= maxRelayEnvelopeBytes) return 0;
	const bytes = Buffer.byteLength(envelope);
	return bytes > maxRelayEnvelopeBytes ? bytes : 0;
}

/** @type {((lane: 'publish' | 'batched' | 'coalesced', topic: string, bytes: number, limit: number) => void) | null} */
let onRelayFrameRefused = null;

/**
 * Wired once at worker startup by runtime/index.js, alongside the ring writer.
 * The refusal sink is injected rather than imported because this module has no
 * access to the metrics registry the handler builds.
 * @param {number} bytes
 * @param {((lane: 'publish' | 'batched' | 'coalesced', topic: string, bytes: number, limit: number) => void) | null} [onRefused]
 */
export function setRelayFrameCeiling(bytes, onRefused) {
	maxRelayEnvelopeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : Infinity;
	onRelayFrameRefused = onRefused ?? null;
}

/**
 * A refusal is never silent: the cluster did not receive the publish. Ordinary
 * publish lanes already delivered locally; relayCoalesced has no local-delivery step.
 * @param {'publish' | 'batched' | 'coalesced'} lane
 * @param {string} topic
 * @param {number} bytes
 * @param {number} [limit]
 */
function refuseRelayFrame(lane, topic, bytes, limit = maxRelayEnvelopeBytes) {
	try { onRelayFrameRefused?.(lane, topic, bytes, limit); } catch { /* never break a publish */ }
}

/**
 * Largest UTF-8 length of a topic, event or capability name: a relay-ring frame
 * carries each behind a u16 length. A longer one cannot be framed; it is
 * refused at the sender on both lanes, so every sibling gets the same answer
 * instead of the ring lane alone failing to decode it.
 */
export const MAX_RELAY_NAME_BYTES = 0xffff;

/** @param {string | undefined} name @returns {number} its byte size when too long to frame, else 0 */
function nameBytesOver(name) {
	if (typeof name !== 'string' || name.length * 3 <= MAX_RELAY_NAME_BYTES) return 0;
	const bytes = Buffer.byteLength(name);
	return bytes > MAX_RELAY_NAME_BYTES ? bytes : 0;
}

/** @param {RelayQueued} m @returns {number} the first oversized name's byte size, else 0 */
function relayedNameBytesOver(m) {
	return nameBytesOver(m.topic) || nameBytesOver(m.event) || nameBytesOver(m.capability);
}

/**
 * @param {string} topic
 * @param {string} envelope
 * @param {boolean} [compress] - Per-frame compress intent carried across the
 *   worker boundary so a relayed frame compresses on the receiving worker the
 *   same way it did locally. Absent (e.g. publishWire callers) -> uncompressed.
 * @param {number | null} [seq] - The stamped per-topic seq, carried as explicit
 *   metadata so the receiving worker advances its delivered-seq tracker without
 *   re-parsing the envelope string. Null/absent (a {seq:false} publish) leaves
 *   the topic out of the receiver's convergence comparison.
 * @param {string} [capability] - A wire codec's capability token, carried so a
 *   receiving worker with binary subscribers can re-derive the codec from its
 *   registry and re-encode binary locally instead of delivering the JSON envelope.
 *   Absent for a plain publish(), an unregistered codec, or a declined wire frame -
 *   the receiver then uses the envelope.
 * @param {string} [event] - The publish event name, for the receiver's re-encode.
 * @param {any} [data] - The raw publish payload (JSON-serializable by construction),
 *   for the receiver's re-encode. Absent -> the receiver uses the JSON envelope.
 * @param {boolean} [commit] - Flush in issue order and report whether this frame was admitted.
 *
 * The frame additionally carries this worker's identity and its per-topic relay
 * ordinal + stream birth, stamped at the flush below rather than by any caller:
 * every publish entry point funnels through this one function, and only the
 * sending worker can supply them (the primary forwards ring frames verbatim,
 * without ever parsing them, so it cannot stamp an origin on the way through).
 */
export function batchRelay(topic, envelope, compress, seq, capability, event, data, commit = false, epoch = null) {
	return queueRelay({ topic, envelope, compress, seq, epoch, capability, event, data }, commit);
}

/** @param {RelayQueued} message @param {boolean} commit */
function queueRelay(message, commit) {
	if (relayClosed || ringWriter?.closed) return false;
	// The flush inherits the first caller's context, which may differ from
	// every later entry (including an explicitly detached publish).
	const context = activeTraceContext();
	if (context) message.traceContext = normalizeTraceContext(context);
	if (commit) {
		if (relayTimer !== null) {
			clearImmediateTimer(relayTimer);
			relayTimer = null;
		}
		if (relayBatch === null) relayBatch = [message];
		else relayBatch.push(message);
		return flushRelayBatch(message);
	}
	if (relayBatch === null) armRelayBatch();
	/** @type {Array<RelayQueued>} */ (relayBatch).push(message);
	return true;
}

/**
 * Open the per-turn relay batch: the first queued message arms a same-turn setImmediate flush.
 * It stays ref'd. Node sleeps past an unref'd immediate armed in a timer or
 * immediate callback until something else wakes the loop, or exits without
 * running it.
 */
function armRelayBatch() {
	relayBatch = [];
	relayTimer = setImmediateTimer(flushRelayBatch);
}

/**
 * Hand queued relay messages to the wire in order.
 * @param {RelayQueued} [commit] - Entry whose actual relay admission the caller needs.
 * @returns {boolean}
 */
function flushRelayBatch(commit) {
	relayTimer = null;
	const batch = relayBatch;
	relayBatch = null;
	if (!batch) return false;
	// Frame admission, decided once for the whole relay and ABOVE the lane
	// split so both lanes inherit it. Ordinary publishes already reached this
	// worker's own subscribers; relayCoalesced deliberately performs no local
	// delivery. Only admitted frames enter an outbound ordinal stream. The fast
	// path checks lengths without allocating. Only
	// a message in the undecidable band needs a byte count.
	let admitted = batch;
	const ceiling = maxRelayEnvelopeBytes !== Infinity;
	let anyRefused = false;
	for (const m of batch) {
		if (relayedNameBytesOver(m) > 0 || (ceiling && relayedBytesOverCeiling(m) > 0)) { anyRefused = true; break; }
	}
	if (anyRefused) {
		admitted = [];
		for (const m of batch) {
			const lane = m.coalesced === true ? 'coalesced' : 'publish';
			const nameOver = relayedNameBytesOver(m);
			if (nameOver > 0) {
				refuseRelayFrame(lane, m.topic, nameOver, MAX_RELAY_NAME_BYTES);
				continue;
			}
			const over = ceiling ? relayedBytesOverCeiling(m) : 0;
			if (over > 0) {
				refuseRelayFrame(lane, m.topic, over);
				continue;
			}
			admitted.push(m);
		}
		if (admitted.length === 0) return false;
	}
	// Number admitted entries in wire order, after every refusal callback
	// has returned and before the ring/postMessage split.
	for (const m of admitted) {
		if (m.coalesced === true) continue;
		const stream = nextRelayOrdinal(m.topic);
		if (stream !== null) {
			m.origin = threadId;
			m.ord = stream.ord;
			m.birth = stream.birth;
			m.generation = stream.generation;
		}
	}
	if (ringWriter !== null) {
		if (ringWriter.closed) return false;
		// Ring path: each message is encoded to bytes ONCE here; the
		// primary forwards the framed bytes verbatim (no clone, no
		// parse) and only receiving workers decode. One notify wakes
		// the primary for the whole batch.
		let wroteAny = false;
		let committed = false;
		for (const m of admitted) {
			let frame;
			try {
				if (m.coalesced === true) {
					frame = encodePublishCoalescedFrameScratch(m.topic, /** @type {string} */ (m.event), /** @type {string} */ (m.key), /** @type {string} */ (m.json));
				} else {
					let dataInEnvelope = false;
					if (m.data !== undefined && typeof m.event === 'string' && typeof m.topic === 'string' && typeof m.envelope === 'string') {
						const byTopic = envelopePrefixCache.get(m.event);
						const prefix = byTopic !== undefined ? byTopic.get(m.topic) : undefined;
						if (prefix !== undefined && m.envelope.startsWith(prefix)) dataInEnvelope = true;
					}
					frame = encodePublishFrameScratch(m.topic, m.envelope, m.compress, m.seq, m.capability, m.event, m.data, m.origin, m.ord, m.birth, m.generation, m.epoch, dataInEnvelope);
				}
				if (m.traceContext) frame = appendRelayTrace(frame, m.traceContext);
			} catch {
				// Unreachable by construction (`data` produced the JSON
				// envelope, so it stringifies) - but a defensive fallback
				// must not silently drop a publish: ship this one via the
				// structured-clone path.
				if (postPublishBatch([m], m === commit ? commit : undefined)) committed = true;
				continue;
			}
			if (ringWriter.write(frame) !== false) {
				wroteAny = true;
				if (m === commit) committed = true;
			}
		}
		if (wroteAny) ringWriter.notify();
		return committed;
	}
	return postPublishBatch(admitted, commit);
}

/** @param {RelayQueued[]} messages @param {RelayQueued | undefined} commit */
function postPublishBatch(messages, commit) {
	if (parentPort === null) return false;
	try {
		parentPort.postMessage({ type: 'publish-batch', messages });
		return commit !== undefined && messages.includes(commit);
	} catch {
		// Contain structured-clone errors on the batch flush so one
		// uncloneable wire payload never terminates the worker or drops healthy
		// siblings; retry each entry individually, stripping non-cloneable wire
		// data to its already-serialized JSON envelope for async entries while
		// leaving a failing commit entry unstripped so the caller sees `false`
		// without double-sending.
		let committed = false;
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i];
			try {
				parentPort.postMessage({ type: 'publish-batch', messages: [m] });
				if (m === commit) committed = true;
			} catch {
				if (m !== commit && m.coalesced !== true && m.data !== undefined && m.envelope !== undefined) {
					try {
						parentPort.postMessage({
							type: 'publish-batch',
							messages: [{ ...m, capability: undefined, event: undefined, data: undefined }]
						});
					} catch { /* parent port closing or unrecoverable message */ }
				}
			}
		}
		return committed;
	}
}

/**
 * Frame-size admission for one queued message: its byte size when over the
 * ceiling, 0 when admitted. A publish is measured by its envelope, which already
 * names the topic and event. A coalesced frame carries the topic, event and key
 * beside the value, so all four count: a key is caller-sized, and leaving it out
 * would let a frame pass here that the primary's reassembly cap then refuses,
 * stopping this worker's whole relay stream.
 * @param {RelayQueued} m
 * @returns {number}
 */
function relayedBytesOverCeiling(m) {
	if (m.coalesced !== true) return envelopeBytesOverCeiling(/** @type {string} */ (m.envelope));
	const event = /** @type {string} */ (m.event);
	const key = /** @type {string} */ (m.key);
	const json = /** @type {string} */ (m.json);
	if ((m.topic.length + event.length + key.length + json.length) * 3 <= maxRelayEnvelopeBytes) return 0;
	const bytes = Buffer.byteLength(m.topic) + Buffer.byteLength(event) + Buffer.byteLength(key) + Buffer.byteLength(json);
	return bytes > maxRelayEnvelopeBytes ? bytes : 0;
}

/**
 * Queue one relay-only coalesced value (`platform.relayCoalesced`) on the same
 * per-tick batch as `batchRelay`, so it reaches every sibling in the order the
 * origin issued it relative to this worker's other single-publish relays. The
 * size ceiling measures the topic, event, key and `json` together; a coalesced frame takes no relay ordinal
 * because the value is unsequenced and latest-wins, so a dropped one is never a
 * stream hole.
 * @param {string} topic
 * @param {string} event
 * @param {string} key  the caller's coalesce key, '' when none
 * @param {string} json  the value, already serialized by the caller
 * @param {boolean} [commit] - Flush and report the entry's actual relay admission.
 */
export function batchRelayCoalesced(topic, event, key, json, commit = false) {
	return queueRelay({ topic, coalesced: true, event, key, json }, commit);
}

/**
 * One entry of a wire-level batched relay, exactly as platform.publishBatched
 * builds it. The envelope travels under `env` - NOT `envelope`, which is the
 * single-publish lane's field name on `batchRelay`'s entries. The two lanes
 * carry different shapes and nothing mechanical checks JS shapes here, so this
 * typedef is the one place the contract is written down; the receiver
 * (handler/lifecycle.js `relayPublishBatched`) asserts `env` on entry, and the
 * ceiling below reading the wrong lane's field once broke every clustered
 * publishBatched.
 * @typedef {{ topic: string, env: string, seq: number | null, epoch?: number | null, origin?: number, ord?: number, birth?: number, generation?: number }} RelayBatchedEntry
 */

/**
 * Relay one wire-level batched publish (`platform.publishBatched`) to the
 * cluster: over the ring when enabled, else as the `publish-batched`
 * postMessage. The receiving worker splits the batch into bounded WebSocket
 * frames after it has determined local subscriber capabilities.
 *
 * The batch travels as ONE frame but carries N logical publishes, so each event
 * takes its own ordinal in ITS topic's stream: losing the frame is losing one
 * frame per topic represented in it, and each of those streams must show the
 * hole. Stamped in place - the array is built fresh per call by the caller and
 * is never read again after this returns.
 *
 * This path writes SYNCHRONOUSLY while batchRelay defers a tick, which is exactly
 * why both number their frames as they reach the wire: a batch published after a
 * single publish on the same topic overtakes it, and must carry the earlier
 * ordinal to match.
 * @param {Array<RelayBatchedEntry>} events
 * @param {boolean} compress
 */
export function relayBatched(events, compress) {
	// The whole array travels as ONE frame, so the ceiling is measured over the
	// whole array and the refusal is wholesale - a batch cannot be half-relayed
	// without changing what a receiver dispatches. Above the lane split, for the
	// same reason as the single-publish path. Same byte-accurate admission as
	// there: the summed code units decide the certain-under case for free, and
	// only a batch inside the band walks its strings once.
	if (maxRelayEnvelopeBytes !== Infinity) {
		let units = 0;
		for (let i = 0; i < events.length; i++) units += events[i].env.length;
		if (units * 3 > maxRelayEnvelopeBytes) {
			let bytes = 0;
			for (let i = 0; i < events.length; i++) bytes += Buffer.byteLength(events[i].env);
			if (bytes > maxRelayEnvelopeBytes) {
				refuseRelayFrame('batched', events.length > 0 ? events[0].topic : '', bytes);
				return false;
			}
		}
	}
	if (relayClosed || ringWriter?.closed) return false;
	const streamBatch = streamTracking.enabled && events.length > 0
		? relayStreams.beginBatch(events.map((e) => e.topic))
		: null;
	if (streamBatch !== null) {
		for (let i = 0; i < events.length; i++) {
			const stream = streamBatch.entries[i];
			events[i].origin = threadId;
			events[i].ord = stream.ord;
			events[i].birth = stream.birth;
			events[i].generation = stream.generation;
		}
	}
	const traceContext = normalizeTraceContext(activeTraceContext());
	if (ringWriter !== null) {
		let frame;
		try {
			frame = encodePublishBatchedFrameScratch(events, compress);
			if (maxRelayEnvelopeBytes !== Infinity && frame.byteLength - 4 > maxRelayEnvelopeBytes * 4) {
				refuseRelayFrame('batched', events.length > 0 ? events[0].topic : '', frame.byteLength - 4, maxRelayEnvelopeBytes * 4);
				return false;
			}
			if (traceContext) frame = appendRelayTrace(frame, traceContext);
		} catch {
			frame = null; // Fall back to the structured-clone path below.
		}
		if (frame !== null) {
			if (ringWriter.write(frame) === false) return false;
			streamBatch?.commit();
			ringWriter.notify();
			return true;
		}
	}
	if (parentPort === null) return false;
	try {
		const message = { type: 'publish-batched', events, compress };
		if (traceContext) message.traceContext = traceContext;
		parentPort.postMessage(message);
		streamBatch?.commit();
		return true;
	} catch {
		return false;
	}
}
