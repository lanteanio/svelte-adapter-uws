import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	checklistPath,
	guidePath,
	loadManifest,
	validateDocuments,
	validateManifest
} from '../scripts/generate-privacy-integration.js';

function clone(value) {
	return JSON.parse(JSON.stringify(value));
}

describe('ecosystem privacy integration contract', () => {
	it('covers all packages with retention, erasure limits, host actions, and evidence', () => {
		const manifest = loadManifest();
		expect(validateManifest(manifest)).toEqual([]);
	});

	it('accepts prose edits in the guide and worksheet', () => {
		const guide = readFileSync(guidePath, 'utf8').replace('It tells a deployer', 'It tells the deployer');
		const checklist = readFileSync(checklistPath, 'utf8');
		expect(validateDocuments(loadManifest(), 'Updated introduction.\n\n' + guide, checklist + '\nNew notes.')).toEqual([]);
	});

	it('detects an omitted activity and an incorrect package assignment', () => {
		const manifest = loadManifest();
		const guide = readFileSync(guidePath, 'utf8');
		const checklist = readFileSync(checklistPath, 'utf8');
		const { id } = manifest.activities[0];
		expect(validateDocuments(manifest, guide, checklist.replace(id, 'unknown')))
			.toContain('Worksheet needs a complete processing row for ' + id);
		manifest.activities[0].packages = ['another-package'];
		expect(validateDocuments(manifest, guide, checklist)).toContain('Guide lists the wrong packages for ' + id);
	});

	it('rejects a missing deletion limitation or action for an indefinite default', () => {
		const missingLimitation = clone(loadManifest());
		delete missingLimitation.activities[0].erasure.limitations;
		expect(validateManifest(missingLimitation)).toContain('activities[0].erasure.limitations is required');

		const passive = clone(loadManifest());
		const indefinite = passive.activities.find((activity) => activity.defaultRetention.automatic === false);
		indefinite.hostActions = ['Review this feature.'];
		const index = passive.activities.indexOf(indefinite);
		expect(validateManifest(passive)).toContain(
			`activities[${index}] has no automatic time boundary and needs an actionable host retention/deletion step`
		);
	});

	it('rejects a package omission and premature erasure-completion wording', () => {
		const manifest = clone(loadManifest());
		manifest.packages.pop();
		manifest.erasureBoundary.completionRule = 'The coordinator reports completion.';
		const errors = validateManifest(manifest);
		expect(errors.some((error) => error.startsWith('packages must contain exactly:'))).toBe(true);
		expect(errors).toContain('erasureBoundary.completionRule must prohibit premature completion');
	});

	it('rejects removal of a named processing surface even when the row count remains high', () => {
		const manifest = clone(loadManifest());
		manifest.activities = manifest.activities.filter((activity) => activity.id !== 'durable-dead-letters');
		expect(validateManifest(manifest)).toContain('activities must include durable-dead-letters');
	});
});
