// Shared application metrics registry with a deliberate module-level boot side
// effect counter. When the app leaves `websocket.metrics` unset and attaches
// this registry at runtime via `platform.setMetrics(runtimeMetrics)` inside
// `init({ platform })`, this module stays strictly inside the app's single
// server graph and evaluates exactly once per process.

const g = /** @type {any} */ (globalThis);
g.__runtimeMetricsModuleEvalCount = (g.__runtimeMetricsModuleEvalCount || 0) + 1;

/** @type {Map<string, number>} */
const series = new Map();
const instruments = new Set();

/**
 * Format a deterministic Prometheus-style series key `name` or `name{k="v",...}`.
 * @param {string} name
 * @param {Record<string, unknown> | undefined} labels
 * @returns {string}
 */
function formatKey(name, labels) {
	if (!labels || typeof labels !== 'object') return name;
	const entries = Object.entries(labels).filter(([, v]) => v !== undefined);
	if (entries.length === 0) return name;
	entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `${name}{${entries.map(([k, v]) => `${k}="${String(v)}"`).join(',')}}`;
}

/** @param {string} name */
function makeCounter(name) {
	return {
		/** @param {Record<string, unknown> | number} [labelsOrValue] @param {number} [maybeValue] */
		inc(labelsOrValue, maybeValue) {
			let labels;
			let delta = 1;
			if (typeof labelsOrValue === 'number') {
				delta = Number.isFinite(labelsOrValue) ? labelsOrValue : 1;
			} else {
				labels = labelsOrValue;
				if (typeof maybeValue === 'number' && Number.isFinite(maybeValue)) delta = maybeValue;
			}
			const key = formatKey(name, labels);
			series.set(key, (series.get(key) || 0) + delta);
		}
	};
}

/** @param {string} name */
function makeGauge(name) {
	return {
		/** @param {number} value */
		set(value) {
			series.set(name, typeof value === 'number' ? value : 0);
		},
		remove() {
			series.delete(name);
		}
	};
}

/** @param {string} name */
function makeHistogram(name) {
	return {
		/** @param {Record<string, unknown>} [labels] @param {number} [value] */
		observe(labels, value) {
			const key = formatKey(name + '_count', labels);
			series.set(key, (series.get(key) || 0) + (typeof value === 'number' ? 1 : 1));
		}
	};
}

export const runtimeMetrics = {
	counter(name) {
		instruments.add('counter:' + name);
		return makeCounter(name);
	},
	gauge(name) {
		instruments.add('gauge:' + name);
		return makeGauge(name);
	},
	histogram(name) {
		instruments.add('histogram:' + name);
		return makeHistogram(name);
	},
	instrumentNames() { return [...instruments].sort(); },
	/** @param {string} name @param {Record<string, unknown>} [labels] */
	get(name, labels) {
		return series.get(formatKey(name, labels)) ?? 0;
	},
	snapshot() {
		return Object.fromEntries([...series.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
	},
	serialize() {
		let out = '';
		for (const [key, value] of [...series.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
			out += `${key} ${value}\n`;
		}
		return out;
	},
	reset() {
		series.clear();
	}
};

// The configured build imports this registry before init. The hook-only
// build first attaches the same instance from init.
export default runtimeMetrics;
export let boundBeforeInit = false;

export function attachMetrics(platform) {
	boundBeforeInit = platform.metrics === runtimeMetrics;
	platform.setMetrics(runtimeMetrics);
}

export function getModuleEvalCount() {
	return /** @type {number} */ (g.__runtimeMetricsModuleEvalCount || 0);
}

/** @type {Array<() => void>} */
const heldUpgrades = [];

/** @param {() => void} release */
export function registerHeldUpgrade(release) {
	heldUpgrades.push(release);
}

export function releaseHeldUpgrades() {
	let count = 0;
	while (heldUpgrades.length > 0) {
		heldUpgrades.shift()();
		count++;
	}
	return count;
}
