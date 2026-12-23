/**
 * Named fields that glide like a position does: a height, a zoom, the
 * direction somebody looks in. Their values travel in typed arrays in the
 * order of the declared names. NaN stands for a value that cannot glide.
 *
 * @module svelte-adapter-uws/plugins/smooth/glide
 */

/** One full turn per kind of field, 2 pi in radians. 0 is a plain number, which has none. */
const TURNS = { linear: 0, radians: 6.283185307179586, degrees: 360 };

/** @typedef {{ names: string[], turns: Float64Array }} Glide */

/**
 * Read the `glide` option. An option that names no field is the same as none.
 * @param {any} option
 * @param {(message: string) => Error} fail
 * @returns {Glide | null}
 */
export function readGlide(option, fail) {
	if (option == null) return null;
	if (typeof option !== 'object' || Array.isArray(option)) {
		throw fail("glide must be an object like { z: 'linear', yaw: 'radians' }");
	}
	const names = Object.keys(option);
	for (const name of names) {
		if (name === 'x' || name === 'y') throw fail('glide.' + name + ' is not needed, x and y always glide');
		if (!Object.hasOwn(TURNS, option[name])) throw fail('glide.' + name + " must be 'linear', 'radians' or 'degrees'");
	}
	return names.length === 0 ? null : { names, turns: Float64Array.from(names, (name) => TURNS[option[name]]) };
}

/**
 * The way from one value to another, for an angle the short way round.
 * @param {number} from @param {number} to @param {number} turn
 */
export function way(from, to, turn) {
	const d = to - from;
	return turn > 0 ? d - turn * Math.round(d / turn) : d;
}

/**
 * The offset of a value that is drawn at `from` and belongs at `to`, 0 when
 * one of them cannot glide.
 * @param {number} from @param {number} to @param {number} turn
 */
export function offset(from, to, turn) {
	const d = way(to, from, turn);
	return d === d ? d : 0;
}

/**
 * Read the gliding fields of a state.
 * @param {any} state @param {string[]} names @param {Float64Array} out
 */
export function readFields(state, names, out) {
	for (let j = 0; j < names.length; j++) {
		const v = state === null || typeof state !== 'object' ? NaN : state[names[j]];
		out[j] = Number.isFinite(v) ? v : NaN;
	}
	return out;
}

/**
 * Name the drawn values. A field that cannot glide has the value of `state`.
 * @param {string[]} names @param {Float64Array | null} drawn
 * @param {any} state @param {Record<string, any>} out
 */
export function nameFields(names, drawn, state, out) {
	for (let j = 0; j < names.length; j++) {
		const name = names[j];
		const v = drawn === null ? NaN : drawn[j];
		out[name] = v === v ? v : state === null || typeof state !== 'object' ? undefined : state[name];
	}
	return out;
}
