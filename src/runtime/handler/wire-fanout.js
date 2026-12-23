import { deliveryAuthorization, canCorkPreparedBatch, sendBorrowedFrame } from './delivery-authorization.js';
import { isUint8Array } from 'node:util/types';
import { FRAME_ENCODER, borrowFrameWriter, WIRE_NO_SEQ_CAP, buildBinaryFrame, buildBinaryGenerationFrame, validateSchemaVersion } from '../wire.js';
import { WS_CAPS, WS_SUBSCRIPTIONS } from '../utils.js';
import { receivesTopic } from '../utils/subscription-topics.js';
import { completeSerializedEnvelope, envelopeData } from '../utils/epoch.js';

const SEND_THROWN = 3;

// Stateful encoders may decline after a stamp. Snapshot every value that
// can run a serializer or fail before then. Numbers and booleans have fixed
// JSON spellings independent of the application's prototypes.
/** @param {unknown} data */
export function statefulWireData(data) {
	if (typeof data === 'number') return Number.isFinite(data) ? String(data) : 'null';
	if (data == null) return 'null';
	if (typeof data === 'boolean') return data ? 'true' : 'false';
	return envelopeData(data);
}

// The unmetered lane charges UTF-16 code units. Count the same suffix as
// completeSerializedEnvelope without allocating the complete envelope.
/** @param {string} prefix @param {string} json @param {number | null} seq @param {number | null} epoch */
export function statefulEnvelopeLength(prefix, json, seq, epoch) {
	const size = prefix.length + json.length + 1;
	if (seq === null) return size;
	return size + ',"seq":'.length + String(seq).length +
		(epoch === null ? 0 : ',"epoch":'.length + String(epoch).length);
}

/**
 * Replace serialized values with complete envelopes on the first JSON
 * delivery, including a resume that started during serialization.
 * @param {string[]} values @param {string} prefix @param {number[]} seqs @param {number | null} epoch
 */
export function statefulEnvelopeReader(values, prefix, seqs, epoch) {
	let ready = false;
	return (index) => {
		if (!ready) {
			for (let i = 0; i < values.length; i++) {
				values[i] = completeSerializedEnvelope(prefix + values[i], seqs[i] || null, null, epoch);
			}
			ready = true;
		}
		return values[index];
	};
}

// A frame encoded against the connection's state passes no audience: it goes out
// even if the connection has left the topic, because later frames build on it.
function send(io, ws, value, binary, cache = io.cache, audience = io.topic) {
	if (io.send) return io.send(ws, value, binary, io.topic, cache, audience);
	try { return deliveryAuthorization.send(ws, value, binary, io.compress, io.topic, cache, null, audience); }
	catch {
		if (io.counters) io.counters.closedWsAborts++;
		return SEND_THROWN;
	}
}

/** Encode the one payload reused by a stateless subscriber walk. */
export function encodeStatelessWirePayload(wire, event, data) {
	const payload = wire.encode(event, data);
	if (payload == null) return payload;
	if (!isUint8Array(payload)) throw new TypeError('wire.encode must return Uint8Array or null');
	validateSchemaVersion(wire.schemaVersion);
	return payload;
}

// A codec that fails during a fan-out fails for the connections it was encoding
// for, not for the peers after them, the other workers or the relay dispatch. A
// throw, a non-Uint8Array result or a version no frame can carry is recorded and
// answered with this marker, and the affected connections get this frame's JSON
// envelope. Only an encode against a connection's own codec state also poisons
// that connection's capability until reconnect, because that encode may have
// advanced the state for a frame the client never decodes. A stateless or
// baseline encode keeps no state to fall out of step, so the next frame is
// encoded again. Containment is decided before anything is sent, so no recipient
// receives the frame twice.
export const CODEC_FAILED = Symbol('adapter-uws.codec-failed');

/**
 * One encode of a fan-out. An undefined state calls the stateless arity; a
 * scratch writer makes a bundled codec encode in place.
 * @param {any} wire @param {string} event @param {unknown} data @param {any} state
 * @param {{ failure: string | null }} report @param {any} [scratch]
 */
export function encodeContained(wire, event, data, state, report, scratch = null) {
	let failure = 'encode-threw';
	try {
		const payload = scratch !== null ? wire[FRAME_ENCODER].write(event, data, state, scratch)
			: state === undefined ? wire.encode(event, data) : wire.encode(event, data, state);
		if (payload == null) return payload;
		failure = 'invalid-payload';
		if (isUint8Array(payload)) {
			failure = 'invalid-version';
			validateSchemaVersion(state?.schemaVersion ?? wire.schemaVersion);
			return payload;
		}
	} catch { /* reported by the caller */ }
	report.failure = failure;
	return CODEC_FAILED;
}

/**
 * The version of the payload a stateful codec just encoded: the one its state
 * selected, or the codec's. The encoder may have advanced that state, so a
 * version no frame can carry retires it: the client never sees the payload.
 * @param {any} state
 * @param {any} wire
 * @param {any} ws
 * @param {any} ud
 * @param {(ws: any, ud: any, capability: string) => void} poison
 * @returns {number}
 */
export function encodedVersion(state, wire, ws, ud, poison) {
	try { return validateSchemaVersion(state.schemaVersion ?? wire.schemaVersion); }
	catch (error) { poison(ws, ud, wire.capability); throw error; }
}

// An excluding shared publish uses per-socket ids, so it must not promote a
// cold topic just to decide whether to serialize. On a promoted topic the
// cohort count already answers unless the sender might be its only reader.
export function createWireWalkJsonCheck({ connections, members, capCounts, sharedTopics, jsonRefs, hasPoisoned, isPoisoned }) {
	return function needsJson(topic, wire, excludeWs) {
		const shared = wire.shared;
		const cap = wire.capability;
		const entry = shared ? sharedTopics.get(topic) : undefined;
		if (entry !== undefined && entry.capability === cap) {
			const readers = jsonRefs(topic);
			if (readers > 1) return true;
			if (readers === 1) {
				if (!connections.has(excludeWs)) return true;
				try { if (!excludeWs.isSubscribed(entry.json)) return true; }
				catch { return true; }
			}
			if (!hasPoisoned(cap)) return false;
		} else if (connections.size > 0 && capCounts.count(cap) >= connections.size && !hasPoisoned(cap)) {
			return false;
		}
		if (!shared) return true;

		// Worker totals cannot locate a JSON reader or a peer degraded by a
		// dropped per-socket id. Check the same recipients as the delivery walk.
		for (const ws of members(topic)) {
			if (ws === excludeWs) continue;
			let ud;
			try { ud = ws.getUserData(); } catch { continue; }
			if (receivesTopic(ud[WS_SUBSCRIPTIONS], topic) && (!ud[WS_CAPS]?.has(cap) || isPoisoned(ud, cap))) return true;
		}
		return false;
	};
}

/**
 * Deliver one already-encoded stateless payload to a subscriber set. Both the
 * production platform and the test platform call this implementation, so the
 * encode-once walk cannot drift between them.
 *
 * Without an `envelope`, `getEnvelope` is asked for the JSON form whenever a
 * recipient needs it and none is held yet. It returns null when the value has
 * no JSON form; that recipient is skipped, and the caller, which counts those
 * answers, reports them. `charge` learns what the walk sent: only here is it
 * known which form each recipient got.
 *
 * @param {{ capability: string, schemaVersion: number }} wire
 * @param {Uint8Array | null} payload
 * @param {{
 *   topic: string,
 *   envelope: string | null,
 *   getEnvelope?: () => (string | null),
 *   seq: number,
 *   schemaVersion?: number,
 *   excludeWs?: any,
 *   connections: Iterable<any>,
 *   ensureId: (ws: any, ud: any, topic: string) => number,
 *   isPoisoned: (ud: any, capability: string) => boolean,
 *   poison: (ws: any, ud: any, capability: string) => void,
 *   send?: (ws: any, value: string | Uint8Array, binary: boolean, topic: string, cache?: object | null) => unknown,
 *   compress?: boolean,
 *   counters?: { closedWsAborts: number },
 *   buildFrame?: typeof buildBinaryFrame,
 *   buildGenerationFrame?: typeof buildBinaryGenerationFrame,
 *   epoch?: number | null,
 *   cache?: object | null,
 *   charge?: (binaryBytes: number, jsonReaders: number) => void,
 *   accepted?: boolean - set for the caller: whether any send was not dropped
 * }} io
 */
export function deliverStatelessWireFanout(wire, payload, io) {
	/** @type {Map<number, Uint8Array>} */
	const frames = new Map();
	const buildFrame = io.buildFrame || buildBinaryFrame;
	const buildGenFrame = io.buildGenerationFrame || buildBinaryGenerationFrame;
	const epoch = io.epoch != null && io.seq > 0 ? io.epoch : null;
	let envelope = io.envelope;
	let delivered = false;
	let binaryBytes = 0;
	let jsonReaders = 0;
	let status;
	let accepted = false;
	for (const ws of io.connections) {
		if (ws === io.excludeWs) continue;
		let ud;
		try { ud = ws.getUserData(); } catch { continue; }
		const subscriptions = ud[WS_SUBSCRIPTIONS];
		if (!receivesTopic(subscriptions, io.topic)) continue;

		const caps = ud[WS_CAPS];
		if (payload == null || !caps || !caps.has(wire.capability) || io.isPoisoned(ud, wire.capability)) {
			if (envelope == null) {
				envelope = io.getEnvelope();
				if (envelope == null) continue;
			}
			if ((status = send(io, ws, envelope, false, io.cache)) !== SEND_THROWN) { delivered = true; jsonReaders++; if (status !== 2) accepted = true; }
			continue;
		}

		const id = io.ensureId(ws, ud, io.topic);
		if (id === -1) {
			io.poison(ws, ud, wire.capability);
			if (envelope == null) {
				envelope = io.getEnvelope();
				if (envelope == null) continue;
			}
			if ((status = send(io, ws, envelope, false, io.cache)) !== SEND_THROWN) { delivered = true; jsonReaders++; if (status !== 2) accepted = true; }
			continue;
		}

		// Only wire.noseq:1 peers may omit zero. Cache this layout by
		// the negated id, which no assigned id (always positive) can be.
		const noSeq = io.seq === 0 && caps.has(WIRE_NO_SEQ_CAP);
		const key = noSeq ? -id : id;
		let frame = frames.get(key);
		if (!frame) {
			frame = epoch !== null
				? buildGenFrame(io.schemaVersion, id, io.seq, epoch, payload)
				: buildFrame(io.schemaVersion, id, io.seq, payload, undefined, noSeq);
			frames.set(key, frame);
		}
		if ((status = send(io, ws, frame, true)) !== SEND_THROWN) { delivered = true; binaryBytes += frame.length; if (status !== 2) accepted = true; }
	}
	io.charge?.(binaryBytes, jsonReaders);
	io.accepted = accepted;
	return delivered;
}

function retire(io) {
	io.poison(io.ws, io.ud, io.wire.capability);
	io.report.connections++;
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
 *   getEnvelope?: (index: number) => string,
 *   getCache?: (index: number) => (object | null),
 *   seqs: number[],
 *   epoch?: number | null,
 *   excludes?: unknown[] | null,
 *   includedCount?: number,
 *   native?: boolean,
 *   state: any,
 *   ws: any,
 *   ud: any,
 *   topic: string,
 *   ensureId: (ws: any, ud: any, topic: string) => number,
 *   poison: (ws: any, ud: any, capability: string) => void,
 *   report: { failure: string | null, connections: number },
 *   send?: (ws: any, value: string | Uint8Array, binary: boolean, topic: string, cache?: object | null) => unknown,
 *   compress?: boolean,
 *   counters?: { closedWsAborts: number },
 *   buildFrame?: typeof buildBinaryFrame,
 *   buildGenerationFrame?: typeof buildBinaryGenerationFrame,
 *   caches?: Array<object | null> | null
 * }} io
 */
export function deliverStatefulWireBatch(io) {
	const buildFrame = io.buildFrame || buildBinaryFrame;
	const buildGenFrame = io.buildGenerationFrame || buildBinaryGenerationFrame;
	const epoch = io.epoch != null ? io.epoch : null;
	const caps = io.ud?.[WS_CAPS];
	const noSeq = caps?.has(WIRE_NO_SEQ_CAP);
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
	// Borrow only across the synchronous native delivery. A custom send,
	// a newly installed policy or a retained payload must own its bytes.
	const encoder = io.native && !deliveryAuthorization.armed ? io.wire[FRAME_ENCODER] : null;
	const scratch = encoder && encoder.encode === io.wire.encode ? borrowFrameWriter() : null;
	let payload;
	try {
		payload = encodeContained(io.wire, io.event + '-batch', { updates }, io.state, io.report, scratch);
		if (payload === CODEC_FAILED) retire(io);
		else if (payload != null) {
			const schemaVersion = io.state.schemaVersion ?? io.wire.schemaVersion;
			const id = io.ensureId(io.ws, io.ud, io.topic);
			if (id !== -1) {
				const seq = io.seqs[lastIncluded];
				const writer = scratch && !deliveryAuthorization.armed ? scratch : undefined;
				const frame = epoch !== null && seq > 0
					? buildGenFrame(schemaVersion, id, seq, epoch, payload, writer)
					: buildFrame(schemaVersion, id, seq, payload, writer, noSeq);
				let result;
				if (writer) {
					try { result = sendBorrowedFrame(io.ws, frame, io.compress, io.topic); }
					catch { if (io.counters) io.counters.closedWsAborts++; return SEND_THROWN; }
				} else result = send(io, io.ws, frame, true, null, null);
				if (result === 2) io.poison(io.ws, io.ud, io.wire.capability);
				return result;
			}
			io.poison(io.ws, io.ud, io.wire.capability);
		}
	} finally {
		if (scratch) scratch.release();
	}

	const jsonEnvAt = (i) => io.getEnvelope ? io.getEnvelope(i) : io.envelopes[i];
	const jsonCacheAt = (i) => io.getCache ? io.getCache(i) : io.caches?.[i];
	const buildEntryFrame = (schemaVersion, id, seq, bytes) => (epoch !== null && seq > 0
		? buildGenFrame(schemaVersion, id, seq, epoch, bytes)
		: buildFrame(schemaVersion, id, seq, bytes, undefined, noSeq));

	const sendJsonEntry = (i) => send(io, io.ws, jsonEnvAt(i), false, jsonCacheAt(i));

	const sendJsonFrom = (start) => {
		let result = 1;
		if (!io.send && canCorkPreparedBatch(io.ws)) {
			/** @type {string[]} */
			const preparedEnvs = [];
			/** @type {any[]} */
			const preparedCaches = [];
			for (let i = start; i < io.datas.length; i++) {
				if (ex !== null && ex[i] === io.ws) continue;
				preparedEnvs.push(jsonEnvAt(i));
				preparedCaches.push(jsonCacheAt(i));
			}
			if (preparedEnvs.length > 1) {
				try {
					io.ws.cork(() => {
						for (let i = 0; i < preparedEnvs.length; i++) {
							result = send(io, io.ws, preparedEnvs[i], false, preparedCaches[i]);
							if (result === SEND_THROWN) break;
						}
					});
				} catch {
					if (io.counters) io.counters.closedWsAborts++;
					return SEND_THROWN;
				}
				return result;
			}
			if (preparedEnvs.length === 1) {
				return send(io, io.ws, preparedEnvs[0], false, preparedCaches[0]);
			}
			return result;
		}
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
			const entryPayload = encodeContained(io.wire, io.event, io.datas[i], io.state, io.report);
			if (entryPayload === CODEC_FAILED) {
				retire(io);
				return sendJsonFrom(i);
			}
			if (entryPayload == null) {
				result = sendJsonEntry(i);
				continue;
			}
			const schemaVersion = io.state.schemaVersion ?? io.wire.schemaVersion;
			const id = io.ensureId(io.ws, io.ud, io.topic);
			if (id === -1) {
				io.poison(io.ws, io.ud, io.wire.capability);
				return sendJsonFrom(i);
			}
			result = send(io, io.ws, buildEntryFrame(schemaVersion, id, io.seqs[i], entryPayload), true, null, null);
			if (result === SEND_THROWN) return result;
			if (result === 2) {
				io.poison(io.ws, io.ud, io.wire.capability);
				return sendJsonFrom(i + 1);
			}
		}
		return result;
	}

	return sendJsonFrom(0);
}
