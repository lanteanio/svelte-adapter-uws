import { CANONICAL_PLATFORM_CONTRACTS } from './runtime/platform-contract-data.js';

const VALUE_KINDS = new Set(['function', 'object', 'string', 'number', 'boolean']);
const CONTEXTS = new Set(['worker', 'connection']);

function invalidContract(detail) {
	throw new TypeError('Invalid platform contract: ' + detail);
}

function ownValues(value, label, keys) {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) invalidContract(label + ' must be an object.');
	let descriptors;
	try { descriptors = Object.getOwnPropertyDescriptors(value); }
	catch { invalidContract(label + ' cannot be inspected.'); }
	const result = Object.create(null);
	for (const name of Reflect.ownKeys(descriptors)) {
		if (typeof name !== 'string' || (keys && !keys.includes(name))) invalidContract(label + ' contains an unknown field.');
		const descriptor = descriptors[name];
		if (!Object.hasOwn(descriptor, 'value')) invalidContract(label + ' must contain data fields, not getters.');
		result[name] = descriptor.value;
	}
	return result;
}

/** Validate and freeze an adapter's explicit positive capability declaration. */
export function definePlatformContract(input) {
	const contract = ownValues(input, 'contract', ['schemaVersion', 'adapter', 'members']);
	if (contract.schemaVersion !== 1) invalidContract('schemaVersion must be 1.');
	if (typeof contract.adapter !== 'string' || !/^[a-z0-9@][a-z0-9@/._-]{0,127}$/.test(contract.adapter)) {
		invalidContract('adapter must be a bounded package-style name.');
	}
	const source = ownValues(contract.members, 'members');
	const members = Object.create(null);
	for (const name of Object.keys(source).sort()) {
		if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) || name === '__proto__' || name === 'constructor' || name === 'prototype') {
			invalidContract('members contains an invalid member name.');
		}
		const requirement = ownValues(source[name], 'member ' + name, ['kind', 'context']);
		if (typeof requirement.kind !== 'string') invalidContract('member ' + name + ' requires a value kind.');
		const kind = requirement.kind.endsWith('|null') ? requirement.kind.slice(0, -5) : requirement.kind;
		if (!VALUE_KINDS.has(kind)) invalidContract('member ' + name + ' has an unsupported value kind.');
		if (!CONTEXTS.has(requirement.context)) invalidContract('member ' + name + ' requires worker or connection context.');
		members[name] = Object.freeze({ kind: requirement.kind, context: requirement.context });
	}
	if (Object.hasOwn(CANONICAL_PLATFORM_CONTRACTS, contract.adapter)) {
		const canonical = CANONICAL_PLATFORM_CONTRACTS[contract.adapter].members;
		const differences = [...new Set([...Object.keys(canonical), ...Object.keys(members)])].filter(name =>
			!members[name] || !canonical[name] || members[name].kind !== canonical[name].kind || members[name].context !== canonical[name].context
		).sort();
		if (differences.length) invalidContract('reserved adapter ' + contract.adapter + ' requires canonical member declarations: ' + differences.join(', ') + '.');
	}
	return Object.freeze({ schemaVersion: 1, adapter: contract.adapter, members: Object.freeze(members) });
}

/** Check top-level member kinds at activation without invoking platform methods. */
export function assertPlatformContract(platform, contract, options) {
	// Validate the declaration before touching the platform, including for callers
	// that construct an ordinary object instead of using definePlatformContract.
	const declared = definePlatformContract(contract);
	const settings = ownValues(options, 'options', ['context']);
	if (!CONTEXTS.has(settings.context)) invalidContract('options.context must be worker or connection.');
	const failures = [];
	const readable = platform !== null && (typeof platform === 'object' || typeof platform === 'function');
	for (const [name, requirement] of Object.entries(declared.members)) {
		if (requirement.context === 'connection' && settings.context === 'worker') continue;
		let value;
		try {
			if (!readable || !(name in platform)) {
				failures.push(name + ': missing ' + requirement.kind);
				continue;
			}
			value = Reflect.get(platform, name, platform);
		} catch {
			failures.push(name + ': unreadable; expected ' + requirement.kind);
			continue;
		}
		const actual = value === null ? 'null' : typeof value;
		const accepted = requirement.kind.split('|');
		// A function is an object: an interface-typed member such as a metrics
		// registry may be implemented by a callable value.
		if (!accepted.includes(actual) && !(actual === 'function' && accepted.includes('object'))) {
			failures.push(name + ': expected ' + requirement.kind);
		}
	}
	if (failures.length) {
		throw new TypeError('Platform activation failed for ' + declared.adapter + ' (' + settings.context + '): ' +
			failures.join('; ') + '. Supply the complete platform or the explicit contract declared by its adapter.');
	}
}
