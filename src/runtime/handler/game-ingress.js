/**
 * The client-driven relay (`game` lane) binary twin: the `0x03` ingress kind
 * `game:1`. It is the compact-encoded counterpart of the JSON `game` frame (the
 * message-demux `game` guard + `platform.publishGame`) - identical semantics
 * (the topic is derived from the connection's publish grant, the server stamps
 * the per-room seq, the fan-out excludes the sender and echoes the client id),
 * carried on the shared `0x03` ingress transport (./ingress.js) instead of a
 * JSON control frame so a client can run its input path off `JSON.parse`. It is
 * a normal consumer of the ingress kind registry - no new leading byte, no new
 * framing.
 *
 * Wire (PROTOCOL.md section 6.6): a client that advertised `wire.ingress:1` binds
 * an ingress id to kind `game:1` with NO target (the destination topic is the
 * grant, resolved server-side), then sends
 * `[0x03][schemaVersion:u8][ingressId:varint][seq:varint][payload]`, where the
 * payload is `encodeValue([event, data])` or `encodeValue([event, data, id])` -
 * the generic value codec (../wire-value.js), the same codec the smooth command
 * channel uses. The frame's own `seq` is the per-binding ingress counter; the
 * authoritative ROOM seq is the one `publishGame` stamps on fan-out.
 *
 * @module svelte-adapter-uws/src/runtime/handler/game-ingress
 */

import { retireWireId } from '../wire.js';
import { registerCoreGameIngress } from './ingress.js';
import { CompactValueLimitError, decodeValueExact, encodeValue } from '../wire-value.js';
import { WS_PUBLISH_GRANT, WS_SUBSCRIPTIONS, WS_CAPS, WS_TOPIC_IDS } from '../utils.js';
import { isValidWireTopic } from '../utils/topic.js';
import { receivesTopic } from '../utils/subscription-topics.js';
import { envelopeData } from '../utils/epoch.js';
import { workerData } from 'node:worker_threads';

/** The ingress kind a client binds to publish `game` frames as `0x03`. */
export const GAME_INGRESS_KIND = 'game:1';
/** The frame schema version for the `game:1` payload layout (value-codec `[event, data, id?]`). */
export const GAME_INGRESS_SCHEMA_VERSION = 1;

/**
 * The capability a SUBSCRIBER advertises to receive the `game` lane fan-out
 * compact-encoded (PROTOCOL.md section 6.7 / 5.1) instead of the JSON
 * data-event envelope. The EGRESS mirror of the `game:1` ingress twin;
 * independent of `wire.ingress:1` (a connection may receive compact fan-out
 * while sending JSON inputs, or vice versa).
 */
export const GAME_FANOUT_CAP = 'game.fanout:1';
/** The fan-out frame schema version. Shares the `game:1` layout, so it shares its version. */
export const GAME_FANOUT_SCHEMA_VERSION = GAME_INGRESS_SCHEMA_VERSION;

/**
 * The adapter's game lane owns an in-memory per-room sequencer and local
 * sender-excluding fan-out. It is correct in a cluster only when THIS worker
 * is the single socket-owning home: with one I/O worker plus N compute
 * workers, a compute worker running publishGame would stamp seqs in its own
 * topicSeqs and fan out to zero sockets - a second, silently-empty room
 * sequencer forked from the real one. So the gate checks the worker's ROLE,
 * not merely the I/O-worker count.
 *
 * @param {any} [data]
 * @returns {boolean}
 */
function computeGameLaneClusterSafe(data) {
	const ioWorkers = data?.ioWorkers;
	if (Number.isInteger(ioWorkers) && ioWorkers > 1) return false;
	// Single process (no cluster metadata) has no role and is always safe.
	return data?.role !== 'compute';
}

// Immutable for the worker's lifetime, so the per-frame gates read one
// hoisted boolean instead of re-deriving the topology on the 60 Hz path.
const GAME_LANE_SAFE_HERE = computeGameLaneClusterSafe(workerData);

export function gameLaneClusterSafe(data = workerData) {
	return data === workerData ? GAME_LANE_SAFE_HERE : computeGameLaneClusterSafe(data);
}

export const GAME_LANE_CLUSTER_ERROR =
	'game lane requires the single socket-owning I/O worker; configure websocket.workers.compute so one I/O worker accepts sockets and call publishGame from it (not from a compute worker), or use an external authoritative room sequencer';

/** Fail before a server grants or publishes into an unsafe game topology. */
export function assertGameLaneClusterSafe(data = workerData) {
	if (!gameLaneClusterSafe(data)) throw new Error(GAME_LANE_CLUSTER_ERROR);
}

/**
 * Encode a game fan-out payload: the byte-inverse of {@link decodeGameFrame}.
 * A SINGLE value-codec value `[event, data]`, or `[event, data, id]` when the
 * relayed event carries the sender's echoed input id (the `id !== undefined`
 * rule matches decode's `v.length > 2`). The framework wraps this in the
 * `[0x03][schemaVersion][topicId][seq]` header (see `buildBinaryFrame`).
 *
 * @param {string} event
 * @param {unknown} data
 * @param {number | string | undefined} id
 * @returns {Uint8Array | null} null selects the existing JSON envelope
 */
export function encodeGameFanoutPayload(event, data, id) {
	try { return encodeValue(id === undefined ? [event, data] : [event, data, id]); }
	catch (error) {
		if (error instanceof CompactValueLimitError) return null;
		throw error;
	}
}

// A frame of 8 KB can give a long name to thousands of objects with a shape, and
// every member of the room gets it written out. Names of up to 32 letters fit
// into any frame.
const MAX_SHAPE_NAMES = 262144;

/**
 * Decode a `game:1` payload into `{ event, data, id }`. The payload is a single
 * value-codec value: `[event, data]` or `[event, data, id]` with schemaVersion
 * `1` and no trailing bytes. An unsupported schemaVersion or a truncated /
 * malformed / trailing-byte buffer drops the frame (returns `null`); a decoded
 * non-array, a wrong-arity array or one whose shapes repeat more than
 * `MAX_SHAPE_NAMES` letters surfaces as `event: undefined` so the route
 * answers a granted connection `game-denied INVALID` (or `FORBIDDEN` without a
 * grant) rather than dropping it silently.
 *
 * @param {Uint8Array} payload
 * @param {number} [schemaVersion]
 * @returns {{ event: unknown, data: unknown, id: number | string | undefined } | null}
 */
export function decodeGameFrame(payload, schemaVersion = GAME_INGRESS_SCHEMA_VERSION) {
	if (schemaVersion !== GAME_INGRESS_SCHEMA_VERSION) return null;
	let v;
	try { v = decodeValueExact(payload, MAX_SHAPE_NAMES); }
	catch (error) { if (!(error instanceof CompactValueLimitError)) return null; }
	if (Array.isArray(v) && (v.length === 2 || v.length === 3)) {
		return { event: v[0], data: v[1], id: v.length === 3 ? v[2] : undefined };
	}
	return { event: undefined, data: undefined, id: undefined };
}

/**
 * Route a decoded `game:1` frame: gate on the connection's publish grant and
 * relay via `platform.publishGame` (byte-identical fan-out to the JSON lane), or
 * answer the sender `game-denied` (`FORBIDDEN` no grant / `INVALID` event that
 * is not a valid name, see {@link gameDenial}). The frame's ingress `seq` is ignored - `publishGame` stamps the
 * authoritative room seq. `ws` is the platform's connection handle (the uWS
 * socket in production/test, the wrapper in dev).
 *
 * The denial goes out through `sendControl`, the calling surface's budgeted
 * control sender, which also counts it into that surface's outbound stats. A
 * twelve-byte frame from a connection with no grant buys a fifty-byte answer,
 * so the denial is the same amplifier every other control frame is, and the
 * connection that floods it is cut at the same budget.
 *
 * @param {any} ws
 * @param {any} _target  the binding target - unused (topic comes from the grant)
 * @param {{ event: unknown, data: unknown, id: number | string | undefined }} value
 * @param {any} platform
 * @param {number} _seq  the per-binding ingress seq - unused (the room seq is stamped on fan-out)
 * @param {(ws: any, payload: string) => unknown} sendControl  the surface's budgeted control sender
 * @param {any} [clusterData] testable worker topology; production uses workerData
 */
export function routeGameFrame(ws, _target, value, platform, _seq, sendControl, clusterData = workerData) {
	let ud;
	try { ud = ws.getUserData(); } catch { return; }
	const grantTopic = ud[WS_PUBLISH_GRANT];
	return relayClientGame(ws, platform, gameLaneClusterSafe(clusterData), grantTopic, value, sendControl);
}

export function gameRoomUsesJson(ud, topic, seq = Infinity) {
	const slot = ud[WS_TOPIC_IDS];
	if (!slot?.hasGameDrop) return false;
	const entry = slot.byName.get(topic);
	return entry?.gameJson === true && seq > entry.firstDrop;
}

// The wire-id table already lives for this connection. The failed room
// occupies its original entry even if a failed announce retired the id.
export function markGameRoomJson(ud, topic, seq) {
	const slot = ud[WS_TOPIC_IDS];
	if (!slot) return; // A delayed transport receipt can arrive after close.
	slot.hasGameDrop = true;
	const entries = slot.byName;
	const prior = entries.get(topic);
	// A later offer may be refused while an earlier one is still held.
	if (prior?.gameJson) prior.firstDrop = Math.min(prior.firstDrop, seq);
	else entries.set(topic, { id: prior ?? null, gameJson: true, firstDrop: seq });
}

// No compact frame may use a binding whose announcement failed, including
// the very first room sequence already queued behind that announcement.
export function gameAnnouncementReceipt(ud, topic, id) {
	return { onDrop() {
		retireWireId(ud, WS_TOPIC_IDS, topic, id);
		markGameRoomJson(ud, topic, 0);
	} };
}

export function gameDeliveryReceipt(ud, topic, seq, envelope) {
	return {
		gameEnvelope: envelope,
		useGameEnvelope: () => gameRoomUsesJson(ud, topic, seq),
		onDrop: () => markGameRoomJson(ud, topic, seq)
	};
}

// A worker-wide capability count rejects the common case without a roster
// walk. A compact client in a different room must not run this encoder.
export function hasGameFanoutRecipient(sockets, sender, topic, poisoned) {
	for (const ws of sockets) {
		if (ws === sender) continue;
		let ud;
		try { ud = ws.getUserData(); } catch { continue; }
		if (receivesTopic(ud[WS_SUBSCRIPTIONS], topic) && ud[WS_CAPS]?.has(GAME_FANOUT_CAP) && !poisoned(ud, GAME_FANOUT_CAP) && !gameRoomUsesJson(ud, topic)) return true;
	}
	return false;
}

// A direct platform publish reports serialization errors to the application.
// Only failures from this pre-stamp step become INVALID on the incoming lane.
class GameSerializationError extends TypeError {}

export function encodeGameCompact(event, data, id) {
	try {
		return encodeGameFanoutPayload(event, data, id);
	} catch (cause) {
		throw new GameSerializationError('game data or id has no wire representation', { cause });
	}
}

export function prepareGamePublish(prefix, event, data, id, compact) {
	try {
		const body = prefix + envelopeData(data);
		const idTail = id == null ? '' : ',"id":' + envelopeData(id);
		const payload = compact ? encodeGameFanoutPayload(event, data, id) : null;
		return { body, idTail, payload };
	} catch (cause) {
		throw new GameSerializationError('game data or id has no wire representation', { cause });
	}
}

export function relayClientGame(ws, platform, clusterSafe, grantTopic, value, sendControl) {
	const denied = gameDenial(clusterSafe, grantTopic, value.event, value.id);
	if (denied !== null) return sendControl(ws, denied);
	try {
		return platform.publishGame(ws, grantTopic, value.event, value.data, value.id);
	} catch (error) {
		if (!(error instanceof GameSerializationError)) throw error;
		return sendControl(ws, JSON.stringify({ type: 'game-denied', reason: 'INVALID', id: value.id }));
	}
}

/**
 * The `game-denied` frame a client game frame earns, or null when it may be
 * relayed. Shared by both game twins (the JSON `game` frame and the binary
 * `game:1` route) on every surface, so they answer identically.
 *
 * Keeps the frozen denial vocabulary. `FORBIDDEN`: no publish grant, or an
 * unsafe clustered topology, which has no valid grant either and is understood
 * by existing clients, which already stop sending until they re-join.
 * `INVALID`: the event is not a string, or is not a name the envelope writer
 * can carry - empty, longer than 256 UTF-16 code units, or holding a quote,
 * backslash, code unit below U+0020 or unpaired surrogate. A present id must
 * be a finite number or a string; an invalid id is omitted. The event is chosen by
 * the client, so it is refused here rather than reaching the publish, where the
 * envelope writer throws on it.
 *
 * @param {boolean} clusterSafe - the game lane is cluster-safe in this topology
 * @param {unknown} grantTopic - the connection's publish grant
 * @param {unknown} event - the frame's event name
 * @param {unknown} id - the frame's id, echoed on the denial when present
 * @returns {string | null}
 */
export function gameDenial(clusterSafe, grantTopic, event, id) {
	if (id !== undefined && typeof id !== 'string' && !Number.isFinite(id)) return '{"type":"game-denied","reason":"INVALID"}';
	let reason;
	if (!clusterSafe || !grantTopic) reason = 'FORBIDDEN';
	else if (typeof event !== 'string' || !isValidWireTopic(event, true)) reason = 'INVALID';
	else return null;
	return id === undefined
		? JSON.stringify({ type: 'game-denied', reason })
		: JSON.stringify({ type: 'game-denied', reason, id });
}

/**
 * Register the `game:1` ingress kind. Idempotent (the registry keeps the last
 * registration per kind), so each server platform calls it at setup: a client
 * that advertised `wire.ingress:1` can then bind an id to `game:1` and publish
 * game frames as `0x03`. Cost is zero for a connection that never binds it.
 */
export function registerGameIngress() {
	registerCoreGameIngress({
		decode: (payload, schemaVersion) => decodeGameFrame(payload, schemaVersion),
		route: routeGameFrame
	});
}
