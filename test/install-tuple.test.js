// The installable ecosystem tuple: this release's own declaration, the
// published records for versions that predate it, the npm-semantics peer
// closure both are held to, and the registry-side resolution a tool runs for
// a dist-tag.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gt, inc, lt, prerelease, satisfies } from 'semver';
import { describe, expect, it } from 'vitest';
import { parseCompatibility, publishedAdapterReleases, qualificationFiles } from '../scripts/check-compatibility.js';
import { isolatedEnv, moduleResolutionLeaks, qualificationDependencies } from '../scripts/qualify-install-tuple.js';
import { auditChildProcessClosure, auditChildProcesses } from './helpers/child-process-audit.js';
import {
	PUBLISH_ORDER,
	TRAIN_QUALIFICATION_SCHEMA,
	TUPLE_FIELD_SINCE,
	adapterMember,
	bundlesNative,
	fetchPackuments,
	ownTupleRecord,
	qualificationDir,
	qualificationReportErrors,
	resolveInstallTuple,
	siblingMember,
	trainQualificationReportErrors,
	tupleGraphErrors,
	validateInstallTuple,
	validateInstallTupleAgainstRegistry,
	validateTrainRecords
} from '../scripts/install-tuple.js';

const read = (relative) => readFileSync(new URL('../' + relative, import.meta.url), 'utf8');
const pkg = JSON.parse(read('package.json'));
const declaredPackages = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
	.flatMap((field) => Object.keys(pkg[field] ?? {}));
const rows = parseCompatibility(read('docs/compatibility.v2.csv'));
const trainRecords = JSON.parse(read('docs/train-records.json'));
const wireProtocol = Number(JSON.parse(read('protocol.schema.json')).$id.match(/revision-(\d+)$/)[1]);
const releases = publishedAdapterReleases(read('docs/release-manifest.md'));
const lockedKit = JSON.parse(read('test/fixture/package-lock.json')).packages['node_modules/@sveltejs/kit'].version;
const kit3Pin = JSON.parse(read('test/fixtures/kit3/package.json')).dependencies['@sveltejs/kit'];
const readReport = (path) => {
	const url = new URL('../' + path, import.meta.url);
	return existsSync(url) ? readFileSync(url, 'utf8') : null;
};
// The committed qualification folders: this checkout is held to the one of
// the last published release that declares a tuple.
const { qualifiedVersions, listReports } = qualificationFiles();
const context = (overrides = {}) => ({
	currentRow: rows.find((row) => row.current === 'true'),
	wireProtocol,
	sveltekit: [lockedKit, kit3Pin],
	trainRecords,
	releases,
	readReport,
	qualifiedVersions,
	listReports,
	today: '2026-10-30',
	...overrides
});
// For edited copies of the manifest: no release to be past and no committed
// folder to match, only the dev-side train records with their own reports. A
// folder the tree holds for any version, this one included, cannot reach it.
const recordedVersions = trainRecords.records.map((record) => record.adapter);
const detached = (overrides = {}) => context({
	currentRow: undefined,
	wireProtocol: undefined,
	releases: new Map(recordedVersions.map((version) => [version, releases.get(version)])),
	qualifiedVersions: () => recordedVersions,
	listReports: () => [],
	readReport: (path) => (recordedVersions.includes(path.split('/')[2]) ? readReport(path) : null),
	...overrides
});
const withTuple = (edit) => {
	const copy = structuredClone(pkg);
	edit(copy.installTuple, copy);
	return copy;
};
const withTrainRecords = (edit) => {
	const copy = structuredClone(trainRecords);
	edit(copy);
	return copy;
};

describe('this release declares its tuple', () => {
	const label = 'installTuple svelte-adapter-uws@' + pkg.version;

	it('passes the gate as shipped, bound to schema v2 and adapter-only facts', () => {
		expect(validateInstallTuple(pkg, context())).toEqual([]);
		const current = rows.find((row) => row.current === 'true');
		expect(pkg.installTuple.schemaVersion).toBe(2);
		expect(pkg.installTuple.wireProtocol).toBe(wireProtocol);
		expect(String(pkg.installTuple.wireProtocol)).toBe(current.wire_protocol);
		expect('siblings' in pkg.installTuple).toBe(false);
		expect('published' in pkg.installTuple).toBe(false);
	});

	it('refuses siblings, published, legacy schemaVersion 1, or wireProtocol mismatches on shipped manifests', () => {
		expect(validateInstallTuple(withTuple((t) => { t.siblings = { 'svelte-realtime': '0.6.0-next.99', 'svelte-adapter-uws-extensions': '0.6.0-next.99' }; }), context()).join('\n'))
			.toContain('unexpected siblings');
		expect(validateInstallTuple(withTuple((t) => { t.published = []; }), context()).join('\n'))
			.toContain('unexpected published');
		expect(validateInstallTuple(withTuple((t) => { t.schemaVersion = 1; }), context()).join('\n'))
			.toContain('unsupported schemaVersion (expected 2)');
		expect(validateInstallTuple(withTuple((t) => { t.wireProtocol = wireProtocol + 1; }), context()).join('\n'))
			.toContain('wireProtocol ' + (wireProtocol + 1) + ' disagrees with protocol schema revision ' + wireProtocol);
		expect(validateInstallTuple(withTuple((t) => { t.wireProtocol = 0; }), detached()).join('\n'))
			.toContain('wireProtocol must be a positive integer');
	});

	// A copy whose adapter declares these ranges and whose tuple advertises
	// exactly them, whatever the shipped tuple records.
	const OWN = { node: '>=22.0.0', '@sveltejs/kit': '^2.0.0 || ^3.0.0', svelte: '^4.0.0 || ^5.0.0' };
	const built = (kitRange) => [lockedKit, kit3Pin].filter((version) => satisfies(version, kitRange));
	const declaring = (edit = () => {}) => withTuple((t, copy) => {
		copy.engines.node = OWN.node;
		copy.peerDependencies['@sveltejs/kit'] = OWN['@sveltejs/kit'];
		copy.peerDependencies.svelte = OWN.svelte;
		t.requires = { ...OWN };
		edit(t, copy);
		if (!Object.hasOwn(t, 'tested')) t.tested = { '@sveltejs/kit': built(t.requires['@sveltejs/kit']) };
	});
	const requiring = (name, advertised, edit = () => {}) => declaring((t, copy) => {
		delete t.tested;
		t.requires[name] = advertised;
		edit(t, copy);
	});
	const notOwn = (name, advertised, own = OWN[name]) => label + ': requires ' + name + ' ' + advertised + ' is not what svelte-adapter-uws declares (' + own +
		'); spell it as the adapter declares it';

	it('refuses tested SvelteKit versions outside requires or outside what the gate builds, and a built version left out', () => {
		expect(validateInstallTuple(declaring(), detached())).toEqual([]);
		expect(validateInstallTuple(declaring((t) => { t.requires['@sveltejs/kit'] = '^2.0.0'; t.tested = { '@sveltejs/kit': [lockedKit, kit3Pin] }; }), detached()).join('\n'))
			.toContain('tested @sveltejs/kit ' + kit3Pin + ' is outside requires ^2.0.0');
		expect(validateInstallTuple(declaring((t) => { t.tested = { '@sveltejs/kit': ['2.70.1'] }; }), detached()).join('\n'))
			.toContain('tested @sveltejs/kit 2.70.1 is not a version the release gate builds against');
		// Every version the gate builds inside requires is listed.
		expect(validateInstallTuple(declaring((t) => { t.tested = { '@sveltejs/kit': [lockedKit] }; }), detached()))
			.toEqual([label + ': tested @sveltejs/kit omits ' + kit3Pin + ', which requires accepts and the release gate builds against']);
		// A checkout without the lockfile or the fixture pin has nothing to compare.
		expect(validateInstallTuple(declaring((t) => { t.tested = { '@sveltejs/kit': [lockedKit] }; }), detached({ sveltekit: undefined }))).toEqual([]);
	});

	it('holds requires to the adapter\'s own declaration, spelled the same way', () => {
		// SvelteKit 2 only, beside a peer range that also admits 3.
		expect(validateInstallTuple(requiring('@sveltejs/kit', '^2.0.0'), detached())).toEqual([notOwn('@sveltejs/kit', '^2.0.0')]);
		expect(validateInstallTuple(requiring('node', '>=24.0.0'), detached())).toEqual([notOwn('node', '>=24.0.0')]);
		expect(validateInstallTuple(requiring('svelte', '^5.0.0'), detached())).toEqual([notOwn('svelte', '^5.0.0')]);
		// Spacing and the order of the alternatives are not part of the spelling.
		expect(validateInstallTuple(requiring('@sveltejs/kit', '  ^3.0.0 || ^2.0.0  '), detached())).toEqual([]);
		expect(validateInstallTuple(requiring('@sveltejs/kit', '^2.0.0  ||  ^3.0.0'), detached())).toEqual([]);
		expect(validateInstallTuple(requiring('@sveltejs/kit', '^2.0.0||^3.0.0'), detached())).toEqual([]);
		expect(validateInstallTuple(requiring('@sveltejs/kit', '>=2.0.0  <4.0.0', (t, copy) => { copy.peerDependencies['@sveltejs/kit'] = '>=2.0.0 <4.0.0'; }), detached())).toEqual([]);
		// The same versions spelled as a span are still not the adapter's declaration, either way round.
		expect(validateInstallTuple(requiring('@sveltejs/kit', '>=2.0.0 <4.0.0'), detached())).toContain(notOwn('@sveltejs/kit', '>=2.0.0 <4.0.0'));
		expect(validateInstallTuple(requiring('@sveltejs/kit', '^2.0.0 || ^3.0.0', (t, copy) => { copy.peerDependencies['@sveltejs/kit'] = '>=2.0.0 <4.0.0'; }), detached()))
			.toEqual([notOwn('@sveltejs/kit', '^2.0.0 || ^3.0.0', '>=2.0.0 <4.0.0')]);
		expect(validateInstallTuple(requiring('node', '>=22'), detached())).toEqual([notOwn('node', '>=22')]);
		// A wider range is refused here as well as by the graph.
		expect(validateInstallTuple(requiring('@sveltejs/kit', '^2.0.0 || ^3.0.0 || ^4.0.0'), detached()))
			.toContain(notOwn('@sveltejs/kit', '^2.0.0 || ^3.0.0 || ^4.0.0'));
	});

	it('refuses a prerequisite the adapter declares no valid range for', () => {
		const undeclared = (name, shown) => label + ': svelte-adapter-uws declares no valid range for ' + name + ' (its ' + (name === 'node' ? 'engines.node' : 'peer range') + ' is ' + shown + '), so requires ' + name + ' has nothing to match';
		expect(validateInstallTuple(declaring((t, copy) => { copy.peerDependencies['@sveltejs/kit'] = OWN['@sveltejs/kit'] + ' '; }), detached()))
			.toEqual([]);
		expect(validateInstallTuple(declaring((t, copy) => { copy.peerDependencies.svelte = ''; }), detached())).toEqual([undeclared('svelte', '""')]);
		expect(validateInstallTuple(declaring((t, copy) => { delete copy.peerDependencies['@sveltejs/kit']; }), detached())).toEqual([undeclared('@sveltejs/kit', 'missing')]);
		expect(validateInstallTuple(declaring((t, copy) => { delete copy.engines.node; }), detached())).toEqual([undeclared('node', 'missing')]);
		expect(validateInstallTuple(declaring((t, copy) => { copy.engines.node = 'twenty-two'; }), detached())).toEqual([undeclared('node', '"twenty-two"')]);
	});

	it('refuses an extra prerequisite exception', () => {
		const bad = declaring((tuple) => { tuple.narrowed = { node: 'use a newer Node' }; });
		expect(validateInstallTuple(bad, detached()).join('\n')).toContain('unexpected narrowed');
	});

	it('refuses invalid or missing adapter declarations on the registry path', () => {
		const packuments = {
			'svelte-adapter-uws': { versions: {} },
			'svelte-realtime': { versions: {} },
			'svelte-adapter-uws-extensions': { versions: {} }
		};
		for (const edit of [
			(_tuple, copy) => { copy.engines.node = 'twenty-two'; },
			(_tuple, copy) => { delete copy.peerDependencies['@sveltejs/kit']; }
		]) {
			const { errors } = validateInstallTupleAgainstRegistry(declaring(edit), packuments, readReport);
			expect(errors.join('\n')).toContain(label + ': svelte-adapter-uws declares no valid range');
		}
	});

	it('closes the peer graph against sibling manifests under npm semantics', () => {
		const siblings = {
			'svelte-realtime': { name: 'svelte-realtime', version: '0.6.0-next.91', engines: { node: '>=22.0.0' }, peerDependencies: { '@sveltejs/kit': '^2.0.0 || ^3.0.0', svelte: '^4.0.0 || ^5.0.0', 'svelte-adapter-uws': '^0.6.0-next.96' } },
			'svelte-adapter-uws-extensions': { name: 'svelte-adapter-uws-extensions', version: '0.6.0-next.64', engines: { node: '>=22.0.0' }, peerDependencies: { 'svelte-adapter-uws': '>=0.6.0-next.96' } }
		};
		const members = (overrides = {}) => [
			adapterMember(pkg),
			siblingMember({ ...siblings['svelte-realtime'], ...overrides['svelte-realtime'] }),
			siblingMember({ ...siblings['svelte-adapter-uws-extensions'], ...overrides['svelte-adapter-uws-extensions'] })
		];
		expect(tupleGraphErrors(members(), pkg.installTuple.requires, label)).toEqual([]);
		// npm's peer check takes no implicit prereleases: >=0.5.8 refuses 0.6.0-next.98.
		expect(tupleGraphErrors(members({ 'svelte-adapter-uws-extensions': { peerDependencies: { 'svelte-adapter-uws': '>=0.5.8' } } }), pkg.installTuple.requires, label).join('\n'))
			.toContain('svelte-adapter-uws-extensions@0.6.0-next.64 peer svelte-adapter-uws >=0.5.8 does not accept svelte-adapter-uws@' + pkg.version);
		// Two members naming one third-party peer must leave a common version.
		expect(tupleGraphErrors(members({ 'svelte-realtime': { peerDependencies: { ...siblings['svelte-realtime'].peerDependencies, ws: '^9.0.0' } } }), pkg.installTuple.requires, label).join('\n'))
			.toContain('svelte-adapter-uws and svelte-realtime accept no common ws (^8.0.0 vs ^9.0.0)');
		// requires may not be wider than a sibling's declaration.
		expect(tupleGraphErrors(members({ 'svelte-realtime': { peerDependencies: { ...siblings['svelte-realtime'].peerDependencies, '@sveltejs/kit': '^2.0.0' } } }), OWN, label).join('\n'))
			.toContain('requires @sveltejs/kit ' + OWN['@sveltejs/kit'] + ' is wider than svelte-realtime accepts (^2.0.0)');
	});
});

describe('published train records (dev-side docs/train-records.json)', () => {
	const recordContext = (edit) => context({ trainRecords: withTrainRecords((doc) => edit(doc.records[0], doc)) });

	it('refuse a qualification date in the future or other than the newest report', () => {
		expect(validateInstallTuple(pkg, recordContext((r) => { r.qualification.verifiedAt = '2099-01-01'; })).join('\n'))
			.toContain('qualification verifiedAt 2099-01-01 is in the future');
		expect(validateInstallTuple(pkg, recordContext((r) => { r.qualification.verifiedAt = '2026-10-29'; })).join('\n'))
			.toContain('verifiedAt 2026-10-29 is not the date of its newest report');
	});

	it('refuse a record without a published identity, without reports, or with a tested version no report installed', () => {
		expect(validateInstallTuple(pkg, recordContext((r) => { r.adapter = '0.5.99'; })).join('\n')).toContain('has no published release identity');
		expect(validateInstallTuple(pkg, recordContext((r) => { r.qualification.reports = []; })).join('\n')).toContain('needs at least one qualification report');
		expect(validateInstallTuple(pkg, recordContext((r) => { r.qualification.reports = r.qualification.reports.filter((path) => !path.includes('kit3')); })).join('\n'))
			.toContain('no linux-x64 report installed tested @sveltejs/kit 3.0.1');
		expect(validateInstallTuple(pkg, recordContext((r) => { r.qualification.reports = ['docs/qualification/0.5.12/missing.json']; })).join('\n'))
			.toContain('is missing');
		expect(validateTrainRecords({ schemaVersion: 99, records: [] }, context()).join('\n')).toContain('unsupported schemaVersion 99');
	});

	it('hold each legacy report to the exact tuple, strict peers, a clean graph, the native addon and every export', () => {
		const target = trainRecords.records[0];
		const report = JSON.parse(readReport(target.qualification.reports[0]));
		expect(qualificationReportErrors(report, target, 'r')).toEqual([]);
		const broken = (edit) => { const copy = structuredClone(report); edit(copy); return qualificationReportErrors(copy, target, 'r'); };
		expect(broken((r) => { r.dependencies['svelte-realtime'] = '0.5.15'; })).toContain('r: installed svelte-realtime@0.5.15');
		expect(broken((r) => { r.strictPeerDeps = false; })).toContain('r: install did not use strict peers');
		expect(broken((r) => { r.ls.problems = ['invalid: ws']; })).toContain('r: the install graph did not qualify');
		expect(broken((r) => { r.preflight.status = 1; })).toContain('r: the native addon did not load');
		expect(broken((r) => { r.imports['svelte-realtime/client'] = 'FAIL'; })).toContain('r: not every export imported');
		expect(broken((r) => { r.platform = ['linux-x64']; })).toContain('r: unknown platform');
	});

	it('validates joint pre-publish train qualification reports against all three integrities', () => {
		const sha = (ch) => ch.repeat(40);
		const sri = (tag) => 'sha512-' + Buffer.from(tag).toString('base64');
		const expectedPackages = [
			{ name: PUBLISH_ORDER[0], version: '0.6.0-next.98', commit: sha('a'), integrity: sri('adapter-bytes') },
			{ name: PUBLISH_ORDER[1], version: '0.6.0-next.70', commit: sha('b'), integrity: sri('extensions-bytes') },
			{ name: PUBLISH_ORDER[2], version: '0.6.0-next.95', commit: sha('c'), integrity: sri('realtime-bytes') }
		];
		const good = {
			schemaVersion: TRAIN_QUALIFICATION_SCHEMA,
			ok: true,
			platform: 'linux-x64',
			node: 'v22.20.0',
			commit: sha('a'),
			packages: structuredClone(expectedPackages),
			scenarios: [
				{ name: 'peer-closure', status: 'passed', passed: 3, failed: 0, skipped: 0, failedTitles: [] },
				{ name: 'runtime-smoke', status: 'passed', passed: 5, failed: 0, skipped: 0, failedTitles: [] }
			],
			extraFutureField: 'ignored'
		};
		expect(trainQualificationReportErrors(good, expectedPackages, 'q')).toEqual([]);
		const arrayPlatform = structuredClone(good);
		arrayPlatform.platform = ['linux-x64'];
		expect(trainQualificationReportErrors(arrayPlatform, expectedPackages, 'q').join('\n'))
			.toContain('unknown platform');
		const badIntegrity = structuredClone(good);
		badIntegrity.packages[2].integrity = sri('different-realtime-bytes');
		expect(trainQualificationReportErrors(badIntegrity, expectedPackages, 'q').join('\n'))
			.toContain('does not match expected');
		const skippedScenario = structuredClone(good);
		skippedScenario.scenarios[1] = { name: 'runtime-smoke', status: 'skipped', passed: 0, failed: 0, skipped: 1, failedTitles: [] };
		expect(trainQualificationReportErrors(skippedScenario, expectedPackages, 'q').join('\n'))
			.toContain('scenario did not pass cleanly');
		const unknownSchema = structuredClone(good);
		unknownSchema.schemaVersion = 99;
		expect(trainQualificationReportErrors(unknownSchema, expectedPackages, 'q').join('\n'))
			.toContain('unsupported train qualification report schemaVersion');
	});
});

describe('resolving the tuple for a dist-tag', () => {
	const manifest = (name, version, peers, extra = {}) => ({ name, version, engines: { node: '>=22.0.0' }, peerDependencies: peers, ...extra });
	const adapterManifest = (version, extra) => manifest('svelte-adapter-uws', version, { '@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0' }, {
		optionalDependencies: { 'uWebSockets.js': 'github:uNetworking/uWebSockets.js#v20.69.0' }, ...extra
	});
	const ownTuple = (realtime, extensions, published = []) => ({
		installTuple: {
			schemaVersion: 1,
			siblings: { 'svelte-realtime': realtime, 'svelte-adapter-uws-extensions': extensions },
			requires: { node: '>=22.0.0', '@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0' },
			tested: { '@sveltejs/kit': ['2.70.2'] },
			published
		}
	});
	const legacyRecord = {
		adapter: '1.0.0-next.1',
		siblings: { 'svelte-realtime': '1.0.0-next.1', 'svelte-adapter-uws-extensions': '1.0.0-next.1' },
		native: 'github:uNetworking/uWebSockets.js#v20.69.0',
		node: '>=22.0.0',
		requires: { node: '>=22.0.0', '@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0' },
		tested: { '@sveltejs/kit': ['2.70.2'] },
		preflight: null,
		qualification: { verifiedAt: '2026-10-30', reports: ['docs/qualification/1.0.0-next.1/linux-x64-kit2.70.2.json'] }
	};
	const registry = () => ({
		'svelte-adapter-uws': {
			'dist-tags': { next: '1.0.0-next.2' },
			versions: {
				'1.0.0-next.1': adapterManifest('1.0.0-next.1'),
				'1.0.0-next.2': adapterManifest('1.0.0-next.2', ownTuple('1.0.0-next.2', '1.0.0-next.2', [legacyRecord]))
			}
		},
		'svelte-realtime': { versions: {
			'1.0.0-next.1': manifest('svelte-realtime', '1.0.0-next.1', { 'svelte-adapter-uws': '^1.0.0-next.1', '@sveltejs/kit': '^2.0.0' }),
			'1.0.0-next.2': manifest('svelte-realtime', '1.0.0-next.2', { 'svelte-adapter-uws': '^1.0.0-next.2', '@sveltejs/kit': '^2.0.0' })
		} },
		'svelte-adapter-uws-extensions': { versions: {
			'1.0.0-next.1': manifest('svelte-adapter-uws-extensions', '1.0.0-next.1', { 'svelte-adapter-uws': '>=1.0.0-next.1' }),
			'1.0.0-next.2': manifest('svelte-adapter-uws-extensions', '1.0.0-next.2', { 'svelte-adapter-uws': '>=1.0.0-next.2' })
		} }
	});

	it('returns the tuple the version on the dist-tag declares', () => {
		const resolved = resolveInstallTuple('next', registry());
		expect(resolved).toMatchObject({
			packages: { 'svelte-adapter-uws': '1.0.0-next.2', 'svelte-realtime': '1.0.0-next.2', 'svelte-adapter-uws-extensions': '1.0.0-next.2' },
			native: 'github:uNetworking/uWebSockets.js#v20.69.0',
			requires: { '@sveltejs/kit': '^2.0.0' },
			preflight: null,
			source: 'release',
			skipped: []
		});
	});

	it('derives bundled native transport from the selected manifest without changing its acquisition identity', () => {
		const packuments = registry();
		const selected = packuments['svelte-adapter-uws'].versions['1.0.0-next.2'];
		selected.bundleDependencies = ['uWebSockets.js'];
		const bundled = resolveInstallTuple('next', packuments);
		expect(bundled.bundledNative).toBe(true);
		expect(bundled.native).toBe(selected.optionalDependencies['uWebSockets.js']);
		const tuple = { ...bundled, adapter: bundled.packages['svelte-adapter-uws'], siblings: {} };
		expect(qualificationDependencies(tuple, '2.70.2')).not.toHaveProperty('uWebSockets.js');
		delete selected.bundleDependencies;
		const unbundled = resolveInstallTuple('next', packuments);
		expect(unbundled).not.toHaveProperty('bundledNative');
		expect(qualificationDependencies({ ...tuple, bundledNative: undefined }, '2.70.2')['uWebSockets.js']).toBe(unbundled.native);
		for (const declaration of [true, ['uWebSockets.js']]) expect(bundlesNative({ bundleDependencies: declaration })).toBe(true);
		expect(bundlesNative({ bundledDependencies: ['uWebSockets.js'] })).toBe(true);
		expect(bundlesNative({ bundleDependencies: ['unrelated'] })).toBe(false);
	});

	it('walks back to the last complete tuple while a named sibling is unpublished', () => {
		const packuments = registry();
		delete packuments['svelte-realtime'].versions['1.0.0-next.2'];
		const resolved = resolveInstallTuple('next', packuments);
		expect(resolved.packages['svelte-adapter-uws']).toBe('1.0.0-next.1');
		expect(resolved.source).toBe('record');
		expect(resolved.skipped).toEqual([{ version: '1.0.0-next.2', reason: 'svelte-realtime@1.0.0-next.2 is not published' }]);
	});

	it('skips a version whose peer graph does not close under npm semantics', () => {
		const packuments = registry();
		packuments['svelte-adapter-uws-extensions'].versions['1.0.0-next.2'].peerDependencies['svelte-adapter-uws'] = '>=0.9.0';
		const resolved = resolveInstallTuple('next', packuments);
		expect(resolved.packages['svelte-adapter-uws']).toBe('1.0.0-next.1');
		expect(resolved.skipped[0].reason).toMatch(/peer svelte-adapter-uws >=0\.9\.0 does not accept svelte-adapter-uws@1\.0\.0-next\.2/);
	});

	it('refuses when nothing on the channel is complete, or the channel is unknown', () => {
		const packuments = registry();
		delete packuments['svelte-realtime'].versions['1.0.0-next.2'];
		delete packuments['svelte-realtime'].versions['1.0.0-next.1'];
		expect(() => resolveInstallTuple('next', packuments)).toThrow(/no installable next tuple/);
		expect(() => resolveInstallTuple('latest', registry())).toThrow(/has no latest dist-tag/);
		expect(() => resolveInstallTuple('beta', registry())).toThrow(TypeError);
	});

	it('skips a deprecated adapter or sibling version and says why', () => {
		const adapterDeprecated = registry();
		adapterDeprecated['svelte-adapter-uws'].versions['1.0.0-next.2'].deprecated = 'broken resume';
		const first = resolveInstallTuple('next', adapterDeprecated);
		expect(first.packages['svelte-adapter-uws']).toBe('1.0.0-next.1');
		expect(first.skipped).toEqual([{ version: '1.0.0-next.2', reason: 'deprecated: broken resume' }]);
		const siblingDeprecated = registry();
		siblingDeprecated['svelte-realtime'].versions['1.0.0-next.2'].deprecated = 'use next.3';
		expect(resolveInstallTuple('next', siblingDeprecated).skipped).toEqual([{ version: '1.0.0-next.2', reason: 'svelte-realtime@1.0.0-next.2 is deprecated: use next.3' }]);
	});

	it('fails loudly when the tagged version declares no tuple and no record covers it', () => {
		const packuments = registry();
		packuments['svelte-adapter-uws'].versions['1.0.0-next.3'] = adapterManifest('1.0.0-next.3');
		packuments['svelte-adapter-uws']['dist-tags'].next = '1.0.0-next.3';
		expect(() => resolveInstallTuple('next', packuments)).toThrow('svelte-adapter-uws@1.0.0-next.3, which next names, declares no installTuple and no train record covers it. Every release that moves a channel tag must declare installTuple');
	});

	it('refuses a tuple whose shape is wrong: loudly on the tag, as a skip below it', () => {
		const packuments = registry();
		packuments['svelte-adapter-uws'].versions['1.0.0-next.2'].installTuple.siblings['svelte-realtime'] = '1.0.0';
		expect(() => resolveInstallTuple('next', packuments)).toThrow(/declares an invalid tuple: .*crosses stable and prerelease/);
		const older = registry();
		older['svelte-adapter-uws'].versions['1.0.0-next.3'] = adapterManifest('1.0.0-next.3', ownTuple('1.0.0-next.3', '1.0.0-next.3'));
		older['svelte-adapter-uws'].versions['1.0.0-next.2'].installTuple.siblings['svelte-realtime'] = '^1.0.0-next.2';
		older['svelte-adapter-uws']['dist-tags'].next = '1.0.0-next.3';
		const resolved = resolveInstallTuple('next', older);
		expect(resolved.packages['svelte-adapter-uws']).toBe('1.0.0-next.1');
		expect(resolved.skipped[0]).toEqual({ version: '1.0.0-next.3', reason: 'svelte-realtime@1.0.0-next.3 is not published' });
		expect(resolved.skipped[1].version).toBe('1.0.0-next.2');
		expect(resolved.skipped[1].reason).toMatch(/^invalid tuple: .*must be an exact version/);
	});

	it('resolves schemaVersion 2 releases via dev-side train records or pure-registry sibling peer closure', () => {
		const v2Tuple = {
			installTuple: {
				schemaVersion: 2,
				wireProtocol: 1,
				requires: { node: '>=22.0.0', '@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0' },
				tested: { '@sveltejs/kit': ['2.70.2'] }
			}
		};
		const packuments = {
			'svelte-adapter-uws': {
				'dist-tags': { next: '1.0.0-next.3' },
				versions: {
					'1.0.0-next.1': adapterManifest('1.0.0-next.1'),
					'1.0.0-next.2': adapterManifest('1.0.0-next.2', ownTuple('1.0.0-next.2', '1.0.0-next.2', [legacyRecord])),
					'1.0.0-next.3': adapterManifest('1.0.0-next.3', v2Tuple)
				}
			},
			'svelte-realtime': {
				'dist-tags': { next: '1.0.0-next.3' },
				versions: {
					'1.0.0-next.1': manifest('svelte-realtime', '1.0.0-next.1', { 'svelte-adapter-uws': '^1.0.0-next.1', '@sveltejs/kit': '^2.0.0' }),
					'1.0.0-next.2': manifest('svelte-realtime', '1.0.0-next.2', { 'svelte-adapter-uws': '^1.0.0-next.2', '@sveltejs/kit': '^2.0.0' }),
					'1.0.0-next.3': manifest('svelte-realtime', '1.0.0-next.3', { 'svelte-adapter-uws': '^1.0.0-next.3', '@sveltejs/kit': '^2.0.0' }),
					'1.0.0-next.4': manifest('svelte-realtime', '1.0.0-next.4', { 'svelte-adapter-uws': '^1.0.0-next.3', '@sveltejs/kit': '^2.0.0' }, { deprecated: 'recalled' })
				}
			},
			'svelte-adapter-uws-extensions': {
				'dist-tags': { next: '1.0.0-next.3' },
				versions: {
					'1.0.0-next.1': manifest('svelte-adapter-uws-extensions', '1.0.0-next.1', { 'svelte-adapter-uws': '>=1.0.0-next.1' }),
					'1.0.0-next.2': manifest('svelte-adapter-uws-extensions', '1.0.0-next.2', { 'svelte-adapter-uws': '>=1.0.0-next.2' }),
					'1.0.0-next.3': manifest('svelte-adapter-uws-extensions', '1.0.0-next.3', { 'svelte-adapter-uws': '>=1.0.0-next.3' })
				}
			}
		};
		// Without dev-side train records: resolves v2 against live registry sibling peer closure, skipping deprecated next.4.
		const viaRegistry = resolveInstallTuple('next', packuments);
		expect(viaRegistry).toMatchObject({
			packages: { 'svelte-adapter-uws': '1.0.0-next.3', 'svelte-realtime': '1.0.0-next.3', 'svelte-adapter-uws-extensions': '1.0.0-next.3' },
			wireProtocol: 1,
			source: 'release',
			skipped: []
		});
		// With a dev-side train record matching 1.0.0-next.3: resolves deterministically via that record.
		const trainRecord = {
			adapter: '1.0.0-next.3',
			siblings: { 'svelte-realtime': '1.0.0-next.3', 'svelte-adapter-uws-extensions': '1.0.0-next.3' },
			wireProtocol: 1,
			native: 'github:uNetworking/uWebSockets.js#v20.69.0',
			node: '>=22.0.0',
			requires: { node: '>=22.0.0', '@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0' },
			tested: { '@sveltejs/kit': ['2.70.2'] },
			preflight: null,
			qualification: { verifiedAt: '2026-10-30', reports: ['docs/qualification/1.0.0-next.3/train.json'] }
		};
		const viaRecord = resolveInstallTuple('next', packuments, { trainRecords: { schemaVersion: 1, records: [trainRecord] } });
		expect(viaRecord).toMatchObject({
			packages: { 'svelte-adapter-uws': '1.0.0-next.3', 'svelte-realtime': '1.0.0-next.3', 'svelte-adapter-uws-extensions': '1.0.0-next.3' },
			source: 'record',
			skipped: []
		});
		// When no published sibling accepts 1.0.0-next.3, v2 walks back cleanly to schema v1 1.0.0-next.2.
		const incompatible = structuredClone(packuments);
		delete incompatible['svelte-realtime'].versions['1.0.0-next.3'];
		delete incompatible['svelte-realtime'].versions['1.0.0-next.4'];
		incompatible['svelte-realtime'].versions['1.0.0-next.1'].peerDependencies['svelte-adapter-uws'] = '1.0.0-next.1';
		incompatible['svelte-realtime'].versions['1.0.0-next.2'].peerDependencies['svelte-adapter-uws'] = '1.0.0-next.2';
		const walkedBack = resolveInstallTuple('next', incompatible);
		expect(walkedBack.packages['svelte-adapter-uws']).toBe('1.0.0-next.2');
		expect(walkedBack.skipped[0].version).toBe('1.0.0-next.3');
	});

	it('enforces quarantine dist-tag boundary, prerelease track isolation, stability isolation, and non-empty peer ranges for v2 resolution', () => {
		const v2Tuple = {
			installTuple: {
				schemaVersion: 2,
				wireProtocol: 1,
				requires: { node: '>=22.0.0', '@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0' },
				tested: { '@sveltejs/kit': ['2.70.2'] }
			}
		};
		// 1. Quarantined candidate above sibling's `next` dist-tag must NEVER be selected even when `next` is deprecated/incompatible.
		const quarantined = {
			'svelte-adapter-uws': {
				'dist-tags': { next: '0.6.0-next.98' },
				versions: {
					'0.6.0-next.97': adapterManifest('0.6.0-next.97', ownTuple('0.6.0-next.92', '0.6.0-next.65')),
					'0.6.0-next.98': adapterManifest('0.6.0-next.98', v2Tuple)
				}
			},
			'svelte-realtime': {
				'dist-tags': { next: '0.6.0-next.92', candidate: '0.6.0-next.93' },
				versions: {
					'0.6.0-next.92': manifest('svelte-realtime', '0.6.0-next.92', { 'svelte-adapter-uws': '0.6.0-next.97', '@sveltejs/kit': '^2.0.0' }),
					'0.6.0-next.93': manifest('svelte-realtime', '0.6.0-next.93', { 'svelte-adapter-uws': '^0.6.0-next.98', '@sveltejs/kit': '^2.0.0' })
				}
			},
			'svelte-adapter-uws-extensions': {
				'dist-tags': { next: '0.6.0-next.65', candidate: '0.6.0-next.66' },
				versions: {
					'0.6.0-next.65': manifest('svelte-adapter-uws-extensions', '0.6.0-next.65', { 'svelte-adapter-uws': '>=0.6.0-next.97' }),
					'0.6.0-next.66': manifest('svelte-adapter-uws-extensions', '0.6.0-next.66', { 'svelte-adapter-uws': '>=0.6.0-next.98' })
				}
			}
		};
		const resolvedQuarantine = resolveInstallTuple('next', quarantined);
		expect(resolvedQuarantine.packages).toEqual({
			'svelte-adapter-uws': '0.6.0-next.97',
			'svelte-realtime': '0.6.0-next.92',
			'svelte-adapter-uws-extensions': '0.6.0-next.65'
		});
		expect(resolvedQuarantine.skipped[0].version).toBe('0.6.0-next.98');

		// 2. Sibling missing the channel dist-tag fails closed rather than bypassing quarantine.
		const noDistTag = structuredClone(quarantined);
		delete noDistTag['svelte-realtime']['dist-tags'].next;
		expect(resolveInstallTuple('next', noDistTag).skipped[0].reason)
			.toContain('svelte-realtime has no next dist-tag');

		// 3. Prerelease track isolation: 0.6.0-rc.1 (or 0.6.0-alpha.1) must NOT mix into 0.6.0-next.98.
		const mixedTracks = structuredClone(quarantined);
		delete mixedTracks['svelte-realtime'].versions['0.6.0-next.93'];
		mixedTracks['svelte-realtime']['dist-tags'].next = '0.6.0-rc.1';
		mixedTracks['svelte-realtime'].versions['0.6.0-rc.1'] = manifest('svelte-realtime', '0.6.0-rc.1', { 'svelte-adapter-uws': '>=0.6.0-next.98', '@sveltejs/kit': '^2.0.0' });
		mixedTracks['svelte-realtime'].versions['0.6.0-alpha.1'] = manifest('svelte-realtime', '0.6.0-alpha.1', { 'svelte-adapter-uws': '>=0.6.0-next.98', '@sveltejs/kit': '^2.0.0' });
		mixedTracks['svelte-adapter-uws-extensions']['dist-tags'].next = '0.6.0-next.66';
		const trackResolved = resolveInstallTuple('next', mixedTracks);
		expect(trackResolved.packages['svelte-adapter-uws']).toBe('0.6.0-next.97');
		expect(trackResolved.packages['svelte-realtime']).toBe('0.6.0-next.92');

		// 4. Stability class isolation: stable 0.6.0 must NOT mix with prerelease 0.6.0-next.99.
		const stablePackuments = {
			'svelte-adapter-uws': {
				'dist-tags': { latest: '0.6.0' },
				versions: { '0.6.0': adapterManifest('0.6.0', v2Tuple) }
			},
			'svelte-realtime': {
				'dist-tags': { latest: '0.6.0' },
				versions: { '0.6.0-next.99': manifest('svelte-realtime', '0.6.0-next.99', { 'svelte-adapter-uws': '>=0.6.0', '@sveltejs/kit': '^2.0.0' }) }
			},
			'svelte-adapter-uws-extensions': {
				'dist-tags': { latest: '0.6.0' },
				versions: { '0.6.0': manifest('svelte-adapter-uws-extensions', '0.6.0', { 'svelte-adapter-uws': '>=0.6.0' }) }
			}
		};
		expect(() => resolveInstallTuple('latest', stablePackuments)).toThrow(/no installable latest tuple/);

		// 5. Empty "" peer ranges are rejected both in v2 sibling selection and in tupleGraphErrors.
		const emptyPeer = structuredClone(quarantined);
		emptyPeer['svelte-realtime']['dist-tags'].next = '0.6.0-next.93';
		emptyPeer['svelte-realtime'].versions['0.6.0-next.93'].peerDependencies['svelte-adapter-uws'] = '';
		const emptyResolved = resolveInstallTuple('next', emptyPeer);
		expect(emptyResolved.packages['svelte-adapter-uws']).toBe('0.6.0-next.97');
		expect(tupleGraphErrors([
			adapterMember(adapterManifest('0.6.0-next.98', v2Tuple)),
			siblingMember(manifest('svelte-realtime', '0.6.0-next.93', { 'svelte-adapter-uws': '', '@sveltejs/kit': '^2.0.0' })),
			siblingMember(manifest('svelte-adapter-uws-extensions', '0.6.0-next.66', { 'svelte-adapter-uws': '>=0.6.0-next.98', ws: '' }))
		], v2Tuple.installTuple.requires, 'empty-peer').join('\n')).toMatch(/declares peer svelte-adapter-uws ""[\s\S]*declares ws ""/);
	});

	it('fails loudly on a schemaVersion it does not read, and on a missing packument', () => {
		const packuments = registry();
		packuments['svelte-adapter-uws'].versions['1.0.0-next.2'].installTuple.schemaVersion = 3;
		expect(() => resolveInstallTuple('next', packuments)).toThrow(/declares installTuple schemaVersion 3, which this resolver does not read/);
		const partial = registry();
		delete partial['svelte-adapter-uws-extensions'];
		expect(() => resolveInstallTuple('next', partial)).toThrow('the registry packument of svelte-adapter-uws-extensions is missing');
	});

	it('bounds each registry fetch and names what timed out', async () => {
		const hanging = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
		await expect(fetchPackuments(hanging, 50)).rejects.toThrow('fetching the svelte-adapter-uws packument from https://registry.npmjs.org/ failed after 50 ms');
	});

	it('answers this repository\'s channels from dev-side train records and v2 peer closure once this release joins the registry', () => {
		// The shape check-compatibility --registry builds: historical versions
		// without installTuple resolve from docs/train-records.json; this v2
		// release resolves against compatible published siblings.
		const packuments = {
			'svelte-adapter-uws': { 'dist-tags': { latest: '0.5.12', next: '0.6.0-next.96' }, versions: {
				'0.5.12': { name: 'svelte-adapter-uws', version: '0.5.12', engines: { node: '>=22.0.0' }, peerDependencies: { '@sveltejs/kit': '^2.0.0 || ^3.0.0', svelte: '^4.0.0 || ^5.0.0', ws: '^8.0.0' }, optionalDependencies: { 'uWebSockets.js': 'github:uNetworking/uWebSockets.js#v20.69.0' } },
				'0.6.0-next.96': { name: 'svelte-adapter-uws', version: '0.6.0-next.96', engines: { node: '>=22.0.0' }, peerDependencies: pkg.peerDependencies, optionalDependencies: pkg.optionalDependencies, bin: pkg.bin },
				[pkg.version]: pkg
			} },
			'svelte-realtime': { 'dist-tags': { latest: '0.5.16', next: '0.6.0-next.92' }, versions: {
				'0.5.16': { name: 'svelte-realtime', version: '0.5.16', engines: { node: '>=22.0.0' }, peerDependencies: { '@sveltejs/kit': '^2.0.0 || ^3.0.0', svelte: '^4.0.0 || ^5.0.0', 'svelte-adapter-uws': '^0.5.11' } },
				'0.6.0-next.91': { name: 'svelte-realtime', version: '0.6.0-next.91', engines: { node: '>=22.0.0' }, peerDependencies: { '@sveltejs/kit': '^2.0.0', svelte: '^4.0.0 || ^5.0.0', 'svelte-adapter-uws': '^0.6.0-next.96' } },
				'0.6.0-next.92': { name: 'svelte-realtime', version: '0.6.0-next.92', engines: { node: '>=22.0.0' }, peerDependencies: { '@sveltejs/kit': '^2.0.0 || ^3.0.0', svelte: '^4.0.0 || ^5.0.0', 'svelte-adapter-uws': '^0.6.0-next.97' } }
			} },
			'svelte-adapter-uws-extensions': { 'dist-tags': { latest: '0.5.11', next: '0.6.0-next.65' }, versions: {
				'0.5.11': { name: 'svelte-adapter-uws-extensions', version: '0.5.11', engines: { node: '>=22.0.0' }, peerDependencies: { 'svelte-adapter-uws': '^0.5.8' } },
				'0.6.0-next.64': { name: 'svelte-adapter-uws-extensions', version: '0.6.0-next.64', engines: { node: '>=22.0.0' }, peerDependencies: { 'svelte-adapter-uws': '>=0.6.0-next.96' } },
				'0.6.0-next.65': { name: 'svelte-adapter-uws-extensions', version: '0.6.0-next.65', engines: { node: '>=22.0.0' }, peerDependencies: { 'svelte-adapter-uws': '>=0.6.0-next.97' } }
			} }
		};
		expect(resolveInstallTuple('latest', packuments, { trainRecords }).packages).toEqual({ 'svelte-adapter-uws': '0.5.12', 'svelte-realtime': '0.5.16', 'svelte-adapter-uws-extensions': '0.5.11' });
		expect(resolveInstallTuple('next', packuments, { trainRecords }).packages['svelte-adapter-uws']).toBe('0.6.0-next.96');
		packuments['svelte-adapter-uws']['dist-tags'].next = pkg.version;
		expect(resolveInstallTuple('next', packuments, { trainRecords })).toMatchObject({ packages: { 'svelte-adapter-uws': pkg.version }, source: 'release', preflight: 'svelte-adapter-uws-preflight' });
	});
});

it('requires every advertised prerequisite to be one a member declares', () => {
	const members = [{ name: 'svelte-adapter-uws', version: '1.0.0', node: '>=22.0.0', peerDependencies: { svelte: '^5.0.0' } }];
	expect(tupleGraphErrors(members, { node: '>=22.0.0', '@sveltejs/kit': '^9.0.0', svelte: '^5.0.0' }, 't'))
		.toEqual(['t: requires @sveltejs/kit names a prerequisite no member declares']);
});

it('verifies dev-side train record registry digests, gitHeads, and joint qualification reports against npm packuments', () => {
	const sha = (ch) => ch.repeat(40);
	const sri = (tag) => 'sha512-' + Buffer.from(tag).toString('base64');
	const pubTime = '2026-11-30T12:00:00.000Z';
	const record = {
		adapter: '0.6.0-next.98',
		siblings: { 'svelte-realtime': '0.6.0-next.95', 'svelte-adapter-uws-extensions': '0.6.0-next.70' },
		wireProtocol: 1,
		native: pkg.optionalDependencies['uWebSockets.js'],
		bundledNative: true,
		node: '>=22.0.0',
		requires: pkg.installTuple.requires,
		tested: pkg.installTuple.tested,
		preflight: 'svelte-adapter-uws-preflight',
		registry: {
			'svelte-adapter-uws': { version: '0.6.0-next.98', commit: sha('a'), integrity: sri('a'), shasum: sha('1'), publishedAt: pubTime },
			'svelte-adapter-uws-extensions': { version: '0.6.0-next.70', commit: sha('b'), integrity: sri('b'), shasum: sha('2'), publishedAt: pubTime },
			'svelte-realtime': { version: '0.6.0-next.95', commit: sha('c'), integrity: sri('c'), shasum: sha('3'), publishedAt: pubTime }
		},
		qualification: {
			verifiedAt: '2026-11-30',
			reports: ['docs/qualification/0.6.0-next.98/train-linux-x64.json']
		}
	};
	const trainReport = {
		schemaVersion: 1,
		ok: true,
		platform: 'linux-x64',
		node: 'v22.20.0',
		commit: sha('a'),
		packages: [
			{ name: 'svelte-adapter-uws', version: '0.6.0-next.98', commit: sha('a'), integrity: sri('a') },
			{ name: 'svelte-adapter-uws-extensions', version: '0.6.0-next.70', commit: sha('b'), integrity: sri('b') },
			{ name: 'svelte-realtime', version: '0.6.0-next.95', commit: sha('c'), integrity: sri('c') }
		],
		scenarios: [{ name: 'joint-train', status: 'passed', passed: 4, failed: 0, skipped: 0, failedTitles: [] }]
	};
	const packuments = {
		'svelte-adapter-uws': {
			time: { '0.6.0-next.98': pubTime },
			versions: { '0.6.0-next.98': { ...structuredClone(pkg), gitHead: sha('a'), dist: { integrity: sri('a'), shasum: sha('1') } } }
		},
		'svelte-adapter-uws-extensions': {
			time: { '0.6.0-next.70': pubTime },
			versions: { '0.6.0-next.70': { name: 'svelte-adapter-uws-extensions', version: '0.6.0-next.70', engines: { node: '>=22.0.0' }, peerDependencies: { 'svelte-adapter-uws': '>=0.6.0-next.98' }, gitHead: sha('b'), dist: { integrity: sri('b'), shasum: sha('2') } } }
		},
		'svelte-realtime': {
			time: { '0.6.0-next.95': pubTime },
			versions: { '0.6.0-next.95': { name: 'svelte-realtime', version: '0.6.0-next.95', engines: { node: '>=22.0.0' }, peerDependencies: { 'svelte-adapter-uws': '^0.6.0-next.98', '@sveltejs/kit': '^2.0.0 || ^3.0.0', svelte: '^4.0.0 || ^5.0.0' }, gitHead: sha('c'), dist: { integrity: sri('c'), shasum: sha('3') } } }
		}
	};
	const reportReader = (path) => (path === record.qualification.reports[0] ? JSON.stringify(trainReport) : null);
	expect(validateInstallTupleAgainstRegistry(pkg, packuments, reportReader, {}, [], { schemaVersion: 1, records: [record] }).errors).toEqual([]);

	const drifted = structuredClone(packuments);
	drifted['svelte-realtime'].versions['0.6.0-next.95'].dist.integrity = sri('tampered');
	drifted['svelte-realtime'].versions['0.6.0-next.95'].gitHead = sha('f');
	const driftErrors = validateInstallTupleAgainstRegistry(pkg, drifted, reportReader, {}, [], { schemaVersion: 1, records: [record] }).errors.join('\n');
	expect(driftErrors).toContain('svelte-realtime@0.6.0-next.95 integrity disagrees with the registry');
	expect(driftErrors).toContain('svelte-realtime@0.6.0-next.95 commit disagrees with registry gitHead');
	expect(driftErrors).toContain('qualified a svelte-realtime integrity the registry does not serve');

	// Strict record.registry checks: null commit disagrees with live gitHead, missing entry, wrong version, and unpublished version all error.
	const nullCommitRecord = structuredClone(record);
	nullCommitRecord.registry['svelte-adapter-uws'].commit = null;
	expect(validateInstallTupleAgainstRegistry(pkg, packuments, reportReader, {}, [], { schemaVersion: 1, records: [nullCommitRecord] }).errors.join('\n'))
		.toContain('svelte-adapter-uws@0.6.0-next.98 commit disagrees with registry gitHead');

	const missingEntryRecord = structuredClone(record);
	delete missingEntryRecord.registry['svelte-adapter-uws-extensions'];
	expect(validateInstallTupleAgainstRegistry(pkg, packuments, reportReader, {}, [], { schemaVersion: 1, records: [missingEntryRecord] }).errors.join('\n'))
		.toContain('registry entry for svelte-adapter-uws-extensions is missing or invalid');

	const wrongVersionRecord = structuredClone(record);
	wrongVersionRecord.registry['svelte-realtime'].version = '0.6.0-next.99';
	expect(validateInstallTupleAgainstRegistry(pkg, packuments, reportReader, {}, [], { schemaVersion: 1, records: [wrongVersionRecord] }).errors.join('\n'))
		.toContain('registry svelte-realtime version "0.6.0-next.99" disagrees with record 0.6.0-next.95');
});

describe('install reports for releases that declare their tuple', () => {
	// The next version on a version's own line: a prerelease stays a
	// prerelease, a stable version moves to the next patch.
	const nextOnLine = (version) => inc(version, prerelease(version) ? 'prerelease' : 'patch');
	// This checkout's version once it is published, and the checkout that moved past it.
	const PUBLISHED = pkg.version;
	const NEXT = nextOnLine(pkg.version);
	const movedPast = { ...structuredClone(pkg), version: NEXT };
	const missing = (version) => 'installTuple svelte-adapter-uws@' + version + ' is published but has no train record or qualification reports under docs/qualification/' + version + '/';
	const legacySiblings = { 'svelte-realtime': '0.6.0-next.92', 'svelte-adapter-uws-extensions': '0.6.0-next.65' };
	const tupleOf = (version) => {
		const { wireProtocol: _wireProtocol, ...base } = ownTupleRecord(pkg);
		return { ...base, adapter: version, siblings: legacySiblings };
	};
	const report = (version, platform, kit, edit = () => {}) => {
		const base = JSON.parse(readReport(trainRecords.records[0].qualification.reports[0]));
		const tuple = tupleOf(version);
		const dependencies = { ...base.dependencies, 'svelte-adapter-uws': version, ...tuple.siblings, 'uWebSockets.js': tuple.native, '@sveltejs/kit': kit };
		const out = { ...structuredClone(base), platform, dependencies, resolved: { ...base.resolved, 'svelte-adapter-uws': version, ...tuple.siblings } };
		if (tuple.bundledNative === true) {
			delete dependencies['uWebSockets.js'];
			out.nativeBundled = true; out.nativeLocation = 'node_modules/svelte-adapter-uws/node_modules/uWebSockets.js';
			out.resolved['uWebSockets.js'] = tuple.native.match(/v(\d+\.\d+\.\d+)(?:\.tar\.gz)?$/)[1];
		}
		edit(out);
		return JSON.stringify(out);
	};
	const folder = (version, platforms = ['linux-x64', 'win32-x64'], edit) => {
		const files = { ['docs/qualification/' + version + '/tuple.json']: JSON.stringify(tupleOf(version)) };
		for (const platform of platforms) {
			for (const kit of pkg.installTuple.tested['@sveltejs/kit']) files['docs/qualification/' + version + '/' + platform + '-kit' + kit + '.json'] = report(version, platform, kit, edit);
		}
		return files;
	};
	// The published releases, the folders and their files are the given ones
	// and nothing else, beside the published records and their own reports.
	const withFolders = (files, releasesWith = [PUBLISHED]) => {
		const versions = [...new Set(Object.keys(files).map((path) => path.split('/')[2]))];
		const published = new Map(recordedVersions.map((version) => [version, releases.get(version)]));
		for (const version of releasesWith) published.set(version, { channel: 'next', integrity: 'sha512-x', publishedAt: '2026-10-30T00:00:00.000Z' });
		return detached({
			releases: published,
			qualifiedVersions: () => [...versions, ...recordedVersions],
			listReports: (version) => Object.keys(files).filter((path) => path.split('/')[2] === version && !path.endsWith('/tuple.json') && !path.endsWith('/withdrawn.json')).sort(),
			readReport: (path) => (recordedVersions.includes(path.split('/')[2]) ? readReport(path) : files[path] ?? null)
		});
	};

	it('refuses qualifications that install a separate native root dependency for a bundled release', () => {
		const target = tupleOf(pkg.version);
		const good = JSON.parse(report(pkg.version, 'linux-x64', pkg.installTuple.tested['@sveltejs/kit'][0]));
		expect(target.bundledNative).toBe(true);
		expect(qualificationReportErrors(good, target, 'report')).toEqual([]);
		const extra = structuredClone(good); extra.dependencies['uWebSockets.js'] = target.native;
		expect(qualificationReportErrors(extra, target, 'report')).toContain('report: bundled native must not be a root dependency');
		const misplaced = structuredClone(good); misplaced.nativeLocation = 'node_modules/uWebSockets.js';
		expect(qualificationReportErrors(misplaced, target, 'report')).toContain('report: native payload was not verified from the adapter bundle');
	});

	it('never require reports before a release that declares its tuple is published', () => {
		expect(validateInstallTuple(pkg, withFolders({}, []))).toEqual([]);
		// Published, but this checkout is still that version: not required yet.
		expect(validateInstallTuple({ ...structuredClone(pkg), version: PUBLISHED }, withFolders({}))).toEqual([]);
		// A checkout behind the published release (a stable-line hotfix) is not asked for it.
		expect(validateInstallTuple({ ...structuredClone(pkg), version: '0.6.0-next.96' }, withFolders({})).join(' ')).not.toContain('is published but has no train record or qualification reports');
	});

	it('require a complete folder once the checkout moved past a published release', () => {
		expect(validateInstallTuple(movedPast, withFolders(folder(PUBLISHED)))).toEqual([]);
		expect(validateInstallTuple(movedPast, withFolders({}))).toEqual([missing(PUBLISHED)]);
		expect(validateInstallTuple(movedPast, withFolders(folder(PUBLISHED, ['linux-x64']))).join('\n'))
			.toContain('docs/qualification/' + PUBLISHED + ': no win32-x64 report installed tested @sveltejs/kit');
		expect(validateInstallTuple(movedPast, withFolders(folder(PUBLISHED, undefined, (r) => { r.ok = false; }))).join('\n'))
			.toContain('the install graph did not qualify');
		const noTuple = folder(PUBLISHED);
		delete noTuple['docs/qualification/' + PUBLISHED + '/tuple.json'];
		expect(validateInstallTuple(movedPast, withFolders(noTuple)).join('\n')).toContain('tuple.json must name the qualified tuple of svelte-adapter-uws@' + PUBLISHED);
	});

	it('require them from the first release that declares a tuple, and from none before it', () => {
		// A release between the last recorded one and the first that declares a tuple.
		const below = TUPLE_FIELD_SINCE.replace(/\d+$/, (digits) => (Number(digits) - 1) + '.1');
		expect([recordedVersions.includes(below), lt(below, TUPLE_FIELD_SINCE), gt(NEXT, TUPLE_FIELD_SINCE)]).toEqual([false, true, true]);
		expect(validateInstallTuple(movedPast, withFolders(folder(PUBLISHED), [PUBLISHED, TUPLE_FIELD_SINCE, below]))).toEqual([missing(TUPLE_FIELD_SINCE)]);
		expect(validateInstallTuple(movedPast, withFolders({ ...folder(PUBLISHED), ...folder(TUPLE_FIELD_SINCE) }, [PUBLISHED, TUPLE_FIELD_SINCE, below]))).toEqual([]);
		// The committed tree: this checkout is past that release, and held to its folder.
		expect(validateInstallTuple(pkg, context({ qualifiedVersions: () => qualifiedVersions().filter((version) => version !== TUPLE_FIELD_SINCE) })))
			.toEqual([missing(TUPLE_FIELD_SINCE)]);
	});

	it('check every folder present, and enforce shape on qualification folders', () => {
		// A folder for an older version is checked even though nothing requires it here.
		const stray = folder('0.6.0-next.95', ['linux-x64'], (r) => { r.dependencies['svelte-realtime'] = '0.6.0-next.1'; });
		expect(validateInstallTuple(pkg, withFolders(stray, [])).join('\n')).toContain('is neither a published release');
		const errors = validateInstallTuple(pkg, withFolders(stray, ['0.6.0-next.95'])).join('\n');
		expect(errors).toContain('docs/qualification/0.6.0-next.95: no win32-x64 report');
		expect(errors).toContain('installed svelte-realtime@0.6.0-next.1');
		// The folder of the version this checkout still names, as it stands between publication and the next version.
		const ownTuple = 'docs/qualification/' + pkg.version + '/tuple.json';
		const ownFolder = (tuple) => ({ ...folder(pkg.version), [ownTuple]: JSON.stringify(tuple) });
		expect(validateInstallTuple(pkg, withFolders(ownFolder(tupleOf(pkg.version)), []))).toEqual([]);
		expect(validateInstallTuple(pkg, withFolders(ownFolder({ ...tupleOf(pkg.version), extra: true }), [])).join('\n')).toContain('unexpected extra');
		// Even on schema v2 (without siblings), adapter-owned facts in this release's own tuple.json must match package.json.
		expect(validateInstallTuple(pkg, withFolders(ownFolder({ ...tupleOf(pkg.version), node: '>=24.0.0' }), [])).join('\n'))
			.toContain('docs/qualification/' + pkg.version + ': tuple.json is not this release\'s tuple');
		// Key order in tuple.json does not affect validity.
		const reversed = (value) => (Array.isArray(value) || value === null || typeof value !== 'object' ? value : Object.fromEntries(Object.keys(value).reverse().map((key) => [key, reversed(value[key])])));
		const reordered = reversed(tupleOf(pkg.version));
		expect(validateInstallTuple(pkg, withFolders(ownFolder(reordered), []))).toEqual([]);
		// An array's order is part of it.
		const tested = { '@sveltejs/kit': [...pkg.installTuple.tested['@sveltejs/kit']].reverse() };
		expect(tested['@sveltejs/kit']).not.toEqual(pkg.installTuple.tested['@sveltejs/kit']);
		expect(validateInstallTuple(pkg, withFolders(ownFolder({ ...tupleOf(pkg.version), tested }), [])).join('\n')).toContain('must list exact versions, ascending, without duplicates');
	});

	it('accept a withdrawn release in place of its reports, and nothing beside it', () => {
		const withdrawn = (body) => ({ ['docs/qualification/' + PUBLISHED + '/withdrawn.json']: JSON.stringify(body) });
		const valid = { adapter: PUBLISHED, reason: 'svelte-realtime 0.6.0-next.90 was never published' };
		expect(validateInstallTuple(movedPast, withFolders(withdrawn(valid)))).toEqual([]);
		const shape = 'docs/qualification/' + PUBLISHED + '/withdrawn.json: must be { "adapter": "' + PUBLISHED + '"';
		expect(validateInstallTuple(movedPast, withFolders(withdrawn({ ...valid, reason: ' ' }))).join('\n')).toContain(shape);
		expect(validateInstallTuple(movedPast, withFolders(withdrawn({ ...valid, adapter: NEXT }))).join('\n')).toContain(shape);
		expect(validateInstallTuple(movedPast, withFolders(withdrawn({ ...valid, extra: 1 }))).join('\n')).toContain(shape);
		expect(validateInstallTuple(movedPast, withFolders({ ...folder(PUBLISHED, ['linux-x64']), ...withdrawn(valid) })).join('\n'))
			.toContain('withdrawn.json: a withdrawn release holds no tuple.json or reports');
		// Only a release the manifest lists can be withdrawn, and never the checkout's own version.
		expect(validateInstallTuple(movedPast, withFolders(withdrawn(valid), [])).join('\n'))
			.toContain('svelte-adapter-uws@' + PUBLISHED + ' is neither a published release in docs/release-manifest.md nor this release');
		expect(validateInstallTuple({ ...structuredClone(pkg), version: PUBLISHED }, withFolders(withdrawn(valid))).join('\n'))
			.toContain('withdraw a release only after moving past it');
	});

	it('require a withdrawn release to be deprecated on the registry', () => {
		const packuments = (manifest) => ({
			'svelte-adapter-uws': { 'dist-tags': {}, versions: manifest ? { [PUBLISHED]: manifest } : {} },
			'svelte-realtime': { versions: {} },
			'svelte-adapter-uws-extensions': { versions: {} }
		});
		const withdrawnErrors = (manifest) => validateInstallTupleAgainstRegistry(movedPast, packuments(manifest), readReport, {}, [PUBLISHED]).errors.filter((error) => error.includes('withdrawn.json'));
		expect(withdrawnErrors({ version: PUBLISHED, deprecated: 'never installable, use ' + NEXT })).toEqual([]);
		expect(withdrawnErrors({ version: PUBLISHED })).toEqual(['docs/qualification/' + PUBLISHED + '/withdrawn.json: svelte-adapter-uws@' + PUBLISHED + ' is not deprecated on the registry, so a dist-tag can still resolve it']);
		expect(withdrawnErrors(null)).toEqual(['docs/qualification/' + PUBLISHED + '/withdrawn.json: svelte-adapter-uws@' + PUBLISHED + ' is not published']);
	});

	it('hold published train records to both required platforms for legacy reports', () => {
		const linuxOnly = withTrainRecords((doc) => { doc.records[0].qualification.reports = doc.records[0].qualification.reports.filter((path) => path.includes('linux')); });
		expect(validateInstallTuple(pkg, context({ trainRecords: linuxOnly })).join('\n')).toContain('no win32-x64 report installed tested @sveltejs/kit 2.70.2');
	});
});

it('names a qualification folder only for an exact version', () => {
	expect(qualificationDir('0.6.0-next.97')).toBe('docs/qualification/0.6.0-next.97');
	for (const bad of ['../0.6.0', '0.6.0/../../x', 'v0.6.0', '0.6', '0.6.0\nreports=x', '', undefined]) expect(() => qualificationDir(bad)).toThrow('not an exact svelte-adapter-uws version');
});

it('refuses an output folder that would break the workflow output line', () => {
	const script = fileURLToPath(new URL('../scripts/qualify-install-tuple.js', import.meta.url));
	for (const out of ['docs/x\nreports=/etc', 'docs/x\rreports=/etc']) {
		const run = spawnSync(process.execPath, [script, '--adapter', '0.6.0-next.97', '--out', out], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain('--out takes a path without line breaks');
	}
});

it('names the repository resolver when a schemaVersion is unknown', () => {
	const packuments = {
		'svelte-adapter-uws': { 'dist-tags': { next: '9.0.0-next.1' }, versions: { '9.0.0-next.1': { version: '9.0.0-next.1', installTuple: { schemaVersion: 3 } } } },
		'svelte-realtime': { versions: {} },
		'svelte-adapter-uws-extensions': { versions: {} }
	};
	expect(() => resolveInstallTuple('next', packuments)).toThrow('update it from scripts/install-tuple.js in the svelte-adapter-uws repository (https://github.com/lanteanio/svelte-adapter-uws)');
});

describe('qualification install isolation', () => {
	const script = fileURLToPath(new URL('../scripts/qualify-install-tuple.js', import.meta.url));
	/** @param {(base: string) => void} body */
	const withTree = (body) => {
		const base = mkdtempSync(join(tmpdir(), 'uws-qualify-isolation-'));
		try { body(base); } finally {
			if (dirname(base) !== tmpdir()) throw new Error('Unexpected isolation directory');
			rmSync(base, { recursive: true, force: true });
		}
	};
	/** @param {string} base */
	const poison = (base) => {
		mkdirSync(join(base, 'node_modules', 'undeclared-probe'), { recursive: true });
		writeFileSync(join(base, 'node_modules', 'undeclared-probe', 'package.json'), '{"name":"undeclared-probe","version":"1.0.0","main":"index.js"}');
		writeFileSync(join(base, 'node_modules', 'undeclared-probe', 'index.js'), 'module.exports = 1;\n');
	};

	// Leaks inside the test tree only: a machine may have its own above tmpdir.
	/** @param {string} base @param {string[]} leaks */
	const within = (base, leaks) => leaks.filter((leak) => leak.startsWith(realpathSync.native(base)) || leak.startsWith(base));
	const clean = (base) => ({ home: join(base, 'home'), execPath: join(base, 'prefix', 'bin', 'node'), platform: 'linux' });

	it('lets an ancestor node_modules satisfy the import probe, which is why it refuses one', () => {
		withTree((base) => {
			poison(base);
			const kit = join(base, 'work', 'kit-3');
			mkdirSync(kit, { recursive: true });
			writeFileSync(join(kit, 'package.json'), '{"type":"module","dependencies":{}}');
			const probe = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import("undeclared-probe")'], { cwd: kit, encoding: 'utf8', windowsHide: true });
			expect(probe.status, probe.stderr).toBe(0);
			expect(moduleResolutionLeaks(join(base, 'work'), clean(base))).toContain(join(base, 'node_modules'));
		});
	});

	it('follows a junction or symlink in the work path to the ancestors Node resolves from', () => {
		withTree((base) => {
			const deep = join(base, 'real', 'deep');
			poison(deep);
			mkdirSync(join(deep, 'w'));
			const link = join(base, 'link');
			symlinkSync(join(deep, 'w'), link, process.platform === 'win32' ? 'junction' : 'dir');
			// A package installed below the link imports what the link target's
			// ancestor holds, although no node_modules sits above the link itself.
			const pkg = join(link, 'kit', 'node_modules', 'pkg');
			mkdirSync(pkg, { recursive: true });
			writeFileSync(join(pkg, 'package.json'), '{"name":"pkg","version":"1.0.0","type":"module","main":"index.js"}');
			writeFileSync(join(pkg, 'index.js'), 'import "undeclared-probe";\n');
			const probe = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import("pkg")'], { cwd: join(link, 'kit'), encoding: 'utf8', windowsHide: true });
			expect(probe.status, probe.stderr).toBe(0);
			const real = join(realpathSync.native(deep), 'node_modules');
			expect(within(base, moduleResolutionLeaks(link, clean(base)))).toEqual([real]);
			// A work directory not created yet resolves through its existing ancestor.
			expect(within(base, moduleResolutionLeaks(join(link, 'not', 'yet'), clean(base)))).toEqual([real]);
		});
	});

	it('reports the global CommonJS folders, and nothing for a clean tree', () => {
		withTree((base) => {
			const context = clean(base);
			mkdirSync(join(base, 'work'));
			expect(within(base, moduleResolutionLeaks(join(base, 'work'), context))).toEqual([]);
			for (const folder of [join(base, 'home', '.node_modules'), join(base, 'home', '.node_libraries'), join(base, 'prefix', 'lib', 'node')]) {
				mkdirSync(folder, { recursive: true });
				expect(moduleResolutionLeaks(join(base, 'work'), context)).toContain(folder);
			}
			// Windows keeps node.exe in the prefix directory itself.
			mkdirSync(join(base, 'winprefix', 'lib', 'node'), { recursive: true });
			expect(moduleResolutionLeaks(join(base, 'work'), { ...context, execPath: join(base, 'winprefix', 'node.exe'), platform: 'win32' }))
				.toContain(join(base, 'winprefix', 'lib', 'node'));
		});
	});

	it('runs npm and the probes without NODE_OPTIONS or NODE_PATH', () => {
		withTree((base) => {
			poison(join(base, 'outside'));
			// A preload that resolves an undeclared package, the shape a Yarn PnP
			// --require or a loader takes.
			const preload = join(base, 'preload.cjs');
			writeFileSync(preload, 'const M = require("module"); const r = M._resolveFilename; M._resolveFilename = function (s, ...a) { return s === "undeclared-probe" ? ' +
				JSON.stringify(join(base, 'outside', 'node_modules', 'undeclared-probe', 'index.js')) + ' : r.call(this, s, ...a); };\n');
			const dir = join(base, 'work');
			mkdirSync(dir);
			const parent = isolatedEnv(process.env);
			const probe = (env) => spawnSync(process.execPath, ['-e', 'require("undeclared-probe")'], { cwd: dir, encoding: 'utf8', windowsHide: true, env });
			expect(probe(parent).status).not.toBe(0);
			for (const inherited of [
				{ ...parent, NODE_OPTIONS: '--require ' + JSON.stringify(preload) },
				{ ...parent, NODE_PATH: join(base, 'outside', 'node_modules') }
			]) {
				expect(probe(inherited).status, JSON.stringify(inherited.NODE_OPTIONS ?? inherited.NODE_PATH)).toBe(0);
				expect(probe(isolatedEnv(inherited)).status).not.toBe(0);
			}
			// Windows environment names match without regard to case.
			const mixed = isolatedEnv({ Node_Options: '--require x', node_path: 'y', PATH: 'p' });
			expect(mixed).toEqual({ PATH: 'p' });
			expect(auditChildProcessClosure(script, fileURLToPath(new URL('..', import.meta.url)), declaredPackages)).toEqual({
				'scripts/qualify-install-tuple.js': { calls: 4, problems: [] },
				'scripts/install-tuple.js': { calls: 0, problems: [] }
			});
		});
	});

	it('audits child processes so no spelling of a spawn escapes isolatedEnv', () => {
		const head = 'function isolatedEnv() { return {}; }\n';
		const audit = (body) => auditChildProcesses(head + body);
		const ok = (body, calls) => expect(audit(body), body).toEqual({ calls, problems: [] });
		const bad = (body, fragment) => {
			const { problems } = audit(body);
			expect(problems.join('\n'), body).toContain(fragment);
		};
		ok("import { spawnSync } from 'node:child_process';\nconst env = isolatedEnv();\nspawnSync('a', [], { env });\nspawnSync('b', [], { cwd: '.', env: isolatedEnv() });", 2);
		ok("import cp from 'child_process';\ncp.execFile('a', [], { env: isolatedEnv() });", 1);
		ok("import * as cp from 'node:child_process';\ncp.spawn('a', [], { env: isolatedEnv() });", 1);
		// Aliases, default and namespace imports are calls like any other.
		bad("import { spawnSync as run2 } from 'node:child_process';\nrun2('node', []);", 'needs exactly one env property, found 0');
		bad("import cp from 'node:child_process';\ncp.spawnSync('node', [], { env: process.env });", 'env is not isolatedEnv()');
		bad("import * as cp from 'child_process';\ncp.fork('x');", 'needs exactly one env property');
		// Any other use of a binding.
		bad("import { spawnSync } from 'node:child_process';\nspawnSync.call(null, 'a', [], { env: isolatedEnv() });", 'spawnSync used other than as a direct call');
		bad("import { spawnSync } from 'node:child_process';\nconst f = spawnSync;", 'spawnSync used other than as a direct call');
		bad("import { spawnSync } from 'node:child_process';\n[1].map(spawnSync);", 'spawnSync used other than as a direct call');
		bad("import * as cp from 'node:child_process';\ncp['spawnSync']('a', [], { env: isolatedEnv() });", 'cp used other than as cp.method(...)');
		bad("import * as cp from 'node:child_process';\nconst { spawnSync } = cp;", 'cp used other than as cp.method(...)');
		bad("export { spawnSync } from 'node:child_process';", 're-exports node:child_process');
		bad("const cp = await import('node:child_process');", 'dynamic import');
		bad("const cp = require('child_process');", 'require()');
		bad("import { Worker } from 'node:worker_threads';", 'imports node:worker_threads');
		// An env that is not exactly an isolated environment.
		bad("import { spawnSync } from 'node:child_process';\nspawnSync('a', [], { env: { ...isolatedEnv(), NODE_OPTIONS: '--require x' } });", 'env is not isolatedEnv()');
		bad("import { spawnSync } from 'node:child_process';\nconst env = isolatedEnv();\nenv.NODE_OPTIONS = '--require x';\nspawnSync('a', [], { env });", 'env used other than as an env value');
		bad("import { spawnSync } from 'node:child_process';\nconst env = isolatedEnv();\nObject.assign(env, { NODE_PATH: 'x' });\nspawnSync('a', [], { env });", 'env used other than as an env value');
		bad("import { spawnSync } from 'node:child_process';\nspawnSync('a', [], { env: isolatedEnv(), env: process.env });", 'needs exactly one env property, found 2');
		bad("import { spawnSync } from 'node:child_process';\nspawnSync('a', [], { env: isolatedEnv(), ...extra });", 'a spread after env can replace it');
		bad("import { spawnSync } from 'node:child_process';\nlet env = isolatedEnv();\nspawnSync('a', [], { env });", 'isolated env is not const');
		bad("import { spawnSync } from 'node:child_process';\nconst env = isolatedEnv();\nfunction f(env) { spawnSync('a', [], { env }); }", 'an isolated env name is bound more than once');
		// isolatedEnv must be this file's own top-level function.
		const imported = auditChildProcesses("import { isolatedEnv } from './x.js';\nimport { spawnSync } from 'node:child_process';\nspawnSync('a', [], { env: isolatedEnv() });");
		expect(imported.problems.join('\n')).toContain("isolatedEnv is not this file's own top-level function");
		bad("import { spawnSync } from 'node:child_process';\nfunction f() { function isolatedEnv() { return process.env; } spawnSync('a', [], { env: isolatedEnv() }); }", "isolatedEnv is not this file's own top-level function");
		bad("import { spawnSync } from 'node:child_process';\nconst g = (isolatedEnv) => spawnSync('a', [], { env: isolatedEnv() });", "isolatedEnv is not this file's own top-level function");
		// createRequire and any dynamic import load child_process past the audit.
		bad("import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);", 'imports createRequire');
		bad("import { createRequire as cr } from 'module';", 'imports createRequire');
		bad("import Module from 'node:module';", 'imports createRequire');
		bad("const helper = await import('./helper.js');", 'dynamic import');
		bad("const helper = await import(name);", 'dynamic import');
	});

	it('audits every file the script reaches through relative static imports', () => {
		withTree((base) => {
			writeFileSync(join(base, 'entry.js'), "import { run } from './helper.js';\nexport * from './more.js';\nrun();\n");
			writeFileSync(join(base, 'helper.js'), "import { spawnSync } from 'node:child_process';\nimport './nested.js';\nexport function run() { spawnSync('node', []); }\n");
			writeFileSync(join(base, 'nested.js'), "import { createRequire } from 'node:module';\n");
			writeFileSync(join(base, 'more.js'), "import './extensionless';\nimport './query.js?v=1';\nimport 'node:fs';\nimport 'fs';\nimport 'semver';\nimport '@scope/pkg/deep.js';\n" +
				"import 'svelte-adapter-uws/vite';\nimport 'file:///tmp/helper.js';\nexport * from '/abs/helper.js';\n" +
				"import 'node:test';\nimport 'node:test/reporters';\nimport 'node:sqlite';\nimport 'test';\nimport 'semver/../../scripts/install-tuple.js';\nimport 'semver/./x.js';\n" +
				"import 'semver/%2e%2e/%2e%2e/scripts/install-tuple.js';\nimport 'semver/.%2e/x.js';\n");
			const result = auditChildProcessClosure(join(base, 'entry.js'), base, ['semver', '@scope/pkg']);
			expect(Object.keys(result).sort()).toEqual(['entry.js', 'helper.js', 'more.js', 'nested.js']);
			expect(result['entry.js']).toEqual({ calls: 0, problems: [] });
			expect(result['helper.js'].calls).toBe(1);
			expect(result['helper.js'].problems.join('\n')).toContain('needs exactly one env property, found 0');
			expect(result['nested.js'].problems.join('\n')).toContain('imports createRequire');
			expect(result['more.js'].problems).toEqual([
				'relative import that is not a plain .js file path (an extension, query or hash): ./extensionless',
				'relative import that is not a plain .js file path (an extension, query or hash): ./query.js?v=1',
				'import of neither a Node builtin nor a declared dependency: svelte-adapter-uws/vite',
				'import of neither a Node builtin nor a declared dependency: file:///tmp/helper.js',
				'import of neither a Node builtin nor a declared dependency: /abs/helper.js',
				'import of neither a Node builtin nor a declared dependency: test',
				'package import with a . or .. path segment: semver/../../scripts/install-tuple.js',
				'package import with a . or .. path segment: semver/./x.js',
				'package import with a percent-encoded character: semver/%2e%2e/%2e%2e/scripts/install-tuple.js',
				'package import with a percent-encoded character: semver/.%2e/x.js'
			]);
		});
	});

	// Bound to what the running Node resolves, not to builtinModules, which
	// omits the prefix-only builtins on Node 22 although it loads them there.
	it('accepts exactly the node: specifiers the running Node resolves as builtins', () => {
		const { resolve } = createRequire(import.meta.url);
		const resolvesAsBuiltin = (specifier) => { try { return resolve(specifier) === specifier; } catch { return false; } };
		const prefixOnly = ['node:test', 'node:test/reporters'];
		const notBuiltins = ['node:nope', 'node:test/', 'node:internal/test/binding', 'NODE:fs'];
		expect(prefixOnly.filter(resolvesAsBuiltin)).toEqual(prefixOnly);
		expect(notBuiltins.filter(resolvesAsBuiltin)).toEqual([]);
		const specifiers = [...prefixOnly, 'node:sqlite', 'node:sea', 'node:fs/promises', ...notBuiltins];
		withTree((base) => {
			writeFileSync(join(base, 'entry.js'), specifiers.map((specifier) => "import '" + specifier + "';\n").join(''));
			expect(auditChildProcessClosure(join(base, 'entry.js'), base, [])['entry.js'].problems).toEqual(
				specifiers.filter((specifier) => !resolvesAsBuiltin(specifier))
					.map((specifier) => 'import of neither a Node builtin nor a declared dependency: ' + specifier)
			);
		});
	});

	it('refuses to start in a work directory below a node_modules, before installing anything', () => {
		withTree((base) => {
			poison(base);
			const work = join(base, 'work');
			const out = join(base, 'out');
			const result = spawnSync(process.execPath, [script, '--adapter', '0.0.1', '--work', work, '--out', out], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
			expect(result.status).toBe(1);
			expect(result.stderr).toContain('the work directory can resolve packages outside its install: ' + join(base, 'node_modules'));
			expect(existsSync(work)).toBe(false);
			expect(existsSync(out)).toBe(false);
		});
	});
});
