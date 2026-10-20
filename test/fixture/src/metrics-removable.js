// Metrics registry for the metricswall fixture variant: the same positional
// counter / gauge / histogram factories as ./metrics.js, but every instrument
// also implements remove(), and an instrument appears in serialize() only once
// something has been written to it. That makes "never sampled" and "sample
// retracted" both read as an absent line, the way a Prometheus registry shows
// them.

/** @type {Map<string, number>} */
const values = new Map();

/** @param {string} name */
function instrument(name) {
	/** @param {unknown} a */
	const amount = (a) => (typeof a === 'number' && Number.isFinite(a) ? a : 1);
	return {
		/** @param {unknown} [a] */
		inc(a) { values.set(name, (values.get(name) || 0) + amount(a)); },
		/** @param {unknown} [a] */
		dec(a) { values.set(name, (values.get(name) || 0) - amount(a)); },
		/** @param {unknown} [a] */
		set(a) { values.set(name, typeof a === 'number' && Number.isFinite(a) ? a : 0); },
		/** @param {unknown} [a] */
		observe(a) { values.set(name, (values.get(name) || 0) + amount(a)); },
		remove() { values.delete(name); }
	};
}

export default {
	/** @param {string} name */
	counter(name) { return instrument(name); },
	/** @param {string} name */
	gauge(name) { return instrument(name); },
	/** @param {string} name */
	histogram(name) { return instrument(name); },
	/** Prometheus-ish text: one `name value` line per written instrument. */
	serialize() {
		let out = '';
		for (const [name, value] of values) out += `${name} ${value}\n`;
		return out;
	}
};
