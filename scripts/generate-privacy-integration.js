#!/usr/bin/env node
/** Validate the processing manifest and its coverage in the deployer documents. */
import { tableRows } from './document-tables.js';
import { isScriptEntry } from './script-entry.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const manifestPath = resolve(root, 'docs/privacy/v1/data-flow-retention.json');
export const guidePath = resolve(root, 'docs/privacy-integration.md');
export const checklistPath = resolve(root, 'docs/privacy/v1/ropa-dpa-transfer-checklist.md');

const EXPECTED_PACKAGES = [
	'svelte-adapter-uws',
	'svelte-adapter-uws-extensions',
	'svelte-realtime'
];
const REQUIRED_ACTIVITY_IDS = [
	'http-and-websocket-transit',
	'browser-connection-resume',
	'adapter-in-process-replay',
	'adapter-session-and-dedup',
	'browser-offline-mutation-queue',
	'development-inspection',
	'realtime-in-process-state-and-erasure',
	'durable-replay',
	'durable-idempotency',
	'durable-dead-letters',
	'durable-tasks-jobs-and-alarms',
	'cluster-ephemeral-state',
	'logs-metrics-and-traces',
	'application-and-backup-copies'
];
const ERASURE_MODES = new Set(['explicit', 'configured', 'host-owned']);
const REQUIRED_ACTIVITY_FIELDS = [
	'purpose', 'data', 'subjects', 'storage', 'defaultRetention', 'controls',
	'erasure', 'hostActions', 'transfer', 'sources'
];

function presentString(value) {
	return typeof value === 'string' && value.trim().length > 0;
}

function stringList(value) {
	return Array.isArray(value) && value.length > 0 && value.every(presentString);
}

/** Load the canonical manifest from disk. */
export function loadManifest() {
	return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

/**
 * Validate the manifest as a deployer contract, not merely syntactically.
 * Each activity has to state actual retention, a deletion limitation, a host
 * action, transfer posture, and implementation evidence. This rejects the
 * dangerous "covered by forget" shorthand that prompted this contract.
 */
export function validateManifest(manifest) {
	const errors = [];
	if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
		return ['manifest must be an object'];
	}
	if (manifest.schemaVersion !== 'privacy-data-flow-retention/v1') {
		errors.push('schemaVersion must be privacy-data-flow-retention/v1');
	}
	if (!Number.isSafeInteger(manifest.contractVersion) || manifest.contractVersion < 1) {
		errors.push('contractVersion must be a positive integer');
	}
	if (!presentString(manifest.scope)) errors.push('scope must be a non-empty string');

	const packageNames = Array.isArray(manifest.packages)
		? manifest.packages.map((item) => item?.name).sort()
		: [];
	if (JSON.stringify(packageNames) !== JSON.stringify(EXPECTED_PACKAGES)) {
		errors.push(`packages must contain exactly: ${EXPECTED_PACKAGES.join(', ')}`);
	}
	for (const item of manifest.packages || []) {
		if (!presentString(item?.role)) errors.push(`package ${item?.name || '<unknown>'} needs a role`);
		if (!presentString(item?.repository) || !item.repository.startsWith('https://github.com/lanteanio/')) {
			errors.push(`package ${item?.name || '<unknown>'} needs an official repository URL`);
		}
	}

	const responsibilityKeys = ['ecosystem', 'deployer', 'infrastructureProvider'];
	for (const key of responsibilityKeys) {
		if (!presentString(manifest.responsibilityModel?.[key])) errors.push(`responsibilityModel.${key} is required`);
	}
	const erasureKeys = ['coordinator', 'covered', 'notCovered', 'completionRule'];
	for (const key of erasureKeys) {
		if (!presentString(manifest.erasureBoundary?.[key])) errors.push(`erasureBoundary.${key} is required`);
	}
	if (!/Do not report erasure complete/i.test(manifest.erasureBoundary?.completionRule || '')) {
		errors.push('erasureBoundary.completionRule must prohibit premature completion');
	}

	if (!Array.isArray(manifest.activities)) {
		errors.push('activities must be an array');
		return errors;
	}
	const ids = new Set();
	const coveredPackages = new Set();
	for (const [index, activity] of manifest.activities.entries()) {
		const at = `activities[${index}]`;
		if (!presentString(activity?.id) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(activity.id)) {
			errors.push(`${at}.id must be a kebab-case identifier`);
		} else if (ids.has(activity.id)) {
			errors.push(`${at}.id duplicates ${activity.id}`);
		} else {
			ids.add(activity.id);
		}
		for (const field of REQUIRED_ACTIVITY_FIELDS) {
			if (activity?.[field] === undefined || activity[field] === null) errors.push(`${at}.${field} is required`);
		}
		if (!stringList(activity?.packages)) errors.push(`${at}.packages must be a non-empty string list`);
		for (const name of activity?.packages || []) {
			coveredPackages.add(name);
			if (!EXPECTED_PACKAGES.includes(name)) errors.push(`${at}.packages contains unknown package ${name}`);
		}
		if (!presentString(activity?.purpose)) errors.push(`${at}.purpose must be non-empty`);
		if (!stringList(activity?.data)) errors.push(`${at}.data must identify data categories`);
		if (!stringList(activity?.subjects)) errors.push(`${at}.subjects must identify data subjects`);
		if (!presentString(activity?.storage)) errors.push(`${at}.storage must be non-empty`);
		if (!presentString(activity?.defaultRetention?.policy)) errors.push(`${at}.defaultRetention.policy is required`);
		if (typeof activity?.defaultRetention?.automatic !== 'boolean') errors.push(`${at}.defaultRetention.automatic must be boolean`);
		if (!presentString(activity?.defaultRetention?.limit)) errors.push(`${at}.defaultRetention.limit is required`);
		if (!stringList(activity?.controls)) errors.push(`${at}.controls must identify retention controls`);
		if (!ERASURE_MODES.has(activity?.erasure?.mode)) errors.push(`${at}.erasure.mode must be explicit, configured, or host-owned`);
		if (!presentString(activity?.erasure?.action)) errors.push(`${at}.erasure.action is required`);
		if (!presentString(activity?.erasure?.limitations)) errors.push(`${at}.erasure.limitations is required`);
		if (!stringList(activity?.hostActions)) errors.push(`${at}.hostActions must be a non-empty string list`);
		if (!presentString(activity?.transfer)) errors.push(`${at}.transfer must be non-empty`);
		if (!Array.isArray(activity?.sources) || activity.sources.length === 0) {
			errors.push(`${at}.sources must include implementation evidence`);
		} else {
			for (const [sourceIndex, source] of activity.sources.entries()) {
				if (!EXPECTED_PACKAGES.includes(source?.repository) || !presentString(source?.path)) {
					errors.push(`${at}.sources[${sourceIndex}] needs a known repository and path`);
				}
			}
		}
		if (activity?.defaultRetention?.automatic === false && !activity.hostActions?.some((item) => /set|define|clear|delete|register|extend|configure|document/i.test(item))) {
			errors.push(`${at} has no automatic time boundary and needs an actionable host retention/deletion step`);
		}
	}
	for (const name of EXPECTED_PACKAGES) {
		if (!coveredPackages.has(name)) errors.push(`activities do not cover ${name}`);
	}
	for (const id of REQUIRED_ACTIVITY_IDS) {
		if (!ids.has(id)) errors.push(`activities must include ${id}`);
	}
	return errors;
}

function activityRows(document, label, errors) {
	const rows = new Map();
	for (const cells of tableRows(document)) {
		const id = /^\x60([^\x60]+)\x60/.exec(cells[0])?.[1];
		if (!id) continue;
		if (rows.has(id)) errors.push(label + ' duplicates ' + id);
		rows.set(id, cells);
	}
	return rows;
}

/** Check the activity identifiers, package ownership and usable worksheet fields. */
export function validateDocuments(manifest, guide, checklist) {
	const errors = [];
	const matrix = activityRows(guide, 'Guide', errors);
	const worksheet = activityRows(checklist, 'Worksheet', errors);
	if (!guide.includes(manifest.erasureBoundary.coordinator)) {
		errors.push('Guide must identify the erasure coordinator');
	}
	for (const document of [guide, checklist]) {
		if (!document.includes(manifest.schemaVersion)) errors.push('Missing processing schema identifier');
	}
	for (const { id, packages } of manifest.activities) {
		const row = matrix.get(id);
		if (!row || row.length < 6 || row.some(cell => !cell.trim())) {
			errors.push('Guide needs a complete processing row for ' + id);
		} else {
			const names = row[1].split(/<br\s*\/?>|,/i).map(name => name.trim().replaceAll('`', ''));
			if (names.sort().join(',') !== [...packages].sort().join(',')) {
				errors.push('Guide lists the wrong packages for ' + id);
			}
		}
		const fields = worksheet.get(id);
		if (!fields || fields.length < 7 || fields.slice(1).some(cell => !/\[HOST(?:\]|:)/.test(cell))) {
			errors.push('Worksheet needs a complete processing row for ' + id);
		}
		matrix.delete(id);
		worksheet.delete(id);
	}
	for (const id of matrix.keys()) errors.push('Unknown guide activity ' + id);
	for (const id of worksheet.keys()) errors.push('Unknown worksheet activity ' + id);
	return errors;
}

if (isScriptEntry(import.meta.url)) {
	const manifest = loadManifest();
	const errors = validateManifest(manifest);
	if (!errors.length) {
		errors.push(...validateDocuments(manifest, readFileSync(guidePath, 'utf8'), readFileSync(checklistPath, 'utf8')));
	}
	if (errors.length) {
		console.error(errors.join('\n'));
		process.exitCode = 1;
	} else {
		console.log('privacy: validated processing manifest and activity coverage');
	}
}
