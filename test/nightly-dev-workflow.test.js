import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const workflow = parse(readFileSync(new URL('../.github/workflows/nightly-dev.yml', import.meta.url), 'utf8'));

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
