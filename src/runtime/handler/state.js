// Shared mutable state for the handler runtime, gathered into one module so every
// split handler sub-module imports the SAME singleton bindings. Collections are
// 'export const' (mutated in place - the binding is never reassigned, so ESM's
// read-only live-binding rule does not bite). Reassigned scalars live on the
// 'counters' holder object, mutated via property access - NEVER 'export let',
// which would hand importers a frozen snapshot of the value at import time.

import { createSubscriberIndex } from './subscriber-index.js';
import { compiledMembers } from '../utils/compiled-members.js';
import { createCapCounts } from '../wire.js';
import { KNOWN_CAPABILITIES } from '../utils/hello-caps.js';
import { processMonotonicNow } from '../runtime.js';
import { MAX_RELAY_STREAMS } from '../utils/relay-streams.js';
import { createDivergenceDiagnosticStore } from '../divergence-diagnostics.js';
import { assertPublishRateTopic, topPublishRates } from '../utils/pressure.js';
import { detachName } from '../utils/topic.js';
import { OpenSockets } from '../utils/open-sockets.js';
import { receivesTopic } from '../utils/subscription-topics.js';
import { isGapNotice, mistakesGapNotice } from '../utils/gap-notice.js';
import { WS_SUBSCRIPTIONS } from '../utils/ws-symbols.js';
import { RequestSignals } from '../utils/request-signal.js';

/** Pooled HttpResponse abort-flag objects, reused to avoid per-request allocation. @type {{ aborted: boolean }[]} */
export const statePool = [];

/**
 * What ends the `request.signal` of each in-flight SSR and admin request.
 * Shutdown aborts whatever is still here when its drain budget runs out.
 */
export const requestSignals = new RequestSignals();

/** Envelope prefixes by event and then topic. @type {Map<string, Map<string, string>>} */
export const envelopePrefixCache = new Map();

/** In-memory static file cache, keyed by URL path (StaticEntry values). @type {Map<string, any>} */
export const staticCache = new Map();

/** Prerendered paths whose canonical URL has a trailing slash. @type {Set<string>} */
export const prerenderedDirStyle = new Set();

/** Live WebSocket connections (for fan-out walks, pressure sampling, shutdown). */
export const wsConnections = new OpenSockets();
export const topicSubscribers = compiledMembers(createSubscriberIndex(wsConnections));

/** Failed-open connections whose deferred 1011 close is waiting for drain or deadline. @type {Set<import('uWebSockets.js').WebSocket<any>>} */
export const failedOpenPendingCloses = new Set();

/** Per-topic monotonic broadcast sequence numbers, stamped into each envelope. @type {Map<string, number>} */
export const topicSeqs = new Map();

/**
 * Per-topic highest delivered sequence number this worker has OBSERVED, whether
 * it stamped the publish locally or received the originator's pre-stamped frame
 * over the cross-worker relay. Unlike `topicSeqs` (which only the publishing
 * worker advances), every worker that receives a relayed frame advances this for
 * the topic, so under a reliable in-process relay every worker converges to the
 * same value per topic. A worker that fell behind (a relay frame delivered to
 * some workers but not this one) holds a lower value, which a structural hash
 * over this map surfaces as a cross-worker divergence. A topic only ever
 * published with seq stamping disabled never enters this map and is excluded
 * from the comparison.
 *
 * A maximum only ever reveals a lost TAIL. A lost INTERIOR frame moves no
 * maximum at all, and is caught by `originStreams` below instead.
 * @type {Map<string, number>}
 */
export const maxSeenSeq = new Map();

/**
 * Bounded replica of primary-completed state-divergence diagnostics. The
 * primary broadcasts a record only after the aggregate detector has fired and
 * the bounded keyed sequence snapshots have been collected. `platform` exposes
 * metadata by default and exact-id lookup separately for the authenticated
 * admin plane.
 */
export const divergenceDiagnostics = createDivergenceDiagnosticStore();

/**
 * Has this worker ever recorded a seq it did not itself stamp?
 *
 * Latches on the first such record and never clears (outside the reset below,
 * which exists for suites that drive these recorders with fresh maps). It is
 * the gate on the monotone compare in `recordStampedSeen`: until a foreign
 * number has entered the observed registry, the counter really is the only
 * authority numbering these topics, it really is monotone in itself, and the
 * compare really is redundant. Afterwards it is none of those things.
 *
 * A latch rather than a per-topic mark because per-topic granularity costs a
 * second lookup on the publish lane, which is the entire expense being avoided.
 * Erring toward comparing is the safe direction: the cost of a needless compare
 * is nanoseconds, the cost of a missed one is a max that moved backward.
 */
let foreignSeqRecorded = false;

/** Test seam: forget the latch so a suite can drive both sides in one process. */
export function resetForeignSeqLatch() { foreignSeqRecorded = false; }

/** Whether the monotone compare is currently armed. Exposed for assertions. */
export function foreignSeqLatched() { return foreignSeqRecorded; }

/**
 * Record an observed `seq` for `topic` into a max-seen map, keeping the highest.
 * Used on the relay RECEIVE path, where frames can arrive out of order across
 * the worker `postMessage` boundary, so the monotone-max guard is required (a
 * blind overwrite could move the value backward and fabricate a divergence). The
 * local publish path already holds the freshly stamped (monotonic) seq and takes
 * `recordStampedSeen` below instead, which skips the compare while the counter
 * is the only authority in the map and keeps the membership report either way.
 * A non-number `seq` (a frame relayed for a `{ seq: false }` topic) is ignored,
 * so such topics never enter the map on any worker.
 *
 * Apart from setting the module's foreign-seq latch, it touches only the
 * supplied map, so a unit test can pass a fresh map per case and clear the latch
 * with `resetForeignSeqLatch`.
 *
 * @param {Map<string, number>} seenMap
 * @param {string} topic
 * @param {number} seq
 * @param {{ onSeenInsert(topic: string): void } | undefined} [bound]
 * @returns {void}
 */
export function recordSeen(seenMap, topic, seq, bound) {
	if (typeof seq !== 'number') return;
	// Every caller of this recorder is handling a number some OTHER authority
	// issued - a sibling worker's relay frame, or an explicit `seq` option from a
	// replay backend - which is exactly the condition that makes a bare stamped
	// write able to regress the maximum.
	foreignSeqRecorded = true;
	const prev = seenMap.get(topic);
	if (prev === undefined) {
		detachName(topic);
		seenMap.set(topic, seq);
		// A topic new to the map - the cold path; the bound caps the
		// observational registry the same way the counter map is capped.
		if (bound !== undefined) bound.onSeenInsert(topic);
		return;
	}
	if (seq > prev) seenMap.set(topic, seq);
}

/**
 * Record a freshly stamped counter `seq` for `topic` into a max-seen map.
 *
 * The local publish lanes hold a value they issued one line earlier, so the
 * write itself skips the compare: the monotone-max lookup `recordSeen` performs
 * exists for the reorder-prone relay RECEIVE path, and paying it on the hottest
 * lane in the runtime would buy nothing for a topic whose numbers this worker's
 * own counter issues in order.
 *
 * That reasoning holds only while the counter is the ONLY authority in the map.
 * It is not, on two ordinary shapes: a topic that also carries an explicit
 * numeric seq (the per-entry batch seq puts both on one topic by design, one
 * entry stamped and the next counted), and a clustered topic whose sibling's
 * relayed numbers land here through `recordSeen`. Against a foreign number the
 * counter is not monotone, so a topic recorded at 900000 and then published by
 * a counter sitting at 1 used to record 1 OVER 900000 - the observed maximum,
 * whose whole purpose is the highest seq seen for a topic, moving backward by
 * 899999. That value feeds the cross-worker convergence hash, where a backward
 * move is a fabricated divergence between workers that saw the publishes in a
 * different order, and the resume cutover floor, where it reads as `before` and
 * turns a clean handover into duplicate delivery.
 *
 * So the compare is paid, but only from the moment it can matter: `recordSeen`
 * latches on the first foreign number this worker records, and this recorder
 * takes the guarded path from then on. A worker that never meets one - a
 * single process publishing through its own counter - keeps the bare write and
 * measures at parity with it (bench/micro-seq-monotone-stamp-ab.mjs: +1.1% on
 * the hot-topic shape, with the arms crossing over between process runs, where
 * comparing unconditionally costs a consistent ~5.5%). Latch granularity rather
 * than per-topic because a per-topic mark costs the second lookup this shape
 * exists to avoid, and erring toward comparing is the safe direction.
 *
 * What it does share with `recordSeen` is the MEMBERSHIP report. A registry
 * bound caps a map by hearing about the entries that enter it, and a lane that
 * wrote the map directly was invisible to it: an application mixing an external
 * seq authority with ordinary adapter counters could hold a full ceiling of
 * observed topics from the relay and then add counter topics on top of it, one
 * per publish, with nothing left to notice. Coldness is read from the map's own
 * size across the write rather than from a preceding `has`, so a publish on a
 * topic the map already holds - every publish but the first - pays two field
 * reads and no second hash lookup.
 *
 * A non-number `seq` is ignored, exactly as in `recordSeen`: every call site
 * guards on the stamp being non-null, and the day one stops, a null recorded
 * here would become the `prev` that every later relay frame for that topic
 * compares against. It writes only the supplied map and reads the module's
 * foreign-seq latch to choose the compare, so a unit test can pass a fresh map
 * per case.
 *
 * @param {Map<string, number>} seenMap
 * @param {string} topic
 * @param {number} seq
 * @param {{ onSeenInsert(topic: string): void } | undefined} [bound]
 * @returns {void}
 */
export function recordStampedSeen(seenMap, topic, seq, bound) {
	if (typeof seq !== 'number') return;
	// Once any foreign number has been recorded on this worker, the counter is no
	// longer the only authority in this map and its value is no longer the
	// maximum by construction, so the write has to compare. A publish on a topic
	// no foreign seq ever touched takes the bare write it always did; the branch
	// is one already-hot boolean, and the alternative - a per-topic mark - costs
	// the lookup this whole shape exists to avoid.
	if (foreignSeqRecorded) {
		const prev = seenMap.get(topic);
		if (prev === undefined) {
			seenMap.set(topic, seq);
			if (bound !== undefined) bound.onSeenInsert(topic);
			return;
		}
		if (seq > prev) seenMap.set(topic, seq);
		return;
	}
	const before = seenMap.size;
	seenMap.set(topic, seq);
	if (bound !== undefined && seenMap.size !== before) bound.onSeenInsert(topic);
}

const originStreamBounds = new WeakMap();
// A topic can lose its observed sequence before its diagnostic streams retire.
// The weak marker shares the lifetime of those resident origins. Only sequence
// eviction writes it, so normal contiguous arrivals require no additional work.
const sequenceEvicted = new WeakSet();

/** @param {Map} streams @param {string} topic */
export function rememberEvictedRelaySequence(streams, topic) {
	const origins = streams.get(topic);
	if (origins !== undefined) sequenceEvicted.add(origins);
}

/** @param {string} topic */
export function hasRetiredRelaySequence(topic) {
	return sequenceEvicted.has(originStreams.get(topic));
}


/**
 * Per-(topic, origin) contiguity tracking for streams received over the
 * cross-worker relay - the state behind the interior-gap half of the
 * convergence hash.
 *
 * `maxSeenSeq` folds only each topic's HIGHEST seq, which catches a lost TAIL
 * (this worker's max lags its siblings') but is blind to a lost INTERIOR frame:
 * a worker that saw [2,3] and one that saw [1,2,3] both report max 3 and hash
 * identical. Contiguity is what distinguishes them.
 *
 * What is checked here is the relay ORDINAL each sending worker stamps on its
 * outbound frames (see handler/relay.js), NOT the publish seq. Only the ordinal
 * is dense on the path being audited: a publish seq skips numbers over the relay
 * whenever a topic is also published locally-only (`{ relay: false }` for an
 * external pub/sub source, or the game lane), and interleaves meaninglessly when
 * an explicit `{ seq: n }` authority stamps it from several workers at once.
 * The ordinal counts one thing - frames this origin handed to the relay for this
 * topic - so a hole in it is a dropped frame and nothing else. It also covers
 * `{ seq: false }` topics, which carry no seq to compare at all.
 *
 * Keyed by the origin's thread id, because each worker stamps its own 1-based
 * ordinal space.
 *
 * Unlike the maxima, a hole here is decidable by the worker that finds it: the
 * ordinal is dense at the origin by construction, so a worker holding 1 that
 * receives 3 KNOWS 2 was sent and never arrived. It needs no sibling to tell it
 * so, which is why a confirmed hole is REPORTED rather than folded into the
 * voted convergence hash. Voting on a self-evident fact would be worse than
 * useless: the publishing worker never receives its own frames, so it can hold
 * no view of the stream at all, and a loss that hit every receiver would make
 * the one worker that lost nothing the odd one out.
 *
 * `above` is allocated lazily (null while the stream is contiguous, the common
 * case) and `holeSince` is 0 when there is no open hole, so a healthy stream
 * costs one small object per (topic, origin).
 * @type {Map<string, Map<number, { generation: number | undefined, birth: number, provenAfter: number, w: number, hi: number, above: Set<number> | null, aboveMax: number, aboveRanges: Array<[number, number]>, saturated: boolean, forgottenFloor: number, holeSince: number, scannedHi: number }>>}
 */
export const originStreams = createOriginStreamRegistry();

/**
 * Bound total (topic, origin) records, including many origins on one topic.
 * Only resident records retain names. Fixed scalar history identifies an ambiguous return and the highest ordinal
 * it might already have delivered; format flags cover mixed identity metadata.
 * @param {number} [capacity]
 */
export function createOriginStreamRegistry(capacity = MAX_RELAY_STREAMS) {
	if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Relay stream capacity must be a positive safe integer');
	const streams = new Map();
	originStreamBounds.set(streams, { capacity, order: new Map(), newestBirth: -Infinity, newestGeneration: 0, highestOrdinal: 0, forgottenLegacy: false, forgottenVersioned: false });
	return streams;
}

/**
 * Whether the relay-contiguity tracker is running. Off unless the cross-worker
 * reporter is configured (`stateHashIntervalMs`), since nothing would ever read
 * what it tracks - so a default deployment pays one boolean test on the relay
 * receive path and allocates nothing. A holder, not `export let`, so the write
 * (handler.js, at reporter install) reaches the read site in lifecycle.js.
 * @type {{ enabled: boolean }}
 */
export const streamTracking = { enabled: false };

/**
 * Process-monotonic instant at which this worker wired its relay listeners, i.e.
 * the point from which a sibling's publish was owed to it. `Infinity` until then,
 * so a stream can never be judged to have started after we attached before we
 * actually have - an unattached or single-process worker classifies every first
 * sighting as a legitimate mid-stream join and reports no gaps.
 *
 * A holder, not `export let`, so the write (runtime/index.js, via the handler's
 * `markRelayAttached`) is visible to the read site in this module.
 * @type {{ at: number }}
 */
export const relayAttach = { at: Infinity };

/**
 * Latch the relay-attach instant. Called once per worker, from the site that
 * wires the relay listeners. Idempotent: the FIRST attach wins, because a later
 * one would move the boundary forward and re-classify already-tracked streams.
 * @returns {void}
 */
export function markRelayAttached() {
	if (relayAttach.at === Infinity) relayAttach.at = processMonotonicNow();
}

/**
 * How many ordinals above an open hole the buffer retains. Bounds what one lost
 * frame behind a live publisher can hold. Not a tuning knob.
 *
 * At the cap the buffer keeps the `MAX_PENDING_ABOVE` SMALLEST ordinals seen: an
 * arrival below the current maximum evicts that maximum. The report boundary is
 * the LOWEST arrival above the hole, so keeping the smallest is what makes that
 * boundary exact - everything between the watermark and it genuinely never came.
 * Simply refusing arrivals once full leaves a larger ordinal defining the
 * boundary while smaller ones that DID arrive go unrecorded, and the report then
 * names delivered frames as lost.
 *
 * Eviction never forgets that a frame ARRIVED for re-baselining purposes - that
 * is what `hi` is for, and the drain resumes from `hi` rather than from the
 * buffer. What it does cost is auditing: ordinals evicted above the reported hole
 * are no longer individually checkable, so a second loss inside the same window
 * is folded into the first report rather than counted. The reported `count` is
 * therefore frames PROVEN lost - a lower bound, not a total.
 */
export const MAX_PENDING_ABOVE = 64;

/**
 * How long an open hole must persist before it counts as a real drop.
 *
 * A hole means a higher ordinal arrived while a lower one is still missing. Both
 * relay channels are FIFO per origin (the ring is a byte ring; postMessage is an
 * ordered port), so the only way a hole fills later is the rare mixed-channel
 * case - a frame whose ring encode threw falls back to postMessage while its
 * batch-mates ride the ring - and that resolves within the same process in
 * microseconds. Anything still missing an order of magnitude beyond any
 * plausible in-process reorder is gone, not late.
 *
 * Confirmation is by TIME rather than by pending count so a drop is reported on
 * a quiet topic just as it is on a busy one; the count only bounds memory.
 */
export const GAP_CONFIRM_MS = 1000;

/**
 * Retain a delivered ordinal that no longer fits in `above` as one of a bounded
 * set of sorted, merged ranges. A busy damaged stream is normally one ascending
 * range, however many frames it carries, so this preserves exact contiguity
 * without returning to an unbounded per-frame Set.
 *
 * At the range cap we keep the LOWEST ranges: only the first delivered ordinal
 * above the watermark defines the currently reportable hole. Losses beyond all
 * retained ranges remain part of the documented lower-bound trade once a stream
 * has exceeded both bounds.
 *
 * Returns the lowest DELIVERED ordinal the cap forgot (the popped furthest
 * range's start, or an arrival beyond every retained range that a full array
 * could not record), or 0 when nothing was forgotten. While this has only
 * ever returned 0, the exact buffer plus the ranges are a COMPLETE record of
 * every arrival above the watermark, and the drain may treat an uncovered
 * ordinal below the coverage frontier as certainly lost. Once an ordinal has
 * been forgotten, absence stops meaning loss AT AND ABOVE the lowest
 * forgotten ordinal: a partial drain can later advance the watermark past
 * forgotten ARRIVALS, after which even the lowest retained arrival sits
 * above delivered frames the tracker no longer knows about - so the drain
 * records the floor and clamps every report below it.
 * @param {Array<[number, number]>} ranges
 * @param {number} ord
 * @returns {number} the lowest forgotten delivered ordinal, or 0
 */
function retainAboveRange(ranges, ord) {
	let i = 0;
	while (i < ranges.length && ranges[i][1] + 1 < ord) i++;
	if (i < ranges.length && ord >= ranges[i][0] - 1 && ord <= ranges[i][1] + 1) {
		if (ord < ranges[i][0]) ranges[i][0] = ord;
		if (ord > ranges[i][1]) ranges[i][1] = ord;
		while (i + 1 < ranges.length && ranges[i + 1][0] <= ranges[i][1] + 1) {
			ranges[i][1] = Math.max(ranges[i][1], ranges[i + 1][1]);
			ranges.splice(i + 1, 1);
		}
		return 0;
	}
	if (ranges.length < MAX_PENDING_ABOVE) {
		ranges.splice(i, 0, [ord, ord]);
		return 0;
	}
	if (i < ranges.length) {
		// Keep the closest ranges; the last one is furthest from today's hole.
		ranges.splice(i, 0, [ord, ord]);
		const dropped = ranges.pop();
		return dropped === undefined ? ord : dropped[0];
	}
	// Beyond every retained range with the array full: the arrival cannot be
	// recorded at all.
	return ord;
}

/** @param {Array<[number, number]>} ranges @param {number} ord */
function aboveRangesContain(ranges, ord) {
	for (let i = 0; i < ranges.length; i++) {
		if (ord < ranges[i][0]) return false;
		if (ord <= ranges[i][1]) return true;
	}
	return false;
}

function rememberOriginStream(bound, stream) {
	if (stream.generation === undefined) bound.forgottenLegacy = true;
	else bound.forgottenVersioned = true;
	bound.newestBirth = Math.max(bound.newestBirth, stream.birth);
	if (stream.generation !== undefined) bound.newestGeneration = Math.max(bound.newestGeneration, stream.generation);
	bound.highestOrdinal = Math.max(bound.highestOrdinal, stream.hi);
}

function openOriginStream(streams, topic, origin, ord, birth, attachedAt, nowFn, onResync, generation, st) {
	let bound = originStreamBounds.get(streams);
	if (bound === undefined) {
		// Plain caller-owned Maps need the same scalar history even though
		// their membership is not capped by this factory.
		bound = { capacity: Infinity, order: null, newestBirth: -Infinity, newestGeneration: 0, highestOrdinal: 0, forgottenLegacy: false, forgottenVersioned: false };
		originStreamBounds.set(streams, bound);
	}
	let provenAfter = 0;
	let resync = st !== undefined;
	let evictedTopic;
	let evictedWasSequenced = false;
	if (bound !== undefined) {
		if (st !== undefined) {
			// Replacement forgets history just as eviction does, including when
			// an old generation is restored after its newer one was evicted.
			rememberOriginStream(bound, st);
			bound.order?.delete(st);
		} else if (bound.order !== null && bound.order.size >= bound.capacity) {
			for (const [victim, owner] of bound.order) {
				bound.order.delete(victim);
				if (victim.hi !== victim.scannedHi) {
					victim.scannedHi = victim.hi;
					bound.order.set(victim, owner);
					continue;
				}
				const origins = streams.get(owner.topic);
				evictedWasSequenced = sequenceEvicted.has(origins);
				origins.delete(owner.origin);
				if (origins.size === 0) streams.delete(owner.topic);
				rememberOriginStream(bound, victim);
				evictedTopic = owner.topic;
				break;
			}
		}
		// A generation counter cannot identify prior unversioned arrivals, and
		// a birth cannot identify prior versioned arrivals after a format switch.
		// Opposite-format history therefore keeps its delivered bound regardless
		// of the new counter or physical birth.
		if ((generation === undefined ? bound.forgottenVersioned : bound.forgottenLegacy) ||
			(birth <= bound.newestBirth && (generation === undefined || generation <= bound.newestGeneration))) {
			provenAfter = bound.highestOrdinal;
			resync = true;
		}
	}
	let byOrigin = streams.get(topic);
	if (byOrigin === undefined) { byOrigin = new Map(); streams.set(topic, byOrigin); }
	if (topic === evictedTopic && evictedWasSequenced) sequenceEvicted.add(byOrigin);
	const floor = Math.min(provenAfter, ord);
	if (ord > floor + 1 && birth > attachedAt) {
		st = { generation, birth, provenAfter, w: floor, hi: ord, above: new Set([ord]), aboveMax: ord, aboveRanges: [], saturated: false, forgottenFloor: Infinity, holeSince: nowFn(), scannedHi: ord };
	} else {
		st = { generation, birth, provenAfter, w: ord, hi: ord, above: null, aboveMax: -Infinity, aboveRanges: [], saturated: false, forgottenFloor: Infinity, holeSince: 0, scannedHi: ord };
	}
	byOrigin.set(origin, st);
	bound.order?.set(st, { topic, origin });
	if (evictedTopic !== undefined) onResync?.(evictedTopic, evictedWasSequenced);
	if (resync && topic !== evictedTopic) onResync?.(topic, sequenceEvicted.has(byOrigin));
}

/**
 * Fold one relayed frame's ordinal into the (topic, origin) stream tracker.
 *
 * The classification that matters is the FIRST sighting of a stream, where an
 * ordinal above 1 is ambiguous: this worker either joined a stream already in
 * flight (nothing was owed to it) or was attached and lost the prefix. `birth`
 * (the origin's instant of stamping ordinal 1) against `attachedAt` (ours)
 * decides it - both readings on the process-shared timeline, so the comparison
 * is exact rather than skewed by each thread's own wall-clock anchor. Ties go to
 * the benign reading: an equal birth and attach baselines rather than reports.
 *
 * Thereafter it is plain contiguity: the next ordinal advances the watermark and
 * drains anything buffered above it, a lower one is a duplicate, and a higher
 * one opens a hole.
 *
 * Pure with respect to inputs other than the supplied map, and `nowFn` is called ONLY when a hole opens - never on the
 * contiguous path - so a healthy relay pays no clock read per frame.
 *
 * @param {Map<string, Map<number, { generation: number | undefined, birth: number, provenAfter: number, w: number, hi: number, above: Set<number> | null, aboveMax: number, aboveRanges: Array<[number, number]>, saturated: boolean, forgottenFloor: number, holeSince: number, scannedHi: number }>>} streams
 * @param {string} topic
 * @param {number} origin - the publishing worker's thread id
 * @param {number} ord - the origin's per-topic relay ordinal for this frame
 * @param {number} birth - origin's process-monotonic instant of this stream's ordinal 1
 * @param {number} attachedAt - our process-monotonic relay-attach instant
 * @param {() => number} nowFn - process-monotonic clock, read lazily
 * @param {(topic: string, previouslySequenced?: boolean) => void} [onResync] invalidate ambiguous continuity
 * @param {number} [generation] sender identity, separate from physical birth
 * @returns {void}
 */
export function recordOriginStream(streams, topic, origin, ord, birth, attachedAt, nowFn, onResync, generation) {
	if (typeof ord !== 'number' || typeof birth !== 'number') return;
	const byOrigin = streams.get(topic);
	const st = byOrigin === undefined ? undefined : byOrigin.get(origin);
	if (st !== undefined && generation === st.generation && (generation !== undefined || birth === st.birth)) {
		if (ord > st.hi) st.hi = ord;
		if (ord <= st.w) return;
		if (ord === st.w + 1 && st.above === null) { st.w = ord; return; }
		recordPendingOriginStream(st, ord, nowFn);
		return;
	}
	recordOpeningOriginStream(streams, topic, origin, ord, birth, attachedAt, nowFn, onResync, generation, st);
}

/** Admit identity changes separately so contiguous arrivals do not carry the admission path. */
function recordOpeningOriginStream(streams, topic, origin, ord, birth, attachedAt, nowFn, onResync, generation, st) {
	if (typeof origin !== 'number' || !Number.isFinite(birth) || (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1))) return;
	if (st !== undefined) {
		if ((st.generation !== undefined && generation !== undefined && generation < st.generation) ||
			(st.generation === undefined && generation === undefined && birth < st.birth)) {
			// Delivered old metadata must remain part of the forgotten-history floor.
			const bound = originStreamBounds.get(streams);
			if (bound !== undefined) rememberOriginStream(bound, { birth, generation, hi: ord });
			return;
		}
	}
	openOriginStream(streams, topic, origin, ord, birth, attachedAt, nowFn, onResync, generation, st);
}

/** Handle a pending hole or a noncontiguous arrival after the identity and high-water checks. */
function recordPendingOriginStream(st, ord, nowFn) {
	if (ord === st.w + 1) {
		st.w = ord;
		if (st.above !== null) {
			// This frame may plug the current hole. Drain both exact retained
			// ordinals and compact delivered ranges until the next real hole.
			for (;;) {
				while (st.above.delete(st.w + 1)) st.w++;
				const range = st.aboveRanges[0];
				if (range === undefined || range[0] !== st.w + 1) break;
				st.w = range[1];
				st.aboveRanges.shift();
			}
			if (st.above.size === 0 && st.aboveRanges.length === 0) {
				// Nothing known is outstanding, so resume from everything that has
				// actually arrived. This equals `hi` while the bounded summaries cover
				// the window; assigning it explicitly preserves the lower-bound policy
				// after both retention bounds have been exceeded.
				st.above = null;
				st.aboveMax = -Infinity;
				st.aboveRanges.length = 0;
				st.saturated = false;
				st.forgottenFloor = Infinity;
				st.holeSince = 0;
				st.w = st.hi;
			} else {
				if (st.above.size === 0) st.aboveMax = -Infinity;
				// Anything still buffered sits behind a DIFFERENT hole, which only
				// became the blocking one just now: its age starts here, not at the
				// closed one's. Dating it from the older hole would confirm it early
				// enough to call a frame still in flight lost.
				st.holeSince = nowFn();
			}
		}
		return;
	}
	// A higher ordinal with at least one missing below it.
	// The two cache resets here are DEFENSIVE, not needed: every path that
	// nulls `above` already resets them, so `above === null` implies the cache is
	// clean. Deleting them leaves the suite green, and that is expected rather than
	// a coverage hole - they exist so the invariant holds locally instead of by an
	// argument about three other call sites.
	if (st.above === null) { st.above = new Set(); st.aboveMax = -Infinity; st.aboveRanges.length = 0; st.saturated = false; st.forgottenFloor = Infinity; }
	if (st.holeSince === 0) st.holeSince = nowFn();
	// The buffer keeps the N SMALLEST ordinals seen above the hole, because the
	// report boundary is the LOWEST arrival above it - everything between the
	// watermark and that lowest arrival is what never came. Simply dropping
	// arrivals once the buffer is full would leave a larger ordinal defining the
	// boundary while a smaller one that DID arrive went unrecorded, and the report
	// would then name delivered frames as lost: with a reorder deeper than the cap
	// and the high block first, one lost frame was reported as 98 and
	// `relay_gap_frames_total` incremented by 98.
	//
	// The scan is bounded by the cap and only runs on an already-damaged stream
	// that has exceeded it. The watermark is deliberately NOT moved here - that
	// would swallow the very frame we are waiting for if it arrives late.
	if (st.above.has(ord) || aboveRangesContain(st.aboveRanges, ord)) return;
	if (st.above.size < MAX_PENDING_ABOVE) {
		st.above.add(ord);
		if (ord > st.aboveMax) st.aboveMax = ord;
	} else if (ord < st.aboveMax) {
		// ORDER OF THE TWO TESTS IS A PERFORMANCE DECISION, not a semantic one - the
		// branch is entered on the same inputs either way. The numeric compare goes
		// first because it rejects the common post-drop shape (a stream still
		// arriving in order behind one missing frame, where every ordinal is above
		// the maximum) in one comparison. Putting the Set lookup first walks the
		// 64-entry buffer on every relayed frame for as long as the hole stays
		// open, which measured +126% against the previous policy.
		//
		// The duplicate test itself is needed wherever it sits: re-adding a
		// value the buffer already holds would still evict the maximum, shrinking
		// the set by one and forgetting an ordinal that ARRIVED - the drain would
		// later stop on it and report it lost, which is the very class this
		// retention exists to close. Duplicate re-delivery is expected input here.
		//
		// The maximum is CACHED rather than rescanned per arrival; rescanning made
		// the same shape ~10x more expensive per relayed frame.
		const evicted = st.aboveMax;
		st.above.delete(evicted);
		st.above.add(ord);
		let m = -Infinity;
		for (const s of st.above) if (s > m) m = s;
		st.aboveMax = m;
		{ const forgot = retainAboveRange(st.aboveRanges, evicted); if (forgot) { st.saturated = true; if (forgot < st.forgottenFloor) st.forgottenFloor = forgot; } }
	} else {
		// Compact every delivered ordinal outside the exact buffer. Remembering
		// only the old scalar minimum prevented one false positive, but closing an
		// earlier reorder then erased a genuine later loss
		// (1,3..66,68..80,2 silently skipped 67).
		{ const forgot = retainAboveRange(st.aboveRanges, ord); if (forgot) { st.saturated = true; if (forgot < st.forgottenFloor) st.forgottenFloor = forgot; } }
	}
}


/**
 * Take every hole that has now outlived the grace, reporting each exactly once.
 *
 * DRAINING, not projecting: a reported hole is consumed, and the stream
 * re-baselines at the highest ordinal that has ARRIVED and resumes clean
 * tracking. So one lost frame yields one report rather than a state the worker
 * restates on every tick forever, a later loss on the same stream is reported as
 * its own event, and nothing accumulates - the buffer is released at the report.
 *
 * While retention has forgotten nothing (the exact buffer plus the compact
 * ranges record every arrival above the watermark), EVERY hole in the coverage
 * is certain and every one is eventually reported - but each on its OWN grace.
 * Only the blocking hole has an age (`holeSince` dates the first), so the
 * drain is staged: it reports the aged first hole, consumes exactly the first
 * covered run, and re-ages, and the next drain confirms the next hole once it
 * has itself persisted. A buffer holding [3,4,7,8] over watermark 1 reports
 * the loss of 2 now and the loss of 5,6 one grace later, so `count` sums to
 * real proven loss without ever confirming a frame still inside its reorder
 * window on an older hole's clock. Once retention has forgotten a delivered
 * ordinal (`saturated`), absence stops meaning loss at and above the lowest
 * forgotten arrival: the report falls back to the first hole clamped below
 * that floor - a partial drain can have advanced the watermark past forgotten
 * ARRIVALS, so even the lowest retained arrival can sit above delivered
 * frames - and the window above re-baselines silently, the documented
 * lower-bound trade. Reporting a forgotten arrival as lost could restart a
 * healthy worker.
 *
 * Each entry names what was lost (`topic`, the `origin` that sent it, and the
 * missing ordinal range), which is all of the finding: the worker calling
 * this IS the worker that lost the frames. Nothing here is compared against
 * another worker, so a dead origin's stream, a late joiner's missing prefix, and
 * a restarted worker's empty map are all simply absent from the report rather
 * than a disagreement to resolve.
 *
 * @param {Map<string, Map<number, { generation: number | undefined, birth: number, provenAfter: number, w: number, hi: number, above: Set<number> | null, aboveMax: number, aboveRanges: Array<[number, number]>, saturated: boolean, forgottenFloor: number, holeSince: number, scannedHi: number }>>} streams
 * @param {number} nowMs - process-monotonic reading
 * @param {number} graceMs - see GAP_CONFIRM_MS
 * @param {(topic: string, previouslySequenced?: boolean) => void} [onResync] reset ambiguous history after the drain, once per topic
 * @returns {{ topic: string, origin: number, from: number, to: number, count: number }[]}
 */
export function takeConfirmedGaps(streams, nowMs, graceMs, onResync) {
	/** @type {{ topic: string, origin: number, from: number, to: number, count: number }[]} */
	const gaps = [];
	let resyncTopics;
	for (const [topic, byOrigin] of streams) {
		for (const [origin, st] of byOrigin) {
			if (st.holeSince === 0 || nowMs - st.holeSince < graceMs) continue;
			if (st.saturated) {
				// Retention forgot at least one DELIVERED ordinal. Absence stops
				// meaning loss at and above the lowest forgotten ordinal: a
				// partial drain can have advanced the watermark past forgotten
				// arrivals, after which even the lowest retained arrival sits
				// above delivered frames the tracker no longer knows about. So
				// report only the first hole, clamped below the forgotten floor;
				// anything wider would risk naming delivered frames as lost, and
				// a report can restart a worker under RESTART_ON_STATE_DIVERGENCE.
				let lowestAbove = Infinity;
				for (const s of st.above) if (s < lowestAbove) lowestAbove = s;
				const from = Math.max(st.w + 1, st.provenAfter + 1);
				const lowestRanged = st.aboveRanges.length === 0 ? Infinity : st.aboveRanges[0][0];
				// The boundary is the lowest ARRIVAL above the hole - exact-buffer
				// minimum or first compact range - further clamped by the lowest
				// FORGOTTEN arrival, which bounds what absence can still prove.
				const to = Math.min(lowestAbove, lowestRanged, st.forgottenFloor) - 1;
				// `to < from` means everything between the watermark and the
				// boundary either ARRIVED or can no longer be judged. There is
				// nothing to report, and an inverted or zero-width range must
				// never be emitted: consumers read `count` into
				// relay_gap_frames_total and a `[from, to]` span into an
				// operator-facing log line.
				if (st.w + 1 <= Math.min(to, st.provenAfter) && onResync !== undefined) (resyncTopics ??= new Set()).add(topic);
				if (to >= from) gaps.push({ topic, origin, from, to, count: to - from + 1 });
				// The window above the report is unknowable; re-baseline at the
				// highest arrival, exactly the documented lower-bound trade.
				st.w = st.hi;
				st.above = null;
				st.aboveMax = -Infinity;
				st.aboveRanges.length = 0;
				st.saturated = false;
				st.forgottenFloor = Infinity;
				st.holeSince = 0;
			} else {
				// Retention is a complete record of every arrival above the
				// watermark, so every uncovered run below the coverage frontier is
				// certainly lost - but only the BLOCKING hole has outlived the
				// grace. A later hole has no age of its own (holeSince dates the
				// first), and confirming it with the first hole's clock would call
				// a frame still inside its reorder window lost. So the drain is
				// STAGED: report the aged first hole, consume exactly the first
				// covered run, and re-age - each further hole earns its own grace
				// on a later drain, the same rule the record path applies when a
				// drain exposes the next hole. A buffer holding [3,4,7,8] over
				// watermark 1 therefore reports the loss of 2 now and the loss of
				// 5,6 one grace later, and `count` still sums to real proven loss.
				const exact = st.above === null ? [] : Array.from(st.above).sort((a, b) => a - b);
				const ranges = st.aboveRanges;
				// The first covered run: start at the lowest arrival and extend
				// while the next item (exact ordinal or range, whichever is lower;
				// the two are disjoint by construction) stays contiguous.
				let e = 0;
				let r = 0;
				let runEnd = -Infinity;
				let runStart = Infinity;
				while (e < exact.length || r < ranges.length) {
					let lo;
					let hi;
					let fromRange;
					if (r >= ranges.length || (e < exact.length && exact[e] < ranges[r][0])) {
						lo = exact[e];
						hi = exact[e];
						fromRange = false;
					} else {
						lo = ranges[r][0];
						hi = ranges[r][1];
						fromRange = true;
					}
					if (runEnd === -Infinity) {
						runStart = lo;
						runEnd = hi;
					} else if (lo <= runEnd + 1) {
						if (hi > runEnd) runEnd = hi;
					} else {
						break;
					}
					if (fromRange) r++;
					else e++;
				}
				// The blocking hole is [w+1, runStart-1]; a hole is open, so the
				// lowest arrival sits at least two above the watermark.
				const from = Math.max(st.w + 1, st.provenAfter + 1);
				const to = runStart - 1;
				if (st.w + 1 <= Math.min(to, st.provenAfter) && onResync !== undefined) (resyncTopics ??= new Set()).add(topic);
				if (to >= from) gaps.push({ topic, origin, from, to, count: to - from + 1 });
				// Consume the reported hole and its bounding run; keep everything
				// above for its own drain.
				st.w = runEnd;
				if (st.above !== null) for (const s of Array.from(st.above)) { if (s <= runEnd) st.above.delete(s); }
				while (st.aboveRanges.length > 0 && st.aboveRanges[0][1] <= runEnd) st.aboveRanges.shift();
				if ((st.above === null || st.above.size === 0) && st.aboveRanges.length === 0) {
					// Nothing remains above: the stream is clean from the highest
					// arrival, which the consumed run necessarily ended at.
					st.w = st.hi;
					st.above = null;
					st.aboveMax = -Infinity;
					st.saturated = false;
					st.forgottenFloor = Infinity;
					st.holeSince = 0;
				} else {
					// The next hole becomes the blocking one only now, so its age
					// starts now - never at the reported hole's open instant.
					if (st.above !== null && st.above.size === 0) st.aboveMax = -Infinity;
					st.holeSince = nowMs;
				}
			}
		}
	}
	// Observers may publish or alter the registry. Finish the walk before
	// calling them, and invalidate each affected topic once per drain.
	if (resyncTopics !== undefined) for (const topic of resyncTopics) onResync(topic, sequenceEvicted.has(streams.get(topic)));
	return gaps;
}

/**
 * Per-topic publish counters for runaway-publisher detection (sampled + reset
 * each pressure tick). `m` counts messages and `b` their serialized size
 * (JSON code units, or frame bytes for skipped JSON). `d` counts deliveries
 * (recipients times messages, exclusions deducted). All three are written by
 * the one shared charge point (handler/egress-budget.js chargePublishEgress).
 * @type {Map<string, { m: number, b: number, d: number }>}
 */
export const topicPublishStats = new Map();

/**
 * Active resume-cutover live-frame buffers, keyed by topic. A connection that is
 * gap-filling a topic on subscribe (recover offset) registers a buffer here for
 * the duration of the async resume hook: every fan-out site that would deliver a
 * live frame to that topic appends it here too (see `captureResumeFrame`), so a
 * publish that lands DURING the resume await - after the backend read, before the
 * connection is subscribed to live - is held instead of lost, then flushed in
 * order once live membership is installed. Empty (size 0) in the overwhelming
 * common case; every fan-out site guards on `resumeBuffers.size > 0` first so an
 * idle server pays a single size check. A synchronous (in-memory) resume never
 * yields a macrotask, so its buffer stays empty and the flush is a no-op - the
 * window only ever captures anything behind an async (network-backed) resume.
 * @type {Map<string, Set<{ ws: any, frames: { seq: number | null, envelope: string, compress: boolean }[], overflow: boolean }>>}
 */
export const resumeBuffers = new Map();

/**
 * Hard cap on frames held per resume buffer, so a hung resume behind a high-rate
 * publisher cannot grow one without bound. On overflow the buffer stops
 * appending and marks itself so the cutover tells the client to cold-rehydrate
 * (a clean gap signal) rather than deliver a silently partial tail.
 */
const MAX_RESUME_BUFFERED_FRAMES = 4096;

/**
 * Append a live frame to every open resume buffer for `topic`. Called from each
 * fan-out site (local publish, cross-worker relay receive) AFTER its guard has
 * confirmed `resumeBuffers.size > 0`, so the common path never reaches here. A
 * connection that holds the topic at this moment gets the live frame itself, so
 * its buffer has only what the flush still owes it.
 * @param {string} topic
 * @param {number | null} seq
 * @param {string} envelope
 * @param {boolean} compress
 * @param {number | null} [epoch]
 * @param {any} [excludeWs] Publishing game socket, excluded just as on the live path.
 * @returns {void}
 */
export function captureResumeFrame(topic, seq, envelope, compress, epoch = null, excludeWs = null) {
	const set = resumeBuffers.get(topic);
	if (set === undefined) return;
	for (const b of set) {
		if (excludeWs !== null && b.ws === excludeWs) continue;
		const ud = b.ws.getUserData?.();
		if (receivesTopic(ud?.[WS_SUBSCRIPTIONS], topic) || (mistakesGapNotice(ud) && isGapNotice(topic, envelope))) continue;
		if (b.frames.length >= MAX_RESUME_BUFFERED_FRAMES) { b.overflow = true; continue; }
		b.frames.push({ seq, epoch, envelope, compress });
	}
}

/**
 * Topics that have been published through a `shared: true` wire codec, mapped to
 * the cached entry holding the codec's capability and its two precomputed cohort
 * topic strings (`bin`, `json`). The registry admits at
 * most MAX_SHARED_TOPICS entries.
 * A topic enters on its first admitted shared publish (which also
 * migrates the topic's current subscribers into cohorts); the subscribe path reads
 * this so a LATER joiner of an already-shared topic is dual-subscribed into the right
 * cohort at subscribe time, and the close path reads it to release each shared
 * topic's wire-id reference. Per worker (one process/worker per module instance),
 * which is all the single-instance fan-out needs: a client only ever talks to its
 * home worker, so each worker's cohort topics + wire-ids are self-consistent.
 * @type {Map<string, { capability: string, bin: string, json: string }>}
 */
export const sharedTopics = new Map();

/** Maximum number of registered shared-topic prefixes per worker/server. */
export const MAX_SHARED_TOPIC_PREFIXES = 128;

/**
 * Bounded list of registered shared-topic prefixes (`{ prefix, capability }`),
 * sorted longest-prefix-first so more specific prefixes win over shorter ones.
 * Populated via `platform.registerWireCodec` for stateless `shared: true`
 * codecs carrying `sharedPrefix` / `sharedPrefixes` or registered via the
 * two-argument `registerWireCodec(prefix, wire)` form. Read on subscribe paths
 * so matching topics enter `sharedTopics` and cohort immediately in O(1),
 * avoiding an O(N) `wsConnections` walk on the first `publishWire`.
 * @type {Array<{ prefix: string, capability: string }>}
 */
export const sharedTopicPrefixes = [];

/**
 * Register one topic prefix for a stateless `shared: true` wire codec.
 * Duplicate prefixes update their capability in place; entries stay sorted
 * longest-prefix-first so specific prefixes match before general ones.
 * @param {Array<{ prefix: string, capability: string }>} prefixes
 * @param {string} prefix
 * @param {string} capability
 * @returns {boolean}
 */
export function registerSharedTopicPrefix(prefixes, prefix, capability) {
	if (typeof prefix !== 'string' || prefix.length === 0 || typeof capability !== 'string' || capability.length === 0) {
		return false;
	}
	for (let i = 0; i < prefixes.length; i++) {
		if (prefixes[i].prefix === prefix) {
			prefixes[i].capability = capability;
			return true;
		}
	}
	if (prefixes.length >= MAX_SHARED_TOPIC_PREFIXES) return false;
	let insertAt = prefixes.length;
	for (let i = 0; i < prefixes.length; i++) {
		if (prefix.length > prefixes[i].prefix.length) {
			insertAt = i;
			break;
		}
	}
	prefixes.splice(insertAt, 0, { prefix, capability });
	return true;
}

/**
 * Extract and register any shared-topic prefixes declared by a
 * `registerWireCodec(wire)` or `registerWireCodec(prefix, wire)` call.
 * Only stateless (`!wire.state`) `shared: true` codecs with a non-empty string
 * `capability` register prefixes.
 * @param {Array<{ prefix: string, capability: string }>} prefixes
 * @param {any} wire
 * @param {string | undefined} [explicitPrefix]
 */
export function registerSharedCodecPrefixes(prefixes, wire, explicitPrefix) {
	if (!wire || typeof wire !== 'object' || wire.shared !== true || wire.state || typeof wire.capability !== 'string' || wire.capability.length === 0) {
		return;
	}
	if (typeof explicitPrefix === 'string' && explicitPrefix.length > 0) {
		registerSharedTopicPrefix(prefixes, explicitPrefix, wire.capability);
	}
	if (typeof wire.sharedPrefix === 'string' && wire.sharedPrefix.length > 0) {
		registerSharedTopicPrefix(prefixes, wire.sharedPrefix, wire.capability);
	}
	if (Array.isArray(wire.sharedPrefixes)) {
		for (let i = 0; i < wire.sharedPrefixes.length; i++) {
			const p = wire.sharedPrefixes[i];
			if (typeof p === 'string' && p.length > 0) {
				registerSharedTopicPrefix(prefixes, p, wire.capability);
			}
		}
	}
}

/**
 * Find the registered shared-topic capability matching `topic`, or `null` when
 * no registered prefix matches. Fast-exits in one length check when empty.
 * @param {Array<{ prefix: string, capability: string }>} prefixes
 * @param {string} topic
 * @returns {string | null}
 */
export function matchSharedTopicPrefix(prefixes, topic) {
	const len = prefixes.length;
	if (len === 0) return null;
	for (let i = 0; i < len; i++) {
		if (topic.startsWith(prefixes[i].prefix)) return prefixes[i].capability;
	}
	return null;
}

/** Test seam: clear registered shared-topic prefixes. @internal */
export function _resetSharedTopicPrefixes() {
	sharedTopicPrefixes.length = 0;
}

/**
 * Coarse 1 Hz pressure snapshot exposed as platform.pressure. Mutated in place
 * by the sampler; read by the platform getter.
 *
 * `sampledAt` is null until the first fold completes, which is the only thing
 * in the shape that separates a reading from the initial placeholder: every
 * sampled number starts at 0, and 0 is a legitimate value for all of them
 * except rss - so a consumer that wants to be honest before the first tick has
 * no generic signal without it. Same rule as the freshness gauge, which stays
 * absent rather than publishing a zero timestamp (see counters.lastSampleWallMs).
 * @type {{ sampledAt: number | null, stale: boolean, active: boolean, value: number, inflightRequests: number, baseReason: string, protection: string, subscriberRatio: number, publishRate: number, memoryMB: number, reason: 'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI' | 'CAPACITY', maxBufferedBytes: number, backpressuredConnections: number, droppedFrames: number, droppedBytes: number, psi: { cpuSome10: number, memoryFull10: number, ioFull10: number } | null, cpuThrottle: { throttledRatio: number, nrThrottledDelta: number } | null, egress: { deliveries: number, bytes: number, refusedTopic: number, refusedTenant: number }, topPublishers: { topic: string, messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number }[] }}
 */
export const pressureSnapshot = {
	sampledAt: null,
	stale: false,
	active: false,
	value: 0,
	subscriberRatio: 0,
	publishRate: 0,
	memoryMB: 0,
	reason: 'NONE',
	get inflightRequests() { return counters.inflightRequests; },
	get baseReason() { return counters.lastBasePressureReason; },
	get protection() { return counters.activePosture?.level ?? 'normal'; },
	maxBufferedBytes: 0,
	backpressuredConnections: 0,
	droppedFrames: 0,
	droppedBytes: 0,
	psi: null,
	cpuThrottle: null,
	// Worker publish-egress figures for the last sample window: local
	// deliveries (recipients times messages), serialized wire bytes, and
	// ceiling refusals per scope. One stable object, mutated in place by the
	// sampler like every other field here.
	egress: { deliveries: 0, bytes: 0, refusedTopic: 0, refusedTenant: 0 },
	topPublishers: []
};

/**
 * The per-topic publish-rate lookup of the last completed sample window,
 * replaced whole by the sampler beside the snapshot fields. `rates` stays
 * null until the first fold. A holder object, so the sampler's writes are
 * visible to the reader below.
 * @type {{ rates: Map<string, Readonly<{ messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number, exact: boolean }>> | null, fallback: Readonly<{ messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number, exact: boolean }> | null }}
 */
export const publishRateWindow = { rates: null, fallback: null };

// Non-enumerable, so the snapshot's data shape - what spreads, key walks and
// serialisers see - is unchanged. publishRateFor allocates nothing per call.
Object.defineProperties(pressureSnapshot, {
	publishRateFor: {
		value: function publishRateFor(topic) {
			assertPublishRateTopic(topic);
			if (publishRateWindow.rates === null) return null;
			return publishRateWindow.rates.get(topic) ?? publishRateWindow.fallback;
		}
	},
	topPublishRates: { value: (limit) => topPublishRates(publishRateWindow, limit) }
});

/**
 * Wire-subscribe authorization policy. When `enabled`, a CLIENT-initiated
 * subscribe / subscribe-batch wire frame is honored only for a topic the
 * server already authorized for that connection (i.e. a prior
 * `platform.subscribe`, recorded in the connection's `WS_SUBSCRIPTIONS` set) -
 * unless the app exports an explicit `subscribe` / `subscribeBatch` hook, which
 * still decides in legacy mode. When `strict` is true, application hooks narrow
 * the server grant instead: BOTH grant membership and hook allow are required.
 * Server-initiated `platform.subscribe` is unaffected (it is the
 * trusted authorization path); `platform.checkSubscribe` with
 * `{ requireGrant: true }` - the mode presence.sync / cursor.snapshot use -
 * additionally requires grant-set membership while this is enabled, so those
 * snapshot lanes enforce the same conjunction as the wire gate. This shared flag records
 * explicit options and platform calls. An implicit upgrade policy belongs
 * to the connection that passed the hook. @type {{ enabled: boolean, strict: boolean }}
 */
export const subscribeAuth = { enabled: false, strict: false };

/** platform.onPressure transition callbacks. @type {Set<(snapshot: typeof pressureSnapshot) => void>} */
export const pressureListeners = new Set();

/** platform.onPublishRate callbacks. @type {Set<(events: { topic: string, messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number }[]) => void>} */
export const publishRateListeners = new Set();

/** Throttle map for the default runaway-publisher console.warn (one per topic per minute). @type {Map<string, number>} */
export const lastPublishWarnAt = new Map();

/** Binary-wire (0x03) capability accounting + topic-id space, shared with the test/dev platforms via wire.js. */
export const capCounts = compiledMembers(createCapCounts(KNOWN_CAPABILITIES));

/** Sockets currently advertising `game.fanout:1`, maintained beside `capCounts` so room checks scan only compact peers. @type {Set<any>} */
export const gameFanoutSockets = new Set();

/** Bounded FIFO cache for decoded URI pathnames (null = decode error). @type {Map<string, string | null>} */
export const decodeCache = new Map();

/**
 * Reassigned module-level scalars that are written and/or read across more than
 * one split handler module. They MUST live on a holder (not 'export let') so a
 * write in one module is visible to readers in another. Each field is documented
 * at its write/read sites in the handler sub-modules.
 */
export const counters = {
	// Monotonic source for server-initiated request refs (scoped per connection at use).
	nextRequestRef: 1,
	// One-shot guard for the platform.sendTo async-filter warning.
	sendToAsyncWarned: false,
	// Publishes in the current pressure window (reset each sample).
	publishCountWindow: 0,
	// Publish-egress accounting for the current pressure window (reset each
	// sample): local deliveries (recipients times messages) and serialized
	// wire bytes charged by the shared egress charge point, plus ceiling
	// refusals per scope. Written by handler/egress-budget.js, drained into
	// pressureSnapshot.egress by the sampler.
	egressDeliveriesWindow: 0,
	egressBytesWindow: 0,
	egressRefusedTopicWindow: 0,
	egressRefusedTenantWindow: 0,
	// Cumulative egress-refusal metrics hook (null when metrics are disabled);
	// called with the refused scope so the registry counter carries it.
	egressRefusedHook: null,
	// Cumulative hook for LIVE usage windows dropped at the ledger cap (null when
	// metrics are disabled), called with the evicted scope. An expired window is
	// reclaimed for free and is deliberately not reported here.
	egressEvictedHook: null,
	// Exact uWS backpressure drops in the current pressure window. Unlike the
	// queue-depth sampler these are event counters and cannot miss short spikes.
	droppedFramesWindow: 0,
	droppedBytesWindow: 0,
	// Close hooks on the stack: their sockets are off every topic natively, but
	// still in the topic index.
	closeHooks: 0,
	// Live total subscriptions across all connections (for the subscriber-ratio pressure signal).
	totalSubscriptions: 0,
	// Sum across live connections of max(0, connSubs - LEASE_SUB_CONTRIBUTION_CAP),
	// maintained in O(1) alongside totalSubscriptions so grantSizeFor() caps any
	// single subscriber-heavy connection's pull on healthy peers' lease windows.
	excessSubscriptions: 0,
	// Effective worker-wide send-gate saturation since the last sample (decayed each tick).
	leaseSaturationPeak: 0,
	// Deduplicated sum of per-connection max reported saturations within the open
	// pressure sample window (each connection contributes at most 1 per tick;
	// deducted on socket close so churn cannot amplify it).
	leaseSaturationWindowSum: 0,
	// Monotonic pressure-sample tick counter used to deduplicate per-connection
	// request-n saturation reports within a single sample window in O(1).
	leaseSaturationTick: 0,
	// Count of best-effort ops aborted because the uWS socket had already closed (platform.closedWsAborts).
	closedWsAborts: 0,
	// Live protection posture (null until the upgrade handler instantiates one).
	activePosture: null,
	// Active metrics registry (from static `websocket.metrics`, runtime `platform.setMetrics`, or lazy built-in).
	activeMetricsRegistry: null,
	// Late-binding callback wired by handler.js so `platform.setMetrics(registry)`
	// can attach all adapter instruments onto an app-owned registry at runtime.
	setMetricsHandler: null,
	// Lazy initializer wired by handler.js so first touch of `platform.metrics` or
	// `platform.metricsSnapshot()` activates the built-in registry on demand.
	ensureBuiltInMetrics: null,
	// Admission-gauge sampling hook, called by the 1 Hz sampler (null when no metrics registry).
	metricsSampleHook: null,
	// Aggregate native publish outcome hook (null when metrics are disabled).
	// Publish sites pass only the uWS boolean result, so the disabled path
	// allocates nothing and never walks the subscriber set.
	publishOutcomeHook: null,
	// Posture-export push hook, called by the 1 Hz sampler (null when no export is configured).
	postureExportHook: null,
	// Live posture exporter (null when no export is configured); lifecycle closes it on shutdown.
	postureExporter: null,
	// Base (un-layered) pressure reason from the most recent sample (for the posture transition log).
	lastBasePressureReason: 'NONE',
	// Readings the pressure sampler computes and then discards, retained for the
	// metrics hook that runs later in the same tick. The hook cannot recompute
	// them: the publish window is zeroed as it is read, and the heap/resident
	// figures come from one process.memoryUsage() call the sampler already paid
	// for. Drop counts are also copied here so the metrics hook can advance its
	// cumulative counters from the exact just-completed public snapshot window.
	lastPublishCount: 0,
	lastDroppedFrames: 0,
	lastDroppedBytes: 0,
	lastConnections: 0,
	lastHeapUsedRatio: 0,
	/** @type {number | null} No sample or no known memory wall. */
	lastMeasuredHeapUsedRatio: null,
	memoryWallPermanent: false,
	lastResidentBytes: 0,
	// Wall-clock ms of the most recent completed pressure fold; 0 until the
	// first sample, which is how the freshness gauge stays absent rather than
	// publishing a zero timestamp that reads as 1970.
	lastSampleWallMs: 0,
	// Live HTTP responses, including files and requests outside SSR.
	inflightRequests: 0,
	// In-flight SSR work, for drain(). Can outlive a disconnected client.
	inFlightCount: 0,
	// Close HTTP connections during shutdown, while allowing reuse during boot.
	closeHttp: false,
	// True until ready and once shutdown begins. The readiness route reports a 503
	// while this is set so a fronting load balancer drains this instance (the
	// process stays live; it is just no longer ready for NEW traffic). Lives on
	// the holder so the set site (lifecycle.js shutdown) and the read sites
	// (the readiness route) share the SAME reference across modules.
	draining: false,
	// The per-worker consistency auditor instance (null until the handler installs
	// one; null when disabled by interval 0). Lives on the holder so the install
	// site (handler.js) and the shutdown site (lifecycle.js) - distinct modules -
	// share the SAME reference. Mutated in place, never reassigned away, per the
	// holder-property pattern this module's header documents.
	consistencyAuditor: null,
	// The optional per-worker resource-growth trend auditor instance (null until
	// the handler installs one; null when disabled by interval 0, the default).
	// Same holder rationale as consistencyAuditor: the install site (handler.js)
	// and the shutdown site (lifecycle.js) are distinct modules and must share ONE
	// reference. Mutated in place, never reassigned away.
	resourceGrowthAuditor: null
};
