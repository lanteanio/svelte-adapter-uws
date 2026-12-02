#!/usr/bin/env node
/**
 * Qualify an installable tuple: install it from the npm registry into a fresh
 * project with strict peers, once per tested SvelteKit version, and record
 * whether the graph is clean, the native addon loads and every JavaScript
 * export of the three packages imports. The report is what a train record in
 * dev-side `docs/train-records.json` cites as its install-graph evidence.
 *
 * Usage:
 *   node scripts/qualify-install-tuple.js --channel latest|next [--work DIR] [--out DIR]
 *   node scripts/qualify-install-tuple.js --adapter VERSION [--work DIR] [--out DIR]
 *   node scripts/qualify-install-tuple.js --self [--work DIR] [--out DIR]
 *
 * --adapter qualifies the tuple that version declares (or its record); --self
 * the one this checkout's version declares, once published; --channel
 * the one resolveInstallTuple returns. Reports land in --out (default
 * docs/qualification/<adapter>/), named <platform>-kit<version>.json; the work
 * directory (default under the OS temp directory) is removed afterwards.
 *
 * The probes resolve packages the way Node does, so a node_modules directory in
 * the work directory or any ancestor (spelled or real), or a global folder that
 * CommonJS require() consults, would let an undeclared dependency pass.
 * Qualification refuses to start while any of them is visible, and runs npm and
 * every probe without NODE_OPTIONS and NODE_PATH, so no preload, loader or
 * extra search path takes part.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maxSatisfying, valid } from 'semver';
import { QUALIFIED_TUPLE_FILE, ADAPTER, ECOSYSTEM, NATIVE, PREFLIGHT_BIN, QUALIFICATION_REPORT_SCHEMA, REGISTRY, SIBLINGS, fetchPackuments, publishedRecords, qualificationDir, resolveInstallTuple, tupleForVersion } from './install-tuple.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * `work` with its nearest existing ancestor replaced by that ancestor's real
 * path: Node resolves a module from the directory its file really lives in.
 *
 * @param {string} work
 * @returns {string}
 */
function realWorkPath(work) {
	let existing = resolve(work);
	const rest = [];
	while (!existsSync(existing) && dirname(existing) !== existing) {
		rest.unshift(basename(existing));
		existing = dirname(existing);
	}
	return join(realpathSync.native(existing), ...rest);
}

/**
 * Module directories outside the install that Node would search from inside
 * `work`: a node_modules directory in `work` or any ancestor, along both the
 * path as spelled and its real path (a junction or symlink in it, or a linked
 * temp directory), and the global folders CommonJS require() consults.
 *
 * @param {string} work
 * @param {{ home?: string, execPath?: string, platform?: string }} [context]
 * @returns {string[]}
 */
export function moduleResolutionLeaks(work, context = {}) {
	const { home = homedir(), execPath = process.execPath, platform = process.platform } = context;
	const leaks = [];
	for (const start of new Set([resolve(work), realWorkPath(work)])) {
		for (let current = start; ; current = dirname(current)) {
			const candidate = join(current, 'node_modules');
			if (existsSync(candidate) && !leaks.includes(candidate)) leaks.push(candidate);
			if (dirname(current) === current) break;
		}
	}
	const prefix = platform === 'win32' ? resolve(execPath, '..') : resolve(execPath, '..', '..');
	for (const folder of [join(home, '.node_modules'), join(home, '.node_libraries'), join(prefix, 'lib', 'node')]) {
		if (existsSync(folder)) leaks.push(folder);
	}
	return leaks;
}

/**
 * The environment npm and the probes run with: the caller's, without
 * NODE_OPTIONS (a --require, --import or loader could resolve what the install
 * does not declare) and NODE_PATH. Matched without regard to case, as Windows
 * environment names are.
 *
 * @param {Record<string, string | undefined>} [inherited]
 * @returns {Record<string, string | undefined>}
 */
export function isolatedEnv(inherited = process.env) {
	return Object.fromEntries(Object.entries(inherited).filter(([name]) => !/^node_(?:options|path)$/i.test(name)));
}
const argument = (name) => {
	const index = process.argv.indexOf(name);
	return index === -1 ? undefined : process.argv[index + 1];
};

async function packument(name, cache) {
	if (!cache.has(name)) {
		const response = await fetch(REGISTRY + name.replace('/', '%2f'), { headers: { accept: 'application/json' } });
		if (!response.ok) throw new Error('registry returned ' + response.status + ' for ' + name);
		cache.set(name, await response.json());
	}
	return cache.get(name);
}

/**
 * Exact versions for every required peer of the tuple and of the SvelteKit
 * version under test: the newest published version every declaring package
 * accepts. Iterated until nothing new appears, so a peer's own peers resolve.
 */
async function resolvePeers(root, cache) {
	const chosen = new Map(Object.entries(root));
	for (let pass = 0; pass < 4; pass++) {
		const wanted = new Map();
		for (const [name, version] of chosen) {
			if (name === NATIVE) continue;
			const manifest = (await packument(name, cache)).versions?.[version];
			if (!manifest) throw new Error(name + '@' + version + ' is not published');
			for (const [peer, range] of Object.entries(manifest.peerDependencies ?? {})) {
				if (manifest.peerDependenciesMeta?.[peer]?.optional) continue;
				if (!wanted.has(peer)) wanted.set(peer, []);
				wanted.get(peer).push(range);
			}
		}
		let added = false;
		for (const [peer, ranges] of wanted) {
			if (chosen.has(peer)) continue;
			const versions = Object.keys((await packument(peer, cache)).versions ?? {});
			const pick = maxSatisfying(versions.filter((version) => ranges.every((range) => maxSatisfying([version], range, { loose: true }))), '*');
			if (!pick) throw new Error('no ' + peer + ' version satisfies ' + ranges.join(' and '));
			chosen.set(peer, pick);
			added = true;
		}
		if (!added) break;
	}
	return Object.fromEntries(chosen);
}

/** Root install requests for a tuple; bundled native bytes come only from the adapter. */
export function qualificationDependencies(tuple, kit) {
	return { [ADAPTER]: tuple.adapter, ...tuple.siblings,
		...(tuple.bundledNative === true ? {} : { [NATIVE]: tuple.native }), '@sveltejs/kit': kit };
}

function qualifyOne(tuple, kit, dependencies, work) {
	const dir = join(work, 'kit-' + kit);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'install-tuple-qualification', private: true, type: 'module', dependencies }, null, 2));
	const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
	const env = isolatedEnv();
	const run = (args) => spawnSync(npm, args, { cwd: dir, encoding: 'utf8', env, shell: process.platform === 'win32' });
	const report = {
		schemaVersion: QUALIFICATION_REPORT_SCHEMA,
		node: process.version,
		platform: process.platform + '-' + process.arch,
		at: new Date().toISOString(),
		strictPeerDeps: true,
		dependencies
	};
	const install = run(['install', '--no-audit', '--no-fund', '--strict-peer-deps']);
	report.install = { status: install.status, stderrTail: install.stderr.slice(-2000) };
	const ls = run(['ls', '--all', '--json']);
	let tree = {};
	try { tree = JSON.parse(ls.stdout); } catch { /* reported as a failed status */ }
	report.ls = { status: ls.status, problems: tree.problems ?? [] };
	report.resolved = {};
	for (const name of Object.keys(dependencies)) {
		try { report.resolved[name] = JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8')).version; }
		catch { report.resolved[name] = null; }
	}
	try {
		const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
		report.integrity = Object.fromEntries(ECOSYSTEM.map((name) => [name, lock.packages['node_modules/' + name]?.integrity ?? null]));
		const nativeKey = tuple.bundledNative === true ? 'node_modules/' + ADAPTER + '/node_modules/' + NATIVE : 'node_modules/' + NATIVE;
		report.nativeResolved = lock.packages[nativeKey]?.resolved ?? null;
		if (tuple.bundledNative === true) {
			report.nativeBundled = true;
			report.nativeLocation = nativeKey;
			report.resolved[NATIVE] = JSON.parse(readFileSync(join(dir, ...nativeKey.split('/'), 'package.json'), 'utf8')).version;
		}
	} catch (error) { report.lockError = String(error); }
	report.imports = {};
	if (install.status === 0) {
		const preflight = tuple.preflight
			? spawnSync(process.execPath, [join(dir, 'node_modules', ADAPTER, JSON.parse(readFileSync(join(dir, 'node_modules', ADAPTER, 'package.json'), 'utf8')).bin[PREFLIGHT_BIN])], { cwd: dir, encoding: 'utf8', env })
			: spawnSync(process.execPath, tuple.bundledNative === true
				? ['--input-type=module', '-e', 'await import(' + JSON.stringify(ADAPTER + '/internal/native') + ')']
				: ['-e', 'require(' + JSON.stringify(NATIVE) + ')'], { cwd: dir, encoding: 'utf8', env });
		report.preflight = { kind: tuple.preflight ? 'bin' : 'native-load', status: preflight.status, stderrTail: preflight.stderr.slice(-1500) };
		for (const name of ECOSYSTEM) {
			const manifest = JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8'));
			for (const [subpath, target] of Object.entries(manifest.exports ?? { '.': manifest.main })) {
				if (subpath.includes('*') || subpath.endsWith('.json')) continue;
				const file = typeof target === 'string' ? target : target?.import ?? target?.default ?? target?.svelte;
				if (typeof file !== 'string' || !/\.m?js$/.test(file)) continue;
				const specifier = name + subpath.slice(1);
				const child = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(specifier) + ')'], { cwd: dir, encoding: 'utf8', env });
				report.imports[specifier] = child.status === 0 ? 'ok' : 'FAIL ' + (child.stderr.split('\n').find((line) => /Error/.test(line)) ?? child.stderr.slice(0, 300));
			}
		}
	} else {
		report.preflight = { kind: 'skipped', status: null };
	}
	report.ok = install.status === 0 && ls.status === 0 && report.ls.problems.length === 0 &&
		report.preflight.status === 0 && Object.values(report.imports).length > 0 &&
		Object.values(report.imports).every((value) => value === 'ok');
	return report;
}

async function main() {
	const channel = argument('--channel');
	const self = process.argv.includes('--self');
	const version = self ? JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version : argument('--adapter');
	if ([channel, version].filter((value) => value !== undefined).length !== 1) throw new Error('pass exactly one of --channel, --adapter or --self');
	if (version !== undefined && valid(version) !== version) throw new Error('--adapter takes an exact version, not ' + JSON.stringify(version));
	// The folder is written to GITHUB_OUTPUT as one line.
	if (/[\r\n]/.test(argument('--out') ?? '')) throw new Error('--out takes a path without line breaks, not ' + JSON.stringify(argument('--out')));
	const leaks = moduleResolutionLeaks(argument('--work') ? resolve(argument('--work')) : tmpdir());
	if (leaks.length) throw new Error('the work directory can resolve packages outside its install: ' + leaks.join(', ') + '; choose a --work directory with no node_modules in it or above it, also through any junction or symlink in its path');
	const packuments = await fetchPackuments();
	const trainRecordsFile = join(root, 'docs', 'train-records.json');
	const localTrainRecords = existsSync(trainRecordsFile)
		? JSON.parse(readFileSync(trainRecordsFile, 'utf8'))
		: undefined;
	let tuple;
	if (channel !== undefined) {
		const resolved = resolveInstallTuple(channel, packuments, { trainRecords: localTrainRecords });
		tuple = { adapter: resolved.packages[ADAPTER], siblings: Object.fromEntries(SIBLINGS.map((name) => [name, resolved.packages[name]])), native: resolved.native, ...(resolved.bundledNative === true ? { bundledNative: true } : {}), node: resolved.node, requires: resolved.requires, tested: resolved.tested, preflight: resolved.preflight };
	} else {
		// Dev-side train records cover versions whose manifest carries no siblings
		// (both pre-installTuple historical releases and schema v2 train releases).
		const records = publishedRecords(packuments[ADAPTER], localTrainRecords);
		if (!packuments[ADAPTER].versions?.[version]) throw new Error(ADAPTER + '@' + version + ' is not published yet; qualification installs what the registry serves');
		tuple = tupleForVersion(packuments[ADAPTER], version, records);
		if (!tuple || !tuple.siblings) throw new Error(ADAPTER + '@' + version + ' has no recorded sibling pairing; qualify packed candidates together or record its train pairing in docs/train-records.json');
	}
	const out = resolve(argument('--out') ?? join(root, ...qualificationDir(tuple.adapter).split('/')));
	// A workflow step reads the folder from here, never from its raw input.
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'reports=' + relative(root, out).split(sep).join('/') + '\n');
	const work = argument('--work') ? resolve(argument('--work')) : mkdtempSync(join(tmpdir(), 'install-tuple-'));
	const cache = new Map(Object.entries(packuments));
	mkdirSync(out, { recursive: true });
	const { source: _source, ...qualified } = tuple;
	writeFileSync(join(out, QUALIFIED_TUPLE_FILE), JSON.stringify({ adapter: qualified.adapter, siblings: qualified.siblings, native: qualified.native, ...(qualified.bundledNative === true ? { bundledNative: true } : {}), node: qualified.node, requires: qualified.requires, tested: qualified.tested, preflight: qualified.preflight }, null, '\t') + '\n');
	let failed = false;
	try {
		for (const kit of tuple.tested['@sveltejs/kit']) {
			const base = qualificationDependencies(tuple, kit);
			const dependencies = await resolvePeers(base, cache);
			const report = qualifyOne(tuple, kit, dependencies, work);
			const file = join(out, report.platform + '-kit' + kit + '.json');
			writeFileSync(file, JSON.stringify(report, null, '\t') + '\n');
			console.log((report.ok ? 'qualified ' : 'FAILED ') + file);
			if (!report.ok) failed = true;
		}
	} finally {
		if (!argument('--work') && existsSync(work)) rmSync(work, { recursive: true, force: true });
	}
	if (failed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
