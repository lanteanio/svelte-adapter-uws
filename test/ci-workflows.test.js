// The checked-in workflows, asserted as a contract rather than read as prose.
//
// Every claim here is one a CI file can silently stop honouring: a path filter
// that no longer covers an artifact the workflow promises to validate skips the
// job rather than failing it, and a floating action tag or a Node alias across majors
// changes what ran without changing this repository. None of that is visible in
// a green check mark, which is why it is pinned here.
//
// Most assertions read the workflow text directly, the same way the
// scripts/check-* gates read what they check. The suite's Node matrix is parsed
// with the `yaml` devDependency instead, because what a matrix runs is decided
// by how it expands, not by which strings it contains: an `include` entry that
// only adds a key joins an existing leg rather than creating one.

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { minVersion } from 'semver';
import { LANES } from '../scripts/verify.js';
import { checkAudit } from '../scripts/check-dependency-audits.js';
import { setupCommand, shellExamples } from '../scripts/setup-commands.js';
import { floorSuites, relativeModules } from '../scripts/test-floor.js';

const read = (rel) => readFileSync(fileURLToPath(new URL('../' + rel, import.meta.url)), 'utf8');

const testWorkflow = read('.github/workflows/test.yml');
const simWorkflow = read('.github/workflows/sim-swarm.yml');
const nvmrc = read('.nvmrc').trim();
const pkg = JSON.parse(read('package.json'));
const svelte4Lock = JSON.parse(read('test/fixtures/svelte4/package-lock.json'));
const nativeDir = new URL('../node_modules/uWebSockets.js/', import.meta.url);
const installedNativeFiles = existsSync(nativeDir) ? readdirSync(nativeDir) : null;

/**
 * The quoted entries of one `paths:` list, identified by the trigger block it
 * sits under. Indentation is the block boundary, which is what YAML means by it.
 */
function pathsUnder(workflow, trigger) {
	const lines = workflow.split(/\r?\n/);
	const start = lines.findIndex((l) => l.trim() === trigger + ':');
	expect(start, `${trigger}: not found`).toBeGreaterThan(-1);
	const pathsAt = lines.findIndex((l, i) => i > start && l.trim() === 'paths:');
	expect(pathsAt, `paths: not found under ${trigger}`).toBeGreaterThan(-1);
	const out = [];
	for (let i = pathsAt + 1; i < lines.length; i++) {
		const m = /^\s+- '([^']+)'\s*$/.exec(lines[i]);
		if (m) { out.push(m[1]); continue; }
		// A comment or a blank line is inside the block, not the end of it.
		if (lines[i].trim() === '' || lines[i].trim().startsWith('#')) continue;
		break;
	}
	return out;
}

/** Every `uses:` reference in a workflow, as written. */
function actionRefs(workflow) {
	return [...workflow.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
}

/** @param {{ uses?: string }} step */
const isSetupNode = (step) => String(step.uses ?? '').startsWith('actions/setup-node@');

/**
 * NODE_MODULE_VERSION (`process.versions.modules`) of each released Node major.
 * The pinned addon names its binaries by this number, so this table is how the
 * installed addon says which majors are supported. A binary whose ABI is
 * missing here is reported rather than skipped: a new binary is a new supported
 * major, and it needs a row here and a suite leg.
 */
const ABI_BY_MAJOR = Object.freeze({ 22: 127, 23: 131, 24: 137, 25: 141, 26: 147 });

/** The native binary platform each hosted runner label loads. */
const RUNNER_BINARY = Object.freeze({ 'ubuntu-latest': 'linux_x64', 'windows-latest': 'win32_x64' });

// Negative tests exercise a fixed input even on a client-only installation.
const sampleBinaries = Object.values(RUNNER_BINARY).flatMap(platform =>
	[22, 24, 26].map(major => 'uws_' + platform + '_' + ABI_BY_MAJOR[major] + '.node'));

/** The runners that must each run the `.nvmrc` baseline. */
const BASELINE_RUNNERS = Object.freeze(['windows-latest']);

// The suite's setup-node inputs. Pinned verbatim: a matrix can list every
// major while a step that ignores the label runs the baseline under each
// major's name.
const BASELINE_INPUT = "${{ matrix.node == '.nvmrc' && '.nvmrc' || '' }}";
const LINE_INPUT = "${{ matrix.node != '.nvmrc' && matrix.node || '' }}";

/**
 * The legs a strategy matrix expands to, by GitHub's rules: the product of the
 * axes, minus every `exclude` match, then each `include` entry merged into
 * every product combination whose ORIGINAL values it does not overwrite, or
 * appended as a leg of its own when it fits none. Values an earlier `include`
 * added can be overwritten, and an appended leg is never a merge target.
 *
 * @param {Record<string, unknown>} matrix
 * @returns {Record<string, unknown>[]}
 */
function expandMatrix(matrix) {
	const { include = [], exclude = [], ...axes } = matrix;
	for (const [key, values] of Object.entries(axes)) {
		if (!Array.isArray(values)) throw new Error(`matrix axis ${key} is not a literal list`);
	}
	let legs = Object.keys(axes).length > 0 ? [{}] : [];
	for (const [key, values] of Object.entries(axes)) {
		legs = legs.flatMap((leg) => values.map((value) => ({ ...leg, [key]: value })));
	}
	legs = legs.filter((leg) => !exclude.some((entry) =>
		Object.entries(entry).every(([key, value]) => leg[key] === value)));
	const originals = legs.map((leg) => ({ ...leg }));
	for (const entry of include) {
		let merged = false;
		originals.forEach((original, index) => {
			const overwrites = Object.entries(entry).some(([key, value]) => key in original && original[key] !== value);
			if (overwrites) return;
			Object.assign(legs[index], entry);
			merged = true;
		});
		if (!merged) legs.push({ ...entry });
	}
	return legs;
}

/**
 * Everything wrong with the suite job's Node coverage, as one list. Empty means
 * each runner in BASELINE_RUNNERS runs `.nvmrc`, every leg reaches setup-node
 * with its own major, and every even major from the engines floor up to the
 * newest one either listed on Linux or shipped as a Linux binary has a Linux
 * leg tracking its latest patch. The shipped binaries are the bound: removing
 * the newest leg would also remove the only evidence that it was required.
 *
 * @param {string} workflowText
 * @param {string[]} nativeFiles file names of the installed addon
 * @returns {string[]}
 */
function nodeMatrixProblems(workflowText, nativeFiles = sampleBinaries) {
	const suite = parse(workflowText)?.jobs?.suite;
	const matrix = suite?.strategy?.matrix;
	if (!matrix) return ['the suite job has no strategy matrix'];
	let legs;
	try {
		legs = expandMatrix(matrix);
	} catch (error) {
		return [error.message];
	}
	const problems = [];
	if (suite['runs-on'] !== '${{ matrix.os }}') problems.push('the suite runner does not come from matrix.os');

	const setup = (suite.steps ?? []).filter(isSetupNode);
	if (setup.length !== 1) {
		problems.push(`the suite job has ${setup.length} setup-node steps, not one`);
	} else if (setup[0].with?.['node-version-file'] !== BASELINE_INPUT || setup[0].with?.['node-version'] !== LINE_INPUT) {
		problems.push("the suite job's setup-node does not take each leg's Node version from matrix.node");
	}

	if (setup[0]?.with?.['check-latest'] !== true) {
		problems.push('the suite must check for the latest patch before trusting the runner cache');
	}

	const majorByAbi = new Map(Object.entries(ABI_BY_MAJOR).map(([major, abi]) => [String(abi), Number(major)]));
	/** @type {Map<number, Set<string>>} */
	const shipped = new Map();
	for (const file of nativeFiles) {
		const binary = /^uws_([a-z0-9]+_[a-z0-9]+)_(\d+)\.node$/.exec(file);
		if (!binary) continue;
		const major = majorByAbi.get(binary[2]);
		if (major === undefined) {
			problems.push(`the installed addon ships ${file}, whose ABI has no Node major in ABI_BY_MAJOR`);
			continue;
		}
		if (!shipped.has(major)) shipped.set(major, new Set());
		shipped.get(major).add(binary[1]);
	}

	const floor = Number(/\d+/.exec(pkg.engines.node)[0]);
	const linuxBinary = RUNNER_BINARY['ubuntu-latest'];
	/** @type {Set<number>} */
	const onLinux = new Set();
	for (const leg of legs) {
		const label = `${leg.os} on ${leg.node}`;
		let major;
		if (leg.node === '.nvmrc') {
			major = Number(nvmrc.split('.')[0]);
		} else {
			const line = /^(\d+)\.(?:x|\d+\.\d+)$/.exec(String(leg.node ?? ''));
			if (!line) {
				problems.push(`suite leg ${label} names no single major line ('<major>.x' or an exact release)`);
				continue;
			}
			major = Number(line[1]);
		}
		if (major < floor) problems.push(`suite leg ${label} runs Node ${major}, below the engines floor ${floor}`);
		const binary = RUNNER_BINARY[String(leg.os)];
		if (!binary) {
			problems.push(`suite leg ${label} runs on a runner with no entry in RUNNER_BINARY`);
			continue;
		}
		if (!shipped.get(major)?.has(binary)) {
			problems.push(`suite leg ${label} runs Node ${major}, which has no ${binary} binary in the installed addon`);
		}
		if (binary === linuxBinary) {
			onLinux.add(major);
			if (leg.node !== major + '.x') problems.push(`Linux Node ${major} must track its latest patch with ${major}.x`);
		}
	}

	for (const runner of BASELINE_RUNNERS) {
		if (!legs.some((leg) => leg.os === runner && leg.node === '.nvmrc')) {
			problems.push(`${runner} has no suite leg on the .nvmrc baseline`);
		}
	}

	const shippedForLinux = [...shipped].filter(([, binaries]) => binaries.has(linuxBinary)).map(([major]) => major);
	const newest = Math.max(floor, ...[...onLinux, ...shippedForLinux].filter((major) => major % 2 === 0));
	for (let major = floor + (floor % 2); major <= newest; major += 2) {
		if (!onLinux.has(major)) problems.push(`Node ${major} is supported but has no Linux suite leg`);
	}
	return problems;
}

describe('the Node baseline is one pinned version', () => {
	it('.nvmrc names a concrete patch release', () => {
		expect(nvmrc).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it('the baseline satisfies the published engines floor', () => {
		const floor = pkg.engines.node.replace(/[^0-9.]/g, '').split('.').map(Number);
		const baseline = nvmrc.split('.').map(Number);
		expect(baseline[0]).toBeGreaterThanOrEqual(floor[0]);
	});

	it('both workflows resolve their Node version from that file, not a literal', () => {
		for (const [name, workflow] of [['test', testWorkflow], ['sim-swarm', simWorkflow]]) {
			expect(workflow, `${name} pins a literal node-version`).not.toMatch(/node-version:\s*'/);
			expect(workflow, `${name} does not read .nvmrc`).toContain("node-version-file: '.nvmrc'");
			// Per step, so one job switching to a literal cannot hide behind
			// another job that still reads the file. The suite job is the one
			// exception: its baseline leg reads the file through the matrix,
			// which the Node-major checks below hold it to.
			for (const [job, { steps = [] }] of Object.entries(parse(workflow).jobs)) {
				if (name === 'test' && job === 'suite') continue;
				for (const step of steps.filter(isSetupNode)) {
					expect(step.with?.['node-version-file'], `${name}: ${job}`).toBe('.nvmrc');
					expect(step.with?.['node-version'], `${name}: ${job}`).toBeUndefined();
				}
			}
		}
	});

	it('a baseline change re-runs the suite', () => {
		expect(pathsUnder(testWorkflow, 'pull_request')).toContain('.nvmrc');
	});
});

it('installs the test app before the leak lane builds it', () => {
	const { steps } = parse(read('.github/workflows/leak-lane.yml')).jobs.lane;
	const install = steps.findIndex(step => step['working-directory'] === 'test/fixture' && step.run === 'npm ci');
	expect(install).toBeGreaterThan(-1);
	expect(install).toBeLessThan(steps.findIndex(step => /vitest|test:leak/.test(step.run)));
});

it('installs and runs the same browser on pushes and each night', () => {
	const workflow = parse(testWorkflow);
	expect(workflow.on.push.branches).toEqual(expect.arrayContaining(['main', 'dev']));
	expect(workflow.on.schedule).toContainEqual({ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/) });
	const { steps } = workflow.jobs.browsers;
	for (const run of ['npx playwright install --with-deps "$E2E_BROWSER"', 'npm run test:e2e']) {
		expect(steps.find(step => step.run === run)?.env?.E2E_BROWSER).toBe('${{ matrix.browser }}');
	}
});

it('selects the requested browser in Playwright and rejects unknown channels', () => {
	// Load the real config in a fresh process so port allocation and
	// browser-specific environment settings stay local to the check.
	const config = new URL('./e2e/playwright.config.js', import.meta.url);
	const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
		const choices = {};
		for (const name of ['', 'chromium', 'firefox', 'webkit', 'msedge', 'toString']) {
			process.env.E2E_BROWSER = name;
			try {
				choices[name] = (await import(process.argv[1] + '?' + name)).default.use;
			} catch (error) {
				if (name !== 'toString') throw error;
				choices[name] = error.message;
			}
		}
		console.log(JSON.stringify(choices));
	`, config.href], { encoding: 'utf8' });
	const choices = JSON.parse(output);
	expect(choices['']).toEqual(choices.chromium);
	expect(choices.chromium.browserName).toBe('chromium');
	expect(choices.chromium.channel).toBeUndefined();
	expect(choices.firefox.browserName).toBe('firefox');
	expect(choices.firefox.launchOptions.firefoxUserPrefs['media.volume_scale']).toBe('0.0');
	expect(choices.webkit.browserName).toBe('webkit');
	expect(choices.msedge).toMatchObject({ browserName: 'chromium', channel: 'msedge' });
	expect(choices.toString).toMatch(/E2E_BROWSER.*toString/);
}, 60_000);

it('the installed Playwright has downloads for the Ubuntu image used by browser tests', () => {
	const job = parse(testWorkflow).jobs.browsers;
	const runner = job['runs-on'];
	expect(runner).toMatch(/^ubuntu-\d{2}\.\d{2}$/);
	const matrix = job.strategy.matrix.browser;
	expect(matrix).toContain("github.event_name == 'schedule' &&");
	const [nightly, regular] = [...matrix.matchAll(/'(\[[^']+\])'/g)].map(([, list]) => JSON.parse(list));
	expect(regular.toSorted()).toEqual(['chromium', 'firefox', 'webkit']);
	expect(nightly.toSorted()).toEqual([...regular, 'msedge'].toSorted());

	// A dry run exits successfully even when a browser has no build for
	// this platform. Check each download separately. Edge is a system channel.
	const cli = fileURLToPath(new URL('../node_modules/playwright/cli.js', import.meta.url));
	const output = execFileSync(process.execPath, [cli, 'install', '--with-deps', '--dry-run', ...nightly], {
		env: { ...process.env, PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: runner.replace('ubuntu-', 'ubuntu') + '-x64' },
		encoding: 'utf8',
		stdio: 'pipe'
	});
	if (process.platform === 'linux') expect(output).toContain('apt-get install');
	const builds = output.split(/\r?\n\r?\n/);
	for (const browser of [...regular, 'chromium-headless-shell', 'ffmpeg']) {
		const build = builds.find(section => section.includes(`(playwright ${browser} `));
		expect(build, `${browser} on ${runner}`).toContain('Download url:');
	}
});

describe('the suite runs on every supported Node major', () => {
	// Each supported major gets a leg: a failure only one major shows is
	// otherwise seen only by someone developing on it, and a major nobody
	// develops on never runs.
	// "Supported" is the engines floor plus every major the installed addon
	// ships a binary for, which is the definition the contributor guide gives.

	/** Replace one exact span, failing if it is absent: a mutation that changes nothing proves nothing. */
	const mutate = (text, from, to) => {
		expect(text, `mutation target not found: ${from}`).toContain(from);
		return text.replace(from, to);
	};
	const nodeAxis = "        node: ['22.x', '24.x', '26.x']\n";
	const windowsLeg = "          - os: windows-latest\n            node: '.nvmrc'\n";
	const workflow = testWorkflow.replace(/\r\n/g, '\n');

	it('expands a matrix exactly as GitHub documents it', () => {
		// The documented worked example for include merging, with its published
		// result: if this expansion is wrong, every check below is judging legs
		// that do not exist.
		const legs = expandMatrix({
			fruit: ['apple', 'pear'],
			animal: ['cat', 'dog'],
			include: [
				{ color: 'green' },
				{ color: 'pink', animal: 'cat' },
				{ fruit: 'apple', shape: 'circle' },
				{ fruit: 'banana' },
				{ fruit: 'banana', animal: 'cat' }
			]
		});
		expect(legs).toEqual([
			{ fruit: 'apple', animal: 'cat', color: 'pink', shape: 'circle' },
			{ fruit: 'apple', animal: 'dog', color: 'green', shape: 'circle' },
			{ fruit: 'pear', animal: 'cat', color: 'pink' },
			{ fruit: 'pear', animal: 'dog', color: 'green' },
			{ fruit: 'banana' },
			{ fruit: 'banana', animal: 'cat' }
		]);
		expect(expandMatrix({ os: ['a', 'b'], node: ['x'], exclude: [{ os: 'b' }] })).toEqual([{ os: 'a', node: 'x' }]);
	});

	it.skipIf(!installedNativeFiles && !process.env.CI && process.env.REQUIRE_UWS !== '1')('the checked-in matrix covers every supported major and the Windows baseline', () => {
		expect(installedNativeFiles).not.toBeNull();
		expect(nodeMatrixProblems(testWorkflow, installedNativeFiles)).toEqual([]);
	});

	it.each(['22', '24', '26'])('fails when the Node %s leg is removed', (major) => {
		const axis = ['22', '24', '26'].filter((value) => value !== major).map((value) => "'" + value + ".x'").join(', ');
		expect(nodeMatrixProblems(mutate(workflow, nodeAxis, '        node: [' + axis + ']\n')))
			.toContain(`Node ${major} is supported but has no Linux suite leg`);
	});

	it('fails when an include entry joins an existing leg instead of adding one', () => {
		// Without a node axis, these include entries successively overwrite
		// the same original Linux leg rather than adding three Linux jobs.
		const overwritten = mutate(workflow, nodeAxis, '').replace(windowsLeg,
			windowsLeg + ['22', '24', '26'].map((major) => "          - os: ubuntu-latest\n            node: '" + major + ".x'\n").join(''));
		const problems = nodeMatrixProblems(overwritten);
		expect(problems).toContain('Node 22 is supported but has no Linux suite leg');
		expect(problems).toContain('Node 24 is supported but has no Linux suite leg');
	});

	it('fails when a baseline runner is dropped', () => {
		const problems = nodeMatrixProblems(mutate(workflow, "        include:\n" + windowsLeg, ''));
		expect(problems).toContain('windows-latest has no suite leg on the .nvmrc baseline');
	});

	it.each(['22', '24', '26'])('fails when Linux Node %s stops tracking patch updates', (major) => {
		const from = "'" + major + ".x'";
		const pinned = "'" + major + ".0.0'";
		expect(nodeMatrixProblems(mutate(workflow, from, pinned)))
			.toContain(`Linux Node ${major} must track its latest patch with ${major}.x`);
	});

	it('fails when the Linux floor is replaced by the pinned baseline', () => {
		expect(nodeMatrixProblems(mutate(workflow, "'22.x'", "'.nvmrc'")))
			.toContain('Linux Node 22 must track its latest patch with 22.x');
	});

	it('fails when the runner ignores the matrix', () => {
		expect(nodeMatrixProblems(mutate(workflow, 'runs-on: ${{ matrix.os }}', 'runs-on: ubuntu-latest')))
			.toContain('the suite runner does not come from matrix.os');
	});

	it('runs the cgroup container once on Linux', () => {
		const steps = parse(workflow).jobs.suite.steps;
		const quota = steps.filter((step) => String(step.run ?? '').includes('test/fixtures/cgroup-service.mjs'));
		expect(quota).toHaveLength(1);
		expect(quota[0].if).toBe("runner.os == 'Linux' && matrix.node == '22.x'");
		expect(expandMatrix(parse(workflow).jobs.suite.strategy.matrix)
			.filter((leg) => leg.os === 'ubuntu-latest' && leg.node === '22.x')).toHaveLength(1);
	});

	it('fails when setup-node may use an older cached patch', () => {
		for (const replacement of ['          check-latest: false\n', '']) {
			expect(nodeMatrixProblems(mutate(workflow, '          check-latest: true\n', replacement)))
				.toContain('the suite must check for the latest patch before trusting the runner cache');
		}
	});

	it('fails when setup-node ignores the leg', () => {
		const problems = nodeMatrixProblems(mutate(workflow, LINE_INPUT, "''"));
		expect(problems).toContain("the suite job's setup-node does not take each leg's Node version from matrix.node");
	});

	it('fails on a leg that floats across majors or has no binary', () => {
		expect(nodeMatrixProblems(mutate(workflow, "'26.x'", "'lts/*'")))
			.toContain("suite leg ubuntu-latest on lts/* names no single major line ('<major>.x' or an exact release)");
		expect(nodeMatrixProblems(mutate(workflow, "'26.x'", "'28.x'")))
			.toContain('suite leg ubuntu-latest on 28.x runs Node 28, which has no linux_x64 binary in the installed addon');
	});

	it('fails when the native tree ships a major the table does not know', () => {
		expect(nodeMatrixProblems(testWorkflow, [...sampleBinaries, 'uws_linux_x64_157.node']))
			.toContain('the installed addon ships uws_linux_x64_157.node, whose ABI has no Node major in ABI_BY_MAJOR');
	});

	it('takes its upper bound from the shipped binaries, not from the matrix', () => {
		// Drop the 26 binaries along with the 26 leg and nothing is missing any
		// more, so the leg was required by the binaries and nothing else.
		const without26 = sampleBinaries.filter((file) => !file.endsWith(`_${ABI_BY_MAJOR[26]}.node`));
		expect(nodeMatrixProblems(mutate(workflow, ", '26.x'", ''), without26)).toEqual([]);
	});
});

describe('the suite lane demands the real runtime', () => {
	// The addon is optional and npm skips it silently, so a lane that merely
	// runs the suite can be green having run none of the suites that matter.
	// This is asserted on the lane rather than on the workflow because the lane
	// is what both the workflow and a contributor run.
	const suite = LANES.suite;

	it('diagnoses the machine before spending the suite on it', () => {
		const doctor = suite.find((step) => step.script === 'doctor');
		expect(doctor).toBeTruthy();
		expect(doctor.args).toContain('--require-uws');
		expect(suite.indexOf(doctor)).toBe(0);
	});

	it('runs the test step with REQUIRE_UWS set', () => {
		const test = suite.find((step) => step.script === 'test');
		expect(test.env.REQUIRE_UWS).toBe('1');
	});

	it('runs the product smoke exactly once, inside the test run', () => {
		// The smoke checkpoint boots the real built runtime, which the test
		// run already does; spawning it as its own lane step ran the same
		// build and the same exchange a second time. It lives in
		// test/smoke-command.test.js, so the lane must NOT repeat it.
		expect(suite.some((step) => step.script === 'smoke')).toBe(false);
		expect(
			existsSync(new URL('./smoke-command.test.js', import.meta.url)),
			'the smoke checkpoint must still be covered by the suite it moved into'
		).toBe(true);
		const doctor = suite.find((step) => step.script === 'doctor');
		const test = suite.find((step) => step.script === 'test');
		expect(suite.indexOf(doctor)).toBeLessThan(suite.indexOf(test));
	});

	it('runs both packed publishing analyzers before the test suite', () => {
		const publish = suite.find((step) => step.script === 'check:publish');
		const test = suite.find((step) => step.script === 'test');
		expect(publish).toBeTruthy();
		expect(suite.indexOf(publish)).toBeLessThan(suite.indexOf(test));
		expect(pkg.scripts['check:publish']).toBe('publint && attw --pack . --profile esm-only');
		expect(pkg.devDependencies.publint).toBeTruthy();
		expect(pkg.devDependencies['@arethetypeswrong/cli']).toBeTruthy();
	});
});

describe('third-party actions are pinned to an immutable commit', () => {
	// A tag is a moving pointer: `@v4` re-resolves on every run, so the code that
	// checks out the tree and runs it can change without a commit here.
	it('every uses: names a full 40-character commit SHA', () => {
		for (const [name, workflow] of [['test', testWorkflow], ['sim-swarm', simWorkflow]]) {
			for (const ref of actionRefs(workflow)) {
				expect(ref, `${name}: ${ref} is not pinned to a commit`).toMatch(/@[0-9a-f]{40}$/);
			}
		}
	});
});

describe('the workflows cannot be bypassed by editing what they validate', () => {
	const testPaths = pathsUnder(testWorkflow, 'pull_request');
	const simPaths = pathsUnder(simWorkflow, 'pull_request');

	it('covers the protocol artifacts whose CI validation is a published promise', () => {
		for (const artifact of ['PROTOCOL.md', 'protocol.schema.json', 'test-vectors/**', 'examples/**']) {
			expect(testPaths, `${artifact} triggers no job`).toContain(artifact);
		}
	});

	it('covers every Markdown-only change read by the link gate', () => {
		expect(testPaths).toContain('**/*.md');
	});

	it('covers a lock-only change in both workflows', () => {
		expect(testPaths).toContain('package-lock.json');
		expect(simPaths).toContain('package-lock.json');
	});

	it('re-runs each workflow when that workflow itself changes', () => {
		expect(testPaths).toContain('.github/workflows/**');
		expect(simPaths).toContain('.github/workflows/sim-swarm.yml');
	});

	it('runs the check on a change to any workflow, since it reads every workflow script', () => {
		// check-release-workflow refuses an expression in any workflow's scripts,
		// so a pull request that touches only one workflow must run it. Read as
		// parsed YAML, and pinned to exactly a path list: anything beside it (a
		// negated entry, a paths-ignore, a branch or event-type filter) could
		// skip the run without removing the glob. Pushes to main and dev run
		// unfiltered.
		const workflow = parse(testWorkflow);
		const pullRequest = workflow.on?.pull_request ?? {};
		expect(Object.keys(pullRequest)).toEqual(['paths']);
		expect(pullRequest.paths.filter((p) => p.startsWith('!'))).toEqual([]);
		expect(workflow.on?.push ?? {}).toEqual({ branches: ['main', 'dev'] });
		// The part of GitHub's filter syntax the list uses: `**/` also matches
		// no directory at all, `**` crosses directories and `*` stays inside one.
		const globToRegExp = (glob) => new RegExp('^' + glob.split(/(\*\*\/|\*\*|\*)/).map((part) =>
			part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('') + '$');
		const patterns = pullRequest.paths.map(globToRegExp);
		expect(patterns.some((re) => re.test('README.md')), '**/*.md matches a root file').toBe(true);
		const workflows = readdirSync(fileURLToPath(new URL('../.github/workflows/', import.meta.url))).filter((f) => /\.ya?ml$/.test(f));
		expect(workflows.length).toBeGreaterThan(1);
		const untriggered = workflows.map((f) => '.github/workflows/' + f).filter((rel) => !patterns.some((re) => re.test(rel)));
		expect(untriggered).toEqual([]);
		// And the run it starts executes the check: the suite job, whose lane
		// runs npm run check, carries no condition and cannot pass on a failure.
		const suite = workflow.jobs.suite;
		expect(suite.if).toBeUndefined();
		expect(suite['continue-on-error']).toBeUndefined();
		const verify = suite.steps.filter((step) => setupCommand(step.run ?? '') === 'npm run verify:suite');
		expect(verify.length).toBe(1);
		expect(verify[0].if).toBeUndefined();
		expect(verify[0]['continue-on-error']).toBeUndefined();
		expect(LANES.suite.some((step) => step.script === 'test')).toBe(true);
		expect(pkg.scripts.pretest).toBe('npm run check');
		expect(pkg.scripts.check).toContain('node scripts/check-release-workflow.js');
	});
});

describe('the hosted gate and the local command are the same command', () => {
	// "It passed locally" and "CI is green" have to mean the same thing, so the
	// workflows invoke the published verify lanes verbatim instead of spelling
	// out steps that can drift from what a contributor is told to run.
	it('publishes the lanes as scripts', () => {
		for (const lane of ['verify:fast', 'verify:suite', 'verify:sim', 'verify:pr', 'verify:full']) {
			expect(pkg.scripts[lane], `${lane} is not a script`).toBeTruthy();
		}
	});

	it('the sim job runs the sim lane', () => {
		const commands = parse(simWorkflow).jobs.swarm.steps.map(step => setupCommand(step.run ?? ''));
		expect(commands).toContain('npm run verify:sim');
	});

	it('verify:pr is exactly the union of the hosted lanes', () => {
		expect(pkg.scripts['verify:pr']).toBe('npm run verify:suite && npm run verify:sim');
	});
});

describe('the protocol-conformance promise is what CI actually runs', () => {
	// The spec says the schema, the vectors and the minimal client are validated
	// in CI against the reference implementation. Two things had to hold for
	// that to be true and neither did: a change to those artifacts had to
	// trigger a job (the path filters above), and the suites had to fail rather
	// than skip when the reference server cannot be started. Both suites rolled
	// their own `describe.skip` gate around a local import, which REQUIRE_UWS
	// cannot reach - only the shared helper's flag carries the hard failure.
	it.each(['test/protocol-schema.test.js', 'test/minimal-client.test.js'])(
		'%s gates on the shared native-runtime flag',
		(file) => {
			const source = read(file);
			expect(source).toMatch(/import \{ hasUWS \} from '\.\/helpers\/real-runtime\.js'/);
			expect(source).toMatch(/const describeUWS = hasUWS \? describe : describe\.skip/);
			// The local try/import it replaced could only ever resolve to a skip.
			expect(source).not.toMatch(/catch \{\s*uWS = null/);
		}
	);
});

describe('the locked tree is checked for advisories', () => {
	// The locks were swept clean once and nothing keeps them that way; an
	// advisory published afterwards arrives through a plain `npm ci`.
	it('blocks shipped findings and audits all four independent locks', () => {
		const audit = testWorkflow.slice(testWorkflow.indexOf('  audit:'), testWorkflow.indexOf('  floor:'));
		expect(audit).toContain('npm audit --audit-level=high --package-lock-only --omit=dev');
		expect(audit).toContain('npm run audit:locks');
		expect(audit).not.toContain('continue-on-error');
		expect(pkg.scripts['audit:locks']).toBe('node scripts/check-dependency-audits.js');
	});
	it('restricts a legacy exception to its reviewed advisory, fixture and locked package version', () => {
		const directory = 'test/fixture';
		const node = 'node_modules/@sveltejs/kit';
		const lock = { packages: { [node]: { version: '2.70.4' } } };
		const finding = {
			nodes: [node], via: [{ name: '@sveltejs/kit', url: 'https://github.com/advisories/GHSA-pfhg-q3qv-9q6r' }]
		};
		const report = (findings) => ({
			auditReportVersion: 2, vulnerabilities: findings,
			metadata: { vulnerabilities: { total: Object.keys(findings).length } }
		});
		const legitimate = report({ '@sveltejs/kit': finding, dependant: { via: ['@sveltejs/kit'] } });
		expect(checkAudit(directory, lock, legitimate).errors).toEqual([]);
		expect(checkAudit('.', lock, legitimate).errors).not.toEqual([]);
		expect(checkAudit(directory, { packages: { [node]: { version: '2.70.3' } } }, legitimate).errors).not.toEqual([]);
		const additional = { ...finding, via: [...finding.via, { name: '@sveltejs/kit', url: 'https://github.com/advisories/GHSA-new-advisory' }] };
		expect(checkAudit(directory, lock, report({ '@sveltejs/kit': additional })).errors).not.toEqual([]);
		expect(checkAudit(directory, lock, report({ a: { via: ['b'] }, b: { via: ['a'] } })).errors).not.toEqual([]);
		expect(() => checkAudit(directory, lock, { error: { code: 'network' } })).toThrow();
	});
});

describe('the declared support floor is executed, not just declared', () => {
	const steps = parse(testWorkflow).jobs.floor.steps;
	// Reads every suite, so outside the time limit of one test.
	const suites = floorSuites();
	const minimum = (name) => minVersion(pkg.peerDependencies[name]).version;

	it('installs and verifies the minimum client peers before testing them', () => {
		const peers = ['svelte', 'ws'];
		const specs = peers.map(name => name + '@' + minimum(name)).join(' ');
		const install = steps.findIndex(step => step.run === 'npm install --no-save --legacy-peer-deps --save-dev ' + specs);
		expect(install).toBeGreaterThan(-1);
		expect(Object.keys(steps[install]).sort()).toEqual(['name', 'run']);
		const command = 'node -e "const assert = require(\'node:assert/strict\'); ' + peers.map(name =>
			"assert.equal(require('./node_modules/" + name + "/package.json').version, '" + minimum(name) + "');"
		).join(' ') + '"';
		const check = steps.findIndex(step => step.run === command);
		expect(check).toBeGreaterThan(install);
		expect(Object.keys(steps[check]).sort()).toEqual(['name', 'run']);
		expect(steps.findIndex(step => step.run === 'npm run test:floor')).toBeGreaterThan(check);
	});

	it('builds and smokes the full minimum peer set in a fresh packed fixture', () => {
		const cwd = 'test/fixtures/svelte4';
		const smoke = steps.findIndex(step => step['working-directory'] === cwd && setupCommand(step.run ?? '') === 'npm run smoke');
		expect(smoke, 'the locked fixture must run its smoke').toBeGreaterThan(-1);
		expect(Object.keys(steps[smoke]).sort()).toEqual(['name', 'run', 'working-directory']);
		const at = steps.findIndex(step => step['working-directory'] === cwd && step.run?.includes('npm install --no-save --install-links'));
		expect(at).toBeGreaterThan(smoke);
		const specs = [
			'@sveltejs/kit@' + minimum('@sveltejs/kit'), 'svelte@' + minimum('svelte'),
			'vite@5.0.3', '@sveltejs/vite-plugin-svelte@3.0.0', 'ws@' + minimum('ws')
		];
		// Exact commands keep overrides such as --force and --legacy-peer-deps
		// out of the full tuple. Extra step keys could skip or ignore a failure.
		expect(steps[at]).toEqual({
			name: expect.any(String),
			'working-directory': cwd,
			run: [
				'floor_fixture=$(mktemp -d ../svelte4-minimum.XXXXXX)',
				'git -C ../../.. archive HEAD:test/fixtures/svelte4 | tar -xf - -C "$floor_fixture"',
				'test -f "$floor_fixture/package.json"',
				'cd "$floor_fixture"',
				'npm install --no-save --install-links ' + specs.join(' '),
				'npm exec -- svelte-adapter-uws-preflight',
				'npm run build',
				'npm run smoke'
			].join('\n') + '\n'
		});
	});

	it('documents the preflight binary installed in the minimum-profile app', () => {
		expect(shellExamples(read('README.md')).flat()).toContain('npm exec -- svelte-adapter-uws-preflight');
		expect(pkg.bin?.['svelte-adapter-uws-preflight']).toBe('./scripts/preflight.js');
		expect(
			svelte4Lock.packages?.['node_modules/svelte-adapter-uws']?.bin?.[
				'svelte-adapter-uws-preflight'
			]
		).toBe('scripts/preflight.js');
	});

	// The client is the only thing in this package that imports a peer at
	// runtime, so a suite that loads it is a suite the floor lane has to run.
	it('installs the backend fixture before running client integration tests', () => {
		const floor = testWorkflow.slice(testWorkflow.indexOf('  floor:'));
		const install = floor.indexOf('name: Install the backend fixture for client integration tests');
		const run = floor.indexOf('run: npm run test:floor');
		expect(install).toBeGreaterThan(-1);
		expect(run).toBeGreaterThan(install);
		expect(floor.slice(install, run)).toMatch(/working-directory: test\/fixture\s+run: npm ci/);
	});

	it('runs every suite that loads the browser client', () => {
		expect(pkg.scripts['test:floor']).toBe('node scripts/test-floor.js');
		// A static import, a dynamic one, a plugin client, a cache-busting suffix,
		// and a client loaded without an import.
		for (const name of ['presence-grace-real', 'client', 'cursor-roster-real', 'lease-regrant-real', 'client-bundles']) {
			expect(suites).toContain('test/' + name + '.test.js');
		}
		expect(suites).not.toContain('test/ci-workflows.test.js');
		expect(suites).not.toContain('test/preflight.test.js');
	});

	it.each([
		["import { connect } from '../src/x.js';", ['../src/x.js']],
		["import {\n\tconnect\n} from '../src/x.js';", ['../src/x.js']],
		["import '../src/x.js';", ['../src/x.js']],
		["const { connect } = await import('../src/x.js?fresh-' + Date.now());", ['../src/x.js']],
		["export * from \"../src/plugins/x/client.js\";", ['../src/plugins/x/client.js']],
		["import { it } from 'vitest';", []]
	])('finds the modules in %j', (source, modules) => {
		expect(relativeModules(source)).toEqual(modules);
	});
});
