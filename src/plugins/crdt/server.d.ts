/**
 * The CRDT binary wire codec, shaped for `platform.publishWire` /
 * `platform.sendWire`. Frames opaque CRDT update bytes onto the `0x03` topic
 * frame with opcode discrimination; the `encode` returns `null` for any frame
 * it cannot represent so the framework falls back to JSON for that frame.
 */
export interface CrdtWireCodec {
	/** Capability a connection must advertise to receive binary CRDT frames. */
	capability: string;
	/** 1-byte in-frame schema version stamped on every binary frame. */
	schemaVersion: number;
	/**
	 * Encode a CRDT wire event into a codec payload, or `null` to fall back to
	 * JSON for this frame.
	 */
	encode: (event: string, data: CrdtWireData) => Uint8Array | null;
}

/** The known CRDT wire opcodes (the stable public `op` surface). */
export type CrdtOp = 'update' | 'snapshot' | 'sync-request';

/**
 * The wire-event payload: a known op and the opaque CRDT bytes. `bytes` is a
 * `Uint8Array` from a replica or a plain `number[]` when carried over the JSON
 * fallback; the codec normalizes either.
 */
export interface CrdtWireData {
	op: CrdtOp;
	bytes: Uint8Array | number[];
}

/**
 * Build the CRDT binary wire codec (`crdt.protocol:1`). Hand the result to
 * `platform.publishWire` / `platform.sendWire`: a subscriber that advertised the
 * capability receives a compact `0x03` frame, everyone else transparently
 * receives the identical JSON frame.
 *
 * Exported so a cluster-backed CRDT backend
 * (`svelte-adapter-uws-extensions/redis/crdt`) builds the IDENTICAL codec from
 * one definition - the in-memory and cluster CRDT wires never drift.
 *
 * Returns `null` when `binary: false` (JSON for every client), mirroring the
 * cursor and presence codec factories.
 *
 * @param options - Only `binary` is read.
 */
export function createCrdtWireCodec(options?: { binary?: boolean }): CrdtWireCodec | null;

/**
 * Encode a CRDT wire event into a codec payload, or `null` to fall back to JSON.
 * Usually used via {@link createCrdtWireCodec}; exported for tests and a custom
 * relay.
 */
export function encodeCrdt(event: string, data: CrdtWireData): Uint8Array | null;

/**
 * Decode a CRDT codec payload back into `{ event, data }`, or `null` on an
 * unknown opcode / schema or a truncated frame. `data.bytes` is a zero-copy view
 * of the opaque update blob.
 */
export function decodeCrdt(
	payload: Uint8Array,
	state?: unknown,
	schemaVersion?: number
): { event: 'crdt'; data: { op: CrdtOp; bytes: Uint8Array } } | null;

/**
 * Whether a connection advertised `crdt.protocol:1` in its `hello` frame.
 * Mirrors the cursor codec's capability read so a server-side gate can branch on
 * the same token.
 */
export function connectionAcceptsCrdtBinary(ws: unknown): boolean;

/**
 * Whether a connection advertised `crdt.protocol:2`, which `createCrdtChannel`
 * does: it reads a sync answer in the Yjs v2 update format. For the third
 * argument of `authority.answerSync`.
 */
export function connectionAcceptsCrdtV2(ws: unknown): boolean;

/**
 * Whether a connection advertised `crdt.protocol:3`, which `createCrdtChannel`
 * does: it reads a sync answer that comes as several updates in `pieces`, as
 * `authority.syncPieces` returns them, and applies them in that order.
 */
export function connectionAcceptsCrdtPieces(ws: unknown): boolean;

/** Negotiated capability for the CRDT binary wire. */
export const CRDT_CAPABILITY: string;

/** 1-byte in-frame schema version for the CRDT wire. */
export const CRDT_SCHEMA_VERSION: number;

/** The reserved topic-name prefix CRDT frames ride on (`__crdt:`). */
export const CRDT_TOPIC_PREFIX: string;

/** Ingress kind for the client->server CRDT binary update wire (`crdt.update:1`). */
export const CRDT_INGRESS_KIND: string;

/** 1-byte in-frame schema version for the CRDT binary ingress wire. */
export const CRDT_INGRESS_SCHEMA_VERSION: number;

/**
 * Encode one client->server CRDT update ingress payload
 * (`[mountId:varint][raw update bytes...]`), or `null` for an empty update,
 * invalid bytes, or out-of-range `mountId`.
 */
export function encodeCrdtIngressUpdate(
	update: Uint8Array | number[],
	mountId?: number
): Uint8Array | null;

/**
 * Decode a client->server CRDT update ingress payload back into
 * `{ mountId, bytes }` (`bytes` is a zero-copy view), or `null` on an unknown
 * schema version, out-of-range `mountId`, or empty/malformed payload.
 * Copy `bytes` before retaining them beyond the synchronous ingress route.
 */
export function decodeCrdtIngressUpdate(
	payload: Uint8Array,
	schemaVersion?: number
): { mountId: number; bytes: Uint8Array } | null;

/** Detect bind-time ingress policy support through a namespace import. */
export const features: Readonly<{ ingressBind: true }>;

/**
 * Register the server-side handler for a binary ingress `kind` (the core
 * client->server `0x03` transport seam, re-exported here for consumers that
 * already load this plugin).
 *
 * The payload is valid only during `decode`. Copy any bytes the route
 * needs to keep before returning from `decode`.
 */
export function registerIngress(
	kind: string,
	handler: {
		/** Accept the bounded destination synchronously before storing it. */
		bind?: (ws: unknown, target: unknown, platform: unknown) => boolean;
		decode: (payload: Uint8Array, schemaVersion: number, seq: number, state: unknown) => unknown;
		route: (
			ws: unknown,
			target: unknown,
			value: unknown,
			platform: unknown,
			seq: number,
			sendControl: (ws: unknown, payload: string) => unknown
		) => unknown | Promise<unknown>;
		state?: { onAttach?: (ws: unknown) => unknown };
	}
): void;
