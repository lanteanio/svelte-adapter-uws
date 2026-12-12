#!/usr/bin/env node
/** Check reference queries and contract fields, and emit the public literal types. */
import MarkdownIt from 'markdown-it';
import { parser } from '@prometheus-io/lezer-promql';
import { parse as parseYaml } from 'yaml';
import { tableRows } from './document-tables.js';
import { isScriptEntry } from './script-entry.js';
import { equivalentSource } from './source-equivalence.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	DATA_CLASSES,
	NO_DATA_POLICIES,
	SIGNALS,
	TELEMETRY_CONTRACT,
	TELEMETRY_LEVELS
} from '../src/runtime/observability-manifest.js';

import { METRIC_SOURCE_GROUPS } from '../src/runtime/metric-profile.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rulesTarget = resolve(root, 'examples/observability/rules.yml');
const queryTarget = resolve(root, 'examples/observability/queries.md');
const contractTarget = resolve(root, 'docs/observability.md');
const typeTarget = resolve(root, 'src/observability.generated.d.ts');
const targetMatcher = 'adapter="svelte-adapter-uws"';

/** The canonical expression an operator should chart or alert on. */
function expression(signal) {
	if (signal.type === 'counter') {
		// metricsSnapshot() is already one merged series per signal-label set.
		// A sum by only the signal labels would erase job/instance/cluster labels
		// and combine unrelated scrape targets.
		return `rate(${signal.name}{${targetMatcher}}[5m])`;
	}
	if (signal.type === 'histogram') {
		// Canonical quantile form: aggregate the bucket rates before
		// histogram_quantile. Removing only the metric's own bounded labels is
		// the target-preserving equivalent of the textbook `sum by (le)` - `le`
		// and every job/instance/cluster label survive, so independent
		// deployments are never merged.
		// A histogram with no bounded labels needs no aggregation at all: the
		// bucket series already carry le plus every job/instance/cluster label,
		// and a `sum by (le)` here would erase the target labels and merge
		// independent deployments - the exact failure the without-form avoids.
		const aggregated = signal.labels.length > 0
			? `sum without (${signal.labels.join(', ')}) (rate(${signal.name}_bucket{${targetMatcher}}[5m]))`
			: `rate(${signal.name}_bucket{${targetMatcher}}[5m])`;
		return `histogram_quantile(0.95, ${aggregated})`;
	}
	return `${signal.name}{${targetMatcher}}`;
}

function labelDomainNote(signal) {
	if (signal.labels.length === 0) return '-';
	return signal.labels.map((label) => {
		const domain = signal.labelDomains[label];
		if (domain.kind === 'enum') return `${label}=${domain.values.join('/')}`;
		return `${label}=/${domain.pattern}/ (max ${domain.maxDistinct})`;
	}).join('; ');
}

function valueDomainNote(signal) {
	if (signal.valueDomain === null) return '-';
	return Object.entries(signal.valueDomain).map(([name, value]) => `${name}=${value}`).join('; ');
}

function bucketNote(signal) {
	if (signal.buckets === null) return '-';
	return signal.buckets.map((value) => String(value)).join(', ');
}

function plain(cell) {
	return cell.replaceAll('\x60', '').trim();
}

export function validateContract(document) {
	const errors = [];
	const rows = tableRows(document).map(row => row.map(plain));
	function check(key, ...fields) {
		const index = rows.findIndex(([name, ...values]) => name === key &&
			values.length === fields.length && fields.every((expected, i) =>
				expected === null ? Boolean(values[i]) : values[i] === expected));
		if (index === -1) errors.push('Missing or incorrect observability fields for ' + key);
		else rows.splice(index, 1);
	}

	for (const [name, field] of Object.entries(TELEMETRY_CONTRACT.eventEnvelope.fields)) {
		check(name, field.required ? 'yes' : 'no', field.type, field.dataClass, field.values?.join(', ') ?? '-');
	}
	for (const item of Object.values(TELEMETRY_CONTRACT.correlation)) {
		check(item.field, item.header, item.supported ? 'supported' : 'not currently propagated', item.dataClass);
	}
	for (const [name, item] of Object.entries(DATA_CLASSES)) {
		check(name, item.personalData ? 'yes' : 'no', item.defaultRetention, null);
	}
	for (const policy of Object.keys(NO_DATA_POLICIES)) check(policy, null);
	for (const [source, names] of Object.entries(METRIC_SOURCE_GROUPS)) check(source, names.join(', '));
	for (const signal of SIGNALS) {
		check(signal.name, signal.type, signal.unit ?? 'count', signal.scope, signal.aggregate,
			signal.dataClass, signal.noData.local, signal.noData.snapshot, labelDomainNote(signal),
			bucketNote(signal), valueDomainNote(signal));
	}
	for (const [key] of rows) errors.push('Unexpected or duplicate observability row: ' + key);
	return errors;
}

// Ignore formatting outside quoted label values, but require valid expressions.
function promql(source) {
	const invalid = [];
	parser.parse(source).iterate({
		enter(node) { if (node.type.isError) invalid.push(node.from); }
	});
	if (invalid.length) throw new Error('Invalid PromQL: ' + source);
	return source.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token.trim());
}

export function validateQueries(document, rules) {
	const errors = [];
	const signals = new Map(SIGNALS.map(signal => [signal.name, signal]));
	for (const [metric, type, unit, query] of tableRows(document)) {
		const name = plain(metric);
		const signal = signals.get(name);
		if (!signal) {
			errors.push('Unknown or duplicate query: ' + name);
			continue;
		}
		signals.delete(name);
		const unitMatches = signal.unit === 'enum' ? /^enum(?:erated)?\b/.test(unit) : unit === (signal.unit ?? 'count');
		if (type !== signal.type || !unitMatches ||
			!query || promql(plain(query)) !== promql(expression(signal))) {
			errors.push('Incorrect query, type or unit for ' + name);
		}
	}
	for (const name of signals.keys()) errors.push('Missing query: ' + name);

	// Compare the executable examples with the shipped recording rules. Their
	// comments and the explanation beside each query are independent prose.
	const expressions = new Set();
	for (const token of new MarkdownIt().parse(document, {})) {
		if (token.type !== 'fence' || token.info.trim() !== 'promql') continue;
		const code = token.content.replace(/^[ \t]*#.*\n/gm, '').trim();
		for (const query of code.split(/\n\s*\n/)) {
			if (query.trim()) expressions.add(promql(query));
		}
	}
	const records = new Map(parseYaml(rules).groups.flatMap(group => group.rules)
		.filter(rule => rule.record).map(rule => [rule.record, rule.expr]));
	// Consume each match. One expression cannot stand in for two different quantities.
	for (const name of ['adapter:subscriber_ratio', 'adapter:fd_headroom_ratio',
		'adapter:upgrade_reject_ratio:rate5m', 'adapter:pressure_sample_age_seconds']) {
		if (!records.has(name) || !expressions.delete(promql(records.get(name)))) {
			errors.push('Derived query differs from recording rule ' + name);
		}
	}
	return errors;
}

function union(values) {
	return values.map((value) => JSON.stringify(value)).join(' | ');
}

export function renderTypes() {
	const labels = [...new Set(SIGNALS.flatMap((signal) => signal.labels))].sort();
	const enumValues = [...new Set(SIGNALS.flatMap((signal) =>
		signal.valueDomain === null ? [] : Object.keys(signal.valueDomain)
	))].sort();
	return [
		'// Generated by scripts/generate-observability.js. Do not edit by hand.',
		`export type SignalName = ${union(SIGNALS.map((signal) => signal.name))};`,
		`export type MetricLabelName = ${union(labels)};`,
		`export type MetricEnumValue = ${union(enumValues)};`,
		`export type EventFieldName = ${union(Object.keys(TELEMETRY_CONTRACT.eventEnvelope.fields))};`,
		`export type DataClass = ${union(Object.keys(DATA_CLASSES))};`,
		`export type TelemetryLevel = ${union(TELEMETRY_LEVELS)};`,
		''
	].join('\n');
}

if (isScriptEntry(import.meta.url)) {
	if (process.argv.includes('--check')) {
		const errors = [
			...validateQueries(readFileSync(queryTarget, 'utf8'), readFileSync(rulesTarget, 'utf8')),
			...validateContract(readFileSync(contractTarget, 'utf8'))
		];
		if (!equivalentSource(typeTarget, readFileSync(typeTarget, 'utf8'), renderTypes())) {
			errors.push('The public observability types differ from the signal manifest.');
		}
		if (errors.length) {
			console.error(errors.join('\n'));
			process.exitCode = 1;
		} else {
			console.log('observability: validated reference data, PromQL and public types');
		}
	} else {
		writeFileSync(typeTarget, renderTypes());
		console.log('Updated ' + typeTarget);
	}
}
