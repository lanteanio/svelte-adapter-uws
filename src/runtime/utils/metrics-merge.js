// Merge several worker threads' mirrored metric values into one cluster-level
// Prometheus document.
//
// Every worker thread evaluates the metrics module independently, so each holds
// its own instrument objects, and every worker serves the same port - so a
// scrape reaches whichever worker the kernel or the acceptor happened to pick.
// Counters appear to jump backwards as consecutive scrapes land on different
// workers, gauges alias, and every rate() over them is noise. There is no
// per-worker port to scrape instead.
//
// What crosses the thread boundary is the VALUES THE ADAPTER ITSELF WROTE
// (src/runtime/utils/metrics.js mirrors every contained emit), not the
// registry's rendered exposition text. Merging text was tried and is wrong:
//
//   - The registry may namespace its output, which is the documented way to
//     use it. Prefixed text no longer matches any declared name, so the merge
//     degrades to per-worker passthrough and sums a process-wide descriptor
//     count by the worker count - the precise failure this exists to prevent,
//     with every completeness signal still reporting the document healthy.
//   - Exposition text is a lossy, evolving surface. Exemplars, OpenMetrics
//     quoted names, histogram family metadata and label ordering each have to
//     be parsed exactly right or a series is dropped, mis-valued, or emitted
//     twice into a document Prometheus rejects whole.
//   - The text is unbounded and carries whatever the app registered, including
//     label values holding topic names and user identifiers.
//
// Mirrored values have none of those properties: they are keyed by the
// adapter's own declared names, bounded by the manifest's cardinality, and
// contain only source-declared label vocabularies.

import { SIGNALS_BY_NAME } from '../observability-manifest.js';
import { METRIC_REGISTRATIONS_SAMPLE } from './metrics.js';
import { NATIVE_METRIC_PROFILE, createMetricProfile } from '../metric-profile.js';

// A required counter is complete once its factory registered: no mirrored
// value means a truthful zero-event family. A required gauge needs a numeric
// sample as well; registration alone cannot invent the connection count or
// heap ratio of a worker whose first sampler tick has not completed.
const REQUIRED_WORKER_SIGNALS = NATIVE_METRIC_PROFILE.requiredWorkerSignals;

// Label sets are the one sample field whose size the sender controls, and the
// document's own size follows from how many distinct series get seated. These
// bounds keep both finite so that NO deliverable report can push the merge
// into a string the engine refuses: the worst-case document under them stays
// well below the engine's maximum string length, which is what lets the
// merge-failed entry state that a throw is a merge defect rather than input.
// Every bound is a generous multiple of the manifest's real shape - declared
// label vocabularies hold one to three short keys, and a healthy cluster
// document carries a few hundred series. The four bounds are sized TOGETHER
// against the engine's ceiling: worst case, 4096 series of 16 histogram lines
// at ~5.3K chars each is ~344M chars against the ~536M maximum string length.
// Re-derive that arithmetic before raising any one of them.
const MAX_LABEL_KEYS = 8;
const MAX_LABEL_KEY_LENGTH = 128;
const MAX_LABEL_VALUE_LENGTH = 256;
const MAX_DOCUMENT_SERIES = 4096;
// The registration inventory is bounded for the same reason: a legitimate
// marker lists at most the manifest's own family names, while the engine's
// Set has a hard maximum size (2^24 distinct entries) that an unbounded
// delivered array could cross inside the merge. Trimming to a generous
// multiple of the manifest keeps the inventory finite without ever touching
// a real report.
const MAX_REGISTERED_FAMILIES = 1024;

// Exposition label names have a fixed grammar and the format has no key
// escaping (renderLabels escapes values only), so a key outside the grammar
// cannot be rendered safely - the sample is refused rather than letting a
// delivered key inject bytes into the document.
const LABEL_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const CUSTOM_METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const MAX_CUSTOM_METRIC_NAME_LENGTH = 128;
const MAX_CUSTOM_HELP_LENGTH = 512;

/** @param {unknown} text */
function escapeHelp(text) {
	const str = String(text ?? '');
	const bounded = str.length > MAX_CUSTOM_HELP_LENGTH ? str.slice(0, MAX_CUSTOM_HELP_LENGTH) : str;
	return bounded.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

/**
 * The sample's label set if it is within bounds, `{}` when absent, or `null`
 * when the sample must be dropped - the same treatment a malformed histogram
 * shape gets. Values must be primitives that render as short strings; string
 * values are length-bounded because they flow into series keys and label
 * blocks by concatenation.
 *
 * @param {unknown} raw
 * @returns {Record<string, string> | null}
 */
function boundedLabels(raw) {
	if (raw === null || typeof raw !== 'object') return {};
	// Only a plain record is a label set. Structured clone preserves Map, Set,
	// Date and friends as themselves, and their own enumerable keys are empty,
	// so accepting them would silently alias the sample onto the unlabelled
	// series instead of refusing the shape.
	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype && proto !== null) return null;
	const keys = Object.keys(raw);
	if (keys.length > MAX_LABEL_KEYS) return null;
	for (const key of keys) {
		if (key.length > MAX_LABEL_KEY_LENGTH || !LABEL_KEY_RE.test(key)) return null;
		const value = /** @type {Record<string, unknown>} */ (raw)[key];
		const type = typeof value;
		if (type === 'string') {
			if (/** @type {string} */ (value).length > MAX_LABEL_VALUE_LENGTH) return null;
		} else if (type !== 'number' && type !== 'boolean') {
			return null;
		}
	}
	return /** @type {Record<string, string>} */ (raw);
}

/**
 * The bounded registration inventory carried by a current worker report.
 * `null` means the report predates the inventory protocol; an empty Set means
 * the marker was present but no adapter family had registered yet.
 *
 * @param {{ samples?: any[] }} report
 * @returns {Set<string> | null}
 */
function registeredFamilies(report) {
	if (!Array.isArray(report?.samples)) return null;
	const marker = report.samples.find((sample) =>
		sample !== null && typeof sample === 'object' && sample.name === METRIC_REGISTRATIONS_SAMPLE
	);
	if (marker === undefined) return null;
	const families = Array.isArray(marker.families) ? marker.families : [];
	return new Set(families.length > MAX_REGISTERED_FAMILIES
		? families.slice(0, MAX_REGISTERED_FAMILIES)
		: families);
}

/**
 * Whether one real worker report contains the minimum data needed to call it
 * reporting. A report without the registration inventory cannot prove that
 * required zero-valued counters exist, so legacy marker-free reports fail
 * closed even when they contain numeric samples.
 *
 * @param {{ samples?: any[] }} report
 */
function reportIsComplete(report, required = REQUIRED_WORKER_SIGNALS) {
	if (!Array.isArray(report?.samples) || report.samples.length === 0) return false;
	const registered = registeredFamilies(report);
	if (registered === null) return false;
	const sampled = new Set();
	for (const sample of report.samples) {
		if (sample !== null && typeof sample === 'object' &&
			SIGNALS_BY_NAME.has(sample.name) && typeof sample.value === 'number') {
			sampled.add(sample.name);
		}
	}
	return required.every((signal) =>
		registered.has(signal.name) && (signal.type === 'counter' || sampled.has(signal.name))
	);
}

/**
 * Render a number in exposition format. Non-finite values are spelled out;
 * ordinary integers avoid exponent notation.
 *
 * @param {number} value
 * @returns {string}
 */
export function formatValue(value) {
	if (Number.isNaN(value)) return 'NaN';
	if (value === Infinity) return '+Inf';
	if (value === -Infinity) return '-Inf';
	return String(value);
}

/**
 * Stable, sorted, length-prefixed key for a label set, so the same labels
 * emitted in a different order are one series rather than two, and arbitrary
 * label values (including commas, equals, and NUL bytes) never collide.
 *
 * @param {Record<string, string>} labels
 * @returns {string}
 */
function seriesKey(labels) {
	const keys = Object.keys(labels).sort();
	if (keys.length === 0) return '';
	let out = '';
	for (let i = 0; i < keys.length; i++) {
		const k = keys[i];
		const v = String(labels[k]);
		out += k.length + ':' + k + '=' + v.length + ':' + v + ',';
	}
	return out;
}

/**
 * Render a label block, or the empty string when unlabelled.
 *
 * @param {Record<string, string>} labels
 * @returns {string}
 */
function renderLabels(labels) {
	const keys = Object.keys(labels).sort();
	if (keys.length === 0) return '';
	const parts = keys.map((k) => {
		const v = String(labels[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
		return `${k}="${v}"`;
	});
	return `{${parts.join(',')}}`;
}

/**
 * Render one cumulative histogram family.
 *
 * @param {string[]} out
 * @param {string} name
 * @param {Record<string, string>} labels
 * @param {readonly number[]} buckets
 * @param {readonly number[]} counts
 * @param {number} count
 * @param {number} sum
 */
function renderHistogram(out, name, labels, buckets, counts, count, sum) {
	for (let i = 0; i < buckets.length; i++) {
		out.push(`${name}_bucket${renderLabels({ ...labels, le: formatValue(buckets[i]) })} ${formatValue(counts[i])}`);
	}
	out.push(`${name}_bucket${renderLabels({ ...labels, le: '+Inf' })} ${formatValue(count)}`);
	out.push(`${name}_sum${renderLabels(labels)} ${formatValue(sum)}`);
	out.push(`${name}_count${renderLabels(labels)} ${formatValue(count)}`);
}

/** What the addition `a + b` rounds away. @param {number} a @param {number} b */
export function roundedAway(a, b) {
	const sum = a + b;
	return Math.abs(a) >= Math.abs(b) ? (a - sum) + b : (b - sum) + a;
}

/**
 * Add numbers, or histograms by their `sum`, and round once at the end. Workers
 * report in any order, and a plain sum of fractions depends on it: it could fall
 * by the last digit from one scrape to the next, which Prometheus reads as a
 * counter that started again.
 *
 * @param {Array<number | { sum: number, rest: number }>} values
 */
function exactSum(values) {
	let sum = 0, rest = 0;
	for (const entry of values) {
		const value = typeof entry === 'number' ? entry : entry.sum;
		if (typeof entry !== 'number') rest += entry.rest;
		rest += roundedAway(sum, value);
		sum += value;
	}
	return Number.isFinite(rest) ? sum + rest : sum;
}

/**
 * Combine values under one aggregation law, ignoring NaN contributions unless
 * every contribution is NaN.
 *
 * @param {number[]} values
 * @param {'sum' | 'max' | 'min'} law
 * @returns {number}
 */
function combine(values, law) {
	const real = values.filter((v) => !Number.isNaN(v));
	if (real.length === 0) return NaN;
	if (law === 'sum') return exactSum(real);
	if (law === 'max') return real.reduce((a, b) => (b > a ? b : a));
	return real.reduce((a, b) => (b < a ? b : a));
}

/**
 * Merge per-worker mirrored samples into one exposition document.
 *
 * Only names the manifest declares are merged. A sample carrying any other
 * name cannot occur through the adapter's own emit path, and is dropped rather
 * than guessed at - the merge never invents an aggregation law.
 *
 * @param {Array<{ worker: string | number, samples: any[] }>} reports
 * @param {{ expected: number, reporting?: number, degraded?: boolean, metricSources?: readonly string[], droppedFrameCoverage?: 'all-deliveries' | 'direct-sends' | 'unavailable' }} context
 *   The CONFIGURED worker count, how many answered IPC, and whether the
 *   collection completed at all. The rendered reporting count discounts an
 *   answered worker whose required factories/gauge samples are incomplete.
 * @returns {string} Prometheus exposition text.
 */
export function mergeSamples(reports, context) {
	if (context.metricSources === undefined && context.droppedFrameCoverage !== undefined) {
		throw new TypeError('Drop coverage requires an explicit metric source inventory');
	}
	const profile = context.metricSources === undefined ? NATIVE_METRIC_PROFILE
		: createMetricProfile({ sources: context.metricSources, droppedFrameCoverage: context.droppedFrameCoverage });
	const applicable = profile === NATIVE_METRIC_PROFILE ? SIGNALS_BY_NAME
		: new Map(profile.signals.map(signal => [signal.name, signal]));
	// name -> seriesKey -> { labels, values }
	/** @type {Map<string, Map<string, { labels: Record<string, string>, values: number[] }>>} */
	const collected = new Map();
	/** @type {Map<string, Map<string, {
	 *   labels: Record<string, string>,
	 *   values: Array<{ buckets: number[], counts: number[], count: number, sum: number, rest: number }>
	 * }>>} */
	const histogramCollected = new Map();
	/** @type {Map<string, {
	 *   type: 'counter' | 'gauge' | 'histogram',
	 *   help: string,
	 *   buckets: number[] | null,
	 *   series: Map<string, { labels: Record<string, string>, values: any[] }>,
	 *   hasEmpty: boolean
	 * }>} */
	const customCollected = new Map();
	// Distinct series seated across ALL maps; new series beyond the cap are
	// dropped while existing series keep merging, so the document stays
	// bounded whatever a delivery contains.
	let seatedSeries = 0;

	for (const report of reports) {
		if (report === null || report === undefined || !Array.isArray(report.samples)) continue;
		for (const sample of report.samples) {
			if (sample === null || typeof sample !== 'object') continue;
			const signal = applicable.get(sample.name);
			if (signal === undefined) {
				if (sample.custom !== true || typeof sample.name !== 'string' ||
					sample.name.length === 0 || sample.name.length > MAX_CUSTOM_METRIC_NAME_LENGTH ||
					!CUSTOM_METRIC_NAME_RE.test(sample.name) || SIGNALS_BY_NAME.has(sample.name)) {
					continue;
				}
				const cType = sample.type;
				if (cType !== 'counter' && cType !== 'gauge' && cType !== 'histogram') continue;
				const labels = boundedLabels(sample.labels);
				if (labels === null) continue;
				let family = customCollected.get(sample.name);
				if (family === undefined) {
					if (customCollected.size >= MAX_REGISTERED_FAMILIES) continue;
					family = {
						type: cType,
						help: typeof sample.help === 'string' ? sample.help : '',
						buckets: null,
						series: new Map(),
						hasEmpty: false
					};
					customCollected.set(sample.name, family);
				} else if (family.type !== cType) {
					continue;
				}
				if (sample.empty === true) {
					family.hasEmpty = true;
					continue;
				}
				if (cType === 'histogram') {
					const histogram = sample.histogram;
					if (histogram === null || typeof histogram !== 'object' ||
						!Array.isArray(histogram.buckets) || !Array.isArray(histogram.counts) ||
						histogram.buckets.length === 0 || histogram.buckets.length > 64 ||
						histogram.counts.length !== histogram.buckets.length ||
						!histogram.buckets.every((bound, index) =>
							typeof bound === 'number' && Number.isFinite(bound) &&
							(index === 0 || bound > histogram.buckets[index - 1])) ||
						!histogram.counts.every((value, index) =>
							Number.isInteger(value) && value >= 0 &&
							(index === 0 || value >= histogram.counts[index - 1])) ||
						!Number.isInteger(histogram.count) || histogram.count < 0 ||
						histogram.counts.some((value) => value > histogram.count) ||
						!Number.isFinite(histogram.sum)) continue;
					if (family.buckets === null) {
						family.buckets = histogram.buckets.slice();
					} else if (family.buckets.length !== histogram.buckets.length ||
						!family.buckets.every((bound, index) => bound === histogram.buckets[index])) {
						continue;
					}
					const key = seriesKey(labels);
					const existing = family.series.get(key);
					const val = {
						buckets: histogram.buckets,
						counts: histogram.counts,
						count: histogram.count,
						sum: histogram.sum,
						rest: histogram.rest ?? 0
					};
					if (existing === undefined) {
						if (seatedSeries >= MAX_DOCUMENT_SERIES) continue;
						seatedSeries++;
						family.series.set(key, { labels, values: [val] });
					} else {
						existing.values.push(val);
					}
					continue;
				}
				const value = typeof sample.value === 'number' ? sample.value : NaN;
				const parts = sample.rest ? [value, sample.rest] : [value];
				const key = seriesKey(labels);
				const existing = family.series.get(key);
				if (existing === undefined) {
					if (seatedSeries >= MAX_DOCUMENT_SERIES) continue;
					seatedSeries++;
					family.series.set(key, { labels, values: parts });
				} else {
					existing.values.push(...parts);
				}
				continue;
			}
			const labels = boundedLabels(sample.labels);
			if (labels === null) continue;
			if (signal.type === 'histogram') {
				const histogram = sample.histogram;
				if (histogram === null || typeof histogram !== 'object' ||
					!Array.isArray(histogram.buckets) || !Array.isArray(histogram.counts) ||
					histogram.buckets.length !== signal.buckets.length ||
					histogram.counts.length !== signal.buckets.length ||
					!histogram.buckets.every((bound, index) => bound === signal.buckets[index]) ||
					!histogram.counts.every((value, index) =>
						Number.isInteger(value) && value >= 0 &&
						(index === 0 || value >= histogram.counts[index - 1])) ||
					!Number.isInteger(histogram.count) || histogram.count < 0 ||
					histogram.counts.some((value) => value > histogram.count) ||
					!Number.isFinite(histogram.sum) || histogram.sum < 0) continue;
				let series = histogramCollected.get(sample.name);
				if (series === undefined) histogramCollected.set(sample.name, (series = new Map()));
				const key = seriesKey(labels);
				const existing = series.get(key);
				const value = {
					buckets: histogram.buckets,
					counts: histogram.counts,
					count: histogram.count,
					sum: histogram.sum,
					rest: histogram.rest ?? 0
				};
				if (existing === undefined) {
					if (seatedSeries >= MAX_DOCUMENT_SERIES) continue;
					seatedSeries++;
					series.set(key, { labels, values: [value] });
				} else {
					existing.values.push(value);
				}
				continue;
			}
			const value = typeof sample.value === 'number' ? sample.value : NaN;
			const parts = sample.rest ? [value, sample.rest] : [value];
			let series = collected.get(sample.name);
			if (series === undefined) collected.set(sample.name, (series = new Map()));
			const key = seriesKey(labels);
			const existing = series.get(key);
			if (existing === undefined) {
				if (seatedSeries >= MAX_DOCUMENT_SERIES) continue;
				seatedSeries++;
				series.set(key, { labels, values: parts });
			} else {
				existing.values.push(...parts);
			}
		}
	}

	// `context.reporting` says how many workers answered IPC. A worker that
	// answered before its metric factories or first gauge sample finished is not
	// reporting a complete metrics document. Count those separately here so a
	// restart/partial initialization can never yield expected=reporting while
	// silently omitting required worker-scoped families.
	const answered = typeof context.reporting === 'number' ? context.reporting : reports.length;
	const currentWorkerReports = reports.filter((report) =>
		report !== null && typeof report === 'object' && typeof report.worker === 'number'
	);
	const completeCurrentWorkers = currentWorkerReports.filter(report => reportIsComplete(report, profile.requiredWorkerSignals)).length;
	const reporting = Math.max(0, answered - (currentWorkerReports.length - completeCurrentWorkers));
	const currentRegistrations = currentWorkerReports.map(registeredFamilies);
	// Registration is enough to prove a counter that has never been incremented
	// is a truthful zero. Use that fact only for a complete, non-degraded current
	// roster: an incomplete report must stay visibly incomplete rather than
	// letting another worker's inventory fabricate a healthy-looking family.
	const healthyRegistrationEvidence = context.degraded !== true &&
		context.expected > 0 && reporting === context.expected &&
		currentWorkerReports.length === context.expected &&
		currentRegistrations.every((families) => families !== null);

	const out = [];
	if (profile !== NATIVE_METRIC_PROFILE) {
		out.push('# metric_sources ' + profile.sources.join(','));
		out.push('# ws_dropped_coverage ' + profile.droppedFrameCoverage);
	}
	// Manifest order, so two scrapes are diffable and the document is stable.
	for (const signal of profile.signals) {
		if (signal.merged === true) continue;
		// A DEGRADED document is one worker's view of an N-worker cluster, so its
		// counters are a fraction of the cluster's. Emitting them would publish a
		// smaller value for a series that only ever grows, and Prometheus reads
		// that as a counter reset - charging the recovery as traffic that never
		// happened. Omitting the family instead leaves a gap, which is read as
		// staleness and leaves rate() intact. The gauges are still useful and are
		// still emitted; `metrics_snapshot_degraded` says what this document is.
		if (context.degraded === true && (signal.type === 'counter' || signal.type === 'histogram')) continue;
		if (signal.type === 'histogram') {
			const series = histogramCollected.get(signal.name);
			const registeredZeroFamily = series === undefined &&
				healthyRegistrationEvidence && currentRegistrations.every((families) =>
					/** @type {Set<string>} */ (families).has(signal.name)
				);
			if (series === undefined && !registeredZeroFamily) continue;
			out.push(`# HELP ${signal.name} ${signal.help}`);
			out.push(`# TYPE ${signal.name} histogram`);
			if (series === undefined) {
				if (signal.labels.length === 0) {
					renderHistogram(out, signal.name, {}, signal.buckets, signal.buckets.map(() => 0), 0, 0);
				}
				continue;
			}
			for (const key of [...series.keys()].sort()) {
				const entry = series.get(key);
				const counts = signal.buckets.map((_bound, index) =>
					entry.values.reduce((total, value) => total + value.counts[index], 0)
				);
				const count = entry.values.reduce((total, value) => total + value.count, 0);
				const sum = exactSum(entry.values);
				renderHistogram(out, signal.name, entry.labels, signal.buckets, counts, count, sum);
			}
			continue;
		}
		const series = collected.get(signal.name);
		const registeredZeroFamily = series === undefined && signal.type === 'counter' &&
			signal.optional !== true && signal.scope === 'worker' &&
			healthyRegistrationEvidence && currentRegistrations.every((families) =>
				/** @type {Set<string>} */ (families).has(signal.name)
			);
		if (series === undefined && !registeredZeroFamily) continue;
		out.push(`# HELP ${signal.name} ${signal.help}`);
		out.push(`# TYPE ${signal.name} ${signal.type}`);
		if (series === undefined) {
			// An unlabelled counter has exactly one knowable zero series. For a
			// labelled family the factory proves the FAMILY exists, but no label
			// values exist until the first event; render its metadata without
			// inventing a synthetic label combination that would persist forever.
			if (signal.labels.length === 0) out.push(`${signal.name} 0`);
			continue;
		}
		for (const key of [...series.keys()].sort()) {
			const entry = /** @type {{ labels: Record<string, string>, values: number[] }} */ (series.get(key));
			out.push(`${signal.name}${renderLabels(entry.labels)} ${formatValue(combine(entry.values, signal.aggregate))}`);
		}
	}

	// Custom application families registered on the built-in registry.
	for (const name of [...customCollected.keys()].sort()) {
		const family = /** @type {NonNullable<ReturnType<typeof customCollected.get>>} */ (customCollected.get(name));
		if (context.degraded === true && (family.type === 'counter' || family.type === 'histogram')) continue;
		if (family.series.size === 0 && !family.hasEmpty) continue;
		out.push(`# HELP ${name} ${escapeHelp(family.help)}`);
		out.push(`# TYPE ${name} ${family.type}`);
		if (family.type === 'histogram') {
			if (family.buckets === null) continue;
			for (const key of [...family.series.keys()].sort()) {
				const entry = family.series.get(key);
				const counts = family.buckets.map((_bound, index) =>
					entry.values.reduce((total, value) => total + value.counts[index], 0)
				);
				const count = entry.values.reduce((total, value) => total + value.count, 0);
				const sum = exactSum(entry.values);
				renderHistogram(out, name, entry.labels, family.buckets, counts, count, sum);
			}
			continue;
		}
		for (const key of [...family.series.keys()].sort()) {
			const entry = family.series.get(key);
			out.push(`${name}${renderLabels(entry.labels)} ${formatValue(combine(entry.values, 'sum'))}`);
		}
	}

	// The merge's own completeness, always present. A scrape that reached fewer
	// workers than it asked must not read as a real drop in every summed series.
	for (const signal of profile.signals) {
		if (signal.merged !== true) continue;
		let value;
		if (signal.name === 'metrics_snapshot_workers_expected') value = context.expected;
		else if (signal.name === 'metrics_snapshot_workers_reporting') {
			value = reporting;
		} else value = context.degraded === true ? 1 : 0;
		out.push(`# HELP ${signal.name} ${signal.help}`);
		out.push(`# TYPE ${signal.name} ${signal.type}`);
		out.push(`${signal.name} ${formatValue(value)}`);
	}

	return out.join('\n') + '\n';
}
