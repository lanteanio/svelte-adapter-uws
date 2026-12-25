import { isProxy } from 'node:util/types';
import { hoistedBatchParts } from '../wire.js';
import { containRejection } from './callback-result.js';
import { now, randomU32, randomUuid } from '../runtime.js';
import { detachName } from './topic.js';

/**
 * Per-process generation for the in-memory per-topic seq space.
 *
 * Latched once, on first read, and constant for the life of the worker. It
 * changes only across a process restart - which is exactly when the in-memory
 * seq counters (the map a publisher mutates via `nextTopicSeq`) reset to 1. A
 * reconnecting client presents the generation it last saw; a server that
 * presents a different one is serving a freshly reset seq space, and the
 * client must re-read from scratch instead of trusting its old offsets.
 *
 * A single worker shares this one value across every topic. A backend whose
 * seq authority can reset per topic independently (a separate store) overrides
 * the carried value per topic without changing the wire shape.
 *
 * An OPAQUE token, not a timestamp. It is a random 32-bit integer from the
 * seam's RNG or a replay buffer's initial random generation. The ONLY
 * comparison the wire cares about is equality across
 * a reconnect: any two consecutive boots differ (a 2^-32 collision with the
 * immediately-previous value is the sole failure mode, and it degrades to one
 * missed reset, not corruption). A wall-clock epoch would have distinguished
 * restarts just as well, but it also handed every unauthenticated client the
 * process start time - uptime, deploy timing, and a correlation fingerprint
 * across sockets behind a load balancer - so the token carries no time. Never
 * persisted; a fresh process is a fresh seq space. Latching on first read
 * (rather than at module import) lets a controlled simulation that has seeded
 * the RNG latch a reproducible value after `resetProcessEpoch()`.
 *
 * @returns {number}
 */
let _processEpoch;
export function processEpoch() {
	if (_processEpoch === undefined) _processEpoch = randomU32();
	return _processEpoch;
}

/** Clear the latched generation so the next read re-latches. Simulation use only. */
export function resetProcessEpoch() {
	_processEpoch = undefined;
	delete /** @type {any} */ (globalThis)[startupEpochs];
}

/**
 * Per-topic epoch overrides, layered over the process generation.
 *
 * A topic's epoch normally IS the process generation: every in-memory seq
 * counter resets together, so one token describes them all. An override exists
 * for the case where ONE topic's history can no longer be served from a
 * client-held offset while the process lives on - a confirmed relay loss: the
 * frames are gone, delivered sequences have already stepped past them, and any
 * offset taken before the loss would gap-fill from beyond frames its holder
 * never received. Minting a new epoch for that topic makes every such offset
 * die at its next resume through the ordinary epoch-mismatch answer, for
 * opted-in and plain clients alike, using machinery every client already
 * implements. The mint is worker-local and needs to be nothing more: each
 * worker's generation is its own random latch, so the losing worker's answer
 * is the only one a pre-loss offset could still match, and the repudiation
 * lasts as long as the override below does.
 *
 * The map is bounded: nothing should grow without a ceiling, and an app or a
 * replay buffer that restarts many topics mints many overrides. At the cap the
 * oldest are dropped, and a dropped override must never let the topic answer
 * the process generation again: that is the value subscribe acks carried before
 * the mint, so a pre-mint offset would match and gap-fill. The
 * drop therefore advances a counter in a fixed table of buckets the topic
 * hashes into, and a topic whose bucket has advanced answers a value derived
 * from the process generation, the bucket and its counter. Counters only
 * grow, so the derived value never returns to anything the topic answered
 * before (up to a 2^-32 collision). The cost is a false mismatch, once per
 * drop, for the other topics in that bucket: a cold rehydrate where a gap-fill
 * would have done, never the reverse. With N buckets, k drops send about
 * 1 - e^(-k/N) of all other topics' next resume to a cold rehydrate, so the
 * table is wide (N = 65536) and costs nothing until the first drop.
 *
 * That holds for topics nobody holds right now. A subscriber compares numbered
 * frames with the epoch its ack carried and records no offset from another one,
 * so a subscribed topic, or one with a live ring, keeps its epoch through a
 * drop (see spillTopicEpochs).
 */
const TOPIC_EPOCH_OVERRIDE_MAX = 4096;
// The fewest overrides added between two drops.
const TOPIC_EPOCH_SPILL = 1024;
// 65536 counters, 256 KB, allocated on the first dropped override only.
const EVICTED_BUCKETS = 65536;

/**
 * The topic epochs of one server: its overrides, the counters of the dropped
 * ones, the numbers its rings delivered and who advertises it with which topics.
 * A built server and Vite use the one of this module. Every test server has its
 * own, because a test file starts many of them in one process and a ring of one
 * must not move the topics of another. It starts with the epochs of the server
 * before it, so a buffer that serves both goes on, and keeps what that one
 * delivered in `earlier` for a new buffer. The server of a simulated run takes
 * nothing over and hands nothing on: the same seed has to give the same run.
 * @param {boolean} [alone]
 */
export function createTopicEpochs(alone = false) {
	const from = alone ? undefined : newestEpochs;
	const earlier = new Map([...from?.earlier ?? [], ...from?.authority.deliveries ?? []]);
	const epochs = {
		earlier,
		/** @type {Map<string, number>} */
		overrides: new Map(from?.overrides),
		/** @type {Uint32Array | null} */
		evicted: from?.evicted?.slice() ?? null,
		spillAt: from?.spillAt ?? TOPIC_EPOCH_OVERRIDE_MAX,
		/** @type {Map<any, () => TopicSet>} */
		owners: new Map(),
		authority: createReplayAuthority({
			topicEpoch: (topic) => topicEpochValue(topic, epochs),
			sync(topic, epoch) { if (topicEpochValue(topic, epochs) !== epoch) overrideTopicEpoch(topic, epoch, epochs); },
			bump: (topic) => mintTopicEpoch(topic, epochs),
			forget: (topic) => forgetTopicEpoch(topic, epochs),
			held: (topic) => epochs.authority.deliveries.has(topic) || [...epochs.owners.values()].some((topics) => topics().has(topic))
		}, false, earlier)
	};
	if (!alone) newestEpochs = epochs;
	return epochs;
}

/** @type {{ overrides: Map<string, number>, evicted: Uint32Array | null, spillAt: number, earlier: Map<string, ReplayDelivery>, authority: { deliveries: Map<string, ReplayDelivery> } } | undefined} */
let newestEpochs;
const serverEpochs = /* @__PURE__ */ createTopicEpochs();

/**
 * Bucket of a topic in the dropped-override table (FNV-1a over UTF-16 units).
 * @param {string} topic
 * @returns {number}
 */
function evictedBucket(topic) {
	let h = 0x811c9dc5;
	for (let i = 0; i < topic.length; i++) h = Math.imul(h ^ topic.charCodeAt(i), 0x01000193);
	return (h >>> 0) & (EVICTED_BUCKETS - 1);
}

/**
 * The generation a topic answers once its bucket has advanced: a 32-bit mix of
 * the process generation, the bucket and its counter, never equal to the
 * process generation itself.
 * @param {number} bucket @param {number} count
 * @returns {number}
 */
function evictedEpoch(bucket, count) {
	const base = processEpoch();
	let h = Math.imul(base ^ Math.imul(bucket + 1, 0x9e3779b1) ^ Math.imul(count, 0x85ebca6b), 0xc2b2ae35);
	h ^= h >>> 16;
	h = Math.imul(h, 0x27d4eb2f);
	h = (h ^ (h >>> 15)) >>> 0;
	return h === base ? (h ^ 1) >>> 0 : h;
}

/** @param {string} topic @param {typeof serverEpochs} epochs */
function fallbackEpoch(topic, epochs) {
	if (epochs.evicted === null) return processEpoch();
	const bucket = evictedBucket(topic);
	const count = epochs.evicted[bucket];
	return count === 0 ? processEpoch() : evictedEpoch(bucket, count);
}

/**
 * The epoch for one topic: its override when a loss minted one, else the
 * process generation. This is the single read authority - the per-connection
 * platform's `topicEpoch`, the subscribe ack, and every resume compare route
 * through it.
 * @param {string} topic
 * @param {typeof serverEpochs} [epochs]
 * @returns {number}
 */
export function topicEpochValue(topic, epochs = serverEpochs) {
	if (epochs.overrides.size === 0 && epochs.evicted === null) {
		return _processEpoch !== undefined ? _processEpoch : processEpoch();
	}
	const override = epochs.overrides.get(topic);
	return override !== undefined ? override : fallbackEpoch(topic, epochs);
}

/** @param {string} topic @param {typeof serverEpochs} epochs */
function forgetTopicEpoch(topic, epochs) {
	epochs.overrides.delete(topic);
	epochs.evicted ??= new Uint32Array(EVICTED_BUCKETS);
	const bucket = evictedBucket(topic);
	// Skip 0 on wrap: 0 means "never dropped".
	epochs.evicted[bucket] = (epochs.evicted[bucket] + 1) >>> 0 || 1;
}

/**
 * Drop all but the newest overrides. A live topic keeps its override, and one
 * whose bucket is about to advance gets its current epoch as an override first.
 * The map is therefore bounded by the cap and the live topics, and the entries
 * of topics that ended go with a later pass. A pass walks every live topic, so
 * the next one waits for a share of their number in new overrides.
 * @param {typeof serverEpochs} epochs
 */
function spillTopicEpochs(epochs) {
	const { overrides } = epochs;
	/** @type {TopicSet[]} */
	const live = [epochs.authority.deliveries];
	// Rings that number under a borrowed epoch go on under it.
	if (replayServers.standalone !== null) live.push(replayServers.standalone.deliveries);
	for (const topics of epochs.owners.values()) live.push(topics());
	const dropped = [];
	const buckets = new Uint8Array(EVICTED_BUCKETS);
	let older = overrides.size - (TOPIC_EPOCH_OVERRIDE_MAX - TOPIC_EPOCH_SPILL);
	for (const topic of overrides.keys()) {
		if (older-- === 0) break;
		if (live.some((topics) => topics.has(topic))) continue;
		dropped.push(topic);
		buckets[evictedBucket(topic)] = 1;
	}
	let held = 0;
	for (const topics of live) {
		for (const topic of topics.keys()) {
			held++;
			if (buckets[evictedBucket(topic)] === 1 && !overrides.has(topic)) overrides.set(topic, fallbackEpoch(topic, epochs));
		}
	}
	for (const topic of dropped) forgetTopicEpoch(topic, epochs);
	epochs.spillAt = Math.max(TOPIC_EPOCH_OVERRIDE_MAX, overrides.size + Math.max(TOPIC_EPOCH_SPILL, held >> 3));
}

/**
 * The replay plugin's view of the epoch authority: the value that subscribe
 * acks carry, and a record of the numbers rings have delivered under it. It is
 * reachable from the platform, and from the global object under the same symbol
 * for a read that has no platform, because the plugin can be a different copy
 * of this package than the handler.
 */
export const WS_REPLAY_AUTHORITY = /* @__PURE__ */ Symbol.for('adapter-uws.platform.replay-authority');

/**
 * One record for every copy of this package in the process. `forward` belongs
 * to the first publish that is on its way through a publish-only wrapper: only
 * the server that receives the frame knows that it is the one. `live` lists the
 * authorities of the running servers, the newest last, and `last` stays when it
 * closes, as the next server goes on with its epochs. The others belong to the
 * replay plugin.
 * @type {{ last: any, forward: ((topic: string, event: string, data: unknown, seq: unknown, epoch: number, platform: any) => number | undefined) | undefined, live: any[], inFlight: any, fallback: ReturnType<typeof createReplayAuthority> | null, standalone: ReturnType<typeof createReplayAuthority> | null, droppedReported?: boolean }}
 */
export const replayServers = /* @__PURE__ */ (() => /** @type {any} */ (globalThis)[Symbol.for('adapter-uws.platform.replay-servers')] ??= { last: null, forward: undefined, live: [], inFlight: null, fallback: null, standalone: null })();

// Records without a live ring, kept when a custom platform still answers the epoch.
const MAX_ENDED_DELIVERIES = 4096;
// Of one topic, for publishers that hide their server: nobody can say there
// which epoch the server is on.
const MAX_ENDED_EPOCHS = 8;

/**
 * Which numbers a later ring must not issue again. A ring starts under the
 * epoch the platform answers, and when it ends the platform moves on, so its
 * record is needed only while the ring lives: a second buffer can number the
 * same topic, and the first one may have been dropped without `clear()`. The
 * map is therefore bounded by the live rings.
 * @typedef {{ epoch: number, seq: number, active: boolean, refs: number, older: ReplayDelivery | null }} ReplayDelivery
 *
 * @param {{ topicEpoch: (topic: string) => number, sync?: (topic: string, epoch: number) => void, bump?: (topic: string) => void, forget: (topic: string) => void, held?: (topic: string) => boolean } | null} source
 * @param {boolean} [borrowed] A standalone publisher cannot advance the worker's generation.
 * @param {Map<string, ReplayDelivery>} [earlier] What the servers before this one delivered.
 */
export function createReplayAuthority(source, borrowed = false, earlier = undefined) {
	/** @type {Map<string, ReplayDelivery>} */
	const deliveries = new Map();
	/** @type {Set<string>} */
	const ended = new Set();
	/** @type {Set<string>} */
	const told = new Set();

	/**
	 * Before the record of a borrowed epoch goes, every server that still names
	 * the epoch moves the topic on, so no row can reuse a number under it. While
	 * a client there holds the topic, the record stays: it was told that epoch.
	 * @param {string} topic @param {number} epoch
	 */
	function leaveEpoch(topic, epoch) {
		const naming = [...new Set([...replayServers.live, replayServers.last])].filter((server) => server?.topicEpoch(topic) === epoch);
		if (naming.some((server) => server.held(topic))) return false;
		for (const server of naming) server.bump(topic);
		return true;
	}

	/**
	 * Prune ended records for `topic` unless they still match `answered`
	 * (or `keepEnded` is set when the caller could not query the platform).
	 * @param {string} topic @param {number | undefined} answered @param {boolean} [keepEnded] @param {number} [spare] how many others stay
	 */
	function prune(topic, answered, keepEnded = false, spare = borrowed ? MAX_ENDED_EPOCHS : 0) {
		let head = null;
		let tail = null;
		let hasLive = false;
		for (let entry = deliveries.get(topic) ?? null; entry !== null; ) {
			const next = entry.older;
			if (entry.refs > 0 || keepEnded || (answered !== undefined && entry.epoch === answered) || spare-- > 0 || (borrowed && !leaveEpoch(topic, entry.epoch))) {
				if (entry.refs > 0) hasLive = true;
				entry.older = null;
				if (tail === null) head = tail = entry;
				else tail = tail.older = entry;
			} else {
				entry.active = false;
				entry.older = null;
			}
			entry = next;
		}
		if (head === null) {
			deliveries.delete(topic);
			ended.delete(topic);
		} else {
			deliveries.set(topic, head);
			if (hasLive) ended.delete(topic);
		}
		return { head, hasLive };
	}

	/** @param {string} topic @param {number | undefined} answered */
	function finishPrune(topic, answered) {
		const { head, hasLive } = prune(topic, answered);
		if (head === null || hasLive) return;
		ended.delete(topic);
		detachName(topic);
		ended.add(topic);
		// Two a time, so the list shrinks again after topics that had to stay.
		for (let i = 0; i < 2 && ended.size > MAX_ENDED_DELIVERIES; i++) {
			const oldest = /** @type {string} */ (ended.values().next().value);
			ended.delete(oldest);
			if (prune(oldest, undefined, false, 0).head !== null) ended.add(oldest);
		}
	}

	return {
		topicEpoch: source?.topicEpoch,
		/** Set the epoch for a ring whose publisher has only `publish`. */
		sync: source?.sync,
		bump: source?.bump,
		/** Whether a ring or a connection of the server has the topic. */
		held: source?.held,
		deliveries,
		/** Its server has closed, so another one may answer for the topic. */
		closed: false,
		// Match a forwarded first send by the frame fields the platform
		// already read. A wrapper can copy the options to add its own.
		get forward() { return replayServers.forward; },

		/**
		 * Whether a ring already delivered this number, or a later one.
		 * @param {string} topic @param {number} epoch @param {number} seq
		 */
		delivered(topic, epoch, seq) {
			const head = deliveries.get(topic) ?? (told.has(topic) ? null : earlier?.get(topic)) ?? null;
			for (let entry = head; entry !== null; entry = entry.older) {
				if (entry.epoch === epoch) return entry.seq >= seq;
			}
			return false;
		},

		/**
		 * This server has named the topic's epoch to a client or a page, so the first
		 * ring keeps it, also when an earlier server numbered rows under it.
		 * @param {string} topic @returns {boolean} whether that changes `delivered`
		 */
		tell(topic) { return earlier?.has(topic) === true && !told.has(topic) && !!told.add(topic); },
		/** A cursor above 0 before the first row here came from an earlier server. @param {string} topic */
		untell(topic) { told.delete(topic); },

		/**
		 * @param {string} topic @param {number} epoch @param {number} seq
		 * @param {number | undefined} answered the epoch the platform answers now
		 * @param {boolean} [keepEnded] preserve existing ended fences when answered is unknown
		 * @returns {ReplayDelivery}
		 */
		record(topic, epoch, seq, answered, keepEnded = false) {
			ended.delete(topic);
			for (let entry = deliveries.get(topic) ?? null; entry !== null; entry = entry.older) {
				if (entry.epoch !== epoch) continue;
				entry.refs++;
				if (seq > entry.seq) entry.seq = seq;
				return entry;
			}
			// Keep live earlier rings and whichever epoch the platform still advertises.
			const older = deliveries.size === 0 ? null : prune(topic, answered, keepEnded).head;
			const entry = { epoch, seq, active: true, refs: 1, older };
			if (older === null) detachName(topic);
			deliveries.set(topic, entry);
			return entry;
		},

		/**
		 * The ring ended. Drop its record unless another live ring shares it or
		 * the platform still answers its epoch.
		 * @param {string} topic
		 * @param {ReplayDelivery | null | undefined} delivery
		 * @param {number | undefined} answered
		 */
		release(topic, delivery, answered) {
			if (delivery?.active && delivery.refs > 0) {
				delivery.refs--;
				// A publish-only wrapper cannot bump the epoch on clear.
				// Use a normal override so other topics in the same bucket
				// keep their generation until an override actually spills.
				if (source !== null && delivery.refs === 0 && answered === delivery.epoch) {
					(source.bump ?? source.forget)(topic);
					answered = source.topicEpoch(topic);
				}
			}
			if (!deliveries.has(topic)) return;
			finishPrune(topic, answered);
		},

		/**
		 * Retire a generation left on the platform after collection so
		 * a later ring cannot continue it.
		 * @param {string} topic
		 * @param {ReplayDelivery} delivery
		 * @param {number} epoch
		 */
		abandon(topic, delivery, epoch) {
			if (!delivery.active) return;
			if (delivery.refs > 0) delivery.refs--;
			if (delivery.refs === 0 && source !== null && source.topicEpoch(topic) === epoch) {
				(source.bump ?? source.forget)(topic);
			}
			if (!deliveries.has(topic)) return;
			finishPrune(topic, source !== null ? source.topicEpoch(topic) : epoch);
		},

		/** Simulation and harness use only. */
		reset() {
			for (const head of deliveries.values()) {
				for (let entry = head; entry !== null; entry = entry.older) entry.active = false;
			}
			deliveries.clear();
			ended.clear();
		}
	};
}

export const replayAuthority = /* @__PURE__ */ (() => serverEpochs.authority)();

/** @typedef {{ has(topic: string): boolean, keys(): Iterable<string> }} TopicSet */

/** The epochs each advertised server uses. @type {WeakMap<object, typeof serverEpochs>} */
const epochsOf = /* @__PURE__ */ new WeakMap();

// A load can run before the handler module has even been imported. The
// handler may be a separate copy of the runtime, so leave it the empty
// topics' proposed generations in the same realm as the advertisement.
const startupEpochs = /* @__PURE__ */ Symbol.for('adapter-uws.platform.startup-replay-epochs');

/** @typedef {{ epoch: number, active: boolean, authority: typeof replayAuthority | null }} StartupEpoch */

/**
 * Keep only generation tokens, never a buffer or its application data.
 * @param {string} topic
 * @param {StartupEpoch} token
 */
export function reserveStartupEpoch(topic, token) {
	/** @type {Map<string, StartupEpoch>} */
	const pending = /** @type {any} */ (globalThis)[startupEpochs] ??= new Map();
	// Independent buffers have distinct tokens. Only the first outstanding
	// cursor for the topic can agree with the subscriber's acknowledgement.
	if (pending.get(topic)?.active) return;
	detachName(topic);
	pending.set(topic, token);
	if (pending.size > TOPIC_EPOCH_OVERRIDE_MAX) pending.delete(/** @type {string} */ (pending.keys().next().value));
}

/**
 * Let a replay buffer that has not published yet read the platform's epochs.
 * @param {any} [owner] @param {() => TopicSet} [topics] the topics its connections hold
 * @param {typeof serverEpochs} [epochs]
 */
export function advertiseReplayAuthority(owner = replayAuthority, topics = () => replayAuthority.deliveries, epochs = serverEpochs) {
	const { authority } = epochs;
	/** @type {Map<string, StartupEpoch> | undefined} */
	const pending = /** @type {any} */ (globalThis)[startupEpochs];
	if (pending !== undefined) {
		delete /** @type {any} */ (globalThis)[startupEpochs];
		for (const [topic, token] of pending) {
			if (!token.active || authority.deliveries.has(topic)) continue;
			// A single buffer can read any number of topics before startup.
			// Latch its random generation once rather than consuming an
			// override per topic. Other buffers can use the bounded overrides.
			if (_processEpoch === undefined) _processEpoch = token.epoch;
			// A later server can still be serving an earlier ring or a
			// generation already moved by a bump. Neither can be replaced.
			if (topicEpochValue(topic, epochs) !== _processEpoch) continue;
			if (token.epoch !== _processEpoch) overrideTopicEpoch(topic, token.epoch, epochs);
			token.authority = authority;
		}
	}
	epochs.owners.set(owner, topics);
	epochsOf.set(owner, epochs);
	authority.closed = false;
	announceNewest(authority, true);
}

/** Release a replay authority advertisement when a server closes. @param {any} owner */
export function releaseAdvertisedReplayAuthority(owner) {
	const epochs = epochsOf.get(owner);
	if (!epochs?.owners.delete(owner) || epochs.owners.size > 0) return;
	epochs.authority.closed = true;
	announceNewest(epochs.authority, false);
}

/**
 * Take an authority off the list, or move it to the end, and let the newest one
 * answer. A server that closes hands over to one that still runs.
 * @param {typeof replayAuthority} authority @param {boolean} running
 */
function announceNewest(authority, running) {
	replayServers.live = replayServers.live.filter((other) => other !== authority);
	if (running) replayServers.live.push(replayServers.last = authority);
	if (replayServers.live.length > 0) /** @type {any} */ (globalThis)[WS_REPLAY_AUTHORITY] = replayServers.live.at(-1);
	else delete /** @type {any} */ (globalThis)[WS_REPLAY_AUTHORITY];
}

/** Clear the globally advertised authority (used by isolated simulated clusters). */
export function clearAdvertisedReplayAuthority() {
	serverEpochs.owners.clear();
	replayServers.live = [];
	replayServers.last = null;
	delete /** @type {any} */ (globalThis)[startupEpochs];
	delete /** @type {any} */ (globalThis)[WS_REPLAY_AUTHORITY];
}

/**
 * Install a topic's minted epoch. Re-installing refreshes the entry's
 * recency, so the cap always drops the longest-undisturbed overrides.
 * @param {string} topic
 * @param {number} epoch
 * @param {typeof serverEpochs} [epochs]
 * @returns {void}
 */
export function overrideTopicEpoch(topic, epoch, epochs = serverEpochs) {
	if (epochs.overrides.delete(topic) === false && epochs.overrides.size >= epochs.spillAt) spillTopicEpochs(epochs);
	detachName(topic);
	epochs.overrides.set(topic, epoch);
}

/** Clear every topic override and dropped-override counter. Simulation and harness use only. */
export function resetTopicEpochs() {
	serverEpochs.overrides.clear();
	serverEpochs.evicted = null;
	serverEpochs.spillAt = TOPIC_EPOCH_OVERRIDE_MAX;
	serverEpochs.authority.reset();
	newestEpochs = serverEpochs;
}

/**
 * Mint and install a fresh generation for ONE topic, returning it. The same
 * mint the confirmed-relay-loss drain performs, exposed for the app-driven
 * case: the explicit seq lane is single-authority per topic, so an app that
 * CHANGES a topic's authority - moves it from the counter to an external
 * allocator, repoints it at a different partition, resets the store behind
 * it - must repudiate every offset clients recorded under the old one, and
 * nothing else does. The re-roll guard exists because a mint that equals the
 * value being replaced is a no-op for exactly the offsets the caller asked
 * to repudiate; the loss drain tolerates its 2^-32 as one missed heal, but a
 * deliberate bump has the current value in hand and can simply not collide.
 *
 * Worker-local like every override in the map above: app code runs on every
 * worker, each mints independently, and the epoch is equality-only, so
 * independent values repudiate old offsets on every worker identically.
 *
 * @param {string} topic
 * @param {typeof serverEpochs} [epochs]
 * @returns {number} the installed epoch
 */
export function mintTopicEpoch(topic, epochs = serverEpochs) {
	const current = topicEpochValue(topic, epochs);
	let minted = randomU32();
	while (minted === current) minted = randomU32();
	overrideTopicEpoch(topic, minted, epochs);
	return minted;
}

/**
 * Allocate the next monotonic sequence number for a topic, mutating
 * `seqMap` in place. The first call for a topic returns 1; subsequent
 * calls return the previous value plus one. Each topic has an
 * independent counter.
 *
 * Pure with respect to inputs other than the supplied map. Suitable
 * for unit tests that pass a fresh map per case.
 *
 * @param {Map<string, number>} seqMap
 * @param {string} topic
 * @returns {number}
 */
export function nextTopicSeq(seqMap, topic) {
	const next = (seqMap.get(topic) ?? 0) + 1;
	seqMap.set(topic, next);
	return next;
}

/**
 * Refuse a seq the wire cannot carry. One throw site shared by `stampSeq`'s
 * numeric arm and the batch's per-entry pre-pass, so the two spellings of the
 * same contract cannot drift apart in message or in meaning. Cold path: it is
 * only ever reached to throw, so the call costs nothing on a valid publish.
 *
 * @param {unknown} value
 * @returns {never}
 * @throws {TypeError} always
 */
export function throwInvalidSeq(value) {
	throw new TypeError(
		`publish seq must be a positive integer number or bigint (an explicit authority's value), ` +
		`true (the in-memory counter), or false/null (no seq); received ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`
	);
}

/**
 * Refuse a seq whose value the wire's double space cannot keep distinct. Its
 * own throw site, and its own message: the value IS a positive integer, so the
 * legal-forms message would send a caller looking for a spelling mistake that
 * is not there. What is wrong is the magnitude, and the fix is a different
 * authority, so the message says that.
 *
 * @param {number | bigint} value
 * @returns {never}
 * @throws {TypeError} always
 */
export function throwUncarryableSeq(value) {
	throw new TypeError(
		`seq ${typeof value === 'bigint' ? `${value}n` : value} exceeds the wire's safe-integer range ` +
		`(at most 9007199254740991): the seq space is IEEE-754 double, which stops having a neighbour at ` +
		`distance one above that, so ids a caller means to be different collapse onto a single value. ` +
		`Because watermarks advance on a strict greater-than, the second frame then fails to advance the ` +
		`client's watermark and resume dedup goes ambiguous with nothing on the wire to notice by. Keep ` +
		`the wide id in the event data and give seq an authority inside the range, or offset it by a ` +
		`per-topic base; do not truncate, which destroys the ordering seq exists for`
	);
}

/**
 * Validate an EXPLICIT seq value - the number and bigint spellings of one
 * authority - and project it into the wire's seq space.
 *
 * That space is IEEE-754 double, and the range it carries FAITHFULLY is the
 * safe-integer range: at most 2^53 - 1. Both spellings are held to it.
 *
 * Above that range a double no longer has a neighbour at distance one, so two
 * ids a caller means to be different land on one value. Every max-seen guard
 * and every client watermark advances on a strict greater-than, so the second
 * frame does not advance the watermark and resume dedup goes ambiguous -
 * silently, on exactly the snowflakes and large Kafka offsets a caller reaches
 * for bigint to carry. The refusal is loud instead.
 *
 * Exact representability is NOT the test, though it looks like the natural
 * one. It fails on both ends. The JSON envelope serializes through
 * `String(double)`, which emits the shortest round-tripping decimal rather
 * than the integer: 2^60 is an exact double and still reaches a subscriber as
 * 1152921504606847000, a number nobody issued. And in the band just above
 * 2^53, where the gap is two, an exactness test would take a caller's EVEN
 * offsets and refuse the ODD ones - a contract that fails on half a stream,
 * by parity, is worse than one that refuses the range outright.
 *
 * The two spellings therefore agree everywhere, including on refusal: this is
 * one rule about the value, not a property of how it was written. Carrying a
 * wider seq exactly is not available - the seq space is frozen with the
 * protocol revision - so a caller whose ids exceed the range keeps them in the
 * event data and gives `seq` an authority that fits.
 *
 * @param {number | bigint} value
 * @returns {number}
 */
export function explicitSeqValue(value) {
	if (typeof value === 'number') {
		if (Number.isSafeInteger(value) && value >= 1) return value;
		// An integer too large to be safe is a magnitude fault, not a spelling
		// one, and gets the message that says so.
		if (Number.isInteger(value) && value >= 1) throwUncarryableSeq(value);
	} else if (typeof value === 'bigint' && value >= 1n) {
		// The typeof is load-bearing, not decoration: `>= 1n` is a VALUE
		// comparison, and a relational compare of a string against a bigint
		// runs StringToBigInt - so a bare `value >= 1n` let `'7'` through this
		// arm and returned 7, quietly making the exported validator accept a
		// spelling every caller of it refuses.
		//
		// `Number.isSafeInteger` then answers exactness and range together: a
		// bigint at or above 2^53 cannot land on a safe integer, and one below
		// it converts exactly. No BigInt is allocated on the accepting path.
		const projected = Number(value);
		if (Number.isSafeInteger(projected)) return projected;
		throwUncarryableSeq(value);
	}
	throwInvalidSeq(value);
}

/**
 * Resolve one batch entry's `seq` into its override form, speaking the same
 * table as {@link stampSeqValue} so the entry spelling and the options
 * spelling cannot disagree. ONE resolver for every surface that carries the
 * batch contract - production, the createTestServer harness, and the Vite
 * dev plugin - because the pre-pass used to be hand-copied into each, and a
 * table change landing in one alone is exactly the mirror drift the parity
 * suite exists to catch.
 *
 * A refusal names the entry's POSITION. One bad value refuses the whole
 * batch, so without the index a caller handing over two hundred entries gets
 * one message and no way to tell which of them carried it; the array is the
 * caller's own, so the index is all they need to find it. Rethrown around the
 * shared validators rather than parameterised into them, so the entry lane and
 * the options lane keep one table and one wording - the position is a prefix,
 * not a second contract.
 *
 * Only a VALUE refusal is prefixed. The counter-draw refusal an entry can also
 * trigger (`seq: true` on a clustered runtime) is left alone deliberately: it
 * is a plain Error about the DEPLOYMENT, not this entry, and its remedy - the
 * options renouncing the counter with an authority on each entry - is the same
 * whichever entry happened to surface it, so a position would point at a
 * scapegoat rather than at the fault. A value refusal is the opposite: exactly
 * one entry holds the offending value.
 *
 * The catch also refuses to dress up an error it did not cause. Coercing the
 * value for the message runs user code (`Symbol.toPrimitive`), and something
 * thrown from there is the caller's, not a seq verdict.
 *
 * @param {unknown} value the entry's `seq` field, read once by the caller
 * @param {number} [index] the entry's position, named in a refusal
 * @returns {number | boolean | undefined} `undefined` inherits the shared
 *   options; a NUMBER is the validated explicit authority (callers gate their
 *   authority assertion on this form); `true` draws the entry its own counter
 *   value; `false` (the resolution of both `false` and `null`) leaves the
 *   entry seq-less. Anything else throws naming the legal forms - before the
 *   caller has stamped or delivered anything.
 */
export function resolveEntrySeq(value, index) {
	try {
		return resolveEntrySeqValue(value);
	} catch (error) {
		if (index === undefined || !(error instanceof TypeError)) throw error;
		throw new TypeError(`batch entry ${index}: ${error.message}`, { cause: error });
	}
}

/**
 * Read an `onCommit` option once, before a publish or relay call does anything.
 * Absent is undefined; anything else that is not a function is refused here,
 * so a typo cannot silently drop a relay or echo-suppression gate. The hook may
 * be async: every caller drops its result, so a rejection is handled here.
 * @param {any} options
 * @param {string} [method]
 * @returns {Function | undefined}
 */
export function readCommitHook(options, method = 'publish') {
	const hook = options == null ? undefined : options.onCommit;
	if (hook === undefined) return undefined;
	if (typeof hook === 'function') return (/** @type {any} */ commit) => containRejection(hook(commit), method + ' onCommit');
	throw new TypeError(`${method} options.onCommit must be a function`);
}

/**
 * Read a wire batch's `onCommit` option once, before the batch does anything.
 * Absent is undefined; anything else that is not a function is refused here,
 * so a typo cannot silently drop a relay.
 * @param {any} options
 * @returns {((entry: { index: number, data: unknown, seq: number | boolean | undefined, relayed: boolean }) => void) | undefined}
 */
export function readBatchCommitHook(options) {
	return /** @type {((entry: { index: number, data: unknown, seq: number | boolean | undefined, relayed: boolean }) => void) | undefined} */ (
		readCommitHook(options, 'publishWireBatch')
	);
}

/**
 * Invoke a per-entry `onCommit` and/or call-level `onCommit` for one committed
 * batch entry, collecting any thrown error into `errors` so a throwing
 * per-entry callback never suppresses the call-level callback or aborts
 * remaining entries in the batch.
 *
 * @param {Function | undefined} perCommit
 * @param {Function | undefined} callCommit
 * @param {{ relayed: boolean, seq: number | null }} perArg
 * @param {{ index: number, topic: string, event: string, data: unknown, relayed: boolean, seq: number | null }} callArg
 * @param {unknown[]} errors
 */
export function runBatchEntryCommits(perCommit, callCommit, perArg, callArg, errors) {
	if (perCommit !== undefined) {
		try { perCommit(perArg); } catch (err) { errors.push(err); }
	}
	if (callCommit !== undefined) {
		try { callCommit(callArg); } catch (err) { errors.push(err); }
	}
}

/**
 * Propagate errors collected from batch `onCommit` callbacks after every
 * committed entry has finished reporting. Rethrows a single error unchanged
 * and combines multiple errors into an `AggregateError`.
 *
 * @param {unknown[] | null} errors
 */
export function throwCommitErrors(errors) {
	if (errors === null || errors.length === 0) return;
	if (errors.length === 1) throw errors[0];
	throw new AggregateError(errors, 'batch onCommit callbacks failed');
}

/**
 * Report the first `count` entries of a wire batch as committed, in entry
 * order, from the batch's own snapshot: the payload reference it delivered,
 * the entry's own seq as resolved (undefined when it inherits the options),
 * and whether the native worker relay admitted that entry.
 * @param {(entry: { index: number, data: unknown, seq: number | boolean | undefined, relayed: boolean }) => void} hook
 * @param {number} count
 * @param {unknown[]} datas
 * @param {Array<number | boolean | undefined> | null} seqs
 * @param {boolean | boolean[]} [relayed]
 */
export function reportBatchCommits(hook, count, datas, seqs, relayed = false) {
	const perEntry = Array.isArray(relayed);
	for (let i = 0; i < count; i++) {
		hook({
			index: i,
			data: datas[i],
			seq: seqs === null ? undefined : seqs[i],
			relayed: perEntry ? Boolean(relayed[i]) : Boolean(relayed)
		});
	}
}

/**
 * End a wire batch's delivery loop: report the `count` entries it delivered
 * and rethrow what stopped it. A delivery failure is never masked by the
 * report: when `onCommit` throws too, both propagate as one AggregateError,
 * the delivery failure first.
 * @param {((entry: { index: number, data: unknown, seq: number | boolean | undefined, relayed: boolean }) => void) | undefined} hook
 * @param {number} count
 * @param {unknown[]} datas
 * @param {Array<number | boolean | undefined> | null} seqs
 * @param {boolean} failed - the loop threw
 * @param {unknown} [failure] - what it threw
 * @param {boolean | boolean[]} [relayed]
 */
export function settleBatchCommits(hook, count, datas, seqs, failed, failure, relayed = false) {
	if (hook !== undefined) {
		if (!failed) reportBatchCommits(hook, count, datas, seqs, relayed);
		else {
			try { reportBatchCommits(hook, count, datas, seqs, relayed); }
			catch (hookError) { throw new AggregateError([failure, hookError], 'publishWireBatch delivery failed and its onCommit threw'); }
		}
	}
	if (failed) throw failure;
}

/** @param {unknown} value @returns {number | boolean | undefined} */
function resolveEntrySeqValue(value) {
	if (value === undefined) return undefined;
	if (typeof value === 'number' || typeof value === 'bigint') return explicitSeqValue(value);
	if (value === false || value === null) return false;
	if (value === true) return true;
	throwInvalidSeq(value);
}

/**
 * Resolve the SEND lanes' `seq` option - the gap-fill channel a resume hook
 * replays history through. Explicit forms only: number and bigint validate
 * exactly as the publish lanes' explicit authority
 * ({@link explicitSeqValue}); `false`, `null` and absent mean no seq, the
 * lanes' historical shape. `true` throws its own message rather than the
 * publish table's: a single-target send has no counter to draw - gap-fill
 * replays history that is already accounted - and silently meaning
 * something else here is how the publish table's misuse class started.
 *
 * ONE resolver for every surface carrying the send lanes, for the same
 * anti-drift reason {@link resolveEntrySeq} is one.
 *
 * @param {unknown} opt
 * @returns {number | null}
 */
export function resolveSendSeq(opt) {
	if (opt === undefined || opt === false || opt === null) return null;
	if (typeof opt === 'number' || typeof opt === 'bigint') return explicitSeqValue(opt);
	throw new TypeError(
		'send seq must be an explicit positive integer number or bigint (a replay authority\'s value), ' +
		'or false/null/absent for no seq; the send lanes never draw the in-memory counter'
	);
}

/**
 * Resolve `deliverReceived`'s `seq` option: explicit external authority value
 * only (positive safe integer number or bigint), or `false`/`null`/absent for
 * an unsequenced received delivery. `true` throws because a received external
 * bus frame must never draw this worker's in-memory counter.
 *
 * @param {unknown} opt
 * @returns {number | null}
 */
export function resolveReceivedSeq(opt) {
	if (opt === undefined || opt === false || opt === null) return null;
	if (typeof opt === 'number' || typeof opt === 'bigint') return explicitSeqValue(opt);
	throw new TypeError(
		'deliverReceived seq must be an explicit positive integer number or bigint (an external authority\'s value), ' +
		'or false/null/absent for no seq; deliverReceived never draws the in-memory counter'
	);
}

/**
 * Resolve the sequence number to stamp on a publish, honoring an explicit
 * caller-supplied authority. Shared by every publish entry point so the
 * three-way resolution never drifts between them.
 *
 * Keyed STRICTLY on the `seq` option type, one spelling for every publish
 * lane and for `publishWireBatch`'s per-entry `seq`:
 *
 * - a NUMBER or BIGINT: stamp that explicit value (validated and projected by
 *   {@link explicitSeqValue}) and do NOT advance the in-memory per-worker
 *   counter. This is a cluster-authoritative seq a replay backend already
 *   allocated (a Redis Lua INCR, a Postgres CTE, or the in-memory buffer's
 *   own counter), so the broadcast wire seq and the replay seq occupy ONE
 *   space instead of diverging. Explicit seqs originate on different workers
 *   and interleave on arrival, so a caller that tracks a max-seen map must
 *   record them through the monotone-max guard (`recordSeen`), never a bare
 *   set - a bare set could regress the local max.
 * - `false` or `null`: no seq. Returns null so the field is omitted from the
 *   envelope and the topic stays out of the cross-worker SEQUENCE comparison
 *   (it has no number to compare). Such a topic is still contiguity-checked
 *   over the relay, which numbers frames independently of the publish seq.
 *   `null` means no-seq rather than the counter because it is what a nullable
 *   column or a JSON round trip hands a caller who KNOWS no seq - silently
 *   drawing the counter for it would mark the topic non-authoritative behind
 *   the caller's back.
 * - absent (`undefined`) or `true`: the in-memory per-worker counter - the
 *   zero-config default, so resume dedup works without the caller naming an
 *   authority. A topic already in the map advances by one, exactly as every
 *   prior release did. A topic NEW to the map starts at 1 for a caller that
 *   passes no `bound`, and at the bound's carried floor plus one for a caller
 *   that does - the registry may forget a topic, but the counter it hands out
 *   must never repeat a number a client has already seen.
 * - anything else - a string from a JSON column, an object, a symbol - THROWS
 *   naming the legal forms. A string meant as a seq used to draw the counter
 *   silently, which degraded resume dedup with no signal; the misuse now has
 *   one failure mode instead of two.
 *
 * Pure with respect to inputs other than the supplied map (mirrors
 * `nextTopicSeq`), so a unit test can pass a fresh map per case.
 *
 * @param {{ seq?: boolean | number | bigint | null } | null | undefined} options
 * @param {Map<string, number>} seqMap
 * @param {string} topic
 * @param {{ floorOf(topic: string): number, onInsert(topic: string): void } | undefined} [bound]
 * @returns {number | null}
 */
export function stampSeq(options, seqMap, topic, bound) {
	return stampSeqValue(options != null ? options.seq : undefined, seqMap, topic, bound);
}

/**
 * The value form of `stampSeq`, for callers that already hold the `seq`
 * option as a local. The hot publish lanes read each option field exactly
 * once, up front, so the value the cluster-authority check judged and the
 * value stamped here are the same read - a stateful accessor cannot answer
 * the check with `false` and hand the stamp a number. Same three-way
 * resolution, same validation, same counter semantics as the options form,
 * which delegates here so the rule cannot drift.
 *
 * @param {boolean | number | bigint | null | undefined} opt
 * @param {Map<string, number>} seqMap
 * @param {string} topic
 * @param {{ floorOf(topic: string): number, onInsert(topic: string): void } | undefined} [bound]
 * @returns {number | null}
 */
export function stampSeqValue(opt, seqMap, topic, bound) {
	if (opt === false || opt === null) return null;
	if (typeof opt === 'number') {
		// An explicit seq is a cluster-authoritative value that must survive BOTH
		// the JSON envelope and the 0x03 binary frame and drive the client's resume
		// gap-fill, so it must be a positive integer. The binary frame reserves 0 as
		// its "no seq" sentinel (a stamped 0 would vanish for binary subscribers),
		// and a non-finite / negative / fractional value would emit invalid JSON,
		// diverge from the varint, and poison the monotone-max guard. The in-memory
		// counter and every shipped authority (Redis INCR) are 1-based; a 0-based
		// external source must offset by 1. Fail fast rather than corrupt the wire.
		// Inlined from explicitSeqValue so the overwhelmingly common number
		// spelling keeps its single call frame on the hot path; SAFE integer,
		// because the wire carries the value faithfully only inside that range.
		if (Number.isSafeInteger(opt) && opt >= 1) return opt;
		// Cold: let the shared validator pick between the two refusals, so the
		// inlined arm cannot drift from it on which message a value earns.
		// RETURNED, not called for effect: if the two predicates ever diverge
		// so that the validator ACCEPTS a number this arm rejected, returning
		// hands back the accepted value instead of throwing the legal-forms
		// error over it - drift-proof in both directions rather than one.
		return explicitSeqValue(opt);
	}
	if (typeof opt === 'bigint') return explicitSeqValue(opt);
	if (opt !== undefined && opt !== true) throwInvalidSeq(opt);
	// The in-memory per-worker counter, inlined from `nextTopicSeq` rather than
	// called, so the common publish stays a single call frame (a wrapper call
	// measured a few percent on the isolated publish-resolution micro-bench).
	// Same increment semantics for a known topic: previous value plus one.
	const current = seqMap.get(topic);
	if (current !== undefined) {
		const next = current + 1;
		seqMap.set(topic, next);
		return next;
	}
	// A topic new to the map - the cold path. A caller holding a bound resumes
	// above any floor a prior eviction carried (the counter never goes
	// backward, so held client watermarks stay valid) and then lets the bound
	// enforce its cap; a bare-map caller keeps the historical first-call-is-1.
	const next = (bound !== undefined ? bound.floorOf(topic) : 0) + 1;
	detachName(topic);
	seqMap.set(topic, next);
	if (bound !== undefined) bound.onInsert(topic);
	return next;
}

/**
 * Never read: `assertStampableSeq` returns before the counter arm for the only
 * two spellings that reach it. Passed rather than omitted so an edit that moved
 * a map read above the value arms fails loudly here, instead of quietly
 * counting into a scratch map no publish ever stamps from.
 */
const NO_COUNTER = /** @type {Map<string, number>} */ (/** @type {unknown} */ (null));

/**
 * Refuse a `seq` option the publish lanes could not stamp - without stamping,
 * drawing a counter, or touching a map.
 *
 * The lanes validate as a side effect of stamping, and the stamp is the LAST
 * thing they do: the egress ceiling and the batch fan-out both run before it.
 * So a value refusal used to arrive after a decision had already been taken -
 * a caller under an armed ceiling was answered `false`, which is also the
 * ordinary answer under load, and only got the TypeError once the ceiling
 * relaxed. Calling this first makes the refusal unconditional and puts it
 * ahead of anything irreversible.
 *
 * Delegated to {@link stampSeqValue} rather than restating its table. A second
 * copy of the spellings is the drift {@link resolveEntrySeq} was made shared to
 * prevent, and a checker that accepted what the stamp refuses would leave the
 * throw exactly where it was.
 *
 * @param {unknown} opt the `seq` option, read once by the caller
 * @returns {void}
 * @throws {TypeError} if the stamp would refuse this value
 */
export function assertStampableSeq(opt) {
	// The counter spellings cannot be refused, and they are the only arms that
	// read the map - returning here is what lets the delegation run without one.
	if (opt === undefined || opt === true) return;
	stampSeqValue(/** @type {boolean | number | bigint | null} */ (opt), NO_COUNTER, '');
}

/**
 * Build a hybrid logical clock the platform projects as `platform.hlc()`.
 *
 * Each returned stamp is `{ wall, logical, nodeId }`:
 *
 * - `wall` is a NON-DECREASING wall-clock value in epoch milliseconds, read
 *   from the injectable runtime clock. When the clock advances, `wall` moves
 *   up and `logical` resets to `0`. When two stamps land in the same
 *   millisecond, or the clock steps backward, `wall` holds its previous value
 *   and `logical` increments instead. The `(wall, logical)` pair is therefore
 *   strictly increasing across calls even when the underlying clock is coarse
 *   or briefly regresses.
 * - `logical` is the same-millisecond / backward-step tiebreaker.
 * - `nodeId` is a short, stable per-process identity assigned once from the
 *   injectable runtime RNG (so a seeded harness reproduces it). In clustered
 *   mode it is effectively the worker identity.
 *
 * The returned function is intentionally cheap, but it is meant to be called
 * only when an event needs a causal stamp - not on every publish.
 *
 * @returns {() => { wall: number, logical: number, nodeId: string }}
 */
export function createHlc() {
	const nodeId = randomUuid().slice(0, 8);
	let lastWall = 0;
	let logical = 0;
	return function hlc() {
		const w = now();
		if (w > lastWall) {
			lastWall = w;
			logical = 0;
		} else {
			// Same millisecond or a backward clock step: hold the wall value
			// and advance the tiebreaker so the pair still increases.
			logical += 1;
		}
		return { wall: lastWall, logical, nodeId };
	};
}

/**
 * Complete a JSON envelope started by an `envelopePrefix` builder.
 *
 * Appends the JSON-encoded data and an optional `seq` field, plus the
 * closing brace. When `seq` is `null` or `undefined` the field is
 * omitted entirely so the wire shape matches the legacy
 * `{topic,event,data}` envelope verbatim. When `seq` is a number the
 * resulting envelope is `{topic,event,data,seq}`.
 *
 * An optional `jitterMs` stamps a `j` field carrying the de-herd WINDOW (not a
 * pre-rolled offset - one frame fans out to every subscriber, so a single rolled
 * value would defer them all identically and spread nothing). Each client rolls
 * its own delay in `[0, j)` before dispatching, so the receivers ramp instead of
 * spiking. Omitted (`null`/`undefined`) leaves the wire shape unchanged.
 *
 * No JSON.stringify on seq/jitter: numbers serialize identically via plain string
 * concatenation, saving a stringify call on the publish hot path. The no-jitter
 * tail is byte-identical to the legacy envelope.
 *
 * @param {string} prefix  output of envelopePrefix(topic, event)
 * @param {unknown} data
 * @param {number | null | undefined} seq
 * @param {number | null | undefined} [jitterMs]  de-herd window in ms
 * @returns {string}
 */
export function completeEnvelope(prefix, data, seq, jitterMs, epoch) {
	return completeSerializedEnvelope(prefix + envelopeData(data), seq, jitterMs, epoch);
}

/**
 * Finish an envelope whose prefix and data have already been serialized.
 * Publishers prepare the body before advancing any sequence bookkeeping.
 *
 * @param {string} body JSON envelope through the data value, without the closing brace
 * @param {number | null | undefined} seq
 * @param {number | null | undefined} [jitterMs]
 * @param {number | null | undefined} [epoch]
 * @returns {string}
 */
let _lastEpochNum;
let _lastEpochSuffix = '';
let _lastEpochClosed = '';

/** @param {number} epoch */
function cacheEpochStrings(epoch) {
	_lastEpochNum = epoch;
	_lastEpochSuffix = ',"epoch":' + epoch;
	_lastEpochClosed = _lastEpochSuffix + '}';
}

export function completeSerializedEnvelope(body, seq, jitterMs, epoch) {
	// The wire window is bounded in milliseconds. Non-positive and nonnumeric
	// inputs keep the immediate default. Positive infinity saturates at the ceiling.
	const hasJitter = typeof jitterMs === 'number' && jitterMs > 0;
	if (seq == null) return hasJitter ? body + ',"j":' + Math.min(jitterMs, 60000) + '}' : body + '}';
	if (epoch != null) {
		if (epoch !== _lastEpochNum) cacheEpochStrings(epoch);
		return hasJitter
			? body + ',"seq":' + seq + _lastEpochSuffix + ',"j":' + Math.min(jitterMs, 60000) + '}'
			: body + ',"seq":' + seq + _lastEpochClosed;
	}
	return hasJitter
		? body + ',"seq":' + seq + ',"j":' + Math.min(jitterMs, 60000) + '}'
		: body + ',"seq":' + seq + '}';
}

/**
 * The `data` field of an envelope as JSON. `JSON.stringify` throws for a BigInt
 * or a cycle, but for a function or a symbol it returns undefined rather than
 * a string, which concatenated into a frame would put `"data":undefined` on the
 * wire - a frame no client can parse. That case throws here instead, to the
 * caller, like the others.
 *
 * @param {unknown} data
 * @returns {string}
 */
export function envelopeData(data) {
	const json = JSON.stringify(data ?? null);
	if (typeof json !== 'string') throw new TypeError('message data has no JSON form (a function or a symbol cannot be sent)');
	return json;
}

// Only arrays created inside a deferred publish carry serialized bytes.
// Keep caller data separately so wire codecs still receive the original type.
const deferredPublicationBodies = new WeakMap();

export function captureDeferredBodies(entries, serialize) {
	deferredPublicationBodies.set(entries, entries.map(serialize));
}

export function snapshotPublicationEntries(messages) {
	// Fix the destinations and ordinary payload slots before any serializer
	// runs. A getter may reuse the same object for successive payloads. Read
	// it only at serialization, then keep the value for the commit callback.
	const entries = messages.map(message => {
		const { topic, event } = message;
		const slot = isProxy(message) ? undefined : Object.getOwnPropertyDescriptor(message, 'data');
		if (slot && Object.hasOwn(slot, 'value')) return { topic, event, data: slot.value };
		return { topic, event, get data() {
			const data = message.data;
			Object.defineProperty(this, 'data', { value: data });
			return data;
		} };
	});
	const bodies = deferredPublicationBodies.get(messages);
	if (bodies) deferredPublicationBodies.set(entries, bodies);
	return entries;
}

export function deferredBodies(entries) {
	return deferredPublicationBodies.get(entries);
}

/**
 * Capture every event and its complete envelope body before a per-event
 * fallback can publish the first one. A serializer runs once per entry.
 */
export function prepareBatchPublications(messages, serializeBody, reuseDeferredBodies = true) {
	const bodies = reuseDeferredBodies ? deferredBodies(messages) : undefined;
	return messages.map(({ topic, event, data }, i) => ({ topic, event, data, body: bodies ? bodies[i] : serializeBody(topic, event, data) }));
}

/**
 * Complete a client-relay (`game` lane) envelope: the standard
 * `{topic, event, data, seq}` shape with the sender's client `id` echoed to the
 * other receivers when present, for input ordering / prediction-reconcile. `id`
 * is JSON-encoded so a string id (with quotes / unicode) is emitted safely; a
 * numeric id serializes to the same bytes a hand-rolled concat would. Absent
 * `id` (or `seq`) leaves that field off, so the frame stays a plain envelope.
 *
 * @param {string} prefix  output of envelopePrefix(topic, event)
 * @param {unknown} data
 * @param {number | null | undefined} seq
 * @param {number | string | null | undefined} id  the sender's client input id
 * @returns {string}
 */
export function completeGameEnvelope(prefix, data, seq, id) {
	return completeSerializedGameEnvelope(prefix + envelopeData(data), seq, id);
}

/**
 * Finish a game-lane envelope whose prefix and data are already serialized, so
 * the lane can serialize before it stamps a seq.
 *
 * @param {string} body  envelope through the data value, without the closing brace
 * @param {number | null | undefined} seq
 * @param {number | string | null | undefined} id
 * @returns {string}
 */
export function completeSerializedGameEnvelope(body, seq, id) {
	return finishGameEnvelope(body, seq, id == null ? '' : ',"id":' + JSON.stringify(id));
}

/** Append the stamped seq, optional generation epoch, and an id tail serialized before the stamp. */
export function finishGameEnvelope(body, seq, idTail, epoch) {
	if (seq == null) return body + idTail + '}';
	if (epoch != null) {
		if (epoch !== _lastEpochNum) cacheEpochStrings(epoch);
		return idTail === ''
			? body + ',"seq":' + seq + _lastEpochClosed
			: body + ',"seq":' + seq + _lastEpochSuffix + idTail + '}';
	}
	return body + ',"seq":' + seq + idTail + '}';
}

/**
 * Wrap an array of pre-built per-event envelope strings into a single
 * `{"type":"batch","events":[...]}` wire frame. Each input string is
 * a complete `{topic, event, data, seq?}` envelope as produced by
 * `completeEnvelope`. The output is the wire format
 * `platform.publishBatched` emits for clients that have advertised
 * the `'batch'` capability.
 *
 * Pure helper: pure string concatenation, no allocations beyond the
 * result string and the intermediate join. Cheap enough to live on
 * the publishBatched hot path.
 *
 * @param {string[]} eventEnvelopes
 * @returns {string}
 */
export function wrapBatchEnvelope(eventEnvelopes) {
	return BATCH_HEADER + eventEnvelopes.join(',') + ']}';
}

const BATCH_HEADER = '{"type":"batch","events":[';
const MAX_BATCH_BYTES = 1_048_576;

/**
 * Split the final wire representation at event boundaries. A single event
 * that cannot fit with a wrapper travels as its original envelope, subject
 * to the same size limit as an ordinary publish.
 *
 * @param {string[]} envelopes
 * @param {string | null} [topic] common topic to hoist
 * @param {string | null} [event] common event to hoist
 * @param {number[]} [ends] receives the exclusive event index after each frame
 * @returns {string[]}
 */
export function wrapBatchEnvelopes(envelopes, topic = null, event = null, ends) {
	// UTF-8 needs at most three bytes per UTF-16 code unit. Avoid byte
	// scans for small batches and never join an unbounded input first.
	if (topic !== null) {
		const { header, items, units } = hoistedBatchParts(envelopes, topic, event);
		if (units * 3 <= MAX_BATCH_BYTES) {
			ends?.push(envelopes.length);
			return [header + items.join(',') + ']}'];
		}
		return splitBatchFrames(header, items, envelopes, ends);
	}
	let units = BATCH_HEADER.length + 2 + envelopes.length;
	for (let i = 0; i < envelopes.length; i++) units += envelopes[i].length;
	if (units * 3 <= MAX_BATCH_BYTES) {
		ends?.push(envelopes.length);
		return [wrapBatchEnvelope(envelopes)];
	}
	return splitBatchFrames(BATCH_HEADER, envelopes, envelopes, ends);
}

function splitBatchFrames(header, items, envelopes, ends) {
	const frames = [];
	const overhead = Buffer.byteLength(header) + 2;
	let bytes = overhead;
	let start = 0;
	for (let i = 0; i < items.length; i++) {
		const size = Buffer.byteLength(items[i]);
		if (i > start && bytes + 1 + size > MAX_BATCH_BYTES) {
			frames.push(header + items.slice(start, i).join(',') + ']}');
			ends?.push(i);
			start = i;
			bytes = overhead;
		}
		if (overhead + size > MAX_BATCH_BYTES) {
			frames.push(envelopes[i]);
			ends?.push(i + 1);
			start = i + 1;
			continue;
		}
		bytes += size + (i > start ? 1 : 0);
	}
	if (start < items.length) {
		frames.push(header + items.slice(start).join(',') + ']}');
		ends?.push(items.length);
	}
	return frames;
}
