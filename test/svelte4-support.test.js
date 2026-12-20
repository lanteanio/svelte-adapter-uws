import { parse, stringify } from 'yaml';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { setupCommand } from '../scripts/setup-commands.js';
import {
	loadSvelte4Profile,
	validateSvelte4Profile
} from '../scripts/check-svelte-support.js';

const read = (relative) => readFileSync(new URL('../' + relative, import.meta.url), 'utf8');

describe('locked Svelte 4 support profile', () => {
	it('checks the fixture lock, documented setup commands and CI together', () => {
		const profile = loadSvelte4Profile();
		expect(validateSvelte4Profile(
			profile,
			read('docs/svelte-4.md'),
			read('.github/workflows/test.yml')
		)).toEqual([]);
	});

	it('rejects a floating Svelte dependency', () => {
		const profile = loadSvelte4Profile();
		const floating = {
			...profile,
			pkg: {
				...profile.pkg,
				dependencies: { ...profile.pkg.dependencies, svelte: '^4.0.0' }
			}
		};
		expect(validateSvelte4Profile(
			floating,
			read('docs/svelte-4.md'),
			read('.github/workflows/test.yml')
		)).toContain('svelte must be an exact x.y.z version');
	});

	// The fixture installs this checkout as a packed dependency, so its lock
	// carries a second copy of the adapter's own manifest. Nothing compared them,
	// and the lock had drifted: it required markdown-it and semver, which moved to
	// devDependencies, so the published Svelte 4 corner installed two packages no
	// consumer receives.
	const packedKey = 'node_modules/svelte-adapter-uws';
	const withPacked = (profile, patch) => ({
		...profile,
		lock: {
			...profile.lock,
			packages: {
				...profile.lock.packages,
				[packedKey]: { ...profile.lock.packages[packedKey], ...patch }
			}
		}
	});

	it('rejects a packed lock entry requiring a dependency the adapter does not declare', () => {
		const profile = loadSvelte4Profile();
		const drifted = withPacked(profile, {
			dependencies: {
				...profile.lock.packages[packedKey].dependencies,
				'markdown-it': '^15.0.0'
			}
		});
		const errors = validateSvelte4Profile(
			drifted, read('docs/svelte-4.md'), read('.github/workflows/test.yml')
		);
		expect(errors.some((error) =>
			error.startsWith('packed adapter lock dependencies disagrees with the root manifest')
		)).toBe(true);
	});

	it('rejects a packed lock entry left behind at a previous adapter version', () => {
		const profile = loadSvelte4Profile();
		const stale = withPacked(profile, { version: '0.0.0-stale' });
		const errors = validateSvelte4Profile(
			stale, read('docs/svelte-4.md'), read('.github/workflows/test.yml')
		);
		expect(errors.some((error) =>
			error.startsWith('packed adapter lock version 0.0.0-stale disagrees with the root manifest')
		)).toBe(true);
	});

	const workflow = read('.github/workflows/test.yml');
	const guide = (...steps) => [
		'Run npm run check after installing the fixture.',
		'~~~sh', 'cd ./test/fixtures/svelte4/', 'npm ci --install-links',
		...steps, 'npm run build', 'npm run smoke', '~~~'
	].join('\n');
	const preflight = 'npm exec -- svelte-adapter-uws-preflight';

	it('reads only the setup commands and accepts equivalent npm syntax', () => {
		const check = '  npm   run-script check   # type check';
		const parsed = parse(workflow);
		parsed.jobs.floor.steps.find(runs('npm run check')).run = check + '\n';
		expect(validateSvelte4Profile(loadSvelte4Profile(), guide(preflight, check), stringify(parsed))).toEqual([]);
	});

	it.each([
		[['npm run check', preflight], 'runs npm run check before ' + preflight],
		[[preflight, 'npm run check:other'], 'is missing the step: npm run check'],
		[[preflight, '# npm run check'], 'is missing the step: npm run check'],
		[[preflight, 'npm run check', 'npm run-script check'], 'repeats the step npm run check, so its position cannot be checked']
	])('rejects invalid setup steps %j', (steps, reason) => {
		expect(validateSvelte4Profile(loadSvelte4Profile(), guide(...steps), workflow))
			.toContain('the published reproduce sequence ' + reason);
	});

	const runs = command => step => step['working-directory'] === 'test/fixtures/svelte4'
		&& setupCommand(step.run ?? '') === command;

	it('rejects a CI job that drops the newcomer preflight', () => {
		const parsed = parse(workflow);
		parsed.jobs.floor.steps.find(runs(preflight)).run = 'echo nothing';
		expect(validateSvelte4Profile(loadSvelte4Profile(), read('docs/svelte-4.md'), stringify(parsed)))
			.toContain('the Svelte 4 CI job is missing the step: npm exec -- svelte-adapter-uws-preflight');
	});

	it('rejects a CI job that runs the preflight after the checks it guards', () => {
		const parsed = parse(workflow);
		const steps = parsed.jobs.floor.steps;
		const [movedStep] = steps.splice(steps.findIndex(runs(preflight)), 1);
		steps.splice(steps.findIndex(runs('npm run check')) + 1, 0, movedStep);
		const moved = stringify(parsed);
		expect(validateSvelte4Profile(loadSvelte4Profile(), read('docs/svelte-4.md'), moved))
			.toContain('the Svelte 4 CI job runs npm run check before npm exec -- svelte-adapter-uws-preflight');
	});

	it('refuses to measure the position of a step that appears twice', () => {
		const parsed = parse(workflow);
		parsed.jobs.floor.steps.push({ 'working-directory': 'test/fixtures/svelte4', run: 'npm run smoke' });
		const duplicated = stringify(parsed);
		expect(validateSvelte4Profile(loadSvelte4Profile(), read('docs/svelte-4.md'), duplicated))
			.toContain('the Svelte 4 CI job repeats the step npm run smoke, so its position cannot be checked');
	});
});
