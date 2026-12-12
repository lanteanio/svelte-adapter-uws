/**
 * Wrap a metric instrument so an emit can never throw into the caller, and so
 * the value is mirrored for cluster collection.
 *
 * CONTAINMENT. The admission and pressure paths emit from inside uWS native
 * callbacks and timer callbacks, where an exception would skip the HTTP
 * response, leak an in-flight admission slot, or kill the sampler. A registry
 * is operator config - trusted like the upgrade hook, and contained like it.
 * The first failure logs; repeats from the same instrument are silent so a
 * broken registry cannot flood the log once per rejection. Registration is
 * deliberately NOT contained: a registry that throws while creating an
 * instrument fails at startup, loudly, which is the right failure mode for
 * configuration.
 *
 * MIRRORING. Every value the runtime writes is also recorded here, keyed by
 * the adapter's own declared metric name. `platform.metricsSnapshot()` merges
 * those mirrors across worker threads rather than merging the registries'
 * rendered text, and the difference matters:
 *
 * - A registry may namespace its output (`createMetrics({ prefix })` is the
 *   documented way to do it). Text arrives as `app_open_fds` and no longer
 *   matches anything the manifest declares, so a merge keyed on rendered names
 *   silently degrades to per-worker passthrough - summing a process-wide
 *   descriptor count by the worker count, which is the exact failure the
 *   cluster merge exists to prevent.
 * - Exposition text is a lossy, evolving surface: exemplars, OpenMetrics
 *   quoted names, histogram family metadata and label ordering all have to be
 *   parsed correctly or a series is dropped, mis-valued, or duplicated into a
 *   document Prometheus rejects whole.
 * - The text is unbounded and contains whatever the app registered, including
 *   label values carrying topic names and user identifiers. Mirroring only
 *   what the adapter itself wrote keeps that off the thread boundary by
 *   construction.
 *
 * The mirror is per worker thread (module state), bounded by the manifest's
 * own metric and label cardinality, and costs one Map write per emit - emits
 * that already happen at most once per admission decision or once per pressure
 * sample.
 *
 * @module
 */

import { SIGNALS_BY_NAME } from '../observability-manifest.js';
import { ADAPTER_ERROR_IDS, adapterConsoleLine } from '../error-registry.js';
import { diagnosticError } from '../diagnostic.js';

// One bounded metadata record rides each worker report. It is never rendered
// as a metric: the merge consumes it before looking at samples. A value alone
// can prove that an instrument exists, but a counter that has correctly stayed
// at zero has no value to mirror. Without this inventory, "not registered yet"
// and "registered, zero incidents" are indistinguishable during worker boot.
export const METRIC_REGISTRATIONS_SAMPLE = '__adapter_metrics_registrations__';

/** @typedef {(name: string, labels?: Record<string, string>, value?: number) => boolean} PluginMetricWriter */

function pluginMetricsFor(registry) {
	const key = Symbol.for('svelte-adapter-uws.plugin-metrics');
	/** @type {WeakMap<object, { registry?: any, counters: Map<string, any>, writers: Set<PluginMetricWriter> }>} */
	const pluginMetrics = (/** @type {any} */ (globalThis)[key] ??= new WeakMap());
	let state = pluginMetrics.get(registry);
	if (state === undefined) {
		state = { counters: new Map(), writers: new Set() };
		pluginMetrics.set(registry, state);
	}
	return state;
}

/** @param {MetricMirror} scope */
function createPluginMetricWriter(scope) {
	const { mirror } = scope;
	/** @type {PluginMetricWriter} */
	const write = (name, labels, value) => {
		if (write !== scope.writePluginMetric) return false;
		if (SIGNALS_BY_NAME.has(name)) {
			if (!mirror.has(name)) mirror.set(name, new Map());
			if (value !== undefined) record(mirror, name, labels, value, false);
		}
		return true;
	};
	return write;
}

/** @param {any} registry @param {MetricMirror} scope */
function bindPluginMetrics(registry, scope) {
	const state = pluginMetricsFor(registry);
	const write = scope.writePluginMetric ??= createPluginMetricWriter(scope);
	state.writers.add(write);
	for (const name of state.counters.keys()) write(name);
}

function emitPluginMetric(state, name, labels, value) {
	for (const write of state.writers) {
		if (!write(name, labels, value)) state.writers.delete(write);
	}
}

/**
 * @typedef {{
 *   buckets: number[],
 *   counts: number[],
 *   count: number,
 *   sum: number
 * }} MirrorHistogram
 */

/**
 * @typedef {{
 *   labels: Record<string, string>,
 *   value?: number,
 *   histogram?: MirrorHistogram
 * }} MetricSeriesEntry
 */

/**
 * name -> labelKey -> counter/gauge value or cumulative histogram state
 *
 * @typedef {Map<string, Map<string, MetricSeriesEntry>>} MetricFamilies
 */

/** @typedef {{ mirror: MetricFamilies, registryWrapped: boolean, writePluginMetric: PluginMetricWriter | undefined, epoch: number }} MetricMirror */

/** @returns {MetricMirror} */
export function createMetricMirror() {
	return { mirror: new Map(), registryWrapped: false, writePluginMetric: undefined, epoch: 0 };
}

const workerMetricMirror = /* @__PURE__ */ createMetricMirror();

// Separator for the label-set key below. A label VALUE is arbitrary text, so a
// printable separator can be forged: `{a: 'x,b', c: 'y'}` and
// `{a: 'x', 'b,c': 'y'}` would key alike and two distinct series would silently
// merge into one wrong number. NUL cannot occur in a label a caller can supply.
//
// Built from a char code rather than embedded literally: a raw NUL byte in the
// source makes the whole file binary to git, and a file that cannot be diffed
// cannot be reviewed.
const LABEL_SEP = String.fromCharCode(0);

/** @type {WeakMap<object, string>} */
const frozenLabelKeys = /* @__PURE__ */ new WeakMap();

/**
 * True only when `labels` is a frozen plain or null-prototype object whose own
 * keys are exclusively enumerable string data properties holding string,
 * number, or boolean values. Called only on cold cache misses so mutable
 * objects, accessors, non-primitive values (whose `.toString()` may be
 * stateful), symbol keys, and non-standard prototypes are never cached.
 *
 * @param {unknown} labels
 * @returns {boolean}
 */
function isImmutableLabelObject(labels) {
	if (labels === null || typeof labels !== 'object' || !Object.isFrozen(labels)) return false;
	const proto = Object.getPrototypeOf(labels);
	if (proto !== Object.prototype && proto !== null) return false;
	const keys = Reflect.ownKeys(labels);
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		if (typeof key !== 'string') return false;
		const desc = Object.getOwnPropertyDescriptor(labels, key);
		if (
			desc === undefined ||
			!desc.enumerable ||
			desc.get !== undefined ||
			desc.set !== undefined ||
			desc.writable !== false ||
			desc.configurable !== false
		) {
			return false;
		}
		const type = typeof desc.value;
		if (type !== 'string' && type !== 'number' && type !== 'boolean') return false;
	}
	return true;
}

/**
 * Stable key for a label set. Sorted, so two emits that pass the same labels
 * in a different order are one series rather than two.
 *
 * @param {Record<string, string> | undefined} labels
 * @returns {string}
 */
function labelKey(labels) {
	if (labels === undefined || labels === null) return '';
	const isObject = typeof labels === 'object';
	let frozen = false;
	if (isObject) {
		const cached = frozenLabelKeys.get(labels);
		if (cached !== undefined) return cached;
		frozen = Object.isFrozen(labels);
	}
	const keys = Object.keys(labels);
	const len = keys.length;
	let out;
	if (len === 0) {
		out = '';
	} else if (len === 1) {
		const k0 = keys[0];
		out = k0 + LABEL_SEP + String(labels[k0]) + LABEL_SEP;
	} else if (len === 2) {
		const k0 = keys[0];
		const k1 = keys[1];
		out = k0 < k1
			? k0 + LABEL_SEP + String(labels[k0]) + LABEL_SEP + k1 + LABEL_SEP + String(labels[k1]) + LABEL_SEP
			: k1 + LABEL_SEP + String(labels[k1]) + LABEL_SEP + k0 + LABEL_SEP + String(labels[k0]) + LABEL_SEP;
	} else {
		keys.sort();
		out = '';
		for (let i = 0; i < len; i++) {
			const k = keys[i];
			out += k + LABEL_SEP + String(labels[k]) + LABEL_SEP;
		}
	}
	if (frozen && isImmutableLabelObject(labels)) {
		frozenLabelKeys.set(labels, out);
	}
	return out;
}

/**
 * @param {MetricFamilies} mirror
 * @param {string} name
 * @param {Record<string, string> | undefined} labels
 * @param {number} delta
 * @param {boolean} absolute Replace rather than accumulate (a gauge set).
 * @returns {MetricSeriesEntry}
 */
function record(mirror, name, labels, delta, absolute) {
	let series = mirror.get(name);
	if (series === undefined) mirror.set(name, (series = new Map()));
	const key = labelKey(labels);
	let existing = series.get(key);
	if (existing === undefined) {
		existing = { labels: labels === undefined || labels === null ? {} : { ...labels }, value: delta };
		series.set(key, existing);
	} else {
		existing.value = absolute ? delta : existing.value + delta;
	}
	return existing;
}

/**
 * Resolve or initialize one histogram series entry as cumulative finite buckets
 * plus count and sum. The explicit bucket list is copied once per label set;
 * later observes mutate only numeric slots.
 *
 * @param {MetricFamilies} mirror
 * @param {string} name
 * @param {Record<string, string> | undefined} labels
 * @param {readonly number[]} buckets
 * @returns {MetricSeriesEntry | undefined}
 */
function resolveHistogram(mirror, name, labels, buckets) {
	if (!Array.isArray(buckets) || buckets.length === 0) return undefined;
	let series = mirror.get(name);
	if (series === undefined) mirror.set(name, (series = new Map()));
	const key = labelKey(labels);
	let entry = series.get(key);
	if (entry === undefined || entry.histogram === undefined) {
		entry = {
			labels: labels === undefined || labels === null ? {} : { ...labels },
			histogram: {
				buckets: [...buckets],
				counts: new Array(buckets.length).fill(0),
				count: 0,
				sum: 0
			}
		};
		series.set(key, entry);
	}
	return entry;
}

/**
 * Record one finite observation into an existing histogram series state.
 *
 * @param {MirrorHistogram} histogram
 * @param {number} value
 */
function observeHistogram(histogram, value) {
	const buckets = histogram.buckets;
	const counts = histogram.counts;
	for (let i = 0; i < buckets.length; i++) {
		if (value <= buckets[i]) counts[i]++;
	}
	histogram.count++;
	histogram.sum += value;
}

/**
 * A worker or test server's mirrored values, as a structured-clone-friendly
 * array. App metrics stay in the app's registry.
 *
 * @param {MetricMirror} [scope]
 * @returns {Array<
 *   { name: string, labels: Record<string, string>, value: number } |
 *   { name: typeof METRIC_REGISTRATIONS_SAMPLE, families: string[] }
 * >}
 */
export function readMetricMirror(scope = workerMetricMirror) {
	const { mirror, registryWrapped } = scope;
	const out = [];
	if (registryWrapped) {
		out.push({
			name: METRIC_REGISTRATIONS_SAMPLE,
			families: [...mirror.keys()].filter((name) => SIGNALS_BY_NAME.has(name)).sort()
		});
	}
	for (const [name, series] of mirror) {
		for (const entry of series.values()) {
			if (entry.histogram !== undefined) {
				out.push({
					name,
					labels: entry.labels,
					histogram: {
						buckets: entry.histogram.buckets.slice(),
						counts: entry.histogram.counts.slice(),
						count: entry.histogram.count,
						sum: entry.histogram.sum
					}
				});
			} else {
				out.push({ name, labels: entry.labels, value: entry.value });
			}
		}
	}
	return out;
}

/** Drop the default worker mirror. For tests that rebuild a worker. */
export function resetMetricMirror() {
	workerMetricMirror.mirror.clear();
	workerMetricMirror.registryWrapped = false;
	workerMetricMirror.writePluginMetric = undefined;
	workerMetricMirror.epoch++;
}

/**
 * Stop mirroring plugin writes into a closed test server. Keep its final
 * sample readable and leave the application's registry itself live.
 * @param {any} registry
 * @param {MetricMirror} scope
 */
export function detachPluginMetricMirror(registry, scope) {
	if (scope.writePluginMetric === undefined) return;
	pluginMetricsFor(registry).writers.delete(scope.writePluginMetric);
	scope.writePluginMetric = undefined;
}

/**
 * Register plugin counters once per operator registry, even when the app
 * and the adapter load separate copies of this module. The adapter can
 * attach its mirror after the app has constructed a plugin.
 * @param {any} registry
 * @returns {any}
 */
export function pluginMetricRegistry(registry) {
	const state = pluginMetricsFor(registry);
	return state.registry ??= {
		counter(name, help, labelNames) {
			if (state.counters.has(name)) return state.counters.get(name);
			const instrument = containMetricInstrument(registry.counter(name, help, labelNames));
			const counter = {
				inc(labels, value) {
					emitPluginMetric(state, name, labels, typeof value === 'number' ? value : 1);
					instrument?.inc?.(labels, value);
				}
			};
			state.counters.set(name, counter);
			emitPluginMetric(state, name);
			return counter;
		}
	};
}

/**
 * Snapshot mirror registration state before binding a registry so a throwing
 * `counter()` / `gauge()` / `histogram()` call during `setMetrics()` rolls back
 * any partially registered families and enable plugin mirroring only on commit.
 *
 * @param {any} [registry]
 * @param {MetricMirror} [scope]
 * @returns {{ commit(): void, rollback(): void }}
 */
export function beginMetricRegistration(registry, scope = workerMetricMirror) {
	const { mirror, registryWrapped: prevWrapped } = scope;
	const existingKeys = new Set(mirror.keys());
	return {
		commit() {
			bindPluginMetrics(registry, scope);
		},
		rollback() {
			scope.registryWrapped = prevWrapped;
			for (const key of mirror.keys()) {
				if (!existingKeys.has(key)) mirror.delete(key);
			}
			scope.epoch++;
		}
	};
}

/**
 * Wrap a registry so every instrument it hands out also mirrors its values
 * under the name it was registered with.
 *
 * Wrapping the REGISTRY rather than each instrument is what keeps the metric
 * name in exactly one place per metric: the factory call already carries it, so
 * nothing at the ~20 registration sites changes, and the static contract test
 * that reads those literal names keeps working unmodified.
 *
 * The returned object is not the app's registry - `platform.metrics` still
 * exposes the real one, so an app's own scrape route is untouched.
 *
 * @param {any} registry
 * @param {boolean} [attachPlugins] False during a binding transaction.
 * @param {MetricMirror} [scope]
 * @returns {any}
 */
export function mirrorRegistry(registry, attachPlugins = true, scope = workerMetricMirror) {
	if (registry == null) return registry;
	// A non-object cannot carry factories. Return null rather than the value:
	// optional chaining short-circuits only on nullish, so handing back a string
	// or a number would let `METRICS?.counter(...)` reach `.counter` on it and
	// throw at module evaluation in every worker - a boot kill naming neither
	// metrics nor the option that caused it. The build does no shape validation
	// (it forwards the first of `default`, `metrics` and `registry` that is not
	// nullish, whatever that turns out to be), so this is reachable
	// configuration, and null is the shape the whole runtime already treats as
	// "no registry configured".
	if (typeof registry !== 'object' && typeof registry !== 'function') {
		console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.METRICS_MODULE_SHAPE,
			typeof registry + '. Metrics are disabled.'));
		return null;
	}
	scope.registryWrapped = true;
	const { mirror } = scope;
	/**
	 * @param {string} kind
	 * @param {(name: string, instrument: any, args: any[]) => any} shape
	 */
	const factory = (kind, shape) => (/** @type {any[]} */ ...args) => {
		const name = args[0];
		const instrument = typeof registry[kind] === 'function' ? registry[kind](...args) : undefined;
		if (typeof name !== 'string') return instrument;
		// Registration is data in its own right for a zero-valued counter. Keep
		// an empty family map even before the first emit so the collection can
		// distinguish that healthy zero from a worker still part-way through boot.
		if (SIGNALS_BY_NAME.has(name) && !mirror.has(name)) mirror.set(name, new Map());
		return shape(name, instrument, args);
	};
	// A PLAIN object carrying only the three factories, never a prototype chain
	// onto the caller's registry. `Object.create(registry)` plus assignment
	// throws in strict mode when the registry froze itself or defined `counter`
	// as a getter - `export default Object.freeze(createMetrics(...))` is an
	// entirely reasonable instinct, and it would have killed every worker at
	// module evaluation with a TypeError naming neither metrics nor the option
	// that caused it. This object is used for REGISTRATION only; `platform.metrics`
	// still exposes the operator's own registry untouched.
	/** @type {any} */
	const wrapped = {};
	wrapped.counter = factory('counter', (name, instrument) => {
		/** @type {WeakMap<object, MetricSeriesEntry>} */
		let entryCache = new WeakMap();
		/** @type {MetricSeriesEntry | undefined} */
		let unlabelled;
		let cacheEpoch = scope.epoch;
		return {
			inc(/** @type {any} */ labels, /** @type {any} */ value) {
				const delta = typeof value === 'number' ? value : 1;
				if (cacheEpoch !== scope.epoch) {
					entryCache = new WeakMap();
					unlabelled = undefined;
					cacheEpoch = scope.epoch;
				}
				if (labels === undefined || labels === null) {
					if (unlabelled !== undefined) {
						unlabelled.value += delta;
					} else {
						unlabelled = record(mirror, name, labels, delta, false);
					}
				} else if (typeof labels === 'object') {
					const cached = entryCache.get(labels);
					if (cached !== undefined) {
						cached.value += delta;
					} else {
						const entry = record(mirror, name, labels, delta, false);
						if (frozenLabelKeys.has(labels)) entryCache.set(labels, entry);
					}
				} else {
					record(mirror, name, labels, delta, false);
				}
				instrument?.inc(labels, value);
			}
		};
	});
	wrapped.gauge = factory('gauge', (name, instrument) => {
		/** @type {MetricSeriesEntry | undefined} */
		let unlabelled;
		let cacheEpoch = scope.epoch;
		return {
			set(/** @type {any} */ value) {
				if (typeof value === 'number') {
					if (cacheEpoch !== scope.epoch) {
						unlabelled = undefined;
						cacheEpoch = scope.epoch;
					}
					if (unlabelled !== undefined) {
						unlabelled.value = value;
					} else {
						unlabelled = record(mirror, name, undefined, value, true);
					}
				}
				instrument?.set(value);
			},
			remove() {
				const series = mirror.get(name);
				if (series !== undefined && series.size > 0) {
					series.clear();
					scope.epoch++;
				}
				unlabelled = undefined;
				instrument?.remove?.();
			},
			// Optional sources must be able to retract a previous sample. A legacy
			// registry can expose only readings whose availability is permanent;
			// the worker mirror supports removal independently of that registry.
			setOptional(/** @type {number | null} */ value, /** @type {boolean} */ permanent) {
				if (value === null) {
					const series = mirror.get(name);
					if (series !== undefined && series.size > 0) {
						series.clear();
						scope.epoch++;
					}
					unlabelled = undefined;
					instrument?.remove?.();
					return;
				}
				if (cacheEpoch !== scope.epoch) {
					unlabelled = undefined;
					cacheEpoch = scope.epoch;
				}
				if (unlabelled !== undefined) {
					unlabelled.value = value;
				} else {
					unlabelled = record(mirror, name, undefined, value, true);
				}
				if (permanent || typeof instrument?.remove === 'function') instrument?.set(value);
			}
		};
	});
	if (typeof registry.histogram === 'function') {
		wrapped.histogram = factory('histogram', (name, instrument, args) => {
			const buckets = Array.isArray(args[2]?.buckets) ? args[2].buckets : null;
			/** @type {WeakMap<object, MetricSeriesEntry>} */
			let entryCache = new WeakMap();
			/** @type {MetricSeriesEntry | undefined} */
			let unlabelled;
			let cacheEpoch = scope.epoch;
			return {
				observe(/** @type {any} */ labels, /** @type {any} */ value) {
					const observedValue = typeof labels === 'number' && value === undefined ? labels : value;
					const observedLabels = typeof labels === 'number' && value === undefined ? undefined : labels;
					if (buckets !== null && buckets.length > 0 && Number.isFinite(observedValue)) {
						if (cacheEpoch !== scope.epoch) {
							entryCache = new WeakMap();
							unlabelled = undefined;
							cacheEpoch = scope.epoch;
						}
						let entry;
						if (observedLabels === undefined || observedLabels === null) {
							entry = unlabelled;
							if (entry === undefined) {
								entry = resolveHistogram(mirror, name, observedLabels, buckets);
								unlabelled = entry;
							}
						} else if (typeof observedLabels === 'object') {
							entry = entryCache.get(observedLabels);
							if (entry === undefined) {
								entry = resolveHistogram(mirror, name, observedLabels, buckets);
								if (entry !== undefined && frozenLabelKeys.has(observedLabels)) {
									entryCache.set(observedLabels, entry);
								}
							}
						} else {
							entry = resolveHistogram(mirror, name, observedLabels, buckets);
						}
						if (entry?.histogram !== undefined) observeHistogram(entry.histogram, observedValue);
					}
					instrument?.observe(labels, value);
				}
			};
		});
	}
	if (attachPlugins) bindPluginMetrics(registry, scope);
	return wrapped;
}

/**
 * @param {{ [method: string]: any } | null | undefined} instrument
 * @returns {any}
 */
export function containMetricInstrument(instrument) {
	if (instrument == null) return undefined;
	let warned = false;
	/** @param {Function} fn */
	const contain = (fn) => function (/** @type {any} */ a, /** @type {any} */ b) {
		try {
			fn.call(instrument, a, b);
		} catch (err) {
			if (!warned) {
				warned = true;
				console.error(adapterConsoleLine(ADAPTER_ERROR_IDS.METRICS_INSTRUMENT), diagnosticError(err));
			}
		}
	};
	/** @type {any} */
	const wrapped = {};
	for (const method of ['inc', 'dec', 'set', 'observe', 'remove', 'setOptional']) {
		if (typeof instrument[method] === 'function') wrapped[method] = contain(instrument[method]);
	}
	return wrapped;
}

/**
 * Register first, attach only once all registry factories have succeeded.
 * The controller retains the recovery count even before late registration.
 *
 * @param {any} registry
 * @param {ReturnType<typeof import('./upgrade-admission.js').createUpgradeAdmission>} admission
 */
export function registerAdmissionMetrics(registry, admission) {
	const count = containMetricInstrument(registry.gauge('upgrade_inflight', 'Upgrades currently between admission and open'));
	const limit = containMetricInstrument(registry.gauge('upgrade_max_concurrent', 'Configured concurrent upgrade limit (zero disables the limit)'));
	const budget = containMetricInstrument(registry.gauge('upgrade_per_tick_budget', 'Configured upgrade handoffs per tick (zero disables pacing)'));
	const saturated = containMetricInstrument(registry.gauge('upgrade_admission_saturated', 'Workers awaiting a free upgrade slot after an over-capacity refusal'));
	const recoveries = containMetricInstrument(registry.counter('upgrade_admission_recoveries_total', 'Concurrent upgrade capacity recoveries after a refusal'));
	return () => {
		limit?.set(admission.maxConcurrent);
		budget?.set(admission.perTickBudget);
		let lastFull;
		let lastTotal = 0;
		admission.setFlightObserver((value, full, total) => {
			count?.set(value);
			if (lastFull !== full) {
				lastFull = full;
				saturated?.set(full ? 1 : 0);
			}
			if (total !== lastTotal) {
				const delta = total - lastTotal;
				lastTotal = total;
				recoveries?.inc(undefined, delta);
			}
		});
	};
}

/**
 * Validate a runtime-attached metrics registry before binding adapter
 * instruments onto it. Accepts both plain objects and callable registries
 * (matching the platform contract's `object` requirement), requiring `counter`
 * and `gauge` factories.
 *
 * @param {unknown} registry
 * @returns {void}
 */
export function validateMetricsRegistry(registry) {
	if (
		registry == null ||
		(typeof registry !== 'object' && typeof registry !== 'function') ||
		typeof /** @type {any} */ (registry).counter !== 'function' ||
		typeof /** @type {any} */ (registry).gauge !== 'function'
	) {
		throw new TypeError(
			'setMetrics requires a metrics registry with counter() and gauge() methods'
		);
	}
}

const MAX_PRE_ATTACH_SERIES = 64;

/**
 * Bounded counter buffer used before `platform.setMetrics(registry)` attaches a
 * live registry. Any adapter decision recorded during the boot window (such as
 * pre-hook upgrade refusals arriving while `init()` is still running) is
 * replayed verbatim into the attached counter once `setMetrics()` binds it.
 */
export function createPreAttachCounter() {
	/** @type {Map<string, { labels: Record<string, string> | undefined, value: number }>} */
	const pending = new Map();
	return {
		inc(/** @type {any} */ labels, /** @type {any} */ value) {
			const key = labelKey(labels);
			const amount = typeof value === 'number' && Number.isFinite(value) ? value : 1;
			const existing = pending.get(key);
			if (existing !== undefined) {
				existing.value += amount;
			} else if (pending.size < MAX_PRE_ATTACH_SERIES) {
				pending.set(key, {
					labels: labels === undefined || labels === null ? undefined : { ...labels },
					value: amount
				});
			}
		},
		flush(/** @type {any} */ instrument) {
			if (instrument == null || pending.size === 0) {
				pending.clear();
				return;
			}
			for (const entry of pending.values()) {
				instrument.inc(entry.labels ?? {}, entry.value);
			}
			pending.clear();
		}
	};
}
