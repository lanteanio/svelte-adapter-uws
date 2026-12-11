#!/usr/bin/env node
/**
 * Coordinated three-package train candidate tooling (`candidates.json`
 * schemaVersion 1, joint pre-publish qualification reports schemaVersion 1,
 * post-publish train record construction from npm registry metadata, and
 * packed-tarball shipped-file hygiene inspection).
 *
 * Usage:
 *   node scripts/train-candidates.js record --candidates FILE --name PKG --version VER --commit SHA --tarball REL.tgz [--node V] [--npm V] [--platform P]
 *   node scripts/train-candidates.js verify --candidates FILE [--allow-partial]
 *   node scripts/train-candidates.js verify-qualification --candidates FILE --report REPORT.json [--report REPORT2.json ...]
 *   node scripts/train-candidates.js verify-publish --candidates FILE --checkout DIRECTORY --report REPORT.json
 *   node scripts/train-candidates.js record-registry --candidates FILE --report REPORT.json [--report REPORT2.json ...]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { valid } from 'semver';
import {
	ADAPTER,
	NATIVE,
	nativeIdentity,
	PREFLIGHT_BIN,
	PUBLISH_ORDER,
	SIBLINGS,
	TRAIN_QUALIFICATION_SCHEMA,
	adapterMember,
	bundlesNative,
	fetchPackuments,
	siblingMember,
	trainQualificationReportErrors,
	tupleGraphErrors
} from './install-tuple.js';

export const CANDIDATES_SCHEMA_VERSION = 1;
export const TRAIN_QUALIFICATION_SCHEMA_VERSION = TRAIN_QUALIFICATION_SCHEMA;
export { PUBLISH_ORDER };

const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const SHASUM_RE = /^[0-9a-f]{40}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

const plain = (value) => Object.prototype.toString.call(value) === '[object Object]';
const nonEmptyLine = (value) => typeof value === 'string' && value.trim() !== '' && value === value.trim() && !CONTROL_CHAR_RE.test(value);

/**
 * Compute npm-compatible sha512 SRI integrity and sha1 hex shasum over raw
 * tarball bytes.
 *
 * @param {Buffer} bytes
 * @returns {{ integrity: string, shasum: string }}
 */
export function hashTarballBytes(bytes) {
	return {
		integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
		shasum: createHash('sha1').update(bytes).digest('hex')
	};
}

/**
 * Verify that registry identities still refer to the exact qualified bytes.
 * Hosted publication may omit gitHead. A registry gitHead, when present,
 * always has to agree with the frozen commit.
 * @param {Array<{ name: string, version: string, commit: string, integrity: string, shasum: string }>} packages
 * @param {Record<string, any>} packuments
 * @param {boolean} [requireCommit]
 */
export function verifyCandidateRegistry(packages, packuments, requireCommit = false) {
	for (const candidate of packages) {
		const published = packuments[candidate.name]?.versions?.[candidate.version];
		const identity = candidate.name + '@' + candidate.version;
		if (published?.dist?.integrity !== candidate.integrity || published?.dist?.shasum !== candidate.shasum) {
			throw new Error(identity + ' has no matching published integrity and shasum');
		}
		if ((requireCommit || published.gitHead !== undefined) && published.gitHead !== candidate.commit) {
			throw new Error(identity + ' has no matching registry gitHead');
		}
	}
}

/**
 * Confirm a pack receipt describes one frozen candidate and its exact bytes.
 * @param {{ name: string, version: string, integrity: string, shasum: string }} candidate
 * @param {unknown} receipt
 */
export function verifyCandidatePackReceipt(candidate, receipt) {
	if (!Array.isArray(receipt) || receipt.length !== 1) throw new Error('npm pack must report exactly one candidate');
	const [packed] = receipt;
	if (packed?.name !== candidate.name || packed?.version !== candidate.version ||
		packed?.integrity !== candidate.integrity || packed?.shasum !== candidate.shasum) {
		throw new Error('npm pack receipt does not match ' + candidate.name + '@' + candidate.version);
	}
}

/** @param {string} checkout */
function readCleanCheckout(checkout) {
	const gitDirectory = resolve(checkout, '.git');
	if (!existsSync(gitDirectory) || !statSync(gitDirectory).isDirectory()) {
		throw new Error('verification must run against the primary clone with a .git directory');
	}
	const git = (args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
	if (git(['status', '--porcelain', '--untracked-files=all'])) throw new Error('candidate checkout contains changes');
	return git(['rev-parse', 'HEAD']);
}

/** @param {string} checkout */
function readDryRunPack(checkout) {
	const windows = process.platform === 'win32';
	const pack = spawnSync(windows ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], {
		cwd: checkout, encoding: 'utf8', shell: windows, windowsHide: true,
		timeout: 120_000, maxBuffer: 8 * 1024 * 1024
	});
	if (pack.error || pack.status !== 0) throw new Error('npm pack dry run failed: ' + (pack.error?.message ?? pack.stderr));
	try { return JSON.parse(pack.stdout); }
	catch { throw new Error('npm pack must write a JSON-only receipt'); }
}

/** @param {string} candidatesPath @param {string[]} reports */
function requireQualification(candidatesPath, reports) {
	if (!candidatesPath || reports.length === 0) throw new Error('a candidate manifest and at least one qualification report are required');
	const qualification = verifyQualificationEvidence(candidatesPath, reports);
	if (!qualification.ok) throw new Error(qualification.errors.join('\n'));
	return qualification.candidates.packages;
}

/** @param {string} checkout @param {string} candidatesPath @param {string[]} reports */
async function verifyPublish(checkout, candidatesPath, reports) {
	if (!checkout) throw new Error('verify-publish requires --checkout');
	const packages = requireQualification(candidatesPath, reports);
	const head = readCleanCheckout(checkout);
	const pkg = JSON.parse(readFileSync(resolve(checkout, 'package.json'), 'utf8'));
	const index = packages.findIndex((entry) => entry.name === pkg.name);
	const candidate = packages[index];
	if (!candidate || candidate.version !== pkg.version || candidate.commit !== head) {
		throw new Error('checkout name, version and HEAD must match a frozen candidate');
	}
	if (index > 0) verifyCandidateRegistry(packages.slice(0, index), await fetchPackuments(), true);
	verifyCandidatePackReceipt(candidate, readDryRunPack(checkout));
	if (readCleanCheckout(checkout) !== head) throw new Error('candidate HEAD changed during verification');
	return candidate;
}

/** @param {string} file @param {ReturnType<typeof buildTrainRecordFromRegistry>} record */
function appendTrainRecord(file, record) {
	const lock = file + '.lock';
	const tmp = file + '.' + randomUUID();
	const handle = openSync(lock, 'wx');
	try {
		const doc = JSON.parse(readFileSync(file, 'utf8'));
		if (doc.schemaVersion !== 1 || !Array.isArray(doc.records)) throw new Error('invalid development train record file');
		if (doc.records.some((entry) => entry.adapter === record.adapter)) throw new Error(record.adapter + ' already has a train record');
		doc.records.push(record);
		writeFileSync(tmp, JSON.stringify(doc, null, '\t') + '\n', { flag: 'wx' });
		renameSync(tmp, file);
	} finally {
		try { if (existsSync(tmp)) unlinkSync(tmp); }
		finally { closeSync(handle); unlinkSync(lock); }
	}
}

/** @param {string} candidatesPath @param {string[]} reports */
async function recordRegistry(candidatesPath, reports) {
	const packages = requireQualification(candidatesPath, reports);
	const root = fileURLToPath(new URL('../', import.meta.url));
	const packuments = await fetchPackuments();
	verifyCandidateRegistry(packages, packuments);
	const versions = Object.fromEntries(packages.map((entry) => [entry.name, entry.version]));
	const commits = Object.fromEntries(packages.map((entry) => [entry.name, entry.commit]));
	const expectedReportDir = `docs/qualification/${versions[ADAPTER]}/`;
	const reportPaths = reports.map((file) => relative(root, realpathSync(file)).split(sep).join('/'));
	if (new Set(reportPaths).size !== reportPaths.length || reportPaths.some((file) => !file.startsWith(expectedReportDir))) {
		throw new Error('use each qualification report once from ' + expectedReportDir);
	}
	const record = buildTrainRecordFromRegistry({
		packuments, adapterVersion: versions[ADAPTER], siblings: versions, commits,
		qualificationReports: reportPaths, verifiedAt: new Date().toISOString()
	});
	appendTrainRecord(resolve(root, 'docs/train-records.json'), record);
	return record;
}

/**
 * Read a tarball file and compute its exact integrity and shasum digests.
 *
 * @param {string} tarballPath
 * @returns {{ integrity: string, shasum: string, bytes: Buffer }}
 */
export function hashTarball(tarballPath) {
	const bytes = readFileSync(tarballPath);
	return { ...hashTarballBytes(bytes), bytes };
}

/**
 * Whether `tarball` is a safe relative `.tgz` path inside `candidatesDir`.
 * Rejects backslashes, colons (Windows drive-relative or drive-qualified paths),
 * absolute paths, empty/dot/dot-dot raw segments, bare `.tgz` filenames, and
 * paths that escape `candidatesDir`.
 *
 * @param {string} tarball
 * @param {string} [candidatesDir]
 * @returns {boolean}
 */
export function isSafeRelativeTarball(tarball, candidatesDir) {
	if (!nonEmptyLine(tarball)) return false;
	if (tarball.includes('\\') || tarball.includes(':') || isAbsolute(tarball) || posix.isAbsolute(tarball)) return false;
	if (!tarball.endsWith('.tgz')) return false;
	const segments = tarball.split('/');
	if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
	if (posix.basename(tarball) === '.tgz') return false;
	const normalized = posix.normalize(tarball);
	if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) return false;
	if (candidatesDir !== undefined) {
		const base = resolve(candidatesDir);
		const target = resolve(base, ...segments);
		const rel = relative(base, target);
		if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false;
	}
	return true;
}

/**
 * Resolve `tarball` under `candidatesDir` while refusing symlinked files,
 * symlinked/junctioned parent directories, and any realpath escape outside the
 * canonical candidates directory.
 *
 * @param {string} candidatesDir
 * @param {string} tarball
 * @returns {{ target: string | null, error: string | null }}
 */
function resolveSafeTarballPath(candidatesDir, tarball) {
	const base = resolve(candidatesDir);
	if (!isSafeRelativeTarball(tarball, base)) {
		return { target: null, error: 'tarball escapes candidates directory: ' + tarball };
	}
	let baseReal;
	try {
		if (!statSync(base).isDirectory()) {
			return { target: null, error: 'candidates directory is not a directory: ' + base };
		}
		baseReal = realpathSync.native(base);
	} catch {
		return { target: null, error: 'candidates directory does not exist: ' + base };
	}
	const segments = tarball.split('/');
	let cursor = base;
	for (let index = 0; index < segments.length; index++) {
		cursor = resolve(cursor, segments[index]);
		let stat;
		try {
			stat = lstatSync(cursor);
		} catch {
			return { target: null, error: 'tarball is missing at ' + tarball };
		}
		if (stat.isSymbolicLink()) {
			return { target: null, error: 'tarball path traverses or names a symbolic link: ' + tarball };
		}
		if (index < segments.length - 1) {
			if (!stat.isDirectory()) {
				return { target: null, error: 'tarball parent is not a directory: ' + tarball };
			}
		} else if (!stat.isFile()) {
			return { target: null, error: 'tarball must be a regular file: ' + tarball };
		}
	}
	let targetReal;
	try {
		targetReal = realpathSync.native(cursor);
	} catch {
		return { target: null, error: 'tarball is missing at ' + tarball };
	}
	const rel = relative(baseReal, targetReal);
	if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
		return { target: null, error: 'tarball resolves outside candidates directory: ' + tarball };
	}
	return { target: targetReal, error: null };
}

/**
 * Validate a parsed `candidates.json` manifest (schemaVersion 1).
 * Unknown keys are ignored; unknown `schemaVersion` values are refused.
 * Packages must appear in exact publish order (`adapter`, `extensions`,
 * `realtime`), each at most once (or a non-empty prefix when `allowPartial` is
 * true during sequential freeze-and-pack).
 *
 * @param {any} manifest
 * @param {{ allowPartial?: boolean, label?: string }} [options]
 * @returns {string[]}
 */
export function validateCandidatesManifest(manifest, options = {}) {
	const { allowPartial = false, label = 'candidates.json' } = options;
	const errors = [];
	if (!plain(manifest)) return [label + ': must be a JSON object'];
	if (manifest.schemaVersion !== CANDIDATES_SCHEMA_VERSION) {
		return [label + ': unsupported schemaVersion ' + JSON.stringify(manifest.schemaVersion) + ' (expected ' + CANDIDATES_SCHEMA_VERSION + ')'];
	}
	if (!plain(manifest.packedWith)) {
		errors.push(label + ': packedWith must be an object');
	} else {
		for (const field of ['node', 'npm', 'platform']) {
			if (!nonEmptyLine(manifest.packedWith[field])) {
				errors.push(label + ': packedWith.' + field + ' must be a non-empty single-line string');
			}
		}
	}
	if (!Array.isArray(manifest.packages)) {
		errors.push(label + ': packages must be an array');
		return errors;
	}
	const count = manifest.packages.length;
	if (allowPartial) {
		if (count < 1 || count > PUBLISH_ORDER.length) {
			errors.push(label + ': packages must contain 1 to ' + PUBLISH_ORDER.length + ' entries in publish order');
		}
	} else if (count !== PUBLISH_ORDER.length) {
		errors.push(label + ': packages must contain all ' + PUBLISH_ORDER.length + ' packages in publish order (' + PUBLISH_ORDER.join(', ') + ')');
	}
	const seen = new Set();
	for (let index = 0; index < count; index++) {
		const entry = manifest.packages[index];
		const where = label + ' packages[' + index + ']';
		if (!plain(entry)) {
			errors.push(where + ': must be an object');
			continue;
		}
		const expectedName = PUBLISH_ORDER[index];
		if (typeof entry.name !== 'string' || !PUBLISH_ORDER.includes(entry.name)) {
			errors.push(where + ': unknown package name ' + JSON.stringify(entry.name));
		} else {
			if (seen.has(entry.name)) errors.push(where + ': duplicate package ' + entry.name);
			seen.add(entry.name);
			if (expectedName && entry.name !== expectedName) {
				errors.push(where + ': expected ' + expectedName + ' at publish-order position ' + index + ', got ' + entry.name);
			}
		}
		if (typeof entry.version !== 'string' || valid(entry.version) !== entry.version) {
			errors.push(where + ': version must be canonical SemVer, not ' + JSON.stringify(entry.version));
		}
		if (typeof entry.commit !== 'string' || !GIT_SHA_RE.test(entry.commit)) {
			errors.push(where + ': commit must be a 40-hex lowercase git SHA');
		}
		if (!isSafeRelativeTarball(entry.tarball)) {
			errors.push(where + ': tarball must be a relative .tgz path inside the candidates directory');
		}
		if (typeof entry.integrity !== 'string' || !INTEGRITY_RE.test(entry.integrity)) {
			errors.push(where + ': integrity must be a sha512 SRI digest');
		}
		if (typeof entry.shasum !== 'string' || !SHASUM_RE.test(entry.shasum)) {
			errors.push(where + ': shasum must be a 40-hex lowercase sha1 digest');
		}
	}
	return errors;
}

/**
 * Validate `candidates.json` AND verify that every listed tarball exists on
 * disk inside `candidatesDir` and matches its recorded `integrity` and `shasum`
 * byte for byte.
 *
 * @param {any} manifest
 * @param {string} candidatesDir
 * @param {{ allowPartial?: boolean, label?: string }} [options]
 * @returns {string[]}
 */
export function verifyCandidatesTarballs(manifest, candidatesDir, options = {}) {
	const { allowPartial = false, label = 'candidates.json' } = options;
	const errors = validateCandidatesManifest(manifest, { allowPartial, label });
	if (errors.length > 0) return errors;
	for (const entry of manifest.packages) {
		const where = label + ' ' + entry.name + '@' + entry.version;
		const resolved = resolveSafeTarballPath(candidatesDir, entry.tarball);
		if (resolved.error !== null) {
			errors.push(where + ': ' + resolved.error);
			continue;
		}
		const actual = hashTarball(resolved.target);
		if (actual.integrity !== entry.integrity) {
			errors.push(where + ': tarball integrity mismatch (expected ' + entry.integrity + ', got ' + actual.integrity + ')');
		}
		if (actual.shasum !== entry.shasum) {
			errors.push(where + ': tarball shasum mismatch (expected ' + entry.shasum + ', got ' + actual.shasum + ')');
		}
	}
	return errors;
}

/**
 * Build one candidate entry by hashing the exact packed tarball on disk.
 *
 * @param {{ name: string, version: string, commit: string, tarball: string, candidatesDir: string }} params
 */
export function createCandidateEntry({ name, version, commit, tarball, candidatesDir }) {
	const resolved = resolveSafeTarballPath(candidatesDir, tarball);
	if (resolved.error !== null) {
		throw new Error(resolved.error);
	}
	const { integrity, shasum } = hashTarball(resolved.target);
	return { name, version, commit, tarball, integrity, shasum };
}

/**
 * Read, parse, validate, and optionally hash-verify a `candidates.json` file.
 *
 * @param {string} filePath
 * @param {{ allowPartial?: boolean, verifyTarballs?: boolean }} [options]
 */
export function readCandidatesManifest(filePath, options = {}) {
	const { allowPartial = false, verifyTarballs = true } = options;
	const absolute = resolve(filePath);
	const dir = dirname(absolute);
	const manifest = JSON.parse(readFileSync(absolute, 'utf8'));
	const errors = verifyTarballs
		? verifyCandidatesTarballs(manifest, dir, { allowPartial, label: filePath })
		: validateCandidatesManifest(manifest, { allowPartial, label: filePath });
	if (errors.length > 0) throw new Error(errors.join('\n'));
	return { manifest, dir };
}

/**
 * Validate and write a `candidates.json` manifest to disk.
 *
 * @param {string} filePath
 * @param {object} manifest
 * @param {{ allowPartial?: boolean, verifyTarballs?: boolean }} [options]
 */
export function writeCandidatesManifest(filePath, manifest, options = {}) {
	const { allowPartial = false, verifyTarballs = true } = options;
	const absolute = resolve(filePath);
	const dir = dirname(absolute);
	const errors = verifyTarballs
		? verifyCandidatesTarballs(manifest, dir, { allowPartial, label: filePath })
		: validateCandidatesManifest(manifest, { allowPartial, label: filePath });
	if (errors.length > 0) throw new Error(errors.join('\n'));
	mkdirSync(dir, { recursive: true });
	writeFileSync(absolute, JSON.stringify(manifest, null, '\t') + '\n');
	return manifest;
}

/**
 * Record the next packed candidate into `candidates.json` during sequential
 * publish-order freeze-and-pack (`adapter` -> `extensions` -> `realtime`).
 *
 * @param {string} filePath
 * @param {{ packedWith?: { node: string, npm: string, platform: string }, name: string, version: string, commit: string, tarball: string }} params
 */
export function recordPackedCandidate(filePath, { packedWith, name, version, commit, tarball }) {
	const absolute = resolve(filePath);
	const dir = dirname(absolute);
	let manifest;
	if (existsSync(absolute)) {
		const loaded = readCandidatesManifest(absolute, { allowPartial: true, verifyTarballs: true });
		manifest = structuredClone(loaded.manifest);
		const expectedNext = PUBLISH_ORDER[manifest.packages.length];
		if (!expectedNext) {
			throw new Error(filePath + ' already contains all three packages in publish order');
		}
		if (name !== expectedNext) {
			throw new Error('sequential freeze-and-pack requires ' + expectedNext + ' next, not ' + JSON.stringify(name));
		}
	} else {
		if (name !== PUBLISH_ORDER[0]) {
			throw new Error('sequential freeze-and-pack must start with ' + PUBLISH_ORDER[0] + ', not ' + JSON.stringify(name));
		}
		manifest = {
			schemaVersion: CANDIDATES_SCHEMA_VERSION,
			packedWith: packedWith ?? {
				node: process.version,
				npm: 'unknown',
				platform: process.platform + '-' + process.arch
			},
			packages: []
		};
	}
	const entry = createCandidateEntry({ name, version, commit, tarball, candidatesDir: dir });
	manifest.packages.push(entry);
	return writeCandidatesManifest(absolute, manifest, { allowPartial: true, verifyTarballs: true });
}

/**
 * Validate a joint pre-publish qualification report against a complete
 * three-package `candidates.json` manifest. Evidence is valid ONLY when all
 * three integrities (plus versions and commits) match `candidates.json`,
 * `ok === true`, and every scenario passed with zero failures and zero skips.
 *
 * @param {any} report
 * @param {any} candidatesManifest
 * @param {string} [label]
 * @returns {string[]}
 */
export function validateTrainQualificationReport(report, candidatesManifest, label = 'qualification-report.json') {
	const candidateErrors = validateCandidatesManifest(candidatesManifest, { allowPartial: false, label: 'candidates.json' });
	if (candidateErrors.length > 0) return candidateErrors;
	return trainQualificationReportErrors(report, candidatesManifest.packages, label);
}

/**
 * Verify a complete `candidates.json` (and its three tarballs on disk) together
 * with one or more joint qualification reports.
 *
 * @param {string} candidatesPath
 * @param {string[]} reportPaths
 * @param {{ requiredPlatforms?: string[] }} [options]
 * @returns {{ ok: boolean, errors: string[], candidates: any, reports: any[] }}
 */
export function verifyQualificationEvidence(candidatesPath, reportPaths, options = {}) {
	const errors = [];
	let candidates = null;
	try {
		candidates = readCandidatesManifest(candidatesPath, { allowPartial: false, verifyTarballs: true }).manifest;
	} catch (error) {
		return { ok: false, errors: String(error.message).split('\n'), candidates: null, reports: [] };
	}
	if (!Array.isArray(reportPaths) || reportPaths.length === 0) {
		return { ok: false, errors: ['at least one qualification report is required'], candidates, reports: [] };
	}
	const reports = [];
	const platforms = new Set();
	for (const reportPath of reportPaths) {
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(resolve(reportPath), 'utf8'));
		} catch (error) {
			errors.push(reportPath + ': unreadable JSON (' + error.message + ')');
			continue;
		}
		const reportErrors = validateTrainQualificationReport(parsed, candidates, reportPath);
		errors.push(...reportErrors);
		if (reportErrors.length === 0) platforms.add(parsed.platform);
		reports.push(parsed);
	}
	for (const platform of options.requiredPlatforms ?? []) {
		if (!platforms.has(platform)) errors.push('missing passing qualification report for required platform ' + platform);
	}
	return { ok: errors.length === 0, errors, candidates, reports };
}

/**
 * Construct ONE post-publish dev-side train record directly from npm registry
 * packuments after all three packages of a train are live.
 *
 * @param {{ packuments: Record<string, any>, adapterVersion: string, siblings: Record<string, string>, qualificationReports: string[], verifiedAt: string, commits?: Record<string, string> }} params
 */
export function buildTrainRecordFromRegistry({ packuments, adapterVersion, siblings, qualificationReports, verifiedAt, commits = {} }) {
	const adapterManifest = packuments[ADAPTER]?.versions?.[adapterVersion];
	if (!adapterManifest) throw new Error(ADAPTER + '@' + adapterVersion + ' is not in registry packuments');
	const tuple = adapterManifest.installTuple;
	if (!plain(tuple) || tuple.schemaVersion !== 2) {
		throw new Error(ADAPTER + '@' + adapterVersion + ' must declare schemaVersion 2 installTuple');
	}
	const members = [adapterMember(adapterManifest)];
	const versions = { ...siblings, [ADAPTER]: adapterVersion };
	for (const name of SIBLINGS) {
		const siblingManifest = packuments[name]?.versions?.[siblings[name]];
		if (!siblingManifest) throw new Error(name + '@' + siblings[name] + ' is not in registry packuments');
		members.push(siblingMember(siblingManifest));
	}
	const graphErrors = tupleGraphErrors(members, tuple.requires, ADAPTER + '@' + adapterVersion);
	if (graphErrors.length > 0) throw new Error(graphErrors.join('\n'));

	const registry = {};
	for (const name of PUBLISH_ORDER) {
		const version = versions[name];
		const manifest = packuments[name].versions[version];
		const publishedAt = packuments[name].time?.[version];
		if (typeof publishedAt !== 'string') throw new Error(name + '@' + version + ' is missing registry publication time');
		if (typeof manifest.dist?.integrity !== 'string' || typeof manifest.dist?.shasum !== 'string') {
			throw new Error(name + '@' + version + ' is missing registry dist integrity/shasum');
		}
		const commit = typeof manifest.gitHead === 'string' ? manifest.gitHead : (commits[name] ?? null);
		registry[name] = {
			version,
			commit,
			integrity: manifest.dist.integrity,
			shasum: manifest.dist.shasum,
			publishedAt
		};
	}

	return {
		adapter: adapterVersion,
		siblings: {
			'svelte-realtime': siblings['svelte-realtime'],
			'svelte-adapter-uws-extensions': siblings['svelte-adapter-uws-extensions']
		},
		wireProtocol: tuple.wireProtocol,
		native: nativeIdentity(adapterManifest),
		...(bundlesNative(adapterManifest) ? { bundledNative: true } : {}),
		node: adapterManifest.engines?.node,
		requires: tuple.requires,
		tested: tuple.tested,
		preflight: adapterManifest.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null,
		registry,
		qualification: {
			verifiedAt,
			reports: [...qualificationReports]
		}
	};
}

/**
 * Extract all regular file entries from a gzipped npm tarball into a Map of
 * package-relative paths -> Buffer contents.
 *
 * @param {string | Buffer} tarballPathOrBytes
 * @returns {Map<string, Buffer>}
 */
export function readTarballFiles(tarballPathOrBytes) {
	const raw = Buffer.isBuffer(tarballPathOrBytes) ? tarballPathOrBytes : readFileSync(tarballPathOrBytes);
	const tar = gunzipSync(raw);
	const files = new Map();
	let paxPath = null;
	for (let offset = 0; offset + 512 <= tar.length;) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const field = (start, length) => {
			const slice = header.subarray(start, start + length);
			const end = slice.indexOf(0);
			return slice.subarray(0, end < 0 ? length : end).toString('utf8');
		};
		const rawSize = field(124, 12).trim();
		if (rawSize !== '' && !/^[0-7]+$/.test(rawSize)) {
			throw new Error('invalid tar entry size ' + JSON.stringify(rawSize) + ' at offset ' + offset);
		}
		const size = rawSize === '' ? 0 : parseInt(rawSize, 8);
		if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) {
			throw new Error('tar entry size ' + size + ' exceeds archive bounds at offset ' + offset);
		}
		const type = field(156, 1);
		const prefix = field(345, 155);
		const body = tar.subarray(offset + 512, offset + 512 + size);
		if (type === 'x') {
			const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
			paxPath = match === null ? null : match[1];
		} else {
			const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
			paxPath = null;
			if (type === '0' || type === '') {
				files.set(name.replace(/^package\//, ''), Buffer.from(body));
			}
		}
		offset += 512 + Math.ceil(size / 512) * 512;
	}
	return files;
}

/**
 * Inspect a packed `svelte-adapter-uws` tarball for train-release shipped-file
 * hygiene:
 * - `package.json` `installTuple` is schemaVersion 2 without `siblings` or `published`
 * - `docs/compatibility.v2.csv` is shipped; `docs/compatibility.v1.csv`,
 *   `docs/train-records.json`, and `docs/qualification/**` are absent
 * - No shipped text file contains any forbidden unpublished sibling version or
 *   sibling commit SHA.
 *
 * @param {string | Buffer} tarballPathOrBytes
 * @param {{ forbiddenTokens?: string[] }} [options]
 * @returns {{ ok: boolean, errors: string[], manifest: any, files: string[] }}
 */
export function inspectPackedAdapterHygiene(tarballPathOrBytes, options = {}) {
	const files = readTarballFiles(tarballPathOrBytes);
	const errors = [];
	const pkgBytes = files.get('package.json');
	let manifest = null;
	if (!pkgBytes) {
		errors.push('packed tarball is missing package.json');
	} else {
		manifest = JSON.parse(pkgBytes.toString('utf8'));
		const tuple = manifest.installTuple;
		if (!plain(tuple) || tuple.schemaVersion !== 2) {
			errors.push('packed package.json installTuple must have schemaVersion 2');
		} else {
			if (Object.hasOwn(tuple, 'siblings')) errors.push('packed package.json installTuple must not ship siblings');
			if (Object.hasOwn(tuple, 'published')) errors.push('packed package.json installTuple must not ship published records');
		}
	}
	if (!files.has('docs/compatibility.v2.csv')) errors.push('packed tarball is missing docs/compatibility.v2.csv');
	if (files.has('docs/compatibility.v1.csv')) errors.push('packed tarball must not ship retired docs/compatibility.v1.csv');
	if (files.has('docs/train-records.json')) errors.push('packed tarball must not ship dev-side docs/train-records.json');
	for (const path of files.keys()) {
		if (path.startsWith('docs/qualification/')) errors.push('packed tarball must not ship dev-side qualification file ' + path);
	}
	const forbidden = (options.forbiddenTokens ?? []).filter((token) => typeof token === 'string' && token.length > 0);
	if (forbidden.length > 0) {
		for (const [path, bytes] of files) {
			if (bytes.includes(0)) continue; // binary file
			const text = bytes.toString('utf8');
			for (const token of forbidden) {
				if (text.includes(token)) {
					errors.push('shipped file ' + path + ' names forbidden unpublished token ' + JSON.stringify(token));
				}
			}
		}
	}
	return { ok: errors.length === 0, errors, manifest, files: [...files.keys()].sort() };
}

/**
 * Strictly parse CLI flags: refuse unknown arguments, missing values,
 * flag-like values, dangling flags, and duplicate non-repeatable flags.
 *
 * @param {string[]} argv
 * @param {{ valueFlags?: string[], repeatableFlags?: string[], booleanFlags?: string[] }} spec
 * @returns {{ values: Record<string, string>, lists: Record<string, string[]>, booleans: Set<string> }}
 */
function parseFlags(argv, { valueFlags = [], repeatableFlags = [], booleanFlags = [] }) {
	const valueSet = new Set(valueFlags);
	const repeatableSet = new Set(repeatableFlags);
	const booleanSet = new Set(booleanFlags);
	const values = {};
	const lists = Object.fromEntries(repeatableFlags.map((flag) => [flag, []]));
	const booleans = new Set();
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index];
		if (booleanSet.has(token)) {
			if (booleans.has(token)) throw new Error(token + ' may appear only once');
			booleans.add(token);
			continue;
		}
		if (valueSet.has(token) || repeatableSet.has(token)) {
			if (index + 1 >= argv.length) throw new Error(token + ' requires a value');
			const next = argv[++index];
			if (next === '' || next.startsWith('-')) throw new Error(token + ' requires a non-flag value, got ' + JSON.stringify(next));
			if (repeatableSet.has(token)) {
				lists[token].push(next);
			} else {
				if (Object.hasOwn(values, token)) throw new Error(token + ' may appear only once');
				values[token] = next;
			}
			continue;
		}
		throw new Error('unknown argument: ' + token);
	}
	return { values, lists, booleans };
}

async function main() {
	const [command, ...argv] = process.argv.slice(2);
	if (command === 'record') {
		const { values } = parseFlags(argv, {
			valueFlags: ['--candidates', '--name', '--version', '--commit', '--tarball', '--node', '--npm', '--platform']
		});
		const candidates = values['--candidates'];
		const name = values['--name'];
		const version = values['--version'];
		const commit = values['--commit'];
		const tarball = values['--tarball'];
		if (!candidates || !name || !version || !commit || !tarball) {
			throw new Error('record requires --candidates, --name, --version, --commit, and --tarball');
		}
		const packedWith = {
			node: values['--node'] ?? process.version,
			npm: values['--npm'] ?? 'unknown',
			platform: values['--platform'] ?? (process.platform + '-' + process.arch)
		};
		const manifest = recordPackedCandidate(candidates, { packedWith, name, version, commit, tarball });
		console.log('train-candidates: recorded ' + name + '@' + version + ' (' + manifest.packages.length + '/' + PUBLISH_ORDER.length + ') in ' + candidates);
		return;
	}
	if (command === 'verify') {
		const { values, booleans } = parseFlags(argv, {
			valueFlags: ['--candidates'],
			booleanFlags: ['--allow-partial']
		});
		const candidates = values['--candidates'];
		if (!candidates) throw new Error('verify requires --candidates');
		const allowPartial = booleans.has('--allow-partial');
		const { manifest } = readCandidatesManifest(candidates, { allowPartial, verifyTarballs: true });
		console.log('train-candidates: verified ' + manifest.packages.length + ' candidate tarball(s) in ' + candidates);
		return;
	}
	if (command === 'verify-qualification') {
		const { values, lists } = parseFlags(argv, {
			valueFlags: ['--candidates'],
			repeatableFlags: ['--report']
		});
		const candidates = values['--candidates'];
		const reports = lists['--report'];
		if (!candidates || reports.length === 0) {
			throw new Error('verify-qualification requires --candidates and at least one --report');
		}
		const result = verifyQualificationEvidence(candidates, reports);
		if (!result.ok) throw new Error(result.errors.join('\n'));
		console.log('train-candidates: verified ' + result.reports.length + ' qualification report(s) against ' + candidates);
		return;
	}
	if (command === 'verify-publish' || command === 'record-registry') {
		const { values, lists } = parseFlags(argv, {
			valueFlags: command === 'verify-publish' ? ['--candidates', '--checkout'] : ['--candidates'],
			repeatableFlags: ['--report']
		});
		if (command === 'verify-publish') {
			const candidate = await verifyPublish(values['--checkout'], values['--candidates'], lists['--report']);
			console.log('train-candidates: verified publication inputs for ' + candidate.name + '@' + candidate.version);
		} else {
			const record = await recordRegistry(values['--candidates'], lists['--report']);
			console.log('train-candidates: appended registry train record for ' + record.adapter);
		}
		return;
	}
	throw new Error('unknown command ' + JSON.stringify(command) + '; use record, verify, verify-qualification, verify-publish, or record-registry');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error('train-candidates FAILED:\n- ' + error.message);
		process.exitCode = 1;
	});
}
