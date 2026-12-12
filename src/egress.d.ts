import type { EgressCeilings, EgressOptions } from './index.d.ts';

export type { EgressCeilings, EgressOptions };

/** Scope of an egress ceiling decision or eviction event. */
export type EgressScope = 'topic' | 'tenant';

/** Ceiling dimension that refused a publish. */
export type EgressDimension = 'messages' | 'bytes' | 'deliveries';

/** Pure synchronous resolver mapping a topic name to its billing tenant id, or `null`/`undefined` when unattributed. */
export type EgressTenantResolver = (topic: string) => string | null | undefined;

/**
 * Shared configuration surface an external cross-instance bus (such as
 * `createPubSubBus` or `createShardedBus`) exposes to opt into the adapter's
 * egress charge law across instances. Both fields are optional and disabled
 * by default so applications that do not opt in are never refused.
 */
export interface ExternalBusEgressOptions {
	/** Publish-egress ceilings, window, and ledger sizing (same schema and validation as `websocket.egress`). */
	egress?: EgressOptions | null;
	/** Pure synchronous topic-to-tenant resolver for `egress.tenant` ceilings. */
	egressTenantOf?: EgressTenantResolver | null;
}

/** Frozen per-scope ceilings produced by {@link normalizeEgressOptions}. `0` disables a dimension. */
export interface NormalizedEgressCeilings {
	readonly messages: number;
	readonly bytes: number;
	readonly deliveries: number;
}

/** Frozen normalized egress configuration consumed by {@link createEgressAccount}. */
export interface NormalizedEgressOptions {
	readonly windowMs: number;
	readonly maxKeys: number;
	readonly evictionSample: number;
	readonly topic: NormalizedEgressCeilings;
	readonly tenant: NormalizedEgressCeilings;
	readonly topicEnabled: boolean;
	readonly tenantEnabled: boolean;
	readonly bytesEnabled: boolean;
}

/** Callback invoked when an egress ceiling refuses a publish. */
export type EgressRefusalCallback = (
	scope: EgressScope,
	topic: string | null,
	dimension: EgressDimension,
	limit: number
) => void;

/** Options accepted by {@link createEgressAccount}. */
export interface EgressAccountOptions {
	/** Raw {@link EgressOptions} or pre-normalized {@link NormalizedEgressOptions}. Omitted / `null` leaves ceilings off. */
	options?: EgressOptions | NormalizedEgressOptions | null;
	/** Synchronous topic-to-tenant resolver for `tenant` ceilings. */
	tenantOf?: EgressTenantResolver | null;
	/** Alias for `tenantOf` matching {@link ExternalBusEgressOptions.egressTenantOf}. */
	egressTenantOf?: EgressTenantResolver | null;
	/** Injectable monotonic clock in milliseconds. Defaults to the adapter's monotonic clock. */
	clock?: () => number;
	/** Invoked when a topic or tenant ceiling refuses a publish. */
	onRefused?: EgressRefusalCallback;
	/** Invoked once per account if the tenant resolver throws or returns an invalid attribution id. */
	onResolverInvalid?: (raw: unknown) => void;
	/** Invoked when an at-cap ledger evicts a still-live usage window. */
	onEvicted?: (scope: EgressScope) => void;
	/** Whether to memoize pure `tenantOf(topic)` answers up to `maxKeys`. Defaults to `true`. */
	memoize?: boolean;
}

/** Windowed publish-egress ledger implementing the adapter's egress charge law. */
export interface EgressAccount {
	readonly enabled: boolean;
	readonly tenantEnabled: boolean;
	readonly bytesEnabled: boolean;
	readonly config: NormalizedEgressOptions;
	resolveTenant(topic: string): string | null;
	admit(topic: string | null, tenantId: string | null, messages: number, deliveries: number): boolean;
	admitTopic(topic: string | null, messages: number, deliveries: number): boolean;
	admitTenant(tenantId: string | null, topic: string | null, messages: number, deliveries: number): boolean;
	charge(topic: string | null, tenantId: string | null, messages: number, deliveries: number, bytes: number): void;
}

/** Default accounting window in milliseconds (`1000`). */
export const EGRESS_DEFAULT_WINDOW_MS: number;

/**
 * Validate raw {@link EgressOptions} using the exact rules the adapter applies
 * to `websocket.egress`, `uws({ egress })`, and `createTestServer({ egress })`.
 * Throws an `Error` on any misshaped option rather than silently disabling a ceiling.
 */
export function assertEgressOptions(egress: unknown, surface?: string): void;

/**
 * Validate an optional {@link EgressTenantResolver}. Omitted or `null` is valid;
 * any other non-function throws a `TypeError`.
 */
export function assertEgressTenantResolver(egressTenantOf: unknown, surface?: string): void;

/**
 * Normalize raw {@link EgressOptions} into a frozen {@link NormalizedEgressOptions}
 * snapshot with power-of-two `maxKeys` rounding and default values applied.
 */
export function normalizeEgressOptions(input?: EgressOptions | null): NormalizedEgressOptions;

/**
 * Build a windowed publish-egress ledger sharing the adapter's exact admission,
 * charging, lazy window rotation, and least-spent eviction law.
 */
export function createEgressAccount(io?: EgressAccountOptions): EgressAccount;

/**
 * Compute chargeable wire bytes for `recipients` copies of a serialized JSON
 * envelope. Uses exact UTF-8 byte length when `exact` is true (a `bytes`
 * ceiling is armed) and UTF-16 code-unit length otherwise; returns `0` when
 * `recipients <= 0`.
 */
export function envelopeWireBytes(envelope: string, recipients: number, exact?: boolean): number;

/**
 * Compute chargeable wire bytes for one recipient of a `0x03` binary frame
 * carrying `payloadLength` codec bytes and on-wire `seq` (`0` when unstamped).
 * Pass `noSeq: true` for a frame that omits a zero `seq`, which only a
 * recipient that negotiated `wire.noseq:1` is sent; it is one byte shorter.
 * Pass the shared topic id to count its full varint. The default assumes one byte.
 */
export function binaryFrameChargeBytes(payloadLength: number, seq: number, noSeq?: boolean, topicId?: number): number;
