import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseCompatibility, validateCompatibility } from '../scripts/check-compatibility.js';
import {
	PUBLISH_ORDER,
	TRAIN_QUALIFICATION_SCHEMA,
	TRAIN_RECORDS_SCHEMA,
	adapterMember,
	resolveInstallTuple,
	siblingMember,
	tupleGraphErrors,
	validateInstallTuple,
	validateInstallTupleAgainstRegistry,
	validateTrainRecords
} from '../scripts/install-tuple.js';
import {
	CANDIDATES_SCHEMA_VERSION,
	buildTrainRecordFromRegistry,
	createCandidateEntry,
	hashTarball,
	hashTarballBytes,
	inspectPackedAdapterHygiene,
	isSafeRelativeTarball,
	readCandidatesManifest,
	readTarballFiles,
	recordPackedCandidate,
	validateCandidatesManifest,
	validateTrainQualificationReport,
	verifyCandidatePackReceipt,
	verifyCandidateRegistry,
	verifyCandidatesTarballs,
	verifyQualificationEvidence
} from '../scripts/train-candidates.js';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CLI = fileURLToPath(new URL('../scripts/train-candidates.js', import.meta.url));
const REPO_PKG = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
const NATIVE_SPEC = REPO_PKG.optionalDependencies['uWebSockets.js'];
const STABLE_ROW_CSV = readFileSync(join(REPO, 'docs', 'compatibility.v2.csv'), 'utf8')
	.trim().split(/\r?\n/).find((line) => line.includes(',stable,'));
const WORKFLOW_HEADS = readFileSync(join(REPO, '.github', 'workflows', 'cross-repo-heads.yml'), 'utf8');

it('uses the exact qualified npm pack and published candidate identities', () => {
	const candidate = {
		name: PUBLISH_ORDER[0], version: '0.6.0-next.9000', commit: 'a'.repeat(40),
		...hashTarballBytes(Buffer.from('candidate'))
	};
	const withReceipt = (fields) => [{ ...candidate, ...fields }];
	const packuments = (fields = {}) => ({
		[candidate.name]: {
			versions: {
				[candidate.version]: {
					dist: { integrity: candidate.integrity, shasum: candidate.shasum },
					...fields
				}
			}
		}
	});
	expect(() => verifyCandidatePackReceipt(candidate, withReceipt({}))).not.toThrow();
	expect(() => verifyCandidatePackReceipt(candidate, withReceipt({ shasum: 'b'.repeat(40) }))).toThrow(/does not match/);
	expect(() => verifyCandidatePackReceipt(candidate, [])).toThrow(/one candidate/);
	expect(() => verifyCandidateRegistry([candidate], packuments({ gitHead: candidate.commit }), true)).not.toThrow();
	expect(() => verifyCandidateRegistry([candidate], packuments(), true)).toThrow(/gitHead/);
	expect(() => verifyCandidateRegistry([candidate], packuments())).not.toThrow();
	expect(() => verifyCandidateRegistry([candidate], packuments({ gitHead: 'b'.repeat(40) }))).toThrow(/gitHead/);
	expect(() => verifyCandidateRegistry([candidate], packuments({ dist: { integrity: 'other', shasum: candidate.shasum } }))).toThrow(/integrity/);
});

function npmPackInto(pkgDir, destination) {
	const packArgs = ['pack', '--json', '--ignore-scripts', '--pack-destination', destination];
	const npmCli = process.env.npm_execpath || (process.platform === 'win32'
		? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
		: undefined);
	const command = npmCli ? process.execPath : 'npm';
	const args = npmCli ? [npmCli, ...packArgs] : packArgs;
	const stdout = execFileSync(command, args, {
		cwd: pkgDir,
		encoding: 'utf8',
		windowsHide: true,
		timeout: 120_000
	});
	const parsed = JSON.parse(stdout);
	return parsed[0].filename;
}

function sha256(bytes) {
	return createHash('sha256').update(bytes).digest('hex');
}

function withTempDir(prefix, body) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	try {
		return body(dir);
	} finally {
		if (dirname(dir) !== tmpdir()) throw new Error('Unexpected temp directory');
		rmSync(dir, { recursive: true, force: true });
	}
}

describe('candidates.json v1 contract', () => {
	const sha = (ch) => ch.repeat(40);
	const makeBytes = (tag) => Buffer.from('synthetic-tgz-payload:' + tag);
	const makeEntry = (name, version, commit, tarball, bytes) => {
		const { integrity, shasum } = hashTarballBytes(bytes);
		return { name, version, commit, tarball, integrity, shasum };
	};
	const makeManifest = () => ({
		schemaVersion: CANDIDATES_SCHEMA_VERSION,
		packedWith: { node: 'v22.20.0', npm: '11.5.1', platform: 'linux-x64' },
		packages: [
			makeEntry('svelte-adapter-uws', '0.9.0-train.1', sha('a'), 'svelte-adapter-uws-0.9.0-train.1.tgz', makeBytes('adapter')),
			makeEntry('svelte-adapter-uws-extensions', '0.9.0-train.11', sha('b'), 'svelte-adapter-uws-extensions-0.9.0-train.11.tgz', makeBytes('extensions')),
			makeEntry('svelte-realtime', '0.9.0-train.21', sha('c'), 'svelte-realtime-0.9.0-train.21.tgz', makeBytes('realtime'))
		]
	});

	it('accepts exact publish order, allows partial prefix only when requested, and ignores unknown keys', () => {
		const full = makeManifest();
		full.extraRootField = 'forward-compatible';
		full.packedWith.extraMeta = true;
		full.packages[0].extraEntryField = 123;
		expect(validateCandidatesManifest(full)).toEqual([]);

		const partial = { ...makeManifest(), packages: makeManifest().packages.slice(0, 2) };
		expect(validateCandidatesManifest(partial)).toContain(
			'candidates.json: packages must contain all 3 packages in publish order (' + PUBLISH_ORDER.join(', ') + ')'
		);
		expect(validateCandidatesManifest(partial, { allowPartial: true })).toEqual([]);
	});

	it('refuses unknown schemaVersion, wrong publish order, duplicates, bad commits, and path traversal', () => {
		expect(validateCandidatesManifest({ ...makeManifest(), schemaVersion: 2 }).join('\n'))
			.toContain('unsupported schemaVersion 2');
		expect(validateCandidatesManifest({ ...makeManifest(), schemaVersion: 0 }).join('\n'))
			.toContain('unsupported schemaVersion 0');

		const swapped = makeManifest();
		swapped.packages = [swapped.packages[0], swapped.packages[2], swapped.packages[1]];
		expect(validateCandidatesManifest(swapped).join('\n'))
			.toContain('expected svelte-adapter-uws-extensions at publish-order position 1');

		const dup = makeManifest();
		dup.packages = [dup.packages[0], dup.packages[0], dup.packages[2]];
		expect(validateCandidatesManifest(dup).join('\n')).toContain('duplicate package svelte-adapter-uws');

		const badFields = makeManifest();
		badFields.packages[0].commit = 'deadbeef';
		badFields.packages[1].tarball = '../escape.tgz';
		badFields.packages[2].integrity = 'sha256-wrong';
		badFields.packages[2].shasum = 'not-a-sha1';
		const errors = validateCandidatesManifest(badFields).join('\n');
		expect(errors).toContain('commit must be a 40-hex lowercase git SHA');
		expect(errors).toContain('tarball must be a relative .tgz path');
		expect(errors).toContain('integrity must be a sha512 SRI digest');
		expect(errors).toContain('shasum must be a 40-hex lowercase sha1 digest');
	});

	it('verifies exact tarball bytes on disk and rejects any single-byte mutation', () => {
		withTempDir('uws-candidates-verify-', (dir) => {
			const manifest = makeManifest();
			for (const [index, tag] of ['adapter', 'extensions', 'realtime'].entries()) {
				writeFileSync(join(dir, manifest.packages[index].tarball), makeBytes(tag));
			}
			expect(verifyCandidatesTarballs(manifest, dir)).toEqual([]);

			// Mutate 1 byte of the extensions tarball on disk.
			const extPath = join(dir, manifest.packages[1].tarball);
			const mutated = Buffer.from(readFileSync(extPath));
			mutated[0] ^= 0xff;
			writeFileSync(extPath, mutated);
			const errors = verifyCandidatesTarballs(manifest, dir).join('\n');
			expect(errors).toContain('tarball integrity mismatch');
			expect(errors).toContain('tarball shasum mismatch');
		});
	});

	it('enforces sequential publish-order recording and CLI verification', () => {
		withTempDir('uws-candidates-cli-', (dir) => {
			const candidatesFile = join(dir, 'candidates.json');
			const files = [
				{ name: 'svelte-adapter-uws', version: '0.9.0-train.1', commit: sha('a'), tarball: 'svelte-adapter-uws-0.9.0-train.1.tgz', bytes: makeBytes('a') },
				{ name: 'svelte-adapter-uws-extensions', version: '0.9.0-train.11', commit: sha('b'), tarball: 'svelte-adapter-uws-extensions-0.9.0-train.11.tgz', bytes: makeBytes('b') },
				{ name: 'svelte-realtime', version: '0.9.0-train.21', commit: sha('c'), tarball: 'svelte-realtime-0.9.0-train.21.tgz', bytes: makeBytes('c') }
			];
			for (const item of files) writeFileSync(join(dir, item.tarball), item.bytes);

			// Starting out of order must throw.
			expect(() => recordPackedCandidate(candidatesFile, files[1])).toThrow('must start with svelte-adapter-uws');

			// Step 1 via CLI.
			const step1 = spawnSync(process.execPath, [
				CLI, 'record', '--candidates', candidatesFile,
				'--name', files[0].name, '--version', files[0].version,
				'--commit', files[0].commit, '--tarball', files[0].tarball,
				'--node', 'v22.20.0', '--npm', '11.5.1', '--platform', 'linux-x64'
			], { encoding: 'utf8', windowsHide: true });
			expect(step1.status, step1.stderr).toBe(0);

			// Partial verify succeeds with --allow-partial and refuses without it.
			const partialOk = spawnSync(process.execPath, [CLI, 'verify', '--candidates', candidatesFile, '--allow-partial'], { encoding: 'utf8', windowsHide: true });
			expect(partialOk.status, partialOk.stderr).toBe(0);
			const partialFail = spawnSync(process.execPath, [CLI, 'verify', '--candidates', candidatesFile], { encoding: 'utf8', windowsHide: true });
			expect(partialFail.status).not.toBe(0);

			// Skipping step 2 must throw.
			expect(() => recordPackedCandidate(candidatesFile, files[2])).toThrow('requires svelte-adapter-uws-extensions next');

			// Complete steps 2 and 3.
			recordPackedCandidate(candidatesFile, files[1]);
			recordPackedCandidate(candidatesFile, files[2]);

			// Recording a 4th package must throw.
			expect(() => recordPackedCandidate(candidatesFile, files[2])).toThrow('already contains all three packages');

			const fullVerify = spawnSync(process.execPath, [CLI, 'verify', '--candidates', candidatesFile], { encoding: 'utf8', windowsHide: true });
			expect(fullVerify.status, fullVerify.stderr).toBe(0);
			expect(fullVerify.stdout).toContain('verified 3 candidate tarball(s)');

			// CLI flag hygiene: unknown flags, missing values, flag-like values, duplicate flags.
			for (const badArgs of [
				['verify', '--candidates', candidatesFile, '--bogus'],
				['verify', '--candidates'],
				['verify', '--candidates', '--allow-partial'],
				['verify', '--candidates', candidatesFile, '--candidates', candidatesFile],
				['record', '--candidates', candidatesFile, '--name', '--version']
			]) {
				const run = spawnSync(process.execPath, [CLI, ...badArgs], { encoding: 'utf8', windowsHide: true });
				expect(run.status, badArgs.join(' ')).not.toBe(0);
			}
		});
	}, 30_000);

	it('rejects Windows drive-relative paths, colon paths, dot segments, bare .tgz, and symlink escapes', () => {
		withTempDir('uws-candidates-escape-', (workspace) => {
			const candidatesDir = join(workspace, 'candidates');
			const outsideDir = join(workspace, 'outside');
			mkdirSync(candidatesDir, { recursive: true });
			mkdirSync(outsideDir, { recursive: true });
			const secretPath = join(outsideDir, 'secret.tgz');
			writeFileSync(secretPath, makeBytes('outside-secret'));

			for (const badPath of [
				'C:foo.tgz',
				'C:../evil.tgz',
				'C:\\foo.tgz',
				'/abs/a.tgz',
				'sub/../a.tgz',
				'./a.tgz',
				'sub/./a.tgz',
				'sub//a.tgz',
				'.tgz',
				'sub/.tgz',
				'../outside/secret.tgz'
			]) {
				expect(isSafeRelativeTarball(badPath, candidatesDir), badPath).toBe(false);
				expect(() => createCandidateEntry({
					name: 'svelte-adapter-uws',
					version: '0.9.0-train.1',
					commit: sha('a'),
					tarball: badPath,
					candidatesDir
				}), badPath).toThrow(/escapes candidates directory/);
			}
			expect(isSafeRelativeTarball('svelte-adapter-uws-0.9.0-train.1.tgz', candidatesDir)).toBe(true);
			expect(isSafeRelativeTarball('nested/svelte-adapter-uws-0.9.0-train.1.tgz', candidatesDir)).toBe(true);

			// Also verify symlinked tarball files and symlinked/junctioned parent directories are refused.
			// Some restricted Windows environments disallow symlink/junction creation (EPERM); test both when permitted.
			const symlinkFile = join(candidatesDir, 'linked.tgz');
			let fileLinkCreated = false;
			try {
				symlinkSync(secretPath, symlinkFile, 'file');
				fileLinkCreated = true;
			} catch (error) {
				if (error?.code !== 'EPERM') throw error;
			}
			if (fileLinkCreated) {
				expect(() => createCandidateEntry({
					name: 'svelte-adapter-uws',
					version: '0.9.0-train.1',
					commit: sha('a'),
					tarball: 'linked.tgz',
					candidatesDir
				})).toThrow(/symbolic link|outside candidates directory/);
				const manifest = makeManifest();
				manifest.packages[0] = makeEntry('svelte-adapter-uws', '0.9.0-train.1', sha('a'), 'linked.tgz', makeBytes('outside-secret'));
				writeFileSync(join(candidatesDir, manifest.packages[1].tarball), makeBytes('extensions'));
				writeFileSync(join(candidatesDir, manifest.packages[2].tarball), makeBytes('realtime'));
				expect(verifyCandidatesTarballs(manifest, candidatesDir).join('\n'))
					.toMatch(/symbolic link|outside candidates directory/);
			}

			const symlinkParent = join(candidatesDir, 'linkdir');
			let dirLinkCreated = false;
			try {
				symlinkSync(outsideDir, symlinkParent, process.platform === 'win32' ? 'junction' : 'dir');
				dirLinkCreated = true;
			} catch (error) {
				if (error?.code !== 'EPERM') throw error;
			}
			if (dirLinkCreated) {
				expect(() => createCandidateEntry({
					name: 'svelte-adapter-uws',
					version: '0.9.0-train.1',
					commit: sha('a'),
					tarball: 'linkdir/secret.tgz',
					candidatesDir
				})).toThrow(/symbolic link|outside candidates directory/);
				const manifest = makeManifest();
				manifest.packages[0] = makeEntry('svelte-adapter-uws', '0.9.0-train.1', sha('a'), 'linkdir/secret.tgz', makeBytes('outside-secret'));
				writeFileSync(join(candidatesDir, manifest.packages[1].tarball), makeBytes('extensions'));
				writeFileSync(join(candidatesDir, manifest.packages[2].tarball), makeBytes('realtime'));
				expect(verifyCandidatesTarballs(manifest, candidatesDir).join('\n'))
					.toMatch(/symbolic link|outside candidates directory/);
			}
		});
	});

	it('refuses malformed or out-of-bounds tar entry sizes instead of looping', () => {
		const makeTarWithSize = (sizeField) => {
			const header = Buffer.alloc(1024, 0);
			header.write('package/package.json', 0, 'utf8');
			header.write(sizeField, 124, 'utf8');
			header.write('0', 156, 'utf8');
			return gzipSync(header);
		};
		expect(() => readTarballFiles(makeTarWithSize('-0000000001'))).toThrow(/invalid tar entry size/);
		expect(() => readTarballFiles(makeTarWithSize('not-octal  '))).toThrow(/invalid tar entry size/);
		expect(() => readTarballFiles(makeTarWithSize('00000077777'))).toThrow(/exceeds archive bounds/);
	});

	it('does not allow a stray svelte-adapter-uws key in siblings to overwrite adapterVersion when building a train record', () => {
		const pubTime = '2026-12-02T19:00:01.000Z';
		const adapterV = '0.9.0-train.1';
		const extV = '0.9.0-train.11';
		const rtV = '0.9.0-train.21';
		const sri = (tag) => hashTarballBytes(Buffer.from(tag)).integrity;
		const sum = (tag) => hashTarballBytes(Buffer.from(tag)).shasum;
		const packuments = {
			'svelte-adapter-uws': {
				time: { [adapterV]: pubTime },
				versions: {
					[adapterV]: {
						name: 'svelte-adapter-uws',
						version: adapterV,
						engines: { node: '>=22.0.0' },
						peerDependencies: { '@sveltejs/kit': '^2.0.0', svelte: '^5.0.0' },
						optionalDependencies: { 'uWebSockets.js': NATIVE_SPEC },
						installTuple: {
							schemaVersion: 2,
							wireProtocol: 1,
							requires: { node: '>=22.0.0', '@sveltejs/kit': '^2.0.0', svelte: '^5.0.0' },
							tested: { '@sveltejs/kit': ['2.70.4'] }
						},
						gitHead: sha('a'),
						dist: { integrity: sri('a'), shasum: sum('a') }
					}
				}
			},
			'svelte-adapter-uws-extensions': {
				time: { [extV]: pubTime },
				versions: {
					[extV]: {
						name: 'svelte-adapter-uws-extensions',
						version: extV,
						engines: { node: '>=22.0.0' },
						peerDependencies: { 'svelte-adapter-uws': '>=' + adapterV },
						gitHead: sha('b'),
						dist: { integrity: sri('b'), shasum: sum('b') }
					}
				}
			},
			'svelte-realtime': {
				time: { [rtV]: pubTime },
				versions: {
					[rtV]: {
						name: 'svelte-realtime',
						version: rtV,
						engines: { node: '>=22.0.0' },
						peerDependencies: { '@sveltejs/kit': '^2.0.0', svelte: '^5.0.0', 'svelte-adapter-uws': '^' + adapterV },
						gitHead: sha('c'),
						dist: { integrity: sri('c'), shasum: sum('c') }
					}
				}
			}
		};
		const record = buildTrainRecordFromRegistry({
			packuments,
			adapterVersion: adapterV,
			siblings: {
				'svelte-adapter-uws': '9.9.9-spoofed',
				'svelte-adapter-uws-extensions': extV,
				'svelte-realtime': rtV
			},
			qualificationReports: ['docs/qualification/' + adapterV + '/train.json'],
			verifiedAt: '2026-12-02'
		});
		expect(record.adapter).toBe(adapterV);
		expect(record.registry['svelte-adapter-uws'].version).toBe(adapterV);
	});
});

describe('joint qualification report v1 contract', () => {
	const sha = (ch) => ch.repeat(40);
	const bytes = {
		adapter: Buffer.from('adapter-tarball'),
		extensions: Buffer.from('extensions-tarball'),
		realtime: Buffer.from('realtime-tarball')
	};
	const candidates = {
		schemaVersion: 1,
		packedWith: { node: 'v22.20.0', npm: '11.5.1', platform: 'linux-x64' },
		packages: [
			{ name: 'svelte-adapter-uws', version: '0.9.0-train.1', commit: sha('a'), tarball: 'a.tgz', ...hashTarballBytes(bytes.adapter) },
			{ name: 'svelte-adapter-uws-extensions', version: '0.9.0-train.11', commit: sha('b'), tarball: 'b.tgz', ...hashTarballBytes(bytes.extensions) },
			{ name: 'svelte-realtime', version: '0.9.0-train.21', commit: sha('c'), tarball: 'c.tgz', ...hashTarballBytes(bytes.realtime) }
		]
	};
	const validReport = () => ({
		schemaVersion: TRAIN_QUALIFICATION_SCHEMA,
		ok: true,
		platform: 'linux-x64',
		node: 'v22.20.0',
		commit: sha('a'),
		packages: candidates.packages.map(({ name, version, commit, integrity }) => ({ name, version, commit, integrity })),
		scenarios: [
			{ name: 'peer-closure', status: 'passed', passed: 4, failed: 0, skipped: 0, failedTitles: [] },
			{ name: 'demo-e2e', status: 'passed', passed: 12, failed: 0, skipped: 0, failedTitles: [] }
		]
	});

	it('accepts passing reports binding all three integrities and ignores unknown keys', () => {
		const report = validReport();
		report.extraMeta = { runId: '42' };
		report.packages[0].extra = true;
		report.scenarios[0].durationMs = 150;
		expect(validateTrainQualificationReport(report, candidates)).toEqual([]);
	});

	it('invalidates evidence when any of the three integrities, versions, commits, or scenarios fail', () => {
		for (const [index, pkgName] of PUBLISH_ORDER.entries()) {
			const bad = validReport();
			bad.packages[index].integrity = hashTarballBytes(Buffer.from('tampered-' + pkgName)).integrity;
			expect(validateTrainQualificationReport(bad, candidates).join('\n'), pkgName)
				.toContain(pkgName + ' integrity');
		}
		const skipped = validReport();
		skipped.scenarios[1] = { name: 'demo-e2e', status: 'skipped', passed: 0, failed: 0, skipped: 1, failedTitles: [] };
		expect(validateTrainQualificationReport(skipped, candidates).join('\n')).toContain('scenario did not pass cleanly');

		const failed = validReport();
		failed.ok = false;
		failed.scenarios[1] = { name: 'demo-e2e', status: 'failed', passed: 11, failed: 1, skipped: 0, failedTitles: ['room broadcast'] };
		expect(validateTrainQualificationReport(failed, candidates).join('\n')).toContain('qualification report did not pass');

		const unknown = { ...validReport(), schemaVersion: 2 };
		expect(validateTrainQualificationReport(unknown, candidates).join('\n'))
			.toContain('unsupported train qualification report schemaVersion 2');
	});
});

describe('complete offline dry-run train release lifecycle', () => {
	it('packs in publish order, verifies hygiene, qualifies all 3 tarballs together, publishes to mock registry, and writes ONE train record with zero correction commits', () => {
		withTempDir('uws-dry-run-train-', (workspace) => {
			const adapterDir = join(workspace, 'repo-adapter');
			const extensionsDir = join(workspace, 'repo-extensions');
			const realtimeDir = join(workspace, 'repo-realtime');
			const candidatesDir = join(workspace, 'candidates');
			mkdirSync(join(adapterDir, 'docs', 'qualification', '0.9.0-train.0'), { recursive: true });
			mkdirSync(join(adapterDir, 'src'), { recursive: true });
			mkdirSync(join(extensionsDir, 'src'), { recursive: true });
			mkdirSync(join(realtimeDir, 'src'), { recursive: true });
			mkdirSync(candidatesDir, { recursive: true });

			// Distinct throwaway versions & commits for each member of the set.
			const VERSIONS = {
				adapter: '0.9.0-train.1',
				extensions: '0.9.0-train.11',
				realtime: '0.9.0-train.21'
			};
			const COMMITS = {
				adapter: '1'.repeat(40),
				extensions: '2'.repeat(40),
				realtime: '3'.repeat(40)
			};

			// --- Step 1: Prepare frozen clean adapter tree (ships ONLY adapter facts, NEVER sibling versions or SHAs) ---
			const adapterPkg = {
				name: 'svelte-adapter-uws',
				version: VERSIONS.adapter,
				type: 'module',
				exports: { '.': './src/index.js', './package.json': './package.json' },
				bin: { 'svelte-adapter-uws-preflight': './src/preflight.js' },
				publishConfig: { tag: 'next' },
				scripts: {
					check: REPO_PKG.scripts.check,
					prepublishOnly: REPO_PKG.scripts.prepublishOnly
				},
				files: [
					'src',
					'README.md',
					'docs',
					'!docs/train-records.json',
					'!docs/qualification/**'
				],
				engines: { node: '>=22.0.0' },
				peerDependencies: {
					'@sveltejs/kit': '^2.0.0 || ^3.0.0',
					svelte: '^4.0.0 || ^5.0.0',
					ws: '^8.0.0'
				},
				optionalDependencies: { 'uWebSockets.js': NATIVE_SPEC },
				installTuple: {
					schemaVersion: 2,
					wireProtocol: 1,
					requires: {
						node: '>=22.0.0',
						'@sveltejs/kit': '^2.0.0 || ^3.0.0',
						svelte: '^4.0.0 || ^5.0.0'
					},
					tested: { '@sveltejs/kit': ['2.70.4', '3.4.1'] }
				}
			};
			const compatibilityV2Csv = [
				'schema_version,owner,current,channel,dist_tag,adapter_version,provenance,adapter,realtime,extensions,node,uwebsockets,train,wire_protocol,procedure,sveltekit',
				'2,svelte-adapter-uws,false,legacy,,,,0.4.x,0.4.x,0.4.x,,,0.4,,,',
				STABLE_ROW_CSV,
				'2,svelte-adapter-uws,true,prerelease,next,' + VERSIONS.adapter + ',workspace,0.9.0-train,0.9.0-train,0.9.0-train,>=22.0.0,' + NATIVE_SPEC + ',0.9,1,docs/releasing.md#prerelease-publication docs/releasing.md#abort,2.70.4 3.4.1',
				''
			].join('\n');
			writeFileSync(join(adapterDir, 'package.json'), JSON.stringify(adapterPkg, null, '\t') + '\n');
			writeFileSync(join(adapterDir, 'src', 'index.js'), 'export const adapterVersion = ' + JSON.stringify(VERSIONS.adapter) + ';\n');
			writeFileSync(join(adapterDir, 'src', 'preflight.js'), '#!/usr/bin/env node\nconsole.log("preflight ok");\n');
			writeFileSync(join(adapterDir, 'README.md'), '# svelte-adapter-uws\n\nTrain series `0.9.0-train`.\n');
			writeFileSync(join(adapterDir, 'docs', 'compatibility.v2.csv'), compatibilityV2Csv);
			// Dev-side files present in checkout that MUST be excluded from packed tarball.
			writeFileSync(join(adapterDir, 'docs', 'train-records.json'), JSON.stringify({ schemaVersion: TRAIN_RECORDS_SCHEMA, records: [] }, null, '\t') + '\n');
			writeFileSync(join(adapterDir, 'docs', 'qualification', '0.9.0-train.0', 'old.json'), '{"ok":true}\n');

			// Validate adapter compatibility v2 offline before packing.
			expect(validateCompatibility(parseCompatibility(compatibilityV2Csv), adapterPkg)).toEqual([]);

			// Freeze & pack step 1: adapter -> candidates.json (partial prefix 1/3)
			const candidatesPath = join(candidatesDir, 'candidates.json');
			const adapterTgz = npmPackInto(adapterDir, candidatesDir);
			recordPackedCandidate(candidatesPath, {
				packedWith: { node: process.version, npm: '11.5.1', platform: process.platform + '-' + process.arch },
				name: 'svelte-adapter-uws',
				version: VERSIONS.adapter,
				commit: COMMITS.adapter,
				tarball: adapterTgz
			});
			expect(readCandidatesManifest(candidatesPath, { allowPartial: true }).manifest.packages).toHaveLength(1);

			// --- Step 2: Extensions may name earlier frozen member (adapter), never later member (realtime) ---
			const extensionsPkg = {
				name: 'svelte-adapter-uws-extensions',
				version: VERSIONS.extensions,
				type: 'module',
				exports: { '.': './src/index.js' },
				files: ['src'],
				engines: { node: '>=22.0.0' },
				peerDependencies: {
					'svelte-adapter-uws': '>=' + VERSIONS.adapter
				}
			};
			writeFileSync(join(extensionsDir, 'package.json'), JSON.stringify(extensionsPkg, null, '\t') + '\n');
			writeFileSync(join(extensionsDir, 'src', 'index.js'), 'export const extensionsVersion = ' + JSON.stringify(VERSIONS.extensions) + ';\n');
			const extensionsTgz = npmPackInto(extensionsDir, candidatesDir);
			recordPackedCandidate(candidatesPath, {
				name: 'svelte-adapter-uws-extensions',
				version: VERSIONS.extensions,
				commit: COMMITS.extensions,
				tarball: extensionsTgz
			});
			expect(readCandidatesManifest(candidatesPath, { allowPartial: true }).manifest.packages).toHaveLength(2);

			// --- Step 3: Realtime may name earlier frozen members (adapter + extensions) ---
			const realtimePkg = {
				name: 'svelte-realtime',
				version: VERSIONS.realtime,
				type: 'module',
				exports: { '.': './src/index.js' },
				files: ['src'],
				engines: { node: '>=22.0.0' },
				peerDependencies: {
					'@sveltejs/kit': '^2.0.0 || ^3.0.0',
					svelte: '^4.0.0 || ^5.0.0',
					'svelte-adapter-uws': '^' + VERSIONS.adapter,
					'svelte-adapter-uws-extensions': '>=' + VERSIONS.extensions
				},
				peerDependenciesMeta: {
					'svelte-adapter-uws-extensions': { optional: true }
				}
			};
			writeFileSync(join(realtimeDir, 'package.json'), JSON.stringify(realtimePkg, null, '\t') + '\n');
			writeFileSync(join(realtimeDir, 'src', 'index.js'), 'export const realtimeVersion = ' + JSON.stringify(VERSIONS.realtime) + ';\n');
			const realtimeTgz = npmPackInto(realtimeDir, candidatesDir);
			recordPackedCandidate(candidatesPath, {
				name: 'svelte-realtime',
				version: VERSIONS.realtime,
				commit: COMMITS.realtime,
				tarball: realtimeTgz
			});

			// Verify complete 3-package candidates.json and exact tarball bytes.
			const { manifest: candidates } = readCandidatesManifest(candidatesPath, { allowPartial: false, verifyTarballs: true });
			expect(candidates.packages.map((entry) => entry.name)).toEqual(PUBLISH_ORDER);

			// Snapshot all 3 frozen package manifests & tarballs to prove ZERO correction commits later.
			const frozenSnapshots = {
				adapterPkg: sha256(readFileSync(join(adapterDir, 'package.json'))),
				extensionsPkg: sha256(readFileSync(join(extensionsDir, 'package.json'))),
				realtimePkg: sha256(readFileSync(join(realtimeDir, 'package.json'))),
				adapterTgz: sha256(readFileSync(join(candidatesDir, adapterTgz))),
				extensionsTgz: sha256(readFileSync(join(candidatesDir, extensionsTgz))),
				realtimeTgz: sha256(readFileSync(join(candidatesDir, realtimeTgz)))
			};

			// --- Step 4: Shipped-file hygiene check on packed adapter tarball ---
			// Must contain schema v2 installTuple, docs/compatibility.v2.csv, NO dev-side files,
			// and ZERO occurrences of unpublished sibling versions or sibling commit SHAs.
			const hygiene = inspectPackedAdapterHygiene(join(candidatesDir, adapterTgz), {
				forbiddenTokens: [
					VERSIONS.extensions,
					VERSIONS.realtime,
					COMMITS.extensions,
					COMMITS.realtime
				]
			});
			expect(hygiene.errors).toEqual([]);
			expect(hygiene.ok).toBe(true);
			expect(hygiene.manifest.installTuple).toEqual(adapterPkg.installTuple);

			// --- Step 5: Joint qualification against all 3 packed tarballs together ---
			const unpackedManifests = Object.fromEntries(
				candidates.packages.map((entry) => {
					const files = readTarballFiles(join(candidatesDir, entry.tarball));
					const parsed = JSON.parse(files.get('package.json').toString('utf8'));
					expect(parsed.name).toBe(entry.name);
					expect(parsed.version).toBe(entry.version);
					expect(files.has('src/index.js')).toBe(true);
					return [entry.name, parsed];
				})
			);
			const peerGraphErrors = tupleGraphErrors(
				[
					adapterMember(unpackedManifests['svelte-adapter-uws']),
					siblingMember(unpackedManifests['svelte-adapter-uws-extensions']),
					siblingMember(unpackedManifests['svelte-realtime'])
				],
				unpackedManifests['svelte-adapter-uws'].installTuple.requires,
				'dry-run-joint-qualification'
			);
			expect(peerGraphErrors).toEqual([]);

			// Emit passing joint qualification reports (schemaVersion 1) binding all 3 exact integrities.
			const qualDir = join(adapterDir, 'docs', 'qualification', VERSIONS.adapter);
			mkdirSync(qualDir, { recursive: true });
			const reportRelPaths = [];
			const reportAbsPaths = [];
			for (const platform of ['linux-x64', 'win32-x64']) {
				const report = {
					schemaVersion: TRAIN_QUALIFICATION_SCHEMA,
					ok: true,
					platform,
					node: process.version,
					commit: COMMITS.adapter,
					packages: candidates.packages.map(({ name, version, commit, integrity }) => ({
						name,
						version,
						commit,
						integrity
					})),
					scenarios: [
						{ name: 'peer-closure', status: 'passed', passed: 3, failed: 0, skipped: 0, failedTitles: [] },
						{ name: 'packed-exports', status: 'passed', passed: 3, failed: 0, skipped: 0, failedTitles: [] }
					]
				};
				const fileName = 'train-' + platform + '.json';
				const rel = 'docs/qualification/' + VERSIONS.adapter + '/' + fileName;
				const abs = join(qualDir, fileName);
				writeFileSync(abs, JSON.stringify(report, null, '\t') + '\n');
				reportRelPaths.push(rel);
				reportAbsPaths.push(abs);
			}

			const evidence = verifyQualificationEvidence(candidatesPath, reportAbsPaths, {
				requiredPlatforms: ['linux-x64', 'win32-x64']
			});
			expect(evidence.errors).toEqual([]);
			expect(evidence.ok).toBe(true);

			// A report with a stale integrity for even one package is NOT valid evidence.
			const tamperedReportPath = join(workspace, 'tampered-report.json');
			const tamperedReport = JSON.parse(readFileSync(reportAbsPaths[0], 'utf8'));
			tamperedReport.packages[1].integrity = hashTarballBytes(Buffer.from('stale-extensions')).integrity;
			writeFileSync(tamperedReportPath, JSON.stringify(tamperedReport, null, '\t') + '\n');
			const badEvidence = verifyQualificationEvidence(candidatesPath, [tamperedReportPath]);
			expect(badEvidence.ok).toBe(false);
			expect(badEvidence.errors.join('\n')).toContain('svelte-adapter-uws-extensions integrity');

			// Verify CLI `verify-qualification` passes on the exact reports too.
			const cliQual = spawnSync(process.execPath, [
				CLI, 'verify-qualification',
				'--candidates', candidatesPath,
				'--report', reportAbsPaths[0],
				'--report', reportAbsPaths[1]
			], { encoding: 'utf8', windowsHide: true });
			expect(cliQual.status, cliQual.stderr).toBe(0);

			// --- Step 6: Simulate mock-registry publish of all 3 exact qualified tarballs in publish order ---
			const publishedAt = {
				'svelte-adapter-uws': '2026-12-02T19:00:01.000Z',
				'svelte-adapter-uws-extensions': '2026-12-02T19:00:02.000Z',
				'svelte-realtime': '2026-12-02T19:00:03.000Z'
			};
			/** @type {Record<string, any>} */
			const mockPackuments = {
				'svelte-adapter-uws': { 'dist-tags': {}, time: {}, versions: {} },
				'svelte-adapter-uws-extensions': { 'dist-tags': {}, time: {}, versions: {} },
				'svelte-realtime': { 'dist-tags': {}, time: {}, versions: {} }
			};
			for (const entry of candidates.packages) {
				const { integrity, shasum, bytes: tgzBytes } = hashTarball(join(candidatesDir, entry.tarball));
				expect(integrity).toBe(entry.integrity);
				expect(shasum).toBe(entry.shasum);
				const packedPkg = JSON.parse(readTarballFiles(tgzBytes).get('package.json').toString('utf8'));
				mockPackuments[entry.name].versions[entry.version] = {
					...packedPkg,
					gitHead: entry.commit,
					dist: { integrity, shasum }
				};
				mockPackuments[entry.name].time[entry.version] = publishedAt[entry.name];
				// First published under quarantine `candidate` dist-tag, never touching `next` yet.
				mockPackuments[entry.name]['dist-tags'].candidate = entry.version;
			}

			// --- Step 7: Write ONE dev-side post-publish train record from registry data (ZERO correction commits) ---
			const trainRecord = buildTrainRecordFromRegistry({
				packuments: mockPackuments,
				adapterVersion: VERSIONS.adapter,
				siblings: {
					'svelte-adapter-uws-extensions': VERSIONS.extensions,
					'svelte-realtime': VERSIONS.realtime
				},
				qualificationReports: reportRelPaths,
				verifiedAt: '2026-12-02'
			});
			const trainRecordsDoc = {
				schemaVersion: TRAIN_RECORDS_SCHEMA,
				records: [trainRecord]
			};
			writeFileSync(join(adapterDir, 'docs', 'train-records.json'), JSON.stringify(trainRecordsDoc, null, '\t') + '\n');

			// Assert ZERO correction commits: every frozen package manifest & tarball is byte-identical!
			expect(sha256(readFileSync(join(adapterDir, 'package.json')))).toBe(frozenSnapshots.adapterPkg);
			expect(sha256(readFileSync(join(extensionsDir, 'package.json')))).toBe(frozenSnapshots.extensionsPkg);
			expect(sha256(readFileSync(join(realtimeDir, 'package.json')))).toBe(frozenSnapshots.realtimePkg);
			expect(sha256(readFileSync(join(candidatesDir, adapterTgz)))).toBe(frozenSnapshots.adapterTgz);
			expect(sha256(readFileSync(join(candidatesDir, extensionsTgz)))).toBe(frozenSnapshots.extensionsTgz);
			expect(sha256(readFileSync(join(candidatesDir, realtimeTgz)))).toBe(frozenSnapshots.realtimeTgz);

			// Promote `next` across all three packages only after post-publish checks succeed.
			for (const entry of candidates.packages) {
				mockPackuments[entry.name]['dist-tags'].next = entry.version;
				delete mockPackuments[entry.name]['dist-tags'].candidate;
			}

			// --- Step 8: Offline + registry validation + consumer resolution ---
			const releases = new Map([
				[VERSIONS.adapter, { channel: 'next', integrity: candidates.packages[0].integrity, publishedAt: publishedAt['svelte-adapter-uws'] }]
			]);
			const readLocalReport = (rel) => {
				const abs = join(adapterDir, ...rel.split('/'));
				try { return readFileSync(abs, 'utf8'); } catch { return null; }
			};
			expect(validateTrainRecords(trainRecordsDoc, {
				releases,
				readReport: readLocalReport,
				today: '2026-12-02'
			})).toEqual([]);
			expect(validateInstallTuple(adapterPkg, {
				currentRow: parseCompatibility(compatibilityV2Csv).find((row) => row.current === 'true'),
				wireProtocol: 1,
				sveltekit: ['2.70.4', '3.4.1'],
				trainRecords: trainRecordsDoc,
				releases,
				readReport: readLocalReport,
				qualifiedVersions: () => [VERSIONS.adapter],
				listReports: () => reportRelPaths,
				today: '2026-12-02'
			})).toEqual([]);

			const registryCheck = validateInstallTupleAgainstRegistry(
				adapterPkg,
				mockPackuments,
				readLocalReport,
				{},
				[],
				trainRecordsDoc
			);
			expect(registryCheck.errors).toEqual([]);
			expect(registryCheck.pending).toEqual([]);

			// Consumer resolution with dev-side train record:
			const resolvedWithRecord = resolveInstallTuple('next', mockPackuments, { trainRecords: trainRecordsDoc });
			expect(resolvedWithRecord).toMatchObject({
				channel: 'next',
				packages: {
					'svelte-adapter-uws': VERSIONS.adapter,
					'svelte-adapter-uws-extensions': VERSIONS.extensions,
					'svelte-realtime': VERSIONS.realtime
				},
				wireProtocol: 1,
				preflight: 'svelte-adapter-uws-preflight',
				source: 'record',
				skipped: []
			});

			// Consumer resolution purely from npm registry packuments (no dev-side train records):
			const resolvedPureRegistry = resolveInstallTuple('next', mockPackuments);
			expect(resolvedPureRegistry).toMatchObject({
				channel: 'next',
				packages: {
					'svelte-adapter-uws': VERSIONS.adapter,
					'svelte-adapter-uws-extensions': VERSIONS.extensions,
					'svelte-realtime': VERSIONS.realtime
				},
				wireProtocol: 1,
				preflight: 'svelte-adapter-uws-preflight',
				source: 'release',
				skipped: []
			});
		});
	}, 60_000);
});

describe('shipped-file hygiene on this real adapter repository', () => {
	it('packs schemaVersion 2 installTuple, compatibility.v2.csv, zero dev-side records, and zero sibling commit SHAs', () => {
		const siblingShas = [...new Set([...WORKFLOW_HEADS.matchAll(/[0-9a-f]{40}/g)].map((match) => match[0]))];
		expect(siblingShas.length).toBeGreaterThanOrEqual(2);
		withTempDir('uws-real-pack-hygiene-', (dir) => {
			const filename = npmPackInto(REPO, dir);
			const result = inspectPackedAdapterHygiene(join(dir, filename), {
				forbiddenTokens: siblingShas
			});
			expect(result.errors).toEqual([]);
			expect(result.ok).toBe(true);
			expect(result.manifest.installTuple.schemaVersion).toBe(2);
			expect('siblings' in result.manifest.installTuple).toBe(false);
			expect('published' in result.manifest.installTuple).toBe(false);
			expect(result.files).toContain('docs/compatibility.v2.csv');
			expect(result.files).not.toContain('docs/compatibility.v1.csv');
			expect(result.files).not.toContain('docs/train-records.json');
			expect(result.files.some((file) => file.startsWith('docs/qualification/'))).toBe(false);
		});
	}, 120_000);
});
