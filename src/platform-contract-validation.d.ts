/** Top-level runtime kinds checked at activation, optionally accepting null. */
export type PlatformValueKind = 'function' | 'object' | 'string' | 'number' | 'boolean'
	| 'function|null' | 'object|null' | 'string|null' | 'number|null' | 'boolean|null';

/** Connection platforms also carry every worker-scoped requirement. */
export interface PlatformMemberRequirement {
	readonly kind: PlatformValueKind;
	readonly context: 'worker' | 'connection';
}

/** Positive capability declaration supplied explicitly by the adapter or caller. */
export interface PlatformContract {
	readonly schemaVersion: 1;
	readonly adapter: string;
	readonly members: Readonly<Partial<Record<string, PlatformMemberRequirement>>>;
}

/** Validate data-only schema fields and return an immutable declaration. */
export function definePlatformContract<const Contract extends PlatformContract & {
	readonly members: Readonly<Record<string, PlatformMemberRequirement>>;
}>(contract: Contract): Readonly<{
	schemaVersion: 1;
	adapter: Contract['adapter'];
	members: { readonly [Member in keyof Contract['members']]: Readonly<Contract['members'][Member]> };
}>;

/**
 * Throw one deterministic TypeError listing all missing, unreadable or wrong-kind
 * members for this context. Reads live getters with their source receiver, never
 * invokes platform methods, and does not certify nested values or behavior.
 */
export function assertPlatformContract(
	platform: unknown,
	contract: PlatformContract,
	options: { context: 'worker' | 'connection' }
): void;
