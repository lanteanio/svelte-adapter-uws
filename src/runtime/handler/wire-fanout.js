import { deliveryAuthorization } from './delivery-authorization.js';
import { isUint8Array } from 'node:util/types';
import { WIRE_FLAG_NO_SEQ, WIRE_NO_SEQ_CAP, buildBinaryFrame, buildBinaryGenerationFrame } from '../wire.js';
import { WS_CAPS, WS_SUBSCRIPTIONS } from '../utils.js';
import { REPLAY_GENERATION_CAP, withEnvelopeEpoch } from '../replay-generation.js';

const SEND_THROWN = 3;

function send(io, ws, value, binary, cache = io.cache) {
	if (io.send) return io.send(ws, value, binary, io.topic, cache);
	try { return deliveryAuthorization.send(ws, value, binary, io.compress, io.topic, cache); }
	catch {
		if (io.counters) io.counters.closedWsAborts++;
		return SEND_THROWN;
	}
}

/** Encode the one payload reused by a stateless subscriber walk. */
export function encodeStatelessWirePayload(wire, event, data) {
	const payload = wire.encode(event, data);
	if (payload != null && !isUint8Array(payload)) throw new TypeError('wire.encode must return Uint8Array or null');
	return payload;
}

/**
 * Deliver one already-encoded stateless payload to a subscriber set. Both the
 * production platform and the test platform call this implementation, so the
 * encode-once walk cannot drift between them.
 *
 * Without an `envelope`, `getEnvelope` is asked for the JSON form whenever a
 * recipient needs it and none is held yet. It returns null when the value has
 * no JSON form; that recipient is skipped, and the caller, which counts those
 * answers, reports them.
 *
 * @param {{ capability: string, schemaVersion: number }} wire
 * @param {Uint8Array | null} payload
 * @param {{
 *   topic: string,
 *   envelope: string | null,
 *   getEnvelope?: () => (string | null),
 *   seq: number,
 *   excludeWs?: any,
 *   connections: Iterable<any>,
 *   ensureId: (ws: any, ud: any, topic: string) => number,
 *   isPoisoned: (ud: any, capability: string) => boolean,
 *   poison: (ws: any, ud: any, capability: string) => void,
 *   send?: (ws: any, value: string | Uint8Array, binary: boolean, topic: string, cache?: object | null) => unknown,
 *   compress?: boolean,
 *   counters?: { closedWsAborts: number },
 *   buildFrame?: typeof buildBinaryFrame,
 *   cache?: object | null
 * }} io
 */
export function deliverStatelessWireFanout(wire, payload, io) {
	/** @type {Map<number, Uint8Array>} */
	const frames = new Map();
	/** @type {Map<number, Uint8Array> | null} */
	let epochFrames = null;
	const buildFrame = io.buildFrame || buildBinaryFrame;
	const buildGenFrame = io.buildGenerationFrame || buildBinaryGenerationFrame;
	const epoch = io.epoch != null && io.seq > 0 ? io.epoch : null;
	let envelope = io.envelope;
	let epochEnvelope = io.epochEnvelope ?? null;
	const epochCache = io.epochCache ?? null;
	let delivered = false;
	for (const ws of io.connections) {
		if (ws === io.excludeWs) continue;
		let ud;
		try { ud = ws.getUserData(); } catch { continue; }
		const subscriptions = ud[WS_SUBSCRIPTIONS];
		if (!subscriptions || !subscriptions.has(io.topic)) continue;

		const caps = ud[WS_CAPS];
		const wantsEpoch = epoch !== null && !!(caps && caps.has(REPLAY_GENERATION_CAP));
		if (payload == null || !caps || !caps.has(wire.capability) || io.isPoisoned(ud, wire.capability)) {
			if (envelope == null) {
				envelope = io.getEnvelope();
				if (envelope == null) continue;
			}
			const env = wantsEpoch ? (epochEnvelope ??= withEnvelopeEpoch(envelope, epoch)) : envelope;
			if (send(io, ws, env, false, wantsEpoch ? epochCache : io.cache) !== SEND_THROWN) delivered = true;
			continue;
		}

		const id = io.ensureId(ws, ud, io.topic);
		if (id === -1) {
			io.poison(ws, ud, wire.capability);
			if (envelope == null) {
				envelope = io.getEnvelope();
				if (envelope == null) continue;
			}
			const env = wantsEpoch ? (epochEnvelope ??= withEnvelopeEpoch(envelope, epoch)) : envelope;
			if (send(io, ws, env, false, wantsEpoch ? epochCache : io.cache) !== SEND_THROWN) delivered = true;
			continue;
		}

		let frame;
		if (wantsEpoch) {
			epochFrames ??= new Map();
			frame = epochFrames.get(id);
			if (!frame) {
				frame = buildGenFrame(wire.schemaVersion, id, io.seq, epoch, payload);
				epochFrames.set(id, frame);
			}
		} else {
			// Only a wire.noseq:1 peer may be sent a frame that omits its zero
			// seq. That layout is memoized under the negated id, which no
			// assigned id (always positive) can be.
			const noSeq = io.seq === 0 && caps.has(WIRE_NO_SEQ_CAP);
			const key = noSeq ? -id : id;
			frame = frames.get(key);
			if (!frame) {
				frame = buildFrame(noSeq ? wire.schemaVersion | WIRE_FLAG_NO_SEQ : wire.schemaVersion, id, io.seq, payload);
				frames.set(key, frame);
			}
		}
		if (send(io, ws, frame, true) !== SEND_THROWN) delivered = true;
	}
	return delivered;
}

/**
 * Encode and deliver one stateful codec batch to one subscriber. This is the
 * production batch primitive; test helpers execute the same function.
 *
 * @param {{
 *   wire: { capability: string, schemaVersion: number, encode: Function },
 *   event: string,
 *   datas: unknown[],
 *   envelopes?: string[] | null,
 *   epochEnvelopes?: string[] | null,
 *   getEnvelope?: (index: number, useEpoch: boolean) => string,
 *   getCache?: (index: number, useEpoch: boolean) => (object | null),
 *   seqs: number[],
 *   epoch?: number | null,
 *   excludes?: unknown[] | null,
 *   includedCount?: number,
 *   state: any,
 *   ws: any,
 *   ud: any,
 *   topic: string,
 *   ensureId: (ws: any, ud: any, topic: string) => number,
 *   poison: (ws: any, ud: any, capability: string) => void,
 *   send?: (ws: any, value: string | Uint8Array, binary: boolean, topic: string, cache?: object | null) => unknown,
 *   compress?: boolean,
 *   counters?: { closedWsAborts: number },
 *   buildFrame?: typeof buildBinaryFrame,
 *   buildGenerationFrame?: typeof buildBinaryGenerationFrame,
 *   caches?: Array<object | null> | null,
 *   epochCaches?: Array<object | null> | null
 * }} io
 */
export function deliverStatefulWireBatch(io) {
	const buildFrame = io.buildFrame || buildBinaryFrame;
	const buildGenFrame = io.buildGenerationFrame || buildBinaryGenerationFrame;
	const epoch = io.epoch != null ? io.epoch : null;
	const caps = io.ud?.[WS_CAPS];
	const wantsEpoch = epoch !== null && Boolean(caps?.has(REPLAY_GENERATION_CAP));
	const schemaVersion = typeof io.state.schemaVersion === 'number'
		? io.state.schemaVersion
		: io.wire.schemaVersion;
	const frameVersion = caps?.has(WIRE_NO_SEQ_CAP) ? schemaVersion | WIRE_FLAG_NO_SEQ : schemaVersion;
	// Payloads arrive already read out of the caller's entries. When this
	// subscriber is not excluded from any entry, pass the snapshotted array
	// directly with zero per-subscriber cloning; only when entries are skipped
	// for this socket do we compact one minimal view for the batch codec.
	const ex = io.excludes || null;
	let updates;
	let lastIncluded = io.datas.length - 1;
	if (ex !== null) {
		const len = io.datas.length;
		const cap = io.includedCount;
		updates = cap !== undefined ? new Array(cap) : [];
		let n = 0;
		lastIncluded = -1;
		for (let i = 0; i < len; i++) {
			if (ex[i] === io.ws) continue;
			updates[n++] = io.datas[i];
			lastIncluded = i;
		}
		if (n === 0) return 1;
		if (cap !== undefined && n !== cap) updates.length = n;
	} else {
		updates = io.datas;
	}
	const payload = io.wire.encode(io.event + '-batch', { updates }, io.state);

	const jsonEnvAt = (i) => {
		if (io.getEnvelope) return io.getEnvelope(i, wantsEpoch && io.seqs[i] > 0);
		return wantsEpoch && io.seqs[i] > 0
			? (io.epochEnvelopes ? io.epochEnvelopes[i] : withEnvelopeEpoch(io.envelopes[i], epoch))
			: io.envelopes[i];
	};
	const jsonCacheAt = (i) => {
		if (io.getCache) return io.getCache(i, wantsEpoch && io.seqs[i] > 0);
		return wantsEpoch && io.seqs[i] > 0 ? io.epochCaches?.[i] : io.caches?.[i];
	};
	const buildEntryFrame = (id, seq, bytes) => (wantsEpoch && seq > 0
		? buildGenFrame(schemaVersion, id, seq, epoch, bytes)
		: buildFrame(frameVersion, id, seq, bytes));

	const sendJsonEntry = (i) => send(io, io.ws, jsonEnvAt(i), false, jsonCacheAt(i));

	const sendJsonFrom = (start) => {
		let result = 1;
		for (let i = start; i < io.datas.length; i++) {
			if (ex !== null && ex[i] === io.ws) continue;
			result = sendJsonEntry(i);
			if (result === SEND_THROWN) break;
		}
		return result;
	};

	if (payload == null) {
		let result = 1;
		for (let i = 0; i < io.datas.length; i++) {
			if (ex !== null && ex[i] === io.ws) continue;
			const entryPayload = io.wire.encode(io.event, io.datas[i], io.state);
			if (entryPayload == null) {
				result = sendJsonEntry(i);
				continue;
			}
			if (!isUint8Array(entryPayload)) throw new TypeError('wire.encode must return Uint8Array or null');
			const id = io.ensureId(io.ws, io.ud, io.topic);
			if (id === -1) {
				io.poison(io.ws, io.ud, io.wire.capability);
				return sendJsonFrom(i);
			}
			result = send(io, io.ws, buildEntryFrame(id, io.seqs[i], entryPayload), true);
			if (result === SEND_THROWN) return result;
			if (result === 2) {
				io.poison(io.ws, io.ud, io.wire.capability);
				return sendJsonFrom(i + 1);
			}
		}
		return result;
	}

	if (!isUint8Array(payload)) throw new TypeError('wire.encode must return Uint8Array or null');
	const id = io.ensureId(io.ws, io.ud, io.topic);
	if (id === -1) {
		io.poison(io.ws, io.ud, io.wire.capability);
		return sendJsonFrom(0);
	}
	const result = send(io, io.ws, buildEntryFrame(id, io.seqs[lastIncluded], payload), true);
	if (result === 2) io.poison(io.ws, io.ud, io.wire.capability);
	return result;
}
