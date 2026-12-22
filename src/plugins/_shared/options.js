/**
 * Construction-time option reading for the in-memory plugin factories, on the
 * terms the adapter reads its own configuration (src/config-guards.js):
 *
 * - `null` means "not set", exactly like `undefined`. The options handed back
 *   leave a `null` configuration key out (explicit application-state fields can
 *   preserve it), so destructuring defaults, `??` and `!== undefined`
 *   checks all treat it as omitted.
 * - A key the factory does not read WARNS, once per distinct set of unknown
 *   keys, with the closest documented key when one is close enough
 *   (except in production browser builds). It never throws: an app carrying a stale or newer key must still start.
 * - A known key whose value cannot be honored THROWS a plain Error from the
 *   factory's own checks, because most of these values are read with `=== false`,
 *   `> 0` or `Array.isArray`, where a wrong type silently picks a behavior
 *   nobody asked for.
 *
 * Internal - not a package export.
 */

import { describeKind } from './value-kind.js';
import { suggestOptionKey } from '../../config-guards.js';

export const MAX_TIMER_INTERVAL_MS = 0x7fffffff;

/**
 * Distinct unknown-key sets already reported. A per-room factory is built many
 * times with the same options, and one typo must not print once per room.
 * Bounded; when full it starts over, which at worst repeats a warning.
 */
const warnedUnknownKeySets = /* @__PURE__ */ new Set();
const MAX_WARNED_UNKNOWN_KEY_SETS = 256;

/**
 * Read a factory's options: warn about unknown keys (and unknown keys of the
 * named nested sections), and hand back the options with every `null` key
 * removed, except fields named in preserveNull whose null value is application
 * data. Without a removed key the caller's object comes back unchanged.
 *
 * @template T
 * @param {T} bag - the options the app passed (anything; a non-object is returned as-is)
 * @param {{ factory: string, types: string, known: Set<string>, nested?: Record<string, Set<string>>, preserveNull?: Set<string> }} spec
 * @returns {T}
 */
export function readPluginOptions(bag, { factory, types, known, nested, preserveNull }) {
	if (bag === null || typeof bag !== 'object') return bag;
	const options = /** @type {Record<string, unknown>} */ (bag);
	/** @type {string[] | null} */
	let unknown = null;
	/** @type {string[] | null} */
	let absent = null;
	for (const key of Object.keys(options)) {
		if (options[key] === null && !preserveNull?.has(key)) (absent ??= []).push(key);
		if (!known.has(key)) {
			(unknown ??= []).push(describeUnknown(key, known, ''));
			continue;
		}
		const inner = nested?.[key];
		const section = options[key];
		if (inner && section !== null && typeof section === 'object' && !Array.isArray(section)) {
			for (const sub of Object.keys(section)) {
				if (!inner.has(sub)) (unknown ??= []).push(describeUnknown(sub, inner, key + '.'));
			}
		}
	}
	if (unknown !== null) warnUnknown(factory, types, unknown);
	if (absent === null) return bag;
	const copy = Object.assign(Object.create(Object.getPrototypeOf(options)), options);
	for (const key of absent) delete copy[key];
	return copy;
}

/**
 * @param {string} key
 * @param {Set<string>} known
 * @param {string} prefix
 */
function describeUnknown(key, known, prefix) {
	return import.meta.env?.DEV === false && import.meta.env?.SSR !== true
		? prefix + key
		: describeSuggestedKey(key, known, prefix);
}

/**
 * @param {string} key
 * @param {Set<string>} known
 * @param {string} prefix
 */
function describeSuggestedKey(key, known, prefix) {
	const suggestion = suggestOptionKey(key, known);
	return suggestion === null ? prefix + key : `${prefix}${key} (did you mean '${prefix}${suggestion}'?)`;
}

/**
 * @param {string} factory
 * @param {string} types
 * @param {string[]} described
 */
export function warnUnknown(factory, types, described) {
	const id = `${factory}\0${described.slice().sort().join('\0')}`;
	if (warnedUnknownKeySets.has(id)) return;
	if (warnedUnknownKeySets.size >= MAX_WARNED_UNKNOWN_KEY_SETS) warnedUnknownKeySets.clear();
	warnedUnknownKeySets.add(id);
	console.warn(
		`[svelte-adapter-uws] unknown ${factory} option(s): ${described.join(', ')} - ` +
		`not recognized by ${factory} and ignored. Check the spelling against ${types}.`
	);
}

/**
 * Refuse a present value that is not a boolean. For a flag read as
 * `=== false`, the string `'false'` from an environment variable silently
 * keeps the flag on.
 * @param {string} surface - how the message names the option, e.g. `presence: binary`
 * @param {unknown} value
 */
export function assertBooleanOption(surface, value) {
	if (value === undefined || value === null || typeof value === 'boolean') return;
	throw new Error(
		`${surface} must be true or false - got ${describeKind(value)}. ` +
		'Only false turns it off, so any other value would silently leave it on. If the value ' +
		"comes from the environment, convert it explicitly (e.g. process.env.X !== 'false')."
	);
}

/**
 * Refuse a present value that is not an array of strings. A field list is
 * compared against field names, so a non-string entry can never match and
 * would be dropped without a word.
 * @param {string} surface
 * @param {unknown} value
 */
export function assertStringArrayOption(surface, value) {
	if (value === undefined || value === null) return;
	if (Array.isArray(value)) {
		for (const entry of value) {
			if (typeof entry === 'string') continue;
			throw new Error(
				`${surface} entries must be field-name strings - got ${describeKind(entry)}. ` +
				'An entry is matched against field names, so any other type would never match.'
			);
		}
		return;
	}
	throw new Error(`${surface} must be an array of field names - got ${describeKind(value)}.`);
}

/**
 * Refuse a timer delay past the 32-bit ceiling Node stores it in, using the
 * same ceiling as the adapter. A larger delay passes every `>= 0` check and then
 * fires every millisecond. Call it after the factory's own check has accepted
 * the value as a non-negative number, so that check keeps its message for
 * every other mistake.
 * @param {string} surface
 * @param {number} value
 */
export function assertTimerCeiling(surface, value) {
	if (value == null) return;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new Error(`${surface} must be a non-negative finite number - got ${describeKind(value)}.`);
	}
	if (value > MAX_TIMER_INTERVAL_MS) {
		throw new Error(`${surface} must be no greater than ${MAX_TIMER_INTERVAL_MS} milliseconds because larger delays overflow a Node timer - got a number.`);
	}
}
