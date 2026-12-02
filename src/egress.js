// Public publish-egress ledger and option-validation entry point for external
// cross-instance buses (e.g. Redis / sharded pub/sub buses) that mirror the
// adapter's egress charge law across instances.
//
// Re-exports the exact windowed ledger, normalizer, byte-accounting helpers,
// and option validation guards the adapter itself runs on production,
// createTestServer, and Vite dev so cross-instance buses cannot drift from
// local enforcement.

import {
	createEgressAccount as createRawEgressAccount,
	normalizeEgressOptions,
	isNormalizedEgressOptions,
	envelopeWireBytes,
	binaryFrameChargeBytes,
	EGRESS_DEFAULT_WINDOW_MS
} from './runtime/utils/egress-account.js';
import { assertEgressSection } from './config-guards.js';

export {
	normalizeEgressOptions,
	envelopeWireBytes,
	binaryFrameChargeBytes,
	EGRESS_DEFAULT_WINDOW_MS
};

/**
 * Validate a raw `egress` configuration section using the exact same rules
 * the adapter applies to `websocket.egress`, `uws({ egress })`, and
 * `createTestServer({ egress })`. Omitted / `null` is valid (disabled by default).
 *
 * @param {unknown} egress
 * @param {string} [surface]
 * @returns {void}
 */
export function assertEgressOptions(egress, surface = 'egress') {
	assertEgressSection({ egress }, 'egress', surface);
}

/**
 * Validate an optional `egressTenantOf` topic-to-tenant resolver. Omitted /
 * `null` is valid (publishes charged unattributed to `topic` ceilings only).
 * A defined non-function throws a `TypeError` rather than silently disabling
 * every tenant ceiling.
 *
 * @param {unknown} egressTenantOf
 * @param {string} [surface]
 * @returns {void}
 */
export function assertEgressTenantResolver(egressTenantOf, surface = 'egressTenantOf') {
	if (egressTenantOf !== undefined && egressTenantOf !== null && typeof egressTenantOf !== 'function') {
		throw new TypeError(`${surface} must be a function (topic) => tenantId | null; got ${typeof egressTenantOf}`);
	}
}

/**
 * Create a windowed publish-egress account using the adapter's own ledger and
 * ceiling semantics. Accepts either an already-normalized config returned by
 * {@link normalizeEgressOptions} or raw `EgressOptions` (validated via
 * {@link assertEgressOptions} and normalized automatically). Omitting `options`
 * yields a disabled account (`enabled: false`), matching the adapter default.
 *
 * @param {{
 *   options?: import('./egress.d.ts').EgressOptions | import('./egress.d.ts').NormalizedEgressOptions | null,
 *   tenantOf?: ((topic: string) => string | null | undefined) | null,
 *   egressTenantOf?: ((topic: string) => string | null | undefined) | null,
 *   clock?: () => number,
 *   onRefused?: (scope: 'topic' | 'tenant', topic: string | null, dimension: 'messages' | 'bytes' | 'deliveries', limit: number) => void,
 *   onResolverInvalid?: (raw: unknown) => void,
 *   onEvicted?: (scope: 'topic' | 'tenant') => void,
 *   memoize?: boolean
 * }} [io]
 */
export function createEgressAccount(io = {}) {
	if (io !== null && (typeof io !== 'object' || Array.isArray(io))) {
		throw new TypeError(`createEgressAccount: expected an options object, got ${Array.isArray(io) ? 'array' : typeof io}`);
	}
	const raw = io?.options;
	let normalized;
	if (isNormalizedEgressOptions(raw)) {
		normalized = /** @type {ReturnType<typeof normalizeEgressOptions>} */ (raw);
	} else {
		assertEgressOptions(raw, 'egress');
		normalized = normalizeEgressOptions(raw);
	}
	const tenantOfOpt = io?.tenantOf;
	const egressTenantOfOpt = io?.egressTenantOf;
	assertEgressTenantResolver(tenantOfOpt, 'tenantOf');
	assertEgressTenantResolver(egressTenantOfOpt, 'egressTenantOf');
	if (typeof tenantOfOpt === 'function' && typeof egressTenantOfOpt === 'function' && tenantOfOpt !== egressTenantOfOpt) {
		throw new TypeError('createEgressAccount: pass either tenantOf or egressTenantOf, not two different resolvers');
	}
	const resolver = tenantOfOpt ?? egressTenantOfOpt ?? null;
	const clock = io?.clock;
	const onRefused = io?.onRefused;
	const onResolverInvalid = io?.onResolverInvalid;
	const onEvicted = io?.onEvicted;
	for (const [name, fn] of [
		['clock', clock],
		['onRefused', onRefused],
		['onResolverInvalid', onResolverInvalid],
		['onEvicted', onEvicted]
	]) {
		if (fn !== undefined && fn !== null && typeof fn !== 'function') {
			throw new TypeError(`createEgressAccount options.${name} must be a function; got ${typeof fn}`);
		}
	}
	return createRawEgressAccount({
		options: normalized,
		tenantOf: /** @type {((topic: string) => string | null | undefined) | null | undefined} */ (resolver),
		clock: clock ?? undefined,
		onRefused: onRefused ?? undefined,
		onResolverInvalid: onResolverInvalid ?? undefined,
		onEvicted: onEvicted ?? undefined,
		memoize: io?.memoize
	});
}
