#!/usr/bin/env node
import { isScriptEntry } from './script-entry.js';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowPath = resolve(root, '.github', 'workflows', 'release.yml');
const packagePath = resolve(root, 'package.json');

const CHECKOUT = 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262';
const SETUP_NODE = 'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020';
const UPLOAD_ARTIFACT = 'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02';
const DOWNLOAD_ARTIFACT = 'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093';
const ARTIFACT_NAME = 'npm-candidate-${{ github.run_attempt }}';

function keys(value) {
	return Object.keys(value || {}).slice().sort();
}

function same(value, expected) {
	return JSON.stringify(value) === JSON.stringify(expected);
}

function sameKeys(value, expected) {
	return same(keys(value), expected.slice().sort());
}

function normalized(value) {
	return typeof value === 'string' ? value.replace(/\r\n/g, '\n').replace(/\n$/, '') : '';
}

// The one mutable script between verification and publication, so a single
// interior edit (an added download, an extra Copy-Item over the tarball) is an
// artifact swap. Substring checks cannot see an ADDED line; only whole-body
// equality closes that class.
const PACK_RUN = [
	"$ErrorActionPreference = 'Stop'",
	'New-Item -ItemType Directory -Force release-artifacts | Out-Null',
	'$packJson = npm pack --json --pack-destination release-artifacts',
	"if ($LASTEXITCODE -ne 0) { throw 'npm pack failed' }",
	'$records = @($packJson | ConvertFrom-Json)',
	"if ($records.Count -ne 1) { throw 'npm pack did not return exactly one artifact' }",
	'$filename = [IO.Path]::GetFileName([string]$records[0].filename)',
	"if ($filename -cnotmatch '^[a-z0-9._-]+\\.tgz\\z') { throw 'npm pack returned an unsafe artifact name' }",
	"$tarball = 'release-artifacts/' + $filename",
	"if (-not (Test-Path -LiteralPath $tarball -PathType Leaf)) { throw 'retained tarball is missing' }",
	'$sha256 = (Get-FileHash -LiteralPath $tarball -Algorithm SHA256).Hash.ToLowerInvariant()',
	"'tarball=' + $tarball >> $env:GITHUB_OUTPUT",
	"'filename=' + $filename >> $env:GITHUB_OUTPUT",
	"'sha256=' + $sha256 >> $env:GITHUB_OUTPUT"
].join('\n');

// The transfer between the two jobs is the one place the verified bytes leave
// this workflow's control. download-artifact's own digest check reports a
// mismatch as a warning and lets the job continue, so only an explicit
// comparison can stop a publication. Whole-body equality again: an added line
// here could overwrite the tarball after the comparison and before the publish.
// The verify job's outputs arrive through the step environment and are checked
// as data: the verify job runs third-party install scripts, so text it wrote
// as an output must never become part of a script the publish job runs.
const DIGEST_RUN = [
	"$ErrorActionPreference = 'Stop'",
	'$expected = [string]$env:EXPECTED_SHA256',
	"if ($expected -cnotmatch '^[0-9a-f]{64}\\z') { throw 'the verify job produced no usable digest' }",
	'$filename = [string]$env:ARTIFACT_FILE',
	"if ($filename -cnotmatch '^[a-z0-9._-]+\\.tgz\\z') { throw 'refusing an unsafe artifact name' }",
	"$tarball = 'release-artifacts/' + $filename",
	"if (-not (Test-Path -LiteralPath $tarball -PathType Leaf)) { throw 'downloaded tarball is missing' }",
	'$actual = (Get-FileHash -LiteralPath $tarball -Algorithm SHA256).Hash.ToLowerInvariant()',
	"if ($actual -ne $expected) { throw 'downloaded tarball is not the verified artifact' }",
	"'verified digest ' + $actual"
].join('\n');

// The publish command reads the artifact name from the environment too, and
// checks it again where it is used. The path starts with ./ because npm reads
// a bare `dir/name.tgz` as a GitHub repository (owner/repo shorthand) by its
// shape alone; it never checks for a file of that name.
const PUBLISH_RUN = [
	"[[ \"$ARTIFACT_FILE\" =~ ^[a-z0-9._-]+\\.tgz$ ]] || { echo 'refusing an unsafe artifact name' >&2; exit 1; }",
	'npm publish "./release-artifacts/$ARTIFACT_FILE" --tag candidate'
].join('\n');

// Each entry is the COMPLETE step: its key inventory is closed to exactly the
// keys named here. A step-level `if:` skips the verifier, `continue-on-error:`
// makes its refusal advisory, `env:` (NODE_OPTIONS, npm_config_registry)
// preloads code into an exact-matched command, and `shell:` replaces the
// interpreter with an arbitrary command template - none of which touch a name,
// an order, or a body. Only `Pack retained artifact` may carry `id`/`shell`,
// and only `Refuse to publish anything but the verified bytes` may carry
// `shell` - both need pwsh, and neither may acquire anything else. The two
// publish steps that read the verify job's outputs carry an `env:` pinned to
// exactly those outputs, so no other variable can ride in beside them.
const VERIFY_STEPS = [
	{ name: 'Check out immutable tag', uses: CHECKOUT, with: { ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false } },
	{ name: 'Set up pinned Node and npm registry', uses: SETUP_NODE, with: { 'node-version-file': '.nvmrc', 'registry-url': 'https://registry.npmjs.org' } },
	{ name: 'Install locked root dependencies', run: 'npm ci' },
	// The verifier imports installed dependencies at module load, so it must
	// run AFTER npm ci - an earlier order killed every tag push with
	// ERR_MODULE_NOT_FOUND before any check could refuse.
	{ name: 'Verify tag, package, and source identity', run: 'node scripts/prepare-release.js' },
	{ name: 'Install locked fixture dependencies', run: 'npm ci --prefix test/fixture' },
	{ name: 'Install locked Vite compatibility fixtures', run: 'npm ci --install-links --prefix test/fixtures/kit3\nnpm ci --install-links --prefix test/fixtures/svelte4' },
	{ name: 'Run the complete pull-request verification contract', run: 'npm run verify:pr' },
	{ name: 'Run the publication lifecycle gate', run: 'npm run prepublishOnly' },
	{ name: 'Pack retained artifact', id: 'pack', shell: 'pwsh', run: PACK_RUN },
	{
		name: 'Retain exact publication artifact',
		uses: UPLOAD_ARTIFACT,
		with: { name: ARTIFACT_NAME, path: '${{ steps.pack.outputs.tarball }}', 'if-no-files-found': 'error', 'retention-days': 90 }
	}
];

const PUBLISH_STEPS = [
	{ name: 'Check out immutable tag', uses: CHECKOUT, with: { ref: '${{ github.sha }}', 'fetch-depth': 1, 'persist-credentials': false } },
	{ name: 'Set up pinned Node and npm registry', uses: SETUP_NODE, with: { 'node-version-file': '.nvmrc', 'registry-url': 'https://registry.npmjs.org' } },
	{ name: 'Install OIDC-capable npm', run: 'npm install --global npm@11.5.1' },
	{ name: 'Download the retained publication artifact', uses: DOWNLOAD_ARTIFACT, with: { name: ARTIFACT_NAME, path: 'release-artifacts' } },
	{
		name: 'Refuse to publish anything but the verified bytes',
		shell: 'pwsh',
		env: { EXPECTED_SHA256: '${{ needs.verify.outputs.sha256 }}', ARTIFACT_FILE: '${{ needs.verify.outputs.filename }}' },
		run: DIGEST_RUN
	},
	{
		name: 'Publish exact tarball to quarantine with trusted OIDC',
		env: { ARTIFACT_FILE: '${{ needs.verify.outputs.filename }}' },
		run: PUBLISH_RUN
	}
];

/**
 * Refuse expression text inside a step's script. The runner substitutes
 * `${{ }}` into the script source before the shell parses it, so whatever
 * produced the value - a job output written by code an earlier job installed,
 * a dispatch input, an event field - runs as code with the job's permissions.
 * A value reaches a script through `env:` and is read there as a variable.
 * @param {any} workflow parsed workflow
 * @param {string} label
 * @returns {string[]}
 */
export function validateRunBodies(workflow, label) {
	const errors = [];
	const refuse = (where, key) => errors.push(
		label + ' ' + where + ' puts an expression in its ' + key + ': pass the value through env: and read it as a variable'
	);
	// A run default wraps every step script of the workflow or job it sits on.
	const defaultShell = (owner, where) => {
		const shell = owner?.defaults?.run?.shell;
		if (typeof shell === 'string' && shell.includes('${{')) refuse(where, 'default run shell');
	};
	defaultShell(workflow, 'workflow');
	for (const [jobName, job] of Object.entries(workflow?.jobs ?? {})) {
		defaultShell(job, 'job ' + jobName);
		const steps = Array.isArray(job?.steps) ? job.steps : [];
		for (const [index, step] of steps.entries()) {
			for (const key of ['run', 'shell']) {
				if (typeof step?.[key] === 'string' && step[key].includes('${{')) {
					refuse('job ' + jobName + ' step ' + (index + 1) + (typeof step.name === 'string' ? ' "' + step.name + '"' : ''), key);
				}
			}
		}
	}
	return errors;
}

/**
 * The run-body rule for every workflow in the repository, not only the
 * release path: a script in any workflow that pastes expression text is the
 * same injection with a different identity behind it.
 * @param {string} dir
 * @param {string[]} [exclude] file names a dedicated validator already reads
 * @returns {string[]}
 */
export function validateWorkflowDirectory(dir, exclude = []) {
	const errors = [];
	for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name) && !exclude.includes(name)).sort()) {
		let workflow;
		try {
			workflow = parse(readFileSync(resolve(dir, file), 'utf8'));
		} catch (error) {
			errors.push(file + ' is not valid YAML: ' + error.message);
			continue;
		}
		errors.push(...validateRunBodies(workflow, file));
	}
	return errors;
}

function checkSteps(errors, jobName, job, expected) {
	const steps = Array.isArray(job.steps) ? job.steps : [];
	const actualNames = steps.map((step) => step?.name);
	const expectedNames = expected.map((step) => step.name);
	if (!same(actualNames, expectedNames)) {
		errors.push(
			jobName + ' steps must be exactly, in order: ' + expectedNames.join(' -> ') +
			' - got: ' + actualNames.join(' -> ')
		);
		return;
	}
	for (const [index, step] of expected.entries()) {
		const actual = steps[index];
		const label = jobName + ' step "' + step.name + '"';
		const extra = keys(actual).filter((key) => !(key in step));
		if (extra.length > 0) errors.push(label + ' carries disallowed keys: ' + extra.join(', '));
		for (const [key, value] of Object.entries(step)) {
			const got = actual[key];
			const ok = key === 'run' ? normalized(got) === normalized(value) : same(got, value);
			if (!ok) errors.push(label + ' has a non-exact ' + key);
		}
	}
}

export function validateReleaseWorkflow(source, pkg) {
	const errors = [];
	let workflow;
	try {
		workflow = parse(source);
	} catch (error) {
		return ['release workflow is not valid YAML: ' + error.message];
	}
	// Closed key inventories at EVERY level, not just steps: a job-level or
	// workflow-level `env:` (NODE_OPTIONS, npm_config_registry) is inherited
	// by every exact-matched run command, `defaults.run.shell` wraps them in
	// an attacker template, and `container:` swaps the whole execution image
	// - each without touching any pinned name, order, or body.
	if (!sameKeys(workflow, ['name', 'on', 'permissions', 'concurrency', 'jobs'])) {
		errors.push('release workflow key inventory is not exact: ' + keys(workflow).join(', '));
	}
	if (!same(keys(workflow.on), ['push'])) errors.push('release workflow must have only a push trigger');
	if (!same(workflow.on?.push?.tags, ['svelte-adapter-uws@*'])) {
		errors.push('release workflow must trigger only on package version tags');
	}
	// The trigger filter is a closed inventory too. Defining only `tags` is
	// what keeps branch pushes out; adding `branches-ignore` re-admits every
	// branch, and the verify job would then run npm ci - which executes that
	// branch's lifecycle scripts - before the identity verifier runs.
	if (!same(keys(workflow.on?.push), ['tags'])) {
		errors.push('release workflow push trigger must carry exactly the tags filter');
	}
	if (source.includes('workflow_dispatch')) {
		errors.push('release workflow must not have a branch or manual-dispatch path');
	}
	if (!same(workflow.permissions, { contents: 'read' })) errors.push('workflow default permission must be contents read');
	if (!same(Object.keys(workflow.jobs || {}), ['verify', 'publish'])) {
		errors.push('release workflow must have exactly the verify and publish jobs, in that order');
	}
	// Ahead of the body pins, and independent of them: a pin moved to a new
	// body must not be able to carry expression text back into a script.
	errors.push(...validateRunBodies(workflow, 'release.yml'));

	// `id-token: write` is a JOB-scoped grant. Splitting the workflow is what
	// keeps the publication identity away from `npm ci` and the suite, where
	// any third-party lifecycle script would otherwise be able to mint an OIDC
	// token and publish. The split is only real while `verify` cannot mint one
	// and `publish` never installs a dependency tree.
	const verify = workflow.jobs?.verify;
	if (!verify) return errors;
	if (!sameKeys(verify, ['name', 'runs-on', 'timeout-minutes', 'permissions', 'outputs', 'steps'])) {
		errors.push('verify job key inventory is not exact: ' + keys(verify).join(', '));
	}
	if (verify['runs-on'] !== 'ubuntu-latest') errors.push('verify job must use a GitHub-hosted runner');
	if (!same(verify.permissions, { contents: 'read' })) {
		errors.push('verify job permissions must be exactly contents read - it must never hold a publication identity');
	}
	// The digest is an output, not a file beside the tarball: an output is
	// written by the verify job and read by the publish job through the run
	// context, so it does not travel inside the artifact it authenticates.
	if (!same(verify.outputs, {
		filename: '${{ steps.pack.outputs.filename }}',
		sha256: '${{ steps.pack.outputs.sha256 }}'
	})) {
		errors.push('verify job must publish exactly the packed filename and its digest as outputs');
	}
	checkSteps(errors, 'verify job', verify, VERIFY_STEPS);

	const publish = workflow.jobs?.publish;
	if (!publish) return errors;
	if (!sameKeys(publish, ['name', 'needs', 'runs-on', 'timeout-minutes', 'environment', 'permissions', 'steps'])) {
		errors.push('publish job key inventory is not exact: ' + keys(publish).join(', '));
	}
	if (publish['runs-on'] !== 'ubuntu-latest') errors.push('trusted publishing must use a GitHub-hosted runner');
	if (publish.needs !== 'verify' && !same(publish.needs, ['verify'])) {
		errors.push('publish job must depend on the verify job');
	}
	if (publish.environment !== 'npm-release') errors.push('publish job must use the protected npm-release environment');
	if (!same(publish.permissions, { contents: 'read', 'id-token': 'write' })) {
		errors.push('publish job permissions must be exactly contents read and id-token write');
	}
	checkSteps(errors, 'publish job', publish, PUBLISH_STEPS);

	const actionRefs = [...verify.steps, ...publish.steps].filter((step) => step?.uses).map((step) => step.uses);
	if (actionRefs.length !== 6 || actionRefs.some((ref) => !/@[0-9a-f]{40}$/.test(ref))) {
		errors.push('release workflow must use exactly six fully pinned actions');
	}
	if (source.includes('NODE_AUTH_TOKEN') || source.includes('secrets.') ||
		/\bnpm\s+publish\s+(?:\.|--)/.test(source)) {
		errors.push('release workflow must not contain token fallback or source-directory publication');
	}
	// These implicit npm hooks could change the tarball after verification.
	for (const hook of ['prepack', 'postpack', 'prepare', 'preprepare', 'postprepare', 'postcheck', 'postprepublishOnly']) {
		if (Object.hasOwn(pkg.scripts ?? {}, hook)) errors.push('unexpected packaging hook: ' + hook);
	}
	return errors;
}

function main() {
	const source = readFileSync(workflowPath, 'utf8');
	const pkg = JSON.parse(readFileSync(packagePath, 'utf8'));
	const errors = [
		...validateReleaseWorkflow(source, pkg),
		...validateWorkflowDirectory(resolve(root, '.github', 'workflows'), ['release.yml'])
	];
	if (errors.length > 0) throw new Error(errors.join('\n- '));
	console.log('check-release-workflow: tag-only trusted OIDC publication path is structurally closed; no workflow script embeds an expression');
}

if (isScriptEntry(import.meta.url)) {
	try {
		main();
	} catch (error) {
		console.error('check-release-workflow failed:\n- ' + error.message);
		process.exitCode = 1;
	}
}
