/**
 * The installable ecosystem tuple: which exact svelte-realtime and
 * svelte-adapter-uws-extensions versions install together with an exact
 * svelte-adapter-uws version, under which prerequisite ranges.
 *
 * Every adapter release declares its own tuple in package.json under
 * `installTuple`, so the npm registry's metadata for a version (and for a
 * dist-tag) carries it, and an installed copy exposes it through
 * `svelte-adapter-uws/package.json`. The adapter facts themselves - version,
 * Node engine, peer ranges, native addon spec, preflight binary - are read from
 * the same manifest rather than repeated. Releases published before the field
 * existed are covered by `installTuple.published`: immutable records, each
 * qualified by committed install-graph reports.
 *
 * resolveInstallTuple is the consumer procedure: given registry packuments it
 * returns the newest tuple on a dist-tag whose siblings are published and whose
 * peer graph closes under npm's own semantics. A tool installs exactly that.
 */
import { intersects, major, minor, prerelease, rcompare, satisfies, subset, valid, validRange } from 'semver';

export const ADAPTER = 'svelte-adapter-uws';
export const SIBLINGS = ['svelte-realtime', 'svelte-adapter-uws-extensions'];
export const ECOSYSTEM = [ADAPTER, ...SIBLINGS];
export const PREFLIGHT_BIN = 'svelte-adapter-uws-preflight';
export const NATIVE = 'uWebSockets.js';
export const REQUIREMENTS = ['node', '@sveltejs/kit', 'svelte'];
export const CHANNELS = ['latest', 'next'];
export const REGISTRY = 'https://registry.npmjs.org/';
export const QUALIFICATION_REPORT_SCHEMA = 1;
/** Platforms every qualification must cover, each for every tested SvelteKit version. */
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

const TUPLE_KEYS = ['schemaVersion', 'siblings', 'requires', 'tested', 'published'];
// What a qualification folder's tuple file holds: the tuple in record form.
const QUALIFIED_TUPLE_KEYS = ['adapter', 'siblings', 'native', 'node', 'requires', 'tested', 'preflight'];
const RECORD_KEYS = [...QUALIFIED_TUPLE_KEYS, 'qualification'];
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PLATFORM_RE = /^(?:linux|darwin|win32)-(?:x64|arm64)$/;
const REPORT_PATH_RE = /^docs\/qualification\/[a-z0-9.+-]+\/[a-z0-9.+-]+\.json$/;

// npm resolves peer ranges loosely and without includePrerelease
// (arborist dep-valid), so a prerelease satisfies only a range that names a
// prerelease of the same major.minor.patch. The gate uses exactly that.
const NPM_RANGE = { loose: true };

const plain = (value) => Object.prototype.toString.call(value) === '[object Object]';
const exact = (value) => typeof value === 'string' && valid(value) === value;
const range = (value) => typeof value === 'string' && value.trim() === value && value !== '' && !/[\r\n]/.test(value) && validRange(value, NPM_RANGE) !== null;
// One spelling per range: single spaces, `||` alternatives in a fixed order.
const requirementRange = (value) => typeof value === 'string' && range(value.trim().replace(/\s+/g, ' '));
const spelling = (value) => value.split('||').map((part) => part.trim().replace(/\s+/g, ' ')).sort().join(' || ');
// What a member declares for a prerequisite: its peer range, or its Node engine.
const declaration = (member, name) => (name === 'node' ? member.node : member.peerDependencies?.[name]);
const train = (version) => major(version) + '.' + minor(version);
const isPrerelease = (version) => prerelease(version) !== null;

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

/**
 * The shape shared by a release's own tuple and a published record:
 * exact sibling versions in the adapter's train and stability class, the
 * prerequisite ranges, and the exact tested SvelteKit versions inside them.
 */
function validateTupleBody(body, adapterVersion, label, errors, validRequirement = range) {
	if (exactKeys(body.siblings, SIBLINGS, label + ' siblings', errors)) {
		for (const name of SIBLINGS) {
			const version = body.siblings[name];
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
			// A range npm cannot read is refused here rather than thrown on below.
			if (typeof wanted !== 'string' || validRange(wanted, NPM_RANGE) === null) {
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

/**
 * Validate this checkout's `installTuple`.
 *
 * @param {object} pkg - package.json of the release being built
 * @param {object} context
 * @param {Record<string, string> | undefined} context.currentRow - the CSV current row
 * @param {string[] | undefined} context.sveltekit - SvelteKit versions the release gate builds against
 * @param {(name: string, version: string) => object | null} context.siblingManifest - a sibling's manifest at that exact version, when known offline
 * @param {Map<string, { publishedAt: string }>} context.releases - the adapter's published identities
 * @param {(path: string) => string | null} context.readReport - committed qualification report text
 * @param {(version: string) => string[]} [context.listReports] - committed report paths under docs/qualification/<version>/ (the qualified tuple and withdrawn files excluded)
 * @param {() => string[]} [context.qualifiedVersions] - every folder name under docs/qualification/; without it no folder is seen, so a published release this checkout moved past reads as unqualified
 * @param {string} context.today - YYYY-MM-DD, UTC
 * @returns {string[]}
 */
export function validateInstallTuple(pkg, context) {
	const errors = [];
	const tuple = pkg.installTuple;
	if (!exactKeys(tuple, TUPLE_KEYS, 'installTuple', errors)) return errors;
	if (tuple.schemaVersion !== 1) errors.push('installTuple: unsupported schemaVersion');
	const label = 'installTuple ' + ADAPTER + '@' + pkg.version;
	const requiresValid = validateTupleBody(tuple, pkg.version, label, errors, requirementRange);
	errors.push(...ownRequirementErrors(pkg, label, requiresValid));
	const row = context.currentRow;
	if (row) {
		for (const [field, name] of [['realtime_version', 'svelte-realtime'], ['extensions_version', 'svelte-adapter-uws-extensions']]) {
			if (row[field] && tuple.siblings?.[name] !== row[field])
				errors.push(label + ' ' + name + ': ' + tuple.siblings?.[name] + ' disagrees with the current train row ' + row[field]);
		}
		if (requiresValid && row.node && !subset(tuple.requires.node, row.node, NPM_RANGE))
			errors.push(label + ': requires node is wider than the train row ' + row.node);
	}
	if (context.sveltekit && Array.isArray(tuple.tested?.['@sveltejs/kit'])) {
		for (const version of tuple.tested['@sveltejs/kit']) {
			if (!context.sveltekit.includes(version))
				errors.push(label + ': tested @sveltejs/kit ' + version + ' is not a version the release gate builds against (' + context.sveltekit.join(', ') + ')');
		}
		// And the other way round: a version the gate builds inside requires
		// is tested, so the list cannot fall behind what the tree exercises.
		for (const version of requiresValid ? context.sveltekit : []) {
			if (exact(version) && satisfies(version, tuple.requires['@sveltejs/kit'], NPM_RANGE) && !tuple.tested['@sveltejs/kit'].includes(version))
				errors.push(label + ': tested @sveltejs/kit omits ' + version + ', which requires accepts and the release gate builds against');
		}
	}
	// A prerequisite the adapter declares no valid range for is refused above;
	// the graph has nothing to compare it with.
	if (requiresValid && graphComparable(pkg) && plain(tuple.siblings)) {
		const members = [adapterMember(pkg)];
		const pending = [];
		for (const name of SIBLINGS) {
			const manifest = exact(tuple.siblings[name]) ? context.siblingManifest(name, tuple.siblings[name]) : null;
			if (manifest) members.push(siblingMember(manifest));
			else pending.push(name);
		}
		// Offline, a sibling not present at its exact version in the workspace
		// is checked against the registry by --registry instead.
		if (pending.length === 0) errors.push(...tupleGraphErrors(members, tuple.requires, label));
		else {
			// The adapter's own declarations still bound what it advertises.
			errors.push(...tupleGraphErrors(members, tuple.requires, label).filter((error) => !/no member declares/.test(error)));
		}
	}
	errors.push(...qualificationFolderErrors(pkg, context));
	if (!Array.isArray(tuple.published)) {
		errors.push('installTuple.published must be an array');
		return errors;
	}
	const seen = new Set();
	for (const [index, record] of tuple.published.entries()) {
		errors.push(...validatePublishedRecord(record, index, seen, context));
	}
	return errors;
}

/** This release's own tuple in the shape of a published record. */
export function ownTupleRecord(pkg) {
	return {
		adapter: pkg.version,
		siblings: pkg.installTuple?.siblings,
		native: pkg.optionalDependencies?.[NATIVE],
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
function sameTuple(a, b) {
	return (a?.bundledNative === true) === (b?.bundledNative === true) &&
		QUALIFIED_TUPLE_KEYS.every((key) => JSON.stringify(keySorted(a?.[key])) === JSON.stringify(keySorted(b?.[key])));
}

/**
 * Install evidence for releases that declare their own tuple. Every folder
 * under docs/qualification/ that no published record owns holds the qualified
 * tuple file and its reports: all passing, each for that exact tuple, both
 * required platforms covering every tested SvelteKit version. Once a release
 * that declares installTuple is published (it is in the release manifest) and
 * this checkout has moved past it, its folder is required. Before then nothing
 * is required, so the dev line is never blocked waiting on a publication.
 * A published release that never becomes installable holds the withdrawn
 * file instead, and nothing else.
 */
function qualificationFolderErrors(pkg, context) {
	const errors = [];
	const recorded = new Set((Array.isArray(pkg.installTuple?.published) ? pkg.installTuple.published : []).map((record) => record?.adapter));
	const folders = new Set(context.qualifiedVersions ? context.qualifiedVersions() : []);
	for (const version of context.releases.keys()) {
		if (!exact(version) || recorded.has(version) || version === pkg.version) continue;
		if (rcompare(version, TUPLE_FIELD_SINCE) > 0) continue;
		if (rcompare(version, pkg.version) <= 0) continue;
		if (!folders.has(version)) errors.push('installTuple ' + ADAPTER + '@' + version + ' is published but has no qualification reports under docs/qualification/' + version + '/');
	}
	for (const version of folders) {
		if (recorded.has(version)) continue;
		const label = 'docs/qualification/' + version;
		// A folder is the evidence of one release: a published one the release
		// manifest lists, or this release's own, which must match it exactly.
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
		if (version === pkg.version && !sameTuple(qualified, ownTupleRecord(pkg))) errors.push(label + ': ' + QUALIFIED_TUPLE_FILE + ' is not this release\'s tuple');
		const covered = new Map();
		for (const path of context.listReports ? context.listReports(version) : []) {
			const text = context.readReport(path);
			let report = null;
			try { report = text === null ? null : JSON.parse(text); } catch { /* reported below */ }
			if (report === null) { errors.push(path + ': not readable JSON'); continue; }
			errors.push(...qualificationReportErrors(report, qualified, path));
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
	if (typeof record.native !== 'string' || !/^(?:github:uNetworking\/uWebSockets\.js#v\d+\.\d+\.\d+|https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/v\d+\.\d+\.\d+\.tar\.gz)$/.test(record.native))
		errors.push(where + ': native must be the exact tagged uWebSockets.js spec that adapter declares');
	if (!range(record.node)) errors.push(where + ': node must be the adapter engines range');
	if (record.preflight !== null && record.preflight !== PREFLIGHT_BIN) errors.push(where + ': preflight must be null or ' + PREFLIGHT_BIN);
}

function validatePublishedRecord(record, index, seen, context) {
	const errors = [];
	const label = 'installTuple.published[' + index + ']';
	if (!exactKeys(record, record?.bundledNative === undefined ? RECORD_KEYS : [...RECORD_KEYS, 'bundledNative'], label, errors)) return errors;
	if (record.bundledNative !== undefined && record.bundledNative !== true) errors.push(label + ': bundledNative must be true when present');
	if (!exact(record.adapter)) {
		errors.push(label + ': adapter must be an exact version');
		return errors;
	}
	const where = label + ' ' + ADAPTER + '@' + record.adapter;
	if (seen.has(record.adapter)) errors.push(where + ': recorded twice');
	seen.add(record.adapter);
	const published = context.releases.get(record.adapter);
	if (!published) errors.push(where + ': has no published release identity');
	validateQualifiedTuple(record, where, errors);
	const q = record.qualification;
	if (!exactKeys(q, ['verifiedAt', 'reports'], where + ' qualification', errors)) return errors;
	if (!CALENDAR_DATE_RE.test(q.verifiedAt) || Number.isNaN(Date.parse(q.verifiedAt + 'T00:00:00Z'))) {
		errors.push(where + ': qualification verifiedAt must be a calendar date');
		return errors;
	}
	if (q.verifiedAt > context.today) errors.push(where + ': qualification verifiedAt ' + q.verifiedAt + ' is in the future');
	if (published && q.verifiedAt < published.publishedAt.slice(0, 10))
		errors.push(where + ': qualification predates the adapter publication');
	if (!Array.isArray(q.reports) || q.reports.length === 0) {
		errors.push(where + ': qualification needs at least one install-graph report');
		return errors;
	}
	const covered = new Map();
	let latest = '';
	for (const path of q.reports) {
		if (typeof path !== 'string' || !REPORT_PATH_RE.test(path)) {
			errors.push(where + ': report path ' + JSON.stringify(path) + ' is not under docs/qualification/');
			continue;
		}
		const text = context.readReport(path);
		if (text === null) {
			errors.push(where + ': report ' + path + ' is missing');
			continue;
		}
		let report;
		try { report = JSON.parse(text); } catch {
			errors.push(where + ': report ' + path + ' is not JSON');
			continue;
		}
		errors.push(...qualificationReportErrors(report, record, where + ' report ' + path));
		if (report && typeof report === 'object') {
			const platform = String(report.platform);
			if (!covered.has(platform)) covered.set(platform, new Set());
			covered.get(platform).add(report.dependencies?.['@sveltejs/kit']);
			if (typeof report.at === 'string' && report.at.slice(0, 10) > latest) latest = report.at.slice(0, 10);
		}
	}
	errors.push(...coverageErrors(covered, record.tested?.['@sveltejs/kit'], where));
	if (latest && latest !== q.verifiedAt) errors.push(where + ': verifiedAt ' + q.verifiedAt + ' is not the date of its newest report (' + latest + ')');
	return errors;
}

/**
 * What a committed qualification report must show for a record: the exact
 * tuple installed with strict peers, a clean `npm ls --all`, the native addon
 * loaded, and every JavaScript export of the three packages imported.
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
	if (!PLATFORM_RE.test(report.platform ?? '')) errors.push(label + ': unknown platform');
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

/** Schema versions this resolver reads. Version 1 is append-only: fields may be added, never changed. */
export const SUPPORTED_TUPLE_SCHEMAS = [1];

function unsupportedSchema(where, schemaVersion) {
	return new Error(where + ' declares installTuple schemaVersion ' + JSON.stringify(schemaVersion) +
		', which this resolver does not read; update it from scripts/install-tuple.js in the svelte-adapter-uws repository (https://github.com/lanteanio/svelte-adapter-uws)');
}

/**
 * What is wrong with a tuple read from the registry, or null: exact sibling
 * versions in the adapter's train and stability class, valid ranges, exact
 * tested versions inside requires, an exact tagged native spec.
 */
function tupleShapeError(tuple) {
	const errors = [];
	validateTupleBody(tuple, tuple.adapter, ADAPTER + '@' + tuple.adapter, errors);
	if (tuple.bundledNative !== undefined && tuple.bundledNative !== true) errors.push('bundledNative must be true when present');
	if (typeof tuple.native !== 'string' || !/^(?:github:uNetworking\/uWebSockets\.js#v\d+\.\d+\.\d+|https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/v\d+\.\d+\.\d+\.tar\.gz)$/.test(tuple.native))
		errors.push('no exact tagged native spec');
	if (!range(tuple.node)) errors.push('no adapter Node engine range');
	return errors.length ? 'invalid tuple: ' + errors.join('; ') : null;
}

/**
 * The tuple an adapter version declares, from its registry manifest, or the
 * published record for a version that predates the field. Throws for a
 * schemaVersion this resolver does not read.
 *
 * @returns {{ adapter: string, siblings: Record<string, string>, native: string, bundledNative?: true, node: string, requires: Record<string, string>, tested: { '@sveltejs/kit': string[] }, preflight: string | null, source: 'release' | 'record' } | null}
 */
export function tupleForVersion(adapterPackument, version, records) {
	const manifest = adapterPackument.versions?.[version];
	if (!manifest) return null;
	const own = manifest.installTuple;
	if (own !== undefined) {
		if (!plain(own) || !SUPPORTED_TUPLE_SCHEMAS.includes(own.schemaVersion)) throw unsupportedSchema(ADAPTER + '@' + version, plain(own) ? own.schemaVersion : own);
		return {
			adapter: version,
			siblings: own.siblings,
			native: manifest.optionalDependencies?.[NATIVE],
			...(bundlesNative(manifest) ? { bundledNative: true } : {}),
			node: manifest.engines?.node,
			requires: own.requires,
			tested: own.tested,
			preflight: manifest.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null,
			source: 'release'
		};
	}
	const record = records.get(version);
	if (!record) return null;
	return { adapter: version, siblings: record.siblings, native: record.native, ...(bundlesNative(manifest) ? { bundledNative: true } : {}), node: record.node, requires: record.requires, tested: record.tested, preflight: record.preflight, source: 'record' };
}

/** Every published record, newest declaration first wins. */
export function publishedRecords(adapterPackument) {
	const records = new Map();
	const versions = Object.keys(adapterPackument.versions ?? {}).filter(exact).sort(rcompare);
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
 * Resolve the tuple to install for a dist-tag.
 *
 * Starts at the version the dist-tag names and walks back through earlier
 * adapter versions of the same train and stability class. A version is
 * skipped while its tuple is incomplete or withdrawn: a sibling it names is
 * not published yet, it or a sibling is deprecated, or the peer graph does not
 * close. The first complete one is returned; nothing else is ever installable.
 *
 * Fails loudly, rather than falling back, when the tagged version itself
 * declares no tuple and no record covers it, or declares an invalid one: a
 * release that moves a channel tag must carry its tuple. A schemaVersion this
 * resolver does not read fails loudly too.
 *
 * @param {'latest' | 'next'} channel
 * @param {Record<string, any>} packuments - registry packuments of the three packages
 * @returns {{ channel: string, packages: Record<string, string>, native: string, bundledNative?: true, node: string, requires: Record<string, string>, tested: { '@sveltejs/kit': string[] }, preflight: string | null, source: 'release' | 'record', skipped: Array<{ version: string, reason: string }> }}
 */
export function resolveInstallTuple(channel, packuments) {
	if (!CHANNELS.includes(channel)) throw new TypeError('channel must be latest or next');
	for (const name of ECOSYSTEM) {
		if (!plain(packuments[name]) || !plain(packuments[name].versions)) throw new Error('the registry packument of ' + name + ' is missing');
	}
	const adapter = packuments[ADAPTER];
	const tagged = adapter['dist-tags']?.[channel];
	if (!exact(tagged)) throw new Error(ADAPTER + ' has no ' + channel + ' dist-tag');
	if (!adapter.versions[tagged]) throw new Error(ADAPTER + '@' + tagged + ' on ' + channel + ' is not in its packument');
	const records = publishedRecords(adapter);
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
				(tuple ? 'declares an ' + shape : 'declares no installTuple and no published record covers it') +
				'. Every release that moves a channel tag must declare installTuple in its package.json, or be covered by an installTuple.published record, before the tag moves.');
		}
		if (!tuple) { skipped.push({ version, reason: 'declares no tuple' }); continue; }
		if (shape) { skipped.push({ version, reason: shape }); continue; }
		const adapterDeprecated = deprecation(adapter.versions[version]);
		if (adapterDeprecated) { skipped.push({ version, reason: 'deprecated: ' + adapterDeprecated }); continue; }
		const members = [adapterMember(adapter.versions[version])];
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
		return {
			channel,
			packages: Object.fromEntries(members.map((member) => [member.name, member.version])),
			native: tuple.native,
			...(tuple.bundledNative === true ? { bundledNative: true } : {}),
			node: tuple.node,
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
 * The train row's qualification heads must be the commits its published
 * sibling versions were built from (their registry `gitHead`); a sibling not
 * published yet is not checked.
 * @param {Record<string, string>} row
 * @param {Record<string, any>} packuments
 * @returns {string[]}
 */
export function trainHeadErrors(row, packuments) {
	const errors = [];
	for (const [versionField, headField, name] of [['realtime_version', 'realtime_head', 'svelte-realtime'], ['extensions_version', 'extensions_head', 'svelte-adapter-uws-extensions']]) {
		const manifest = packuments[name]?.versions?.[row[versionField]];
		if (!manifest) continue;
		if (manifest.gitHead !== row[headField])
			errors.push('train row ' + headField + ' ' + row[headField] + ' is not the commit ' + name + '@' + row[versionField] + ' was published from (' + manifest.gitHead + ')');
	}
	return errors;
}

/**
 * Registry-side checks of this checkout's tuple: its siblings, once published,
 * close the graph with this adapter; every published record names manifests
 * that exist and declare what the record says, and its reports installed the
 * registry's exact artifacts.
 *
 * @returns {{ errors: string[], pending: string[] }}
 */
export function validateInstallTupleAgainstRegistry(pkg, packuments, readReport, ownReports = {}, withdrawn = []) {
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
	const members = [adapterMember(pkg)];
	for (const name of SIBLINGS) {
		const manifest = packuments[name]?.versions?.[tuple?.siblings?.[name]];
		if (manifest) members.push(siblingMember(manifest));
		else pending.push(name + '@' + tuple?.siblings?.[name]);
	}
	// Fail closed, as the offline check does: without valid ranges of its own
	// there is no graph to close, and the refusal says why instead of throwing.
	const currentRequiresValid = REQUIREMENTS.every((name) => requirementRange(tuple?.requires?.[name]));
	errors.push(...ownRequirementErrors(pkg, label, currentRequiresValid));
	if (!currentRequiresValid) errors.push(label + ': requires and the adapter\'s own declarations must all be valid ranges before the registry graph can be checked');
	else if (graphComparable(pkg) && pending.length === 0) errors.push(...tupleGraphErrors(members, tuple.requires, label));
	for (const [version, paths] of Object.entries(ownReports)) {
		const where = 'docs/qualification/' + version;
		const qualifiedText = readReport(where + '/' + QUALIFIED_TUPLE_FILE);
		const registryTuple = packuments[ADAPTER]?.versions?.[version] ? tupleForVersion(packuments[ADAPTER], version, new Map()) : null;
		if (qualifiedText !== null && registryTuple) {
			const { source: _source, ...declared } = registryTuple;
			if (!sameTuple(JSON.parse(qualifiedText), declared)) errors.push(where + ': ' + QUALIFIED_TUPLE_FILE + ' is not the tuple ' + ADAPTER + '@' + version + ' declares on the registry');
		}
		for (const path of paths) {
			const text = readReport(path);
			if (text === null) continue;
			errors.push(...reportRegistryErrors(JSON.parse(text), path, where, packuments));
		}
	}
	for (const record of tuple.published) {
		const where = 'installTuple.published ' + ADAPTER + '@' + record.adapter;
		const adapterManifest = packuments[ADAPTER]?.versions?.[record.adapter];
		if (!adapterManifest) { errors.push(where + ': not published'); continue; }
		if (bundlesNative(adapterManifest) !== (record.bundledNative === true)) errors.push(where + ': bundledNative is not what that adapter declares');
		if (adapterManifest.optionalDependencies?.[NATIVE] !== record.native) errors.push(where + ': native is not what that adapter declares');
		if ((adapterManifest.engines?.node ?? '') !== record.node) errors.push(where + ': node is not that adapter\'s engines range');
		if ((adapterManifest.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null) !== record.preflight) errors.push(where + ': preflight disagrees with the published bin');
		const recordMembers = [adapterMember(adapterManifest)];
		let complete = true;
		for (const name of SIBLINGS) {
			const manifest = packuments[name]?.versions?.[record.siblings[name]];
			if (!manifest) { errors.push(where + ': ' + name + '@' + record.siblings[name] + ' is not published'); complete = false; continue; }
			recordMembers.push(siblingMember(manifest));
		}
		if (complete) errors.push(...tupleGraphErrors(recordMembers, record.requires, where));
		for (const path of record.qualification.reports) {
			const text = readReport(path);
			if (text === null) continue;
			errors.push(...reportRegistryErrors(JSON.parse(text), path, where, packuments));
		}
	}
	return { errors, pending };
}

/** A report installed what the registry serves, after it was published. */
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
