import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { validateRunBodies } from '../scripts/check-release-workflow.js';

const workflow = parse(readFileSync(new URL('../scripts/nightly-dev.yml', import.meta.url), 'utf8'));

it('keeps the temporary default-branch workflow out of the regular jobs', () => {
	for (const suffix of ['yml', 'yaml']) {
		expect(existsSync(new URL('../.github/workflows/nightly-dev.' + suffix, import.meta.url))).toBe(false);
	}
	expect(Object.keys(workflow).sort()).toEqual(['concurrency', 'jobs', 'name', 'on', 'permissions']);
	expect(workflow.concurrency).toEqual({ group: 'nightly-dev', 'cancel-in-progress': true });
	expect(validateRunBodies(workflow, 'nightly-dev.yml')).toEqual([]);
});

it('runs the regular scheduled browser and proxy commands from dev without storing credentials or caches', () => {
	const regular = parse(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'));
	const { browsers, proxies } = regular.jobs;
	const scheduled = /'schedule' && '([^']+)'/.exec(browsers.strategy.matrix.browser);
	expect(scheduled).not.toBeNull();
	browsers.strategy.matrix.browser = JSON.parse(scheduled[1]);
	for (const job of [browsers, proxies]) {
		const [checkout, setup] = job.steps;
		expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
		expect(setup.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
		checkout.with.ref = 'dev';
		checkout.with['persist-credentials'] = false;
		delete setup.with.cache;
	}
	expect(workflow.jobs).toEqual({ browsers, proxies });
});

it('checks dev every night with read access only', () => {
	expect(workflow.on).toEqual({ schedule: [{ cron: '23 3 * * *' }], workflow_dispatch: null });
	expect(workflow.permissions).toEqual({ contents: 'read' });
	expect(Object.keys(workflow.jobs)).toEqual(['browsers', 'proxies']);
	expect(workflow.jobs.browsers.strategy.matrix.browser).toEqual(['chromium', 'firefox', 'webkit', 'msedge']);
	for (const job of Object.values(workflow.jobs)) {
		expect(job.permissions).toBeUndefined();
		const checkouts = job.steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
		expect(checkouts).toHaveLength(1);
		expect(checkouts[0].with).toMatchObject({ ref: 'dev', 'persist-credentials': false });
		// A cache written here would be offered to the release workflow.
		expect(job.steps.some((step) => step.with?.cache || step.uses?.startsWith('actions/cache'))).toBe(false);
	}
});
