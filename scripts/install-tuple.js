/**
 * The adapter release manifest (`installTuple`) and ecosystem train resolution.
 *
 * From schemaVersion 2 onward, `package.json` `installTuple` carries ONLY the
 * adapter's own release facts: `{ schemaVersion: 2, wireProtocol, requires,
 * tested }`. No shipped file names an unpublished sibling version or commit
 * SHA. Historical and post-publish train pairings live in the dev-side record
 * `docs/train-records.json` (excluded from the published tarball and written
 * once from npm registry metadata after all three packages publish).
 *
 * Consumer resolution (`resolveInstallTuple`) reads both schemaVersion 1
 * releases already published on npm (such as 0.6.0-next.97 and their embedded
 * `published` records) and schemaVersion 2 releases paired with dev-side train
 * records or compatible published siblings under npm's peer-graph semantics.
 */
import { intersects, major, minor, prerelease, rcompare, satisfies, subset, valid, validRange } from 'semver';

export const ADAPTER = 'svelte-adapter-uws';
export const SIBLINGS = ['svelte-realtime', 'svelte-adapter-uws-extensions'];
export const ECOSYSTEM = [ADAPTER, ...SIBLINGS];
/** Exact dependency and publish order for a coordinated three-package train. */
export const PUBLISH_ORDER = [ADAPTER, 'svelte-adapter-uws-extensions', 'svelte-realtime'];
export const PREFLIGHT_BIN = 'svelte-adapter-uws-preflight';
export const NATIVE = 'uWebSockets.js';
export const REQUIREMENTS = ['node', '@sveltejs/kit', 'svelte'];
export const CHANNELS = ['latest', 'next'];
export const REGISTRY = 'https://registry.npmjs.org/';
export const QUALIFICATION_REPORT_SCHEMA = 1;
export const TRAIN_QUALIFICATION_SCHEMA = 1;
export const TRAIN_RECORDS_SCHEMA = 1;
export const TRAIN_RECORDS_PATH = 'docs/train-records.json';
/** Platforms every install-graph qualification must cover, each for every tested SvelteKit version. */
export const REQUIRED_PLATFORMS = ['linux-x64', 'win32-x64'];
/** The first adapter release whose package.json declares installTuple. */
export const TUPLE_FIELD_SINCE = '0.6.0-next.97';
/** The qualified tuple qualify-install-tuple writes beside its reports. */
export const QUALIFIED_TUPLE_FILE = 'tuple.json';
/**
 * Marks a published release that never becomes installable (deprecated on
 * npm, fixed forward with a new version) in place of its qualification.
 */
export const WITHDRAWN_FILE = 'withdrawn.json';

const NATIVE_ARCHIVE_PREFIX = 'https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/';

/**
 * The native acquisition identity an adapter manifest declares. A bundled
 * release names the exact accepted version, which maps to the release archive
 * that version was accepted from; older releases name the archive or git spec.
 */
export function nativeIdentity(manifest) {
	const spec = manifest?.optionalDependencies?.[NATIVE];
	return typeof spec === 'string' && /^\d+\.\d+\.\d+$/.test(spec) ? NATIVE_ARCHIVE_PREFIX + 'v' + spec + '.tar.gz' : spec;
}

/** Whether the adapter manifest carries its native dependency inside its tarball. */
export function bundlesNative(manifest) {
	const bundled = manifest?.bundleDependencies ?? manifest?.bundledDependencies;
	return bundled === true || (Array.isArray(bundled) && bundled.includes(NATIVE));
}

/** The repository-relative folder holding an exact version's qualification. */
export function qualificationDir(version) {
	if (typeof version !== 'string' || valid(version) !== version) throw new Error('not an exact ' + ADAPTER + ' version: ' + JSON.stringify(version));
	return 'docs/qualification/' + version;
}

const TUPLE_V2_KEYS = ['schemaVersion', 'wireProtocol', 'requires', 'tested'];
// What a qualification folder's tuple file holds: the tuple in record form.
const QUALIFIED_TUPLE_KEYS = ['adapter', 'siblings', 'native', 'node', 'requires', 'tested', 'preflight'];
const RECORD_KEYS = [...QUALIFIED_TUPLE_KEYS, 'qualification'];
const OPTIONAL_RECORD_KEYS = ['bundledNative', 'wireProtocol', 'registry'];
const REGISTRY_ENTRY_KEYS = ['version', 'commit', 'integrity', 'shasum', 'publishedAt'];
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CANONICAL_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PLATFORM_RE = /^(?:linux|darwin|win32)-(?:x64|arm64)$/;
const REPORT_PATH_RE = /^docs\/qualification\/[a-z0-9.+-]+\/[a-z0-9.+-]+\.json$/;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const SHASUM_RE = /^[0-9a-f]{40}$/;
const NATIVE_SPEC_RE = /^(?:github:uNetworking\/uWebSockets\.js#v\d+\.\d+\.\d+|https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/v\d+\.\d+\.\d+\.tar\.gz)$/;

// npm resolves peer ranges loosely and without includePrerelease
// (arborist dep-valid), so a prerelease satisfies only a range that names a
// prerelease of the same major.minor.patch. The gate uses exactly that.
const NPM_RANGE = { loose: true };

const plain = (value) => Object.prototype.toString.call(value) === '[object Object]';
const exact = (value) => typeof value === 'string' && valid(value) === value;
const range = (value) => typeof value === 'string' && value.trim() === value && value !== '' && !/[\r\n]/.test(value) && validRange(value, NPM_RANGE) !== null;
// One spelling per range: single spaces, `||` alternatives in a fixed order.
const requirementRange = (value) => typeof value === 'string' && !/[\r\n]/.test(value) && range(value.trim().replace(/\s+/g, ' '));
const spelling = (value) => value.split('||').map((part) => part.trim().replace(/\s+/g, ' ')).sort().join(' || ');
// What a member declares for a prerequisite: its peer range, or its Node engine.
const declaration = (member, name) => (name === 'node' ? member.node : member.peerDependencies?.[name]);
const train = (version) => major(version) + '.' + minor(version);
const isPrerelease = (version) => prerelease(version) !== null;
const positiveInt = (value) => Number.isInteger(value) && value >= 1;
const canonicalUtc = (value) => typeof value === 'string' && CANONICAL_UTC_RE.test(value) &&
	!Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

function exactKeys(value, keys, label, errors) {
	if (!plain(value)) {
		errors.push(label + ' must be an object');
		return false;
	}
	const actual = Object.keys(value);
	const missing = keys.filter((key) => !actual.includes(key));
	const extra = actual.filter((key) => !keys.includes(key));
	if (missing.length || extra.length) {
		errors.push(label + ' must have exactly the keys ' + keys.join(', ') +
			(missing.length ? '; missing ' + missing.join(', ') : '') +
			(extra.length ? '; unexpected ' + extra.join(', ') : ''));
		return false;
	}
	return true;
}

function validateSiblings(siblings, adapterVersion, label, errors) {
	if (!exactKeys(siblings, SIBLINGS, label + ' siblings', errors)) return;
	for (const name of SIBLINGS) {
		const version = siblings[name];
		if (!exact(version)) {
			errors.push(label + ' ' + name + ': must be an exact version, not ' + JSON.stringify(version));
			continue;
		}
		if (exact(adapterVersion) && train(version) !== train(adapterVersion))
			errors.push(label + ' ' + name + '@' + version + ' mixes release trains with ' + ADAPTER + '@' + adapterVersion);
		if (exact(adapterVersion) && isPrerelease(version) !== isPrerelease(adapterVersion))
			errors.push(label + ' ' + name + '@' + version + ' crosses stable and prerelease with ' + ADAPTER + '@' + adapterVersion);
	}
}

function validateRequiresAndTested(body, label, errors, validRequirement = range) {
	let requiresValid = exactKeys(body.requires, REQUIREMENTS, label + ' requires', errors);
	if (requiresValid) {
		for (const name of REQUIREMENTS) {
			if (!validRequirement(body.requires[name])) {
				errors.push(label + ' requires ' + name + ': not a valid range');
				requiresValid = false;
			}
		}
	}
	if (exactKeys(body.tested, ['@sveltejs/kit'], label + ' tested', errors)) {
		const kit = body.tested['@sveltejs/kit'];
		const ascending = Array.isArray(kit) && kit.length > 0 && kit.every(exact) &&
			kit.every((version, index) => index === 0 || rcompare(kit[index - 1], version) > 0);
		if (!ascending) errors.push(label + ' tested @sveltejs/kit: must list exact versions, ascending, without duplicates');
		else if (requiresValid) {
			for (const version of kit) {
				if (!satisfies(version, body.requires['@sveltejs/kit'], NPM_RANGE))
					errors.push(label + ' tested @sveltejs/kit ' + version + ' is outside requires ' + body.requires['@sveltejs/kit']);
			}
		}
	}
	return requiresValid;
}

/**
 * The shape shared by a v1 tuple and a train record: exact sibling versions in
 * the adapter's train and stability class, the prerequisite ranges, and the
 * exact tested SvelteKit versions inside them.
 */
function validateTupleBody(body, adapterVersion, label, errors, validRequirement = range) {
	validateSiblings(body.siblings, adapterVersion, label, errors);
	return validateRequiresAndTested(body, label, errors, validRequirement);
}

/**
 * `requires` is the adapter's own declaration of each prerequisite - its peer
 * range, or its Node engine - spelled as the adapter spells it (spacing and
 * the order of `||` alternatives aside). The tuple states the release's own
 * facts, so it advertises exactly what the release accepts: never less, never
 * more, and nothing at all where the adapter's own declaration is missing or
 * not a valid range.
 */
function ownRequirementErrors(pkg, label, requiresValid) {
	const errors = [];
	const adapter = adapterMember(pkg);
	for (const name of REQUIREMENTS) {
		const own = declaration(adapter, name);
		if (!requirementRange(own)) {
			errors.push(label + ': ' + ADAPTER + ' declares no valid range for ' + name + ' (its ' + (name === 'node' ? 'engines.node' : 'peer range') + ' is ' +
				(own === undefined ? 'missing' : JSON.stringify(own)) + '), so requires ' + name + ' has nothing to match');
			continue;
		}
		if (!requiresValid) continue;
		const advertised = pkg.installTuple.requires[name];
		if (spelling(advertised) !== spelling(own))
			errors.push(label + ': requires ' + name + ' ' + advertised + ' is not what ' + ADAPTER + ' declares (' + own + '); spell it as the adapter declares it');
	}
	return errors;
}

/** Whether the adapter's own declarations and the tuple's requires are all valid ranges, so the peer graph can be compared. */
function graphComparable(pkg) {
	const adapter = adapterMember(pkg);
	return plain(pkg.installTuple?.requires) &&
		REQUIREMENTS.every((name) => requirementRange(pkg.installTuple.requires[name]) && requirementRange(declaration(adapter, name)));
}

/**
 * Peer-graph closure of one tuple, under npm's resolution semantics.
 *
 * @param {Array<{ name: string, version: string, node?: string, peerDependencies?: Record<string, string>, peerDependenciesMeta?: Record<string, { optional?: boolean }> }>} members
 * @param {Record<string, string>} requires
 * @param {string} label
 * @returns {string[]}
 */
export function tupleGraphErrors(members, requires, label) {
	const errors = [];
	const byName = new Map(members.map((member) => [member.name, member]));
	// Every member's peer on another member must accept that member's exact version.
	for (const member of members) {
		for (const [peer, wanted] of Object.entries(member.peerDependencies ?? {})) {
			const target = byName.get(peer);
			if (target === undefined) continue;
			if (!range(wanted)) {
				errors.push(label + ': ' + member.name + '@' + member.version + ' declares peer ' + peer + ' ' + JSON.stringify(wanted) + ', which is not a valid range');
				continue;
			}
			if (!satisfies(target.version, wanted, NPM_RANGE))
				errors.push(label + ': ' + member.name + '@' + member.version + ' peer ' + peer + ' ' + wanted +
					' does not accept ' + peer + '@' + target.version);
		}
	}
	for (const name of SIBLINGS) {
		const sibling = byName.get(name);
		if (sibling && !Object.hasOwn(sibling.peerDependencies ?? {}, ADAPTER))
			errors.push(label + ': ' + name + '@' + sibling.version + ' declares no ' + ADAPTER + ' peer');
	}
	// Shared third-party peers: two members naming the same peer must leave a
	// version both accept, or no install satisfies the tuple at all.
	const declared = new Map();
	for (const member of members) {
		const entries = [...Object.entries(member.peerDependencies ?? {})];
		if (member.node !== undefined) entries.push(['node', member.node]);
		for (const [peer, wanted] of entries) {
			if (byName.has(peer)) continue;
			// A range npm cannot read (or an empty/blank/multiline range) is refused here rather than thrown on below.
			if (!requirementRange(wanted)) {
				errors.push(label + ': ' + member.name + '@' + member.version + ' declares ' + peer + ' ' + JSON.stringify(wanted) + ', which is not a valid range');
				continue;
			}
			if (!declared.has(peer)) declared.set(peer, []);
			declared.get(peer).push({ member, wanted });
		}
	}
	for (const [peer, claims] of declared) {
		for (let i = 0; i < claims.length; i++) {
			for (let j = i + 1; j < claims.length; j++) {
				if (!intersects(claims[i].wanted, claims[j].wanted, NPM_RANGE))
					errors.push(label + ': ' + claims[i].member.name + ' and ' + claims[j].member.name +
						' accept no common ' + peer + ' (' + claims[i].wanted + ' vs ' + claims[j].wanted + ')');
			}
		}
	}
	// The advertised prerequisites: each must be something a member declares,
	// and inside every member's declaration of it.
	for (const name of REQUIREMENTS) {
		const wanted = requires?.[name];
		const claims = declared.get(name) ?? [];
		if (!requirementRange(wanted)) {
			errors.push(label + ': requires ' + name + ' ' + JSON.stringify(wanted) + ' is not a valid range');
			continue;
		}
		if (claims.length === 0) {
			errors.push(label + ': requires ' + name + ' names a prerequisite no member declares');
			continue;
		}
		for (const claim of claims) {
			if (!subset(wanted, claim.wanted, NPM_RANGE))
				errors.push(label + ': requires ' + name + ' ' + wanted + ' is wider than ' + claim.member.name + ' accepts (' + claim.wanted + ')');
		}
	}
	return errors;
}

/** The adapter member of a tuple, read from that adapter version's package manifest. */
export function adapterMember(manifest) {
	return {
		name: ADAPTER,
		version: manifest.version,
		node: manifest.engines?.node,
		peerDependencies: manifest.peerDependencies ?? {},
		peerDependenciesMeta: manifest.peerDependenciesMeta ?? {}
	};
}

/** A sibling member, from its package manifest (workspace or registry). */
export function siblingMember(manifest) {
	return {
		name: manifest.name,
		version: manifest.version,
		node: manifest.engines?.node,
		peerDependencies: manifest.peerDependencies ?? {},
		peerDependenciesMeta: manifest.peerDependenciesMeta ?? {}
	};
}

function trainRecordList(trainRecords) {
	if (Array.isArray(trainRecords)) return trainRecords;
	if (plain(trainRecords) && Array.isArray(trainRecords.records)) return trainRecords.records;
	return [];
}

/**
 * Validate a joint pre-publish train qualification report (`schemaVersion: 1`).
 * Valid evidence ONLY when `ok === true`, every scenario passed with zero
 * failures and zero skips, and every one of the three packages matches the
 * expected version, commit (when constrained) and sha512 integrity.
 * Unknown keys are ignored for forward compatibility.
 *
 * @param {any} report
 * @param {Array<{ name: string, version: string, commit?: string | null, integrity: string }>} expectedPackages
 * @param {string} label
 * @returns {string[]}
 */
export function trainQualificationReportErrors(report, expectedPackages, label) {
	const errors = [];
	if (!plain(report)) return [label + ': not a qualification report object'];
	if (report.schemaVersion !== TRAIN_QUALIFICATION_SCHEMA)
		return [label + ': unsupported train qualification report schemaVersion ' + JSON.stringify(report.schemaVersion)];
	if (typeof report.ok !== 'boolean') errors.push(label + ': ok must be a boolean');
	if (typeof report.platform !== 'string' || !PLATFORM_RE.test(report.platform)) errors.push(label + ': unknown platform ' + JSON.stringify(report.platform));
	if (typeof report.node !== 'string' || report.node.trim() === '') errors.push(label + ': node must be a non-empty string');
	if (typeof report.commit !== 'string' || !GIT_SHA_RE.test(report.commit)) errors.push(label + ': commit must be a 40-hex git SHA');
	if (!Array.isArray(report.packages) || report.packages.length !== PUBLISH_ORDER.length) {
		errors.push(label + ': packages must list all three ecosystem packages');
	} else {
		const expectedByName = new Map((expectedPackages ?? []).map((entry) => [entry.name, entry]));
		const seen = new Set();
		for (const entry of report.packages) {
			if (!plain(entry) || typeof entry.name !== 'string' || !PUBLISH_ORDER.includes(entry.name)) {
				errors.push(label + ': package entry must name an ecosystem package');
				continue;
			}
			if (seen.has(entry.name)) {
				errors.push(label + ': duplicate package entry for ' + entry.name);
				continue;
			}
			seen.add(entry.name);
			if (!exact(entry.version)) errors.push(label + ': ' + entry.name + ' version must be exact semver');
			if (typeof entry.commit !== 'string' || !GIT_SHA_RE.test(entry.commit))
				errors.push(label + ': ' + entry.name + ' commit must be a 40-hex git SHA');
			if (typeof entry.integrity !== 'string' || !INTEGRITY_RE.test(entry.integrity))
				errors.push(label + ': ' + entry.name + ' integrity must be a sha512 SRI digest');
			const expected = expectedByName.get(entry.name);
			if (!expected) {
				errors.push(label + ': no candidate or registry expectation for ' + entry.name);
				continue;
			}
			if (entry.version !== expected.version)
				errors.push(label + ': ' + entry.name + ' version ' + entry.version + ' does not match expected ' + expected.version);
			if (expected.commit && entry.commit !== expected.commit)
				errors.push(label + ': ' + entry.name + ' commit ' + entry.commit + ' does not match expected ' + expected.commit);
			if (entry.integrity !== expected.integrity)
				errors.push(label + ': ' + entry.name + ' integrity ' + entry.integrity + ' does not match expected ' + expected.integrity);
		}
		for (const name of PUBLISH_ORDER) {
			if (!seen.has(name)) errors.push(label + ': missing package entry for ' + name);
		}
	}
	let allScenariosPassed = true;
	if (!Array.isArray(report.scenarios) || report.scenarios.length === 0) {
		errors.push(label + ': scenarios must be a non-empty array');
		allScenariosPassed = false;
	} else {
		for (const [index, scenario] of report.scenarios.entries()) {
			const where = label + ' scenarios[' + index + ']';
			if (!plain(scenario)) {
				errors.push(where + ': must be an object');
				allScenariosPassed = false;
				continue;
			}
			if (typeof scenario.name !== 'string' || scenario.name.trim() === '') errors.push(where + ': name must be a non-empty string');
			if (!['passed', 'failed', 'skipped'].includes(scenario.status)) errors.push(where + ': invalid status ' + JSON.stringify(scenario.status));
			for (const count of ['passed', 'failed', 'skipped']) {
				if (!Number.isInteger(scenario[count]) || scenario[count] < 0) errors.push(where + ': ' + count + ' must be a non-negative integer');
			}
			if (!Array.isArray(scenario.failedTitles) || !scenario.failedTitles.every((title) => typeof title === 'string')) {
				errors.push(where + ': failedTitles must be an array of strings');
			} else if (scenario.failed === 0 && scenario.failedTitles.length > 0) {
				errors.push(where + ': failedTitles must be empty when failed is 0');
			} else if (scenario.failed > 0 && scenario.failedTitles.length === 0) {
				errors.push(where + ': failedTitles must list failed titles when failed > 0');
			}
			if (scenario.status !== 'passed' || scenario.passed < 1 || scenario.failed !== 0 || scenario.skipped !== 0) {
				allScenariosPassed = false;
				errors.push(where + ' (' + (scenario.name ?? 'unnamed') + '): scenario did not pass cleanly');
			}
		}
	}
	if (report.ok !== true || !allScenariosPassed) errors.push(label + ': qualification report did not pass');
	return errors;
}

/** Whether a parsed qualification report uses the joint train qualification schema. */
export function isTrainQualificationReport(report) {
	return plain(report) && Array.isArray(report.packages) && Array.isArray(report.scenarios);
}

/**
 * Validate the dev-side train records file (`docs/train-records.json`).
 *
 * @param {any} doc
 * @param {{ releases: Map<string, { publishedAt: string }>, readReport: (path: string) => string | null, today: string }} context
 * @returns {string[]}
 */
export function validateTrainRecords(doc, context) {
	const errors = [];
	if (!exactKeys(doc, ['schemaVersion', 'records'], TRAIN_RECORDS_PATH, errors)) return errors;
	if (doc.schemaVersion !== TRAIN_RECORDS_SCHEMA) {
		errors.push(TRAIN_RECORDS_PATH + ': unsupported schemaVersion ' + JSON.stringify(doc.schemaVersion));
	}
	if (!Array.isArray(doc.records)) {
		errors.push(TRAIN_RECORDS_PATH + '.records must be an array');
		return errors;
	}
	const seen = new Set();
	for (const [index, record] of doc.records.entries()) {
		errors.push(...validatePublishedRecord(record, index, seen, context, TRAIN_RECORDS_PATH + '.records[' + index + ']'));
	}
	return errors;
}

/**
 * Validate this checkout's `installTuple` (schemaVersion 2: adapter's own facts
 * only) plus, when supplied, the dev-side train records and qualification
 * folders.
 *
 * @param {object} pkg - package.json of the release being built
 * @param {object} context
 * @param {Record<string, string> | undefined} [context.currentRow] - the CSV current row
 * @param {number | undefined} [context.wireProtocol] - protocol revision parsed from protocol.schema.json
 * @param {string[] | undefined} [context.sveltekit] - SvelteKit versions the release gate builds against
 * @param {Map<string, { publishedAt: string }>} [context.releases] - the adapter's published identities
 * @param {any} [context.trainRecords] - parsed docs/train-records.json (dev-side only; undefined on package-shaped trees without it)
 * @param {(path: string) => string | null} [context.readReport] - committed qualification report text
 * @param {(version: string) => string[]} [context.listReports] - committed report paths under docs/qualification/<version>/
 * @param {() => string[]} [context.qualifiedVersions] - every folder name under docs/qualification/
 * @param {string} [context.today] - YYYY-MM-DD, UTC
 * @returns {string[]}
 */
export function validateInstallTuple(pkg, context = {}) {
	const errors = [];
	const tuple = pkg.installTuple;
	if (!exactKeys(tuple, TUPLE_V2_KEYS, 'installTuple', errors)) return errors;
	if (tuple.schemaVersion !== 2) errors.push('installTuple: unsupported schemaVersion (expected 2)');
	const label = 'installTuple ' + ADAPTER + '@' + pkg.version;
	if (!positiveInt(tuple.wireProtocol)) {
		errors.push(label + ': wireProtocol must be a positive integer');
	} else {
		if (context.wireProtocol !== undefined && tuple.wireProtocol !== context.wireProtocol)
			errors.push(label + ': wireProtocol ' + tuple.wireProtocol + ' disagrees with protocol schema revision ' + context.wireProtocol);
		if (context.currentRow?.wire_protocol && String(tuple.wireProtocol) !== context.currentRow.wire_protocol)
			errors.push(label + ': wireProtocol ' + tuple.wireProtocol + ' disagrees with the current train row ' + context.currentRow.wire_protocol);
	}
	const requiresValid = validateRequiresAndTested(tuple, label, errors, requirementRange);
	errors.push(...ownRequirementErrors(pkg, label, requiresValid));
	const row = context.currentRow;
	if (row && requiresValid && row.node && !subset(tuple.requires.node, row.node, NPM_RANGE)) {
		errors.push(label + ': requires node is wider than the train row ' + row.node);
	}
	if (context.sveltekit && Array.isArray(tuple.tested?.['@sveltejs/kit'])) {
		for (const version of tuple.tested['@sveltejs/kit']) {
			if (!context.sveltekit.includes(version))
				errors.push(label + ': tested @sveltejs/kit ' + version + ' is not a version the release gate builds against (' + context.sveltekit.join(', ') + ')');
		}
		// Every version the gate builds inside requires is listed so the list
		// cannot fall behind what the tree exercises.
		for (const version of requiresValid ? context.sveltekit : []) {
			if (exact(version) && satisfies(version, tuple.requires['@sveltejs/kit'], NPM_RANGE) && !tuple.tested['@sveltejs/kit'].includes(version))
				errors.push(label + ': tested @sveltejs/kit omits ' + version + ', which requires accepts and the release gate builds against');
		}
	}
	// The adapter's own declarations bound what it advertises.
	if (requiresValid && graphComparable(pkg)) {
		errors.push(...tupleGraphErrors([adapterMember(pkg)], tuple.requires, label).filter((error) => !/no member declares/.test(error)));
	}
	if (context.trainRecords !== undefined) {
		errors.push(...validateTrainRecords(context.trainRecords, context));
	}
	if (context.releases !== undefined && context.readReport !== undefined) {
		errors.push(...qualificationFolderErrors(pkg, context));
	}
	return errors;
}

/** This release's own adapter facts in record shape (without unpublished siblings). */
export function ownTupleRecord(pkg) {
	return {
		adapter: pkg.version,
		...(pkg.installTuple?.siblings ? { siblings: pkg.installTuple.siblings } : {}),
		...(positiveInt(pkg.installTuple?.wireProtocol) ? { wireProtocol: pkg.installTuple.wireProtocol } : {}),
		native: nativeIdentity(pkg),
		...(bundlesNative(pkg) ? { bundledNative: true } : {}),
		node: pkg.engines?.node,
		requires: pkg.installTuple?.requires,
		tested: pkg.installTuple?.tested,
		preflight: pkg.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null
	};
}

/** Every required platform must have a report for every tested SvelteKit version. */
function coverageErrors(covered, tested, label) {
	const errors = [];
	for (const platform of REQUIRED_PLATFORMS) {
		for (const kit of tested ?? []) {
			if (!covered.get(platform)?.has(kit)) errors.push(label + ': no ' + platform + ' report installed tested @sveltejs/kit ' + kit);
		}
	}
	return errors;
}

// The same value with every object's keys in one order; arrays keep theirs.
function keySorted(value) {
	if (Array.isArray(value)) return value.map(keySorted);
	if (!plain(value)) return value;
	return Object.fromEntries(Object.keys(value).sort().map((key) => [key, keySorted(value[key])]));
}

// Key order is not part of a tuple: the registry returns a manifest's keys in
// another order than package.json holds them.
const ADAPTER_OWN_TUPLE_KEYS = ['adapter', 'native', 'node', 'requires', 'tested', 'preflight'];
function sameAdapterFacts(a, b) {
	return (a?.bundledNative === true) === (b?.bundledNative === true) &&
		ADAPTER_OWN_TUPLE_KEYS.every((key) => JSON.stringify(keySorted(a?.[key])) === JSON.stringify(keySorted(b?.[key])));
}
function sameTuple(a, b) {
	return (a?.bundledNative === true) === (b?.bundledNative === true) &&
		QUALIFIED_TUPLE_KEYS.every((key) => JSON.stringify(keySorted(a?.[key])) === JSON.stringify(keySorted(b?.[key])));
}

/**
 * Install evidence for releases that declare their own tuple. Every folder
 * under docs/qualification/ that no train record owns holds the qualified
 * tuple file and its reports (historical schema v1 releases like 0.6.0-next.97),
 * or a withdrawn.json file for a published release that never became installable.
 * Once a published release >= TUPLE_FIELD_SINCE is older than this checkout,
 * either a train record or its qualification folder (or withdrawn.json) is required.
 */
function qualificationFolderErrors(pkg, context) {
	const errors = [];
	const recorded = new Set(trainRecordList(context.trainRecords).map((record) => record?.adapter));
	const folders = new Set(context.qualifiedVersions ? context.qualifiedVersions() : []);
	for (const version of context.releases.keys()) {
		if (!exact(version) || recorded.has(version) || version === pkg.version) continue;
		if (rcompare(version, TUPLE_FIELD_SINCE) > 0) continue;
		if (rcompare(version, pkg.version) <= 0) continue;
		if (!folders.has(version)) errors.push('installTuple ' + ADAPTER + '@' + version + ' is published but has no train record or qualification reports under docs/qualification/' + version + '/');
	}
	for (const version of folders) {
		if (recorded.has(version)) continue;
		const label = 'docs/qualification/' + version;
		if (!exact(version)) {
			errors.push(label + ': not an exact ' + ADAPTER + ' version');
			continue;
		}
		if (!context.releases.has(version) && version !== pkg.version) {
			errors.push(label + ': ' + ADAPTER + '@' + version + ' is neither a published release in docs/release-manifest.md nor this release');
			continue;
		}
		const withdrawnText = context.readReport(label + '/' + WITHDRAWN_FILE);
		if (withdrawnText !== null) {
			errors.push(...withdrawnErrors(withdrawnText, version, label, pkg, context));
			continue;
		}
		const tupleText = context.readReport(label + '/' + QUALIFIED_TUPLE_FILE);
		let qualified = null;
		try { qualified = tupleText === null ? null : JSON.parse(tupleText); } catch { /* reported below */ }
		if (!plain(qualified) || qualified.adapter !== version) {
			errors.push(label + ': ' + QUALIFIED_TUPLE_FILE + ' must name the qualified tuple of ' + ADAPTER + '@' + version);
			continue;
		}
		const path = label + '/' + QUALIFIED_TUPLE_FILE;
		if (!exactKeys(qualified, qualified?.bundledNative === undefined ? QUALIFIED_TUPLE_KEYS : [...QUALIFIED_TUPLE_KEYS, 'bundledNative'], path, errors)) continue;
		if (qualified.bundledNative !== undefined && qualified.bundledNative !== true) {
			errors.push(path + ': bundledNative must be true when present');
			continue;
		}
		const before = errors.length;
		validateQualifiedTuple(qualified, path, errors);
		if (errors.length !== before) continue;
		if (version === pkg.version) {
			const own = ownTupleRecord(pkg);
			const matches = pkg.installTuple?.siblings ? sameTuple(qualified, own) : sameAdapterFacts(qualified, own);
			if (!matches) {
				errors.push(label + ': ' + QUALIFIED_TUPLE_FILE + ' is not this release\'s tuple');
			}
		}
		const covered = new Map();
		for (const reportPath of context.listReports ? context.listReports(version) : []) {
			const text = context.readReport(reportPath);
			let report = null;
			try { report = text === null ? null : JSON.parse(text); } catch { /* reported below */ }
			if (report === null) { errors.push(reportPath + ': not readable JSON'); continue; }
			errors.push(...qualificationReportErrors(report, qualified, reportPath));
			const platform = String(report.platform);
			if (!covered.has(platform)) covered.set(platform, new Set());
			covered.get(platform).add(report.dependencies?.['@sveltejs/kit']);
		}
		errors.push(...coverageErrors(covered, qualified.tested?.['@sveltejs/kit'], label));
	}
	return errors;
}

function withdrawnErrors(text, version, label, pkg, context) {
	const errors = [];
	let withdrawn = null;
	try { withdrawn = JSON.parse(text); } catch { /* reported below */ }
	const where = label + '/' + WITHDRAWN_FILE;
	if (!plain(withdrawn) || Object.keys(withdrawn).sort().join() !== 'adapter,reason' || withdrawn.adapter !== version || typeof withdrawn.reason !== 'string' || withdrawn.reason.trim() === '')
		errors.push(where + ': must be { "adapter": "' + version + '", "reason": "<why it never became installable>" }');
	if (version === pkg.version) errors.push(where + ': this checkout is ' + ADAPTER + '@' + version + '; withdraw a release only after moving past it');
	else if (!context.releases.has(version)) errors.push(where + ': ' + ADAPTER + '@' + version + ' is not a published release in the release manifest');
	if (context.readReport(label + '/' + QUALIFIED_TUPLE_FILE) !== null || (context.listReports ? context.listReports(version) : []).length > 0)
		errors.push(where + ': a withdrawn release holds no ' + QUALIFIED_TUPLE_FILE + ' or reports');
	return errors;
}

function validateQualifiedTuple(record, where, errors) {
	validateTupleBody(record, record.adapter, where, errors);
	if (typeof record.native !== 'string' || !NATIVE_SPEC_RE.test(record.native))
		errors.push(where + ': native must be the exact tagged uWebSockets.js spec that adapter declares');
	if (!range(record.node)) errors.push(where + ': node must be the adapter engines range');
	if (record.preflight !== null && record.preflight !== PREFLIGHT_BIN) errors.push(where + ': preflight must be null or ' + PREFLIGHT_BIN);
}

function validateRegistryBlock(registry, record, where, errors) {
	if (!exactKeys(registry, PUBLISH_ORDER, where + ' registry', errors)) return false;
	let validBlock = true;
	const expectedVersions = {
		...record.siblings,
		[ADAPTER]: record.adapter
	};
	for (const name of PUBLISH_ORDER) {
		const entry = registry[name];
		const entryLabel = where + ' registry ' + name;
		if (!exactKeys(entry, REGISTRY_ENTRY_KEYS, entryLabel, errors)) {
			validBlock = false;
			continue;
		}
		if (entry.version !== expectedVersions[name]) {
			errors.push(entryLabel + ': version ' + JSON.stringify(entry.version) + ' disagrees with record ' + expectedVersions[name]);
			validBlock = false;
		}
		if (entry.commit !== null && (typeof entry.commit !== 'string' || !GIT_SHA_RE.test(entry.commit))) {
			errors.push(entryLabel + ': commit must be null or a 40-hex git SHA');
			validBlock = false;
		}
		if (typeof entry.integrity !== 'string' || !INTEGRITY_RE.test(entry.integrity)) {
			errors.push(entryLabel + ': integrity must be a sha512 SRI digest');
			validBlock = false;
		}
		if (typeof entry.shasum !== 'string' || !SHASUM_RE.test(entry.shasum)) {
			errors.push(entryLabel + ': shasum must be a 40-hex sha1 digest');
			validBlock = false;
		}
		if (!canonicalUtc(entry.publishedAt)) {
			errors.push(entryLabel + ': publishedAt must be a canonical UTC timestamp');
			validBlock = false;
		}
	}
	return validBlock;
}

function validatePublishedRecord(record, index, seen, context, label = 'trainRecords[' + index + ']') {
	const errors = [];
	const allowedKeys = [
		...RECORD_KEYS,
		...OPTIONAL_RECORD_KEYS.filter((key) => plain(record) && Object.hasOwn(record, key))
	];
	if (!exactKeys(record, allowedKeys, label, errors)) return errors;
	if (record.bundledNative !== undefined && record.bundledNative !== true) errors.push(label + ': bundledNative must be true when present');
	if (record.wireProtocol !== undefined && !positiveInt(record.wireProtocol)) errors.push(label + ': wireProtocol must be a positive integer when present');
	if (!exact(record.adapter)) {
		errors.push(label + ': adapter must be an exact version');
		return errors;
	}
	const where = label + ' ' + ADAPTER + '@' + record.adapter;
	if (seen.has(record.adapter)) errors.push(where + ': recorded twice');
	seen.add(record.adapter);
	const published = context.releases?.get(record.adapter);
	if (!published) errors.push(where + ': has no published release identity');
	validateQualifiedTuple(record, where, errors);
	let registryValid = false;
	if (record.registry !== undefined) {
		registryValid = validateRegistryBlock(record.registry, record, where, errors);
	}
	const q = record.qualification;
	if (!exactKeys(q, ['verifiedAt', 'reports'], where + ' qualification', errors)) return errors;
	if (!CALENDAR_DATE_RE.test(q.verifiedAt) || Number.isNaN(Date.parse(q.verifiedAt + 'T00:00:00Z'))) {
		errors.push(where + ': qualification verifiedAt must be a calendar date');
		return errors;
	}
	if (context.today && q.verifiedAt > context.today) errors.push(where + ': qualification verifiedAt ' + q.verifiedAt + ' is in the future');
	if (!Array.isArray(q.reports) || q.reports.length === 0) {
		errors.push(where + ': qualification needs at least one qualification report');
		return errors;
	}
	const covered = new Map();
	let latest = '';
	let legacyCount = 0;
	let trainCount = 0;
	const expectedTrainPackages = registryValid
		? PUBLISH_ORDER.map((name) => ({
			name,
			version: record.registry[name].version,
			commit: record.registry[name].commit,
			integrity: record.registry[name].integrity
		}))
		: null;
	for (const path of q.reports) {
		if (typeof path !== 'string' || !REPORT_PATH_RE.test(path)) {
			errors.push(where + ': report path ' + JSON.stringify(path) + ' is not under docs/qualification/');
			continue;
		}
		const text = context.readReport ? context.readReport(path) : null;
		if (text === null) {
			errors.push(where + ': report ' + path + ' is missing');
			continue;
		}
		let report;
		try { report = JSON.parse(text); } catch {
			errors.push(where + ': report ' + path + ' is not JSON');
			continue;
		}
		if (isTrainQualificationReport(report)) {
			trainCount++;
			if (!expectedTrainPackages) {
				errors.push(where + ': report ' + path + ' requires a complete registry block on the train record to bind all three integrities');
				continue;
			}
			errors.push(...trainQualificationReportErrors(report, expectedTrainPackages, where + ' report ' + path));
		} else {
			legacyCount++;
			errors.push(...qualificationReportErrors(report, record, where + ' report ' + path));
			if (report && typeof report === 'object') {
				const platform = String(report.platform);
				if (!covered.has(platform)) covered.set(platform, new Set());
				covered.get(platform).add(report.dependencies?.['@sveltejs/kit']);
				if (typeof report.at === 'string' && report.at.slice(0, 10) > latest) latest = report.at.slice(0, 10);
			}
		}
	}
	if (legacyCount > 0 && trainCount > 0) {
		errors.push(where + ': qualification cannot mix legacy install-graph reports and train qualification reports');
	}
	if (legacyCount > 0) {
		if (published && q.verifiedAt < published.publishedAt.slice(0, 10))
			errors.push(where + ': qualification predates the adapter publication');
		errors.push(...coverageErrors(covered, record.tested?.['@sveltejs/kit'], where));
		if (latest && latest !== q.verifiedAt) errors.push(where + ': verifiedAt ' + q.verifiedAt + ' is not the date of its newest report (' + latest + ')');
	}
	return errors;
}

/**
 * What a committed legacy install-graph qualification report must show for a
 * record: the exact tuple installed with strict peers, a clean `npm ls --all`,
 * the native addon loaded, and every JavaScript export of the three packages
 * imported.
 */
export function qualificationReportErrors(report, record, label) {
	const errors = [];
	if (!plain(report) || report.schemaVersion !== QUALIFICATION_REPORT_SCHEMA) return [label + ': not a qualification report'];
	const deps = report.dependencies ?? {};
	if (deps[ADAPTER] !== record.adapter) errors.push(label + ': installed ' + ADAPTER + '@' + deps[ADAPTER]);
	for (const name of SIBLINGS) {
		if (deps[name] !== record.siblings?.[name]) errors.push(label + ': installed ' + name + '@' + deps[name]);
	}
	if (record.bundledNative === true) {
		if (Object.hasOwn(deps, NATIVE)) errors.push(label + ': bundled native must not be a root dependency');
		if (report.nativeBundled !== true || report.nativeLocation !== 'node_modules/' + ADAPTER + '/node_modules/' + NATIVE) errors.push(label + ': native payload was not verified from the adapter bundle');
		const version = record.native?.match(/v(\d+\.\d+\.\d+)(?:\.tar\.gz)?$/)?.[1];
		if (!version || report.resolved?.[NATIVE] !== version) errors.push(label + ': bundled native version differs');
	} else if (deps[NATIVE] !== record.native) errors.push(label + ': installed native ' + deps[NATIVE]);
	if (typeof report.platform !== 'string' || !PLATFORM_RE.test(report.platform)) errors.push(label + ': unknown platform');
	if (report.strictPeerDeps !== true) errors.push(label + ': install did not use strict peers');
	if (report.ok !== true || report.install?.status !== 0 || report.ls?.status !== 0 || (report.ls?.problems ?? []).length !== 0)
		errors.push(label + ': the install graph did not qualify');
	if (report.preflight?.status !== 0) errors.push(label + ': the native addon did not load');
	const imports = Object.values(report.imports ?? {});
	if (imports.length === 0 || !imports.every((value) => value === 'ok')) errors.push(label + ': not every export imported');
	for (const name of ECOSYSTEM) {
		if (report.resolved?.[name] !== deps[name]) errors.push(label + ': ' + name + ' resolved to ' + report.resolved?.[name]);
	}
	return errors;
}

/**
 * Schema versions this resolver reads.
 * - Version 1 (already-published 0.6.0-next.97): carries `siblings` and `published`.
 * - Version 2 (train release model): carries only the adapter's own facts
 *   (`wireProtocol`, `requires`, `tested`); sibling pairings come from
 *   dev-side train records or peer-graph closure against published siblings.
 */
export const SUPPORTED_TUPLE_SCHEMAS = [1, 2];

function unsupportedSchema(where, schemaVersion) {
	return new Error(where + ' declares installTuple schemaVersion ' + JSON.stringify(schemaVersion) +
		', which this resolver does not read; update it from scripts/install-tuple.js in the svelte-adapter-uws repository (https://github.com/lanteanio/svelte-adapter-uws)');
}

/**
 * What is wrong with a tuple read from the registry, or null.
 */
function tupleShapeError(tuple) {
	const errors = [];
	const label = ADAPTER + '@' + tuple.adapter;
	if (tuple.schemaVersion === 2) {
		if (!positiveInt(tuple.wireProtocol)) errors.push('wireProtocol must be a positive integer');
		if (tuple.siblings !== null) validateSiblings(tuple.siblings, tuple.adapter, label, errors);
		validateRequiresAndTested(tuple, label, errors);
	} else {
		validateTupleBody(tuple, tuple.adapter, label, errors);
	}
	if (tuple.bundledNative !== undefined && tuple.bundledNative !== true) errors.push('bundledNative must be true when present');
	if (typeof tuple.native !== 'string' || !NATIVE_SPEC_RE.test(tuple.native))
		errors.push('no exact tagged native spec');
	if (!range(tuple.node)) errors.push('no adapter Node engine range');
	return errors.length ? 'invalid tuple: ' + errors.join('; ') : null;
}

/**
 * The tuple or release facts an adapter version declares, from its registry
 * manifest, paired with dev-side train records or historical published records.
 * Throws for a schemaVersion this resolver does not read.
 *
 * @returns {{ schemaVersion: number, adapter: string, wireProtocol?: number, siblings: Record<string, string> | null, native: string, bundledNative?: true, node: string, requires: Record<string, string>, tested: { '@sveltejs/kit': string[] }, preflight: string | null, source: 'release' | 'record' } | null}
 */
export function tupleForVersion(adapterPackument, version, records) {
	const manifest = adapterPackument.versions?.[version];
	if (!manifest) return null;
	const own = manifest.installTuple;
	if (own !== undefined) {
		if (!plain(own) || !SUPPORTED_TUPLE_SCHEMAS.includes(own.schemaVersion)) throw unsupportedSchema(ADAPTER + '@' + version, plain(own) ? own.schemaVersion : own);
		const record = records?.get(version);
		if (own.schemaVersion === 2) {
			return {
				schemaVersion: 2,
				adapter: version,
				wireProtocol: own.wireProtocol,
				siblings: record ? record.siblings : null,
				native: nativeIdentity(manifest),
				...(bundlesNative(manifest) ? { bundledNative: true } : {}),
				node: manifest.engines?.node,
				requires: own.requires,
				tested: own.tested,
				preflight: manifest.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null,
				source: record ? 'record' : 'release'
			};
		}
		return {
			schemaVersion: 1,
			adapter: version,
			siblings: own.siblings,
			native: nativeIdentity(manifest),
			...(bundlesNative(manifest) ? { bundledNative: true } : {}),
			node: manifest.engines?.node,
			requires: own.requires,
			tested: own.tested,
			preflight: manifest.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null,
			source: 'release'
		};
	}
	const record = records?.get(version);
	if (!record) return null;
	return {
		schemaVersion: 0,
		adapter: version,
		...(positiveInt(record.wireProtocol) ? { wireProtocol: record.wireProtocol } : {}),
		siblings: record.siblings,
		native: record.native,
		...(bundlesNative(manifest) ? { bundledNative: true } : {}),
		node: record.node,
		requires: record.requires,
		tested: record.tested,
		preflight: record.preflight,
		source: 'record'
	};
}

/**
 * Every published/train record: explicit dev-side `trainRecords` first, then
 * historical schema v1 `installTuple.published` records from the adapter
 * packument (newest declaration first).
 */
export function publishedRecords(adapterPackument, trainRecords) {
	const records = new Map();
	for (const record of trainRecordList(trainRecords)) {
		if (plain(record) && exact(record.adapter) && !records.has(record.adapter)) records.set(record.adapter, record);
	}
	const versions = Object.keys(adapterPackument?.versions ?? {}).filter(exact).sort(rcompare);
	for (const version of versions) {
		const own = adapterPackument.versions[version].installTuple;
		if (own === undefined) continue;
		if (!plain(own) || !SUPPORTED_TUPLE_SCHEMAS.includes(own.schemaVersion)) throw unsupportedSchema(ADAPTER + '@' + version, plain(own) ? own.schemaVersion : own);
		const list = own.published;
		if (!Array.isArray(list)) continue;
		for (const record of list) if (plain(record) && exact(record.adapter) && !records.has(record.adapter)) records.set(record.adapter, record);
	}
	return records;
}

const deprecation = (manifest) => (typeof manifest?.deprecated === 'string' && manifest.deprecated !== '' ? manifest.deprecated : null);

/**
 * For a schemaVersion 2 adapter release with no explicit train record, pick the
 * newest non-deprecated published siblings at or below each sibling's `channel`
 * dist-tag in the same train, stability class, and prerelease track whose peer
 * graph closes with the adapter under npm semantics.
 */
function resolveV2Siblings(channel, adapterManifest, tuple, packuments) {
	const version = adapterManifest.version;
	const adapter = adapterMember(adapterManifest);
	const adapterPrerelease = isPrerelease(version);
	const adapterTrack = prerelease(version)?.[0];
	const candidateLists = {};
	for (const name of SIBLINGS) {
		const packument = packuments[name];
		const tagged = packument['dist-tags']?.[channel];
		if (!exact(tagged)) {
			return { members: null, reason: name + ' has no ' + channel + ' dist-tag' };
		}
		const compatible = Object.keys(packument.versions ?? {})
			.filter((candidate) => exact(candidate) &&
				train(candidate) === train(version) &&
				isPrerelease(candidate) === adapterPrerelease &&
				(!adapterPrerelease || prerelease(candidate)?.[0] === adapterTrack) &&
				rcompare(candidate, tagged) >= 0)
			.sort(rcompare)
			.filter((candidate) => {
				const manifest = packument.versions[candidate];
				if (!manifest || deprecation(manifest)) return false;
				const adapterPeer = manifest.peerDependencies?.[ADAPTER];
				return range(adapterPeer) && satisfies(version, adapterPeer, NPM_RANGE);
			});
		if (compatible.length === 0) {
			return { members: null, reason: 'no published ' + name + ' in train ' + train(version) + ' at or below ' + channel + ' (' + tagged + ') accepts ' + ADAPTER + '@' + version };
		}
		candidateLists[name] = compatible.map((candidate) => siblingMember(packument.versions[candidate]));
	}
	let firstGraphError = null;
	for (const realtime of candidateLists['svelte-realtime']) {
		for (const extensions of candidateLists['svelte-adapter-uws-extensions']) {
			const members = [adapter, realtime, extensions];
			const graph = tupleGraphErrors(members, tuple.requires, ADAPTER + '@' + version);
			if (graph.length === 0) return { members, reason: null };
			if (firstGraphError === null) firstGraphError = graph.join('; ');
		}
	}
	return { members: null, reason: firstGraphError ?? 'no published sibling pair closes the peer graph' };
}

/**
 * Resolve the tuple to install for a dist-tag.
 *
 * Starts at the version the dist-tag names and walks back through earlier
 * adapter versions of the same train and stability class. Supports:
 * - Pre-field historical releases via dev-side `trainRecords` or v1 `published` records.
 * - Schema v1 releases (such as already-published 0.6.0-next.97) via their `siblings`.
 * - Schema v2 releases via `trainRecords` when present, or peer-graph closure
 *   against published siblings in the same train and stability class.
 *
 * Fails loudly when the tagged version declares no tuple and no record covers
 * it, declares an invalid one, or declares an unknown `schemaVersion`.
 *
 * @param {'latest' | 'next'} channel
 * @param {Record<string, any>} packuments - registry packuments of the three packages
 * @param {{ trainRecords?: any }} [options]
 * @returns {{ channel: string, packages: Record<string, string>, native: string, bundledNative?: true, node: string, wireProtocol?: number, requires: Record<string, string>, tested: { '@sveltejs/kit': string[] }, preflight: string | null, source: 'release' | 'record', skipped: Array<{ version: string, reason: string }> }}
 */
export function resolveInstallTuple(channel, packuments, options = {}) {
	if (!CHANNELS.includes(channel)) throw new TypeError('channel must be latest or next');
	for (const name of ECOSYSTEM) {
		if (!plain(packuments[name]) || !plain(packuments[name].versions)) throw new Error('the registry packument of ' + name + ' is missing');
	}
	const adapter = packuments[ADAPTER];
	const tagged = adapter['dist-tags']?.[channel];
	if (!exact(tagged)) throw new Error(ADAPTER + ' has no ' + channel + ' dist-tag');
	if (!adapter.versions[tagged]) throw new Error(ADAPTER + '@' + tagged + ' on ' + channel + ' is not in its packument');
	const records = publishedRecords(adapter, options?.trainRecords);
	const candidates = Object.keys(adapter.versions)
		.filter((version) => exact(version) && train(version) === train(tagged) &&
			isPrerelease(version) === isPrerelease(tagged) && rcompare(version, tagged) >= 0)
		.sort(rcompare);
	const skipped = [];
	for (const version of candidates) {
		const tuple = tupleForVersion(adapter, version, records);
		const shape = tuple ? tupleShapeError(tuple) : null;
		if (version === tagged && (!tuple || shape)) {
			throw new Error(ADAPTER + '@' + version + ', which ' + channel + ' names, ' +
				(tuple ? 'declares an ' + shape : 'declares no installTuple and no train record covers it') +
				'. Every release that moves a channel tag must declare installTuple in its package.json, or be covered by a train record, before the tag moves.');
		}
		if (!tuple) { skipped.push({ version, reason: 'declares no tuple' }); continue; }
		if (shape) { skipped.push({ version, reason: shape }); continue; }
		const adapterDeprecated = deprecation(adapter.versions[version]);
		if (adapterDeprecated) { skipped.push({ version, reason: 'deprecated: ' + adapterDeprecated }); continue; }
		let members;
		if (tuple.siblings !== null) {
			members = [adapterMember(adapter.versions[version])];
			let problem = null;
			for (const name of SIBLINGS) {
				const manifest = packuments[name].versions[tuple.siblings[name]];
				if (!manifest) { problem = name + '@' + tuple.siblings[name] + ' is not published'; break; }
				const siblingDeprecated = deprecation(manifest);
				if (siblingDeprecated) { problem = name + '@' + tuple.siblings[name] + ' is deprecated: ' + siblingDeprecated; break; }
				members.push(siblingMember(manifest));
			}
			if (problem) { skipped.push({ version, reason: problem }); continue; }
			const graph = tupleGraphErrors(members, tuple.requires, ADAPTER + '@' + version);
			if (graph.length) { skipped.push({ version, reason: graph.join('; ') }); continue; }
		} else {
			const resolved = resolveV2Siblings(channel, adapter.versions[version], tuple, packuments);
			if (!resolved.members) { skipped.push({ version, reason: resolved.reason }); continue; }
			members = resolved.members;
		}
		return {
			channel,
			packages: Object.fromEntries(members.map((member) => [member.name, member.version])),
			native: tuple.native,
			...(tuple.bundledNative === true ? { bundledNative: true } : {}),
			node: tuple.node,
			...(positiveInt(tuple.wireProtocol) ? { wireProtocol: tuple.wireProtocol } : {}),
			requires: tuple.requires,
			tested: tuple.tested,
			preflight: tuple.preflight,
			source: tuple.source,
			skipped
		};
	}
	throw new Error('no installable ' + channel + ' tuple: ' + skipped.map((entry) => entry.version + ' (' + entry.reason + ')').join(', '));
}

/** Fetch the three packuments from the registry, each bounded by timeoutMs. */
export async function fetchPackuments(fetchImpl = fetch, timeoutMs = 30000) {
	const packuments = {};
	for (const name of ECOSYSTEM) {
		let response;
		try {
			response = await fetchImpl(REGISTRY + name, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
		} catch (error) {
			throw new Error('fetching the ' + name + ' packument from ' + REGISTRY + ' failed' +
				(error?.name === 'TimeoutError' ? ' after ' + timeoutMs + ' ms' : ': ' + (error?.message ?? error)), { cause: error });
		}
		if (!response.ok) throw new Error('registry returned ' + response.status + ' for ' + name);
		packuments[name] = await response.json();
	}
	return packuments;
}

/**
 * Registry-side checks of this checkout's release manifest and dev-side train
 * records: this adapter's own declarations are valid; every train record names
 * published manifests that match its recorded facts, digests and gitHeads and
 * close the peer graph; every committed qualification report matches what the
 * registry serves; every withdrawn release is deprecated on npm.
 *
 * @returns {{ errors: string[], pending: string[] }}
 */
export function validateInstallTupleAgainstRegistry(pkg, packuments, readReport, ownReports = {}, withdrawn = [], trainRecords = []) {
	const errors = [];
	const pending = [];
	for (const version of withdrawn) {
		const where = 'docs/qualification/' + version + '/' + WITHDRAWN_FILE + ': ' + ADAPTER + '@' + version;
		const manifest = packuments[ADAPTER]?.versions?.[version];
		if (!manifest) errors.push(where + ' is not published');
		else if (!deprecation(manifest)) errors.push(where + ' is not deprecated on the registry, so a dist-tag can still resolve it');
	}
	const tuple = pkg.installTuple;
	const label = 'installTuple ' + ADAPTER + '@' + pkg.version;
	const currentRequiresValid = REQUIREMENTS.every((name) => requirementRange(tuple?.requires?.[name]));
	errors.push(...ownRequirementErrors(pkg, label, currentRequiresValid));
	if (!currentRequiresValid) {
		errors.push(label + ': requires and the adapter\'s own declarations must all be valid ranges before the registry graph can be checked');
	} else if (tuple?.schemaVersion === 1 && plain(tuple.siblings)) {
		const members = [adapterMember(pkg)];
		for (const name of SIBLINGS) {
			const manifest = packuments[name]?.versions?.[tuple.siblings[name]];
			if (manifest) members.push(siblingMember(manifest));
			else pending.push(name + '@' + tuple.siblings[name]);
		}
		if (graphComparable(pkg) && pending.length === 0) errors.push(...tupleGraphErrors(members, tuple.requires, label));
	}
	for (const [version, paths] of Object.entries(ownReports)) {
		const where = 'docs/qualification/' + version;
		const qualifiedText = readReport(where + '/' + QUALIFIED_TUPLE_FILE);
		const registryTuple = packuments[ADAPTER]?.versions?.[version] ? tupleForVersion(packuments[ADAPTER], version, new Map()) : null;
		if (qualifiedText !== null && registryTuple && registryTuple.siblings !== null) {
			const { source: _source, schemaVersion: _schemaVersion, wireProtocol: _wireProtocol, ...declared } = registryTuple;
			if (!sameTuple(JSON.parse(qualifiedText), declared)) errors.push(where + ': ' + QUALIFIED_TUPLE_FILE + ' is not the tuple ' + ADAPTER + '@' + version + ' declares on the registry');
		}
		for (const path of paths) {
			const text = readReport(path);
			if (text === null) continue;
			const parsed = JSON.parse(text);
			if (isTrainQualificationReport(parsed)) {
				errors.push(...trainReportRegistryErrors(parsed, path, where, packuments));
			} else {
				errors.push(...reportRegistryErrors(parsed, path, where, packuments));
			}
		}
	}
	const records = [
		...trainRecordList(trainRecords),
		...(Array.isArray(tuple?.published) ? tuple.published : [])
	];
	for (const record of records) {
		const where = 'train record ' + ADAPTER + '@' + record.adapter;
		const adapterManifest = packuments[ADAPTER]?.versions?.[record.adapter];
		if (!adapterManifest) { errors.push(where + ': not published'); continue; }
		if (bundlesNative(adapterManifest) !== (record.bundledNative === true)) errors.push(where + ': bundledNative is not what that adapter declares');
		if (nativeIdentity(adapterManifest) !== record.native) errors.push(where + ': native is not what that adapter declares');
		if ((adapterManifest.engines?.node ?? '') !== record.node) errors.push(where + ': node is not that adapter\'s engines range');
		if ((adapterManifest.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null) !== record.preflight) errors.push(where + ': preflight disagrees with the published bin');
		if (record.wireProtocol !== undefined && adapterManifest.installTuple?.wireProtocol !== undefined &&
			adapterManifest.installTuple.wireProtocol !== record.wireProtocol) {
			errors.push(where + ': wireProtocol disagrees with the published adapter manifest');
		}
		const recordMembers = [adapterMember(adapterManifest)];
		let complete = true;
		for (const name of SIBLINGS) {
			const manifest = packuments[name]?.versions?.[record.siblings[name]];
			if (!manifest) { errors.push(where + ': ' + name + '@' + record.siblings[name] + ' is not published'); complete = false; continue; }
			recordMembers.push(siblingMember(manifest));
		}
		if (complete) errors.push(...tupleGraphErrors(recordMembers, record.requires, where));
		if (record.registry !== undefined) {
			if (!plain(record.registry)) {
				errors.push(where + ': registry block must be an object');
			} else {
				const expectedVersions = { ...record.siblings, [ADAPTER]: record.adapter };
				for (const name of PUBLISH_ORDER) {
					const recorded = record.registry[name];
					if (!plain(recorded)) {
						errors.push(where + ': registry entry for ' + name + ' is missing or invalid');
						continue;
					}
					if (recorded.version !== expectedVersions[name]) {
						errors.push(where + ': registry ' + name + ' version ' + JSON.stringify(recorded.version) + ' disagrees with record ' + expectedVersions[name]);
						continue;
					}
					const manifest = packuments[name]?.versions?.[recorded.version];
					if (!manifest) {
						errors.push(where + ': registry ' + name + '@' + recorded.version + ' is not published');
						continue;
					}
					if (manifest.dist?.integrity !== recorded.integrity)
						errors.push(where + ': ' + name + '@' + recorded.version + ' integrity disagrees with the registry');
					if (manifest.dist?.shasum !== recorded.shasum)
						errors.push(where + ': ' + name + '@' + recorded.version + ' shasum disagrees with the registry');
					if (typeof manifest.gitHead === 'string' && manifest.gitHead !== recorded.commit)
						errors.push(where + ': ' + name + '@' + recorded.version + ' commit disagrees with registry gitHead (' + manifest.gitHead + ')');
					const publishedAt = packuments[name]?.time?.[recorded.version];
					if (typeof publishedAt === 'string' && publishedAt !== recorded.publishedAt)
						errors.push(where + ': ' + name + '@' + recorded.version + ' publishedAt disagrees with the registry (' + publishedAt + ')');
				}
			}
		}
		for (const path of record.qualification?.reports ?? []) {
			const text = readReport(path);
			if (text === null) continue;
			const parsed = JSON.parse(text);
			if (isTrainQualificationReport(parsed)) {
				errors.push(...trainReportRegistryErrors(parsed, path, where, packuments));
			} else {
				errors.push(...reportRegistryErrors(parsed, path, where, packuments));
			}
		}
	}
	return { errors, pending };
}

/** A legacy install-graph report installed what the registry serves, after it was published. */
function reportRegistryErrors(report, path, where, packuments) {
	const errors = [];
	for (const name of ECOSYSTEM) {
		const version = report.dependencies?.[name];
		const integrity = packuments[name]?.versions?.[version]?.dist?.integrity;
		if (report.integrity?.[name] !== integrity) errors.push(where + ': report ' + path + ' installed a ' + name + ' artifact the registry does not serve');
		const publishedAt = packuments[name]?.time?.[version];
		if (typeof publishedAt === 'string' && report.at < publishedAt) errors.push(where + ': report ' + path + ' predates the publication of ' + name);
	}
	return errors;
}

/**
 * A pre-publish joint train qualification report binds every one of the three
 * packages to the exact artifact integrity (and gitHead when present) that the
 * registry now serves. Pre-publish qualification intentionally precedes
 * publication, so report timestamp is not required to follow publishedAt.
 */
function trainReportRegistryErrors(report, path, where, packuments) {
	const errors = [];
	for (const entry of report.packages ?? []) {
		const manifest = packuments[entry.name]?.versions?.[entry.version];
		if (!manifest) {
			errors.push(where + ': report ' + path + ' names unpublished ' + entry.name + '@' + entry.version);
			continue;
		}
		if (manifest.dist?.integrity !== entry.integrity)
			errors.push(where + ': report ' + path + ' qualified a ' + entry.name + ' integrity the registry does not serve');
		if (typeof manifest.gitHead === 'string' && manifest.gitHead !== entry.commit)
			errors.push(where + ': report ' + path + ' qualified commit ' + entry.commit + ' for ' + entry.name + ', but the registry published ' + manifest.gitHead);
	}
	return errors;
}
