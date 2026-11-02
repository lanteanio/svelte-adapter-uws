// The environment doctor's own tests.
//
// The defect it exists for is a run that goes green having proved nothing: the
// native addon is an OPTIONAL dependency and npm skips it silently, so the
// severity split below is the whole point of the script. Absence is a warning
// while nobody is treating the run as a gate, and a FAILURE the moment somebody
// is - so `uwsVerdict` under `required` is pinned here, not assumed.
//
// The platform verdicts cover the machines this one is not: the addon ships
// prebuilt binaries for a fixed set and has no source build to fall back on, so
// a Windows arm64 or a musl container has no path to a working install at all.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	compareVersions, nodeVerdict, npmVerdict, platformVerdict, uwsVerdict, exitCode
} from '../scripts/doctor.js';
import { requiredMode } from '../scripts/require-uws.js';

describe('doctor version comparison', () => {
	it('orders by numeric part, not lexically', () => {
		expect(compareVersions('22.9.0', '22.10.0')).toBeLessThan(0);
		expect(compareVersions('v22.23.2', '22.23.2')).toBe(0);
		expect(compareVersions('24.0.0', '22.23.2')).toBeGreaterThan(0);
	});

	it('treats a missing part as zero', () => {
		expect(compareVersions('2.38', '2.38.0')).toBe(0);
		expect(compareVersions('2.36', '2.38')).toBeLessThan(0);
	});
});

describe('doctor node verdict', () => {
	it('fails below the published engines floor', () => {
		const v = nodeVerdict('v20.19.0', '22.0.0', '22.23.2');
		expect(v.status).toBe('fail');
		expect(v.fix).toContain('22.23.2');
	});

	it.each(['v24.13.1', 'v26.13.0'])('accepts supported major %s without a baseline warning', (version) => {
		const verdict = nodeVerdict(version, '22.0.0', '22.23.4');
		expect(verdict.status).toBe('ok');
		expect(verdict.fix).toBeUndefined();
	});

	it('accepts the baseline major', () => {
		expect(nodeVerdict('v22.20.0', '22.0.0', '22.23.2').status).toBe('ok');
		expect(nodeVerdict('v22.23.2', '22.0.0', '22.23.2').status).toBe('ok');
	});
});

describe('doctor npm verdict', () => {
	// There is one baseline, `.nvmrc`, and a Node release bundles an npm. A
	// second pin naming a DIFFERENT npm would make the doctor warn on exactly
	// the setup the project tells contributors to adopt, so the question asked
	// here is the one that has a consequence: can the running npm write the
	// lockfile format this repository committed, or does the next install
	// rewrite the whole file?
	it('accepts an npm new enough to write the committed lockfile format', () => {
		expect(npmVerdict('9.0.0', 3).status).toBe('ok');
		expect(npmVerdict('10.9.8', 3).status).toBe('ok');
		expect(npmVerdict('11.8.0', 3).status).toBe('ok');
	});

	// Node 22 bundles npm 10, which can write the committed lockfile format.
	it('does not warn on the npm the pinned Node baseline bundles', () => {
		const v = npmVerdict('10.9.8', 3);
		expect(v.status).toBe('ok');
		expect(v.fix).toBeUndefined();
	});

	it('warns when the running npm would rewrite the lockfile into an older format', () => {
		const v = npmVerdict('8.19.4', 3);
		expect(v.status).toBe('warn');
		expect(v.fix).toContain('rewrites the whole file');
	});

	it('warns rather than passing silently on a lockfile format it does not know', () => {
		expect(npmVerdict('11.8.0', 4).status).toBe('warn');
	});

	it('says nothing useful when it was not run through npm', () => {
		expect(npmVerdict(null, 3).status).toBe('ok');
	});
});

describe('the switch that makes a run a gate', () => {
	it('is set by the flag, by REQUIRE_UWS and by CI, and by nothing else', () => {
		expect(requiredMode(['node', 'doctor.js', '--require-uws'], {})).toBe(true);
		expect(requiredMode([], { REQUIRE_UWS: '1' })).toBe(true);
		expect(requiredMode([], { CI: 'true' })).toBe(true);
		expect(requiredMode([], {})).toBe(false);
	});

	// A shell that exports CI='' to opt out has to be able to opt out, so the
	// value is matched exactly rather than for truthiness.
	it('treats an emptied CI as opted out', () => {
		expect(requiredMode([], { CI: '', REQUIRE_UWS: '' })).toBe(false);
		expect(requiredMode([], { REQUIRE_UWS: '0' })).toBe(false);
	});
});

describe('doctor platform verdict', () => {
	it('accepts the platforms the addon ships a binary for', () => {
		expect(platformVerdict('linux', 'x64', { name: 'glibc', version: '2.39' }).status).toBe('ok');
		expect(platformVerdict('darwin', 'arm64', null).status).toBe('ok');
		expect(platformVerdict('win32', 'x64', null).status).toBe('ok');
	});

	it('fails an arch with no prebuilt binary', () => {
		expect(platformVerdict('win32', 'arm64', null).status).toBe('fail');
		expect(platformVerdict('freebsd', 'x64', null).status).toBe('fail');
	});

	it('fails musl and a glibc older than the binary needs', () => {
		expect(platformVerdict('linux', 'x64', { name: 'musl', version: null }).status).toBe('fail');
		expect(platformVerdict('linux', 'x64', { name: 'glibc', version: '2.36' }).status).toBe('fail');
	});
});

describe('doctor native runtime verdict', () => {
	const pinned = 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz';

	it('warns when the addon is absent and nothing demanded it', () => {
		const v = uwsVerdict({ version: null, error: 'Cannot find module', pinned, required: false });
		expect(v.status).toBe('warn');
		expect(v.fix).toContain('npm install ' + pinned);
	});

	it('restores the adapter bundle instead of installing a separate mutable native dependency', () => {
		const verdict = uwsVerdict({ version: null, error: 'integrity failure', pinned, required: true, bundled: true });
		expect(verdict.fix).toContain('reinstall svelte-adapter-uws');
		expect(verdict.fix).not.toContain(pinned);
		expect(verdict.fix).not.toContain('npm install https:');
	});

	it('fails when the addon is absent and the run is being treated as a gate', () => {
		expect(uwsVerdict({ version: null, error: null, pinned, required: true }).status).toBe('fail');
	});

	it('warns when the installed version is not the pinned one', () => {
		const v = uwsVerdict({ version: '20.67.0', pinned, error: null, required: false });
		expect(v.status).toBe('warn');
		expect(v.detail).toContain('pin is 20.69.0');
	});

	it('accepts the pinned version', () => {
		expect(uwsVerdict({ version: '20.69.0', pinned, error: null, required: true }).status).toBe('ok');
	});
});

describe('doctor exit code', () => {
	it('is non-zero if and only if something failed', () => {
		expect(exitCode([{ status: 'ok' }, { status: 'warn' }])).toBe(0);
		expect(exitCode([{ status: 'ok' }, { status: 'fail' }])).toBe(1);
	});

	// End to end, so the printed rows and the exit code cannot disagree: a
	// doctor that reports FAIL and exits 0 is worse than no doctor.
	it('exits non-zero exactly when it printed a failing row', () => {
		const script = fileURLToPath(new URL('../scripts/doctor.js', import.meta.url));
		const run = spawnSync(process.execPath, [script], { encoding: 'utf8' });
		const output = run.stdout + run.stderr;
		expect(output).toMatch(/^doctor: svelte-adapter-uws@/);
		expect(output).toMatch(/uWebSockets\.js/);
		expect(run.status).toBe(/^ {2}FAIL /m.test(output) ? 1 : 0);
		// Spawns the real doctor, which probes the toolchain and the native addon in a
		// child process. That work crosses vitest's 5000ms default when the full suite
		// is competing for the machine, so the ceiling is the one that catches a hang.
	}, 30000);
});

// These run the command line from an isolated package with the same doctor,
// integrity verifier, metadata and local imports. A trusted JavaScript payload
// refuses loading after verification; an absent payload refuses verification.
// Both must preserve the warning/failure split without a native addon installed.
for (const fixtureCase of [
	{
		name: 'verified JavaScript entry',
		withPayload: true,
		detail: 'doctor native module loading refused',
		absent: 'failed integrity verification'
	},
	{
		name: 'missing package-local payload',
		withPayload: false,
		detail: 'The bundled uWebSockets.js failed integrity verification: the accepted payload could not be read.',
		absent: 'doctor native module loading refused'
	}
]) describe('the doctor honours the switch with ' + fixtureCase.name, () => {
	/** @type {string} */
	let dir;
	/** @type {string} */
	let script;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), 'doctor-no-addon-'));
		const files = [
			'scripts/doctor.js',
			'scripts/require-uws.js',
			'src/native-integrity.js',
			'src/uws-load-hint.js',
			'src/runtime/error-registry.js',
			'package.json',
			'package-lock.json',
			'.nvmrc'
		];
		for (const file of files) {
			const source = readFileSync(new URL('../' + file, import.meta.url));
			const destination = join(dir, file);
			mkdirSync(dirname(destination), { recursive: true });
			writeFileSync(destination, source);
			expect(readFileSync(destination)).toEqual(source);
		}
		script = join(dir, 'scripts/doctor.js');
		// This probe checks directory presence and does not import Vitest.
		mkdirSync(join(dir, 'node_modules/vitest'), { recursive: true });
		const accepted = JSON.parse(readFileSync(new URL('../scripts/uws-accepted.json', import.meta.url), 'utf8'));
		const payload = {
			'package.json': JSON.stringify({ name: 'uWebSockets.js', version: accepted.ref.replace(/^v/, ''), type: 'commonjs' }) + '\n',
			'uws.js': [
				'const error = new Error("doctor native module loading refused");',
				"error.code = 'MODULE_NOT_FOUND';",
				'throw error;',
				''
			].join('\n')
		};
		const manifest = { files: Object.fromEntries(Object.entries(payload).map(([name, value]) => [
			name, createHash('sha256').update(value).digest('hex')
		])) };
		writeFileSync(join(dir, 'scripts/uws-accepted.json'), JSON.stringify(manifest));
		if (fixtureCase.withPayload) {
			const directory = join(dir, 'node_modules/uWebSockets.js');
			mkdirSync(directory);
			for (const [name, value] of Object.entries(payload)) writeFileSync(join(directory, name), value);
		}
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	/**
	 * @param {string[]} args
	 * @param {Record<string, string>} env
	 */
	const runWithoutAddon = (args, env) => spawnSync(
		process.execPath, [script, ...args],
		{ cwd: dir, encoding: 'utf8', timeout: 30000, env: { ...process.env, REQUIRE_UWS: '', CI: '', ...env } }
	);

	it('warns and exits 0 when nothing is treating the run as a gate', () => {
		const run = runWithoutAddon([], {});
		expect(run.error).toBeUndefined();
		expect(run.signal).toBeNull();
		const output = run.stdout + run.stderr;
		expect(output).not.toContain('native runtime required');
		expect(output).toMatch(/^ {2}WARN uWebSockets\.js/m);
		expect(output).toContain(fixtureCase.detail);
		expect(output).not.toContain(fixtureCase.absent);
		expect(run.status).toBe(0);
	}, 30000);

	it.each([
		['the flag', ['--require-uws'], {}],
		['REQUIRE_UWS', [], { REQUIRE_UWS: '1' }],
		['CI', [], { CI: 'true' }]
	])('fails when %s demands the native runtime and it will not load', (_label, args, env) => {
		const run = runWithoutAddon(args, env);
		expect(run.error).toBeUndefined();
		expect(run.signal).toBeNull();
		const output = run.stdout + run.stderr;
		expect(output).toContain('native runtime required');
		expect(output).toMatch(/^ {2}FAIL uWebSockets\.js/m);
		expect(output).toContain(fixtureCase.detail);
		expect(output).not.toContain(fixtureCase.absent);
		expect(run.status).toBe(1);
	}, 30000);
});
