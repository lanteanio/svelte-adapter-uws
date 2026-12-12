import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { validateRelatedProjects } from '../scripts/check-related-projects.js';

const extensionPackage = {
	name: 'svelte-adapter-uws-extensions',
	exports: { './admission': './src/admission.js' }
};
const realtimePackage = {
	name: 'svelte-realtime'
};
const goodReadme = [
	'# Adapter',
	'~~~js',
	"import { createAdmissionControl } from 'svelte-adapter-uws-extensions/admission';",
	'~~~'
].join('\n\n');

function errors(readme = goodReadme, extensions = extensionPackage, realtime = realtimePackage) {
	return validateRelatedProjects({
		examples: readme,
		extensionsPackage: extensions,
		realtimePackage: realtime
	});
}

describe('related projects', () => {
	it('accepts independent edits to package descriptions and example prose', () => {
		const changed = { ...realtimePackage, description: 'Realtime RPC and reactive subscriptions for SvelteKit' };
		expect(errors()).toEqual([]);
		expect(errors('See the companion packages.\n' + goodReadme, extensionPackage, changed)).toEqual([]);
	});

	it('rejects missing or misidentified sibling manifests', () => {
		expect(errors(goodReadme, null, realtimePackage)).toContain('both sibling manifests must be supplied together');
		expect(errors(goodReadme, extensionPackage, null)).toContain('both sibling manifests must be supplied together');
		expect(errors(goodReadme, realtimePackage, extensionPackage)).toContain('Expected the svelte-realtime manifest');
		expect(errors(goodReadme, realtimePackage, extensionPackage)).toContain('Expected the svelte-adapter-uws-extensions manifest');
	});

	it('rejects the nonexistent bare extensions import and a missing admission export', () => {
		const bare = goodReadme.replace(
			'svelte-adapter-uws-extensions/admission',
			'svelte-adapter-uws-extensions'
		);
		expect(errors(bare)).toContain('Reference examples import the nonexistent extensions root export');
		expect(errors(bare)).toContain(
			'Reference examples must import createAdmissionControl from the ./admission export'
		);
		const noAdmission = { ...extensionPackage, exports: { './redis': './src/redis.js' } };
		expect(errors(goodReadme, noAdmission)).toContain(
			'svelte-adapter-uws-extensions must export ./admission'
		);
	});

	it('checks module paths in declarations without matching comments or prose', () => {
		const root = 'Reference examples import the nonexistent extensions root export';
		const admission = 'Reference examples must import createAdmissionControl from the ./admission export';
		expect(errors("Do not import from 'svelte-adapter-uws-extensions'.")).toEqual([]);
		expect(errors(goodReadme.replace('import {', "// import 'svelte-adapter-uws-extensions';\nimport {"))).toEqual([]);
		expect(errors("import 'svelte-adapter-uws-extensions';")).toContain(root);
		expect(errors("export * from 'svelte-adapter-uws-extensions';")).toContain(root);
		expect(errors("import { createAdmissionControl } from 'svelte-adapter-uws';")).toContain(admission);
		expect(errors(goodReadme.replace('createAdmissionControl', 'createAdmissionControl as gate')
			.replace('/admission', '/redis'))).toContain(admission);
	});

	it('checks imports after their example moves into a companion reference', () => {
		const input = { examples: goodReadme, extensionsPackage: extensionPackage, realtimePackage };
		expect(validateRelatedProjects(input)).toEqual([]);
		expect(validateRelatedProjects({ ...input, examples: '' })).toEqual([]);
		expect(validateRelatedProjects({ ...input, examples: goodReadme.replace('/admission', '/redis') }))
			.toContain('Reference examples must import createAdmissionControl from the ./admission export');
		expect(validateRelatedProjects({ ...input, examples: goodReadme + '\nimport { invalid } from \"svelte-adapter-uws-extensions\";' })).toContain('Reference examples import the nonexistent extensions root export');
	});
});

describe('related-project exact-head workflow', () => {
	const source = readFileSync(
		fileURLToPath(new URL('../.github/workflows/cross-repo-heads.yml', import.meta.url)),
		'utf8'
	);
	const workflow = parse(source);

	it('passes both checked-out manifests when examples change', () => {
		expect(workflow.on.pull_request.paths).toEqual(expect.arrayContaining(['README.md', 'docs/adapter-options.md', 'docs/plugins.md']));
		const steps = workflow.jobs['packed-heads'].steps;
		const step = steps.find(
			(candidate) => candidate.run?.includes('scripts/check-related-projects.js')
		);
		expect(step).toBeTruthy();
		expect(step.shell).toBe('pwsh');
		expect(step.run.trim().split(/\s+/)).toEqual([
			'node',
			'heads/svelte-adapter-uws/scripts/check-related-projects.js',
			'--extensions-package',
			'heads/svelte-adapter-uws-extensions/package.json',
			'--realtime-package',
			'heads/svelte-realtime/package.json'
		]);
	});
});
