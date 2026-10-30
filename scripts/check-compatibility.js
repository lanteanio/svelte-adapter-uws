#!/usr/bin/env node
/**
 * Validate the packaged ecosystem compatibility manifest and the README block
 * generated from it. The same check runs before tests and before publication.
 *
 * Pass --write to replace only the bounded README compatibility block.
 */
import {
	existsSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";
import { parseFragment } from "parse5";
import {
	lte as semverLte,
	major as semverMajor,
	minor as semverMinor,
	prerelease as semverPrerelease,
	satisfies,
	subset as semverSubset,
	valid as validVersion,
	validRange,
} from "semver";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(root, "docs", "compatibility.v1.csv");
const packagePath = join(root, "package.json");
const readmePath = join(root, "README.md");
const installChannelsPath = join(root, "docs", "install-channels.v1.json");
const releaseManifestPath = join(root, "docs", "release-manifest.md");
const migrationPath = join(root, "MIGRATION.md");

export const COMPATIBILITY_START = "<!-- compatibility:start -->";
export const COMPATIBILITY_END = "<!-- compatibility:end -->";
export const MIGRATION_COMPATIBILITY_START =
	"<!-- compatibility-migration:start -->";
export const MIGRATION_COMPATIBILITY_END =
	"<!-- compatibility-migration:end -->";
const UWS_GIT_SPEC_RE =
	/^github:uNetworking\/uWebSockets\.js#(v\d+\.\d+\.\d+)$/;
const UWS_ARCHIVE_SPEC_RE =
	/^https:\/\/github\.com\/uNetworking\/uWebSockets\.js\/archive\/refs\/tags\/(v\d+\.\d+\.\d+)\.tar\.gz$/;
const EXPECTED_HEADERS = [
	"schema_version",
	"owner",
	"current",
	"channel",
	"dist_tag",
	"adapter_version",
	"provenance",
	"adapter",
	"realtime",
	"extensions",
	"node",
	"uwebsockets",
	"train",
	"realtime_version",
	"extensions_version",
	"realtime_head",
	"extensions_head",
	"wire_protocol",
	"procedure",
	"sveltekit",
];
// The per-train release facts form ONE unit: the current row must carry all
// of them, and a row written before the train contract existed carries none.
// `train` itself is required on every row.
const TRAIN_FACT_FIELDS = [
	"realtime_version",
	"extensions_version",
	"realtime_head",
	"extensions_head",
	"wire_protocol",
	"procedure",
	"sveltekit",
];
// A published baseline is pinned by a digest over the columns it was
// published with. A column added later is a train fact, so a baseline row
// that predates it is empty there and the pinned digest stays valid.
const PUBLISHED_BASELINE_FIELDS = EXPECTED_HEADERS.filter(
	(field) => field !== "sveltekit",
);
const TRAIN_SERIES_RE = /^\d+\.\d+$/;
const GIT_HEAD_RE = /^[0-9a-f]{40}$/;
const WIRE_PROTOCOL_RE = /^[1-9]\d*$/;
const PROCEDURE_ANCHOR_RE = /^docs\/releasing\.md#([a-z0-9-]+)$/;
const REQUIRED_CHANNELS = new Map([
	["legacy", ""],
	["stable", "latest"],
	["prerelease", "next"],
]);
const PUBLISHED_BASELINE_DIGESTS = new Map([
	// Verified against immutable npm metadata for svelte-adapter-uws@0.5.12,
	// published 2026-10-22T22:45:12.386Z. The release ledger records its
	// integrity and shasum; this digest binds all compatibility columns.
	["npm:svelte-adapter-uws@0.5.12", "2dd11617ae490c020cd81a36585dcefc856d378c09cfd967cdc8601d70293916"],
]);
const COMPATIBILITY_GATE_COMMAND = "node scripts/check-compatibility.js";
// The check chain already begins with the compatibility gate, so publication
// runs `npm run check` once rather than executing the gate twice.
const PREPUBLISH_GATE_COMMAND = "npm run check";
// Any repository script qualifies as a check step. The shape this exists to
// reject is a command that can short-circuit the fail-closed chain into
// success without doing work (`exit 0`, `true`, `echo ...`, or a node
// execution/preload flag like `--eval=...` that exits before the positional
// script runs) - it does not police what the scripts are named or what they
// check. Node flags are an allowlist because most value-bearing flags can
// replace or preempt the script; extend the alternation when a check step
// genuinely needs another one. Path segments cannot be dot-only, so
// `scripts/..` cannot escape the repository scripts directory.
const CHECK_SCRIPT_COMMAND =
	/^node (?:(?:--no-warnings|--experimental-vm-modules) )*scripts\/(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\/)*[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:js|mjs|cjs)(?: --?[a-z][a-z0-9-]*(?:=\S+)?)*$/;
const markdown = new MarkdownIt({ html: true });
const HTML_TEXT_BREAKS = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"br",
	"caption",
	"dd",
	"details",
	"dialog",
	"div",
	"dl",
	"dt",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"form",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"li",
	"main",
	"menu",
	"nav",
	"ol",
	"p",
	"pre",
	"section",
	"summary",
	"table",
	"tbody",
	"td",
	"tfoot",
	"th",
	"thead",
	"tr",
	"ul",
]);
// Keep the npm 11 option grammar inside the shipped publication checker. The
// full definition snapshot preserves unique long abbreviations and distinguishes
// options whose following word is data from Boolean options whose following
// word can be the command. Mixed Boolean/value options are handled separately.
export const NPM_VALUE_OPTIONS = new Set(
	`
	--_auth --access --also --audit-level --auth-type --before --browser --ca --cache --cache-max --cache-min
	--cafile --call --cert --cidr --color --cpu --depth --diff --diff-dst-prefix --diff-src-prefix --diff-unified
	--editor --expect-result-count --expires --fetch-retries --fetch-retry-factor --fetch-retry-maxtimeout
	--fetch-retry-mintimeout --fetch-timeout --git --globalconfig --heading --https-proxy --include
	--init-author-email --init-author-name --init-author-url --init-license --init-module --init-type --init-version
	--init.author.email --init.author.name --init.author.url --init.license --init.module --init.version
	--install-strategy --key --libc --local-address --location --lockfile-version --loglevel --logs-dir --logs-max
	--maxsockets --message --name --node-gyp --node-options --noproxy --omit --only --orgs --orgs-permission --os
	--otp --pack-destination --package --packages --packages-and-scopes-permission --password --prefix --preid
	--provenance-file --proxy --registry --replace-registry-host --save-prefix --sbom-format --sbom-type --scope
	--scopes --script-shell --searchexclude --searchlimit --searchopts --searchstaleness --shell --tag
	--tag-version-prefix --token-description --umask --user-agent --userconfig --viewer --which --workspace
`
		.trim()
		.split(/\s+/),
);
export const NPM_BOOLEAN_OPTIONS = new Set(
	`
	--all --allow-same-version --audit --bin-links --bypass-2fa --commit-hooks --description --dev
	--diff-ignore-all-space --diff-name-only --diff-no-prefix --diff-text --dry-run --engine-strict --expect-results
	--force --foreground-scripts --format-package-lock --fund --git-tag-version --global --global-style --if-present
	--ignore-scripts --include-staged --include-workspace-root --init-private --install-links --json --legacy-bundling
	--legacy-peer-deps --link --long --offline --omit-lockfile-registry-resolved --optional --package-lock
	--package-lock-only --packages-all --parseable --prefer-dedupe --prefer-offline --prefer-online --production
	--progress --provenance --read-only --rebuild-bundle --save --save-bundle --save-dev --save-exact
	--save-optional --save-peer --save-prod --shrinkwrap --sign-git-commit --sign-git-tag --strict-peer-deps
	--strict-ssl --timing --unicode --update-notifier --usage --version --versions --workspaces --workspaces-update --yes
`
		.trim()
		.split(/\s+/),
);
const NPM_OPTIONS = new Set([...NPM_VALUE_OPTIONS, ...NPM_BOOLEAN_OPTIONS]);
export const NPM_VALUE_SHORTHANDS = new Set([
	"C",
	"L",
	"c",
	"enjoy-by",
	"m",
	"reg",
	"w",
]);
export const NPM_BOOLEAN_SHORTHANDS = new Set([
	"?",
	"B",
	"D",
	"E",
	"H",
	"O",
	"P",
	"S",
	"a",
	"desc",
	"f",
	"g",
	"h",
	"help",
	"iwr",
	"l",
	"local",
	"n",
	"no",
	"p",
	"porcelain",
	"readonly",
	"v",
	"ws",
	"y",
]);
export const NPM_FIXED_VALUE_SHORTHANDS = new Set([
	"d",
	"dd",
	"ddd",
	"q",
	"quiet",
	"s",
	"silent",
	"verbose",
]);

/**
 * Line endings normalised for comparing a generated artifact with what is on
 * disk. Generators here emit LF; a checkout under `core.autocrlf=true` hands
 * back CRLF, and the difference is not what any of these gates are about.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeGeneratedText(text) {
	return text.replace(/\r\n/g, "\n");
}

export function uwsRefFromSpec(spec) {
	if (typeof spec !== "string") return null;
	return (
		(spec.match(UWS_ARCHIVE_SPEC_RE) || spec.match(UWS_GIT_SPEC_RE))?.[1] ||
		null
	);
}

/**
 * The install spec for a row, which must be EXACTLY what that row's adapter
 * version declares as its optional dependency.
 *
 * This used to rewrite every spec into an archive URL. For the prerelease row
 * that is a no-op, because the manifest already records the archive form - but
 * the stable row records a `github:` git spec, which is what that published
 * version actually declares. npm does not dedupe two DIFFERENT non-registry
 * specs for the same name, so the rewritten line installed the archive at the
 * top level while the adapter went on resolving the nested copy from its own
 * git spec: two acquisitions, and the pinned one is the copy that never loads.
 * Under a caption reading "do not mix rows".
 *
 * The ref is still validated, so a row naming something other than an exact
 * tagged GitHub source is refused rather than published.
 *
 * Unrelated to `uwsInstallSpec` in src/uws-load-hint.js, which reads THIS
 * package's own optional dependency at runtime; this one echoes a manifest row.
 */
export function uwsDeclaredInstallSpec(spec) {
	if (uwsRefFromSpec(spec) === null)
		throw new Error(
			"uWebSockets.js must name an exact tagged GitHub source",
		);
	return spec;
}

export function parseCompatibility(text) {
	const lines = text.trim().split(/\r?\n/);
	const headers = lines.shift()?.split(",") || [];
	if (
		headers.length !== EXPECTED_HEADERS.length ||
		headers.some((header, index) => header !== EXPECTED_HEADERS[index])
	) {
		throw new Error(
			"compatibility manifest header must be exactly: " +
				EXPECTED_HEADERS.join(","),
		);
	}
	if (new Set(headers).size !== headers.length)
		throw new Error("compatibility manifest has duplicate headers");
	return lines.map((line, index) => {
		const values = line.split(",");
		if (values.length !== headers.length) {
			throw new Error(
				"compatibility manifest row " +
					(index + 2) +
					" has " +
					values.length +
					" fields; expected " +
					headers.length,
			);
		}
		return Object.fromEntries(
			headers.map((header, column) => [header, values[column]]),
		);
	});
}

function matchesSeries(version, series) {
	if (series.endsWith(".x")) return version.startsWith(series.slice(0, -1));
	return version === series || version.startsWith(series + ".");
}

function exactVersionList(value) {
	if (typeof value !== "string" || value === "") return false;
	const versions = value.split(" ");
	return versions.every(
		(version, index) =>
			validVersion(version) === version &&
			(index === 0 || !semverLte(version, versions[index - 1])),
	);
}

function publishedBaselineDigest(row) {
	return createHash("sha256")
		.update(PUBLISHED_BASELINE_FIELDS.map((field) => row[field]).join("\n"))
		.digest("hex");
}

function validNodeRange(value) {
	return (
		typeof value === "string" &&
		value === value.trim() &&
		!/[\u0000-\u001f\u007f\u2028\u2029`]/.test(value) &&
		validRange(value, { loose: false }) !== null
	);
}

/**
 * The slugs of every `## Heading` in the release policy, computed the way the
 * manifest's procedure anchors spell them: lowercase, spaces to hyphens,
 * everything else stripped.
 */
function policyHeadingSlugs(policy) {
	return new Set(
		[...policy.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)].map((match) =>
			match[1]
				.toLowerCase()
				.replace(/ /g, "-")
				.replace(/[^a-z0-9-]/g, ""),
		),
	);
}

/** The single-quoted env pin for one sibling ref in the cross-repo workflow. */
function workflowRefPin(workflow, name) {
	return (
		workflow.match(
			new RegExp("^\\s*" + name + ":\\s*'([0-9a-f]{40})'\\s*$", "m"),
		)?.[1] ?? null
	);
}

/**
 * Mirrors protocolRevision() in src/runtime/version-info.js: both parse the
 * revision out of the shared source of truth protocol.schema.json ($id first,
 * then title), never out of a hand-duplicated constant.
 */
function schemaProtocolRevision(schema) {
	const id = typeof schema?.$id === "string" ? schema.$id : "";
	const title = typeof schema?.title === "string" ? schema.title : "";
	const match =
		/(?:revision[- ]|rev(?:ision)?[- ]?)(\d+)/i.exec(id) ||
		/(?:revision|rev)\s+(\d+)/i.exec(title);
	return match ? Number(match[1]) : null;
}

export function validateLifecycleScripts(pkg) {
	const errors = [];
	const check = pkg.scripts?.check;
	if (
		typeof check !== "string" ||
		/(?:\|\||[;\r\n]|(^|[^&])&([^&]|$))/.test(check)
	) {
		errors.push("scripts.check must be a fail-closed && command chain");
	} else {
		const commands = check.split(/\s*&&\s*/);
		if (
			commands[0] !== COMPATIBILITY_GATE_COMMAND ||
			commands.filter((command) => command === COMPATIBILITY_GATE_COMMAND)
				.length !== 1
		) {
			errors.push(
				"scripts.check must start with the compatibility gate and execute it exactly once",
			);
		}
		if (commands.some((command) => !CHECK_SCRIPT_COMMAND.test(command))) {
			errors.push(
				"scripts.check may contain only direct repository check commands",
			);
		}
	}
	if (pkg.scripts?.prepublishOnly !== PREPUBLISH_GATE_COMMAND) {
		errors.push(
			"prepublishOnly must run the fail-closed check chain, which begins with the compatibility gate",
		);
	}
	return errors;
}

/**
 * @param {Array<Record<string, string>>} rows
 * @param {object} pkg
 * @param {{ policy?: string, workflow?: string, protocolSchema?: object, sveltekit?: string[] }} [facts]
 *   Repository facts the train columns bind to: the release policy text
 *   (docs/releasing.md), the cross-repo workflow text
 *   (.github/workflows/cross-repo-heads.yml), the parsed
 *   protocol.schema.json, and the ascending exact SvelteKit versions the
 *   release gate builds against. Each may be absent; a validation that needs
 *   a missing fact is skipped, so hermetic row/package checks run everywhere.
 */
export function validateCompatibility(rows, pkg, facts = {}) {
	const errors = [];
	const requiredChannels = [...REQUIRED_CHANNELS.keys()];
	if (rows.length !== requiredChannels.length)
		errors.push("channels must be exactly legacy, stable, prerelease");
	const currentRows = rows.filter((row) => row.current === "true");
	if (currentRows.length !== 1)
		errors.push("exactly one compatibility row must be current");
	const current = currentRows[0];
	const channels = new Set();
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index];
		for (const field of EXPECTED_HEADERS) {
			if (!Object.hasOwn(row, field))
				errors.push(
					(row.channel || "row " + (index + 1)) +
						": missing compatibility field " +
						field,
				);
		}
		for (const field of Object.keys(row)) {
			if (!EXPECTED_HEADERS.includes(field))
				errors.push(
					row.channel + ": unexpected compatibility field " + field,
				);
			if (
				typeof row[field] !== "string" ||
				/[\u0000-\u001f\u007f\u2028\u2029`]/.test(row[field])
			) {
				errors.push(
					row.channel +
						": " +
						field +
						" must be a single printable line",
				);
			}
		}
		if (row.schema_version !== "1")
			errors.push(row.channel + ": unsupported schema_version");
		if (row.owner !== pkg.name)
			errors.push(row.channel + ": owner does not match package name");
		if (row.current !== "true" && row.current !== "false")
			errors.push(row.channel + ": current must be true or false");
		if (row.channel !== requiredChannels[index])
			errors.push("channels must be ordered legacy, stable, prerelease");
		if (channels.has(row.channel))
			errors.push(row.channel + ": duplicate channel");
		channels.add(row.channel);
		if (!REQUIRED_CHANNELS.has(row.channel))
			errors.push(row.channel + ": unknown channel");
		else if (row.dist_tag !== REQUIRED_CHANNELS.get(row.channel))
			errors.push(row.channel + ": invalid dist tag role");
		for (const field of ["adapter", "realtime", "extensions"]) {
			if (!/^\d+\.\d+\.(?:x|\d+(?:-[0-9A-Za-z.-]+)?)$/.test(row[field])) {
				errors.push(row.channel + ": invalid " + field + " series");
			}
		}
		if (!row.dist_tag) {
			if (
				row.node ||
				row.uwebsockets ||
				row.adapter_version ||
				row.provenance
			) {
				errors.push(
					row.channel +
						": untagged legacy channel must not claim release or runtime facts",
				);
			}
		} else {
			if (
				!row.adapter_version ||
				!matchesSeries(row.adapter_version, row.adapter)
			) {
				errors.push(
					row.channel +
						": adapter release identity is outside its series",
				);
			}
			if (!validNodeRange(row.node))
				errors.push(
					row.channel +
						": node must be a canonical single-line npm semver range",
				);
			if (uwsRefFromSpec(row.uwebsockets) === null) {
				errors.push(
					row.channel +
						": uWebSockets.js must be an exact tagged GitHub source",
				);
			}
		}
		if (!TRAIN_SERIES_RE.test(row.train)) {
			errors.push(
				row.channel + ": train must be a major.minor release train",
			);
		} else if (
			!(
				row.adapter.startsWith(row.train + ".") ||
				row.adapter === row.train + ".x"
			)
		) {
			errors.push(
				row.channel +
					": train " +
					row.train +
					" does not prefix the adapter series " +
					row.adapter,
			);
		}
		const presentTrainFacts = TRAIN_FACT_FIELDS.filter(
			(field) => row[field],
		);
		if (
			presentTrainFacts.length !== 0 &&
			presentTrainFacts.length !== TRAIN_FACT_FIELDS.length
		) {
			errors.push(
				row.channel +
					": train release facts form one unit and must be all present or all empty",
			);
		}
		if (
			row.current === "true" &&
			presentTrainFacts.length !== TRAIN_FACT_FIELDS.length
		) {
			errors.push(
				row.channel +
					": current row must record every train release fact",
			);
		}
		if (presentTrainFacts.length === TRAIN_FACT_FIELDS.length) {
			for (const [field, series] of [
				["realtime_version", row.realtime],
				["extensions_version", row.extensions],
			]) {
				if (!matchesSeries(row[field], series)) {
					errors.push(
						row.channel +
							": " +
							field +
							" release identity is outside its series",
					);
				}
			}
			for (const field of ["realtime_head", "extensions_head"]) {
				if (!GIT_HEAD_RE.test(row[field])) {
					errors.push(
						row.channel +
							": " +
							field +
							" must be a full lowercase git head",
					);
				}
			}
			if (!WIRE_PROTOCOL_RE.test(row.wire_protocol)) {
				errors.push(
					row.channel +
						": wire_protocol must be a positive integer revision",
				);
			}
			const anchors = row.procedure.split(" ");
			if (anchors.some((token) => !PROCEDURE_ANCHOR_RE.test(token))) {
				errors.push(
					row.channel +
						": procedure must be space-separated docs/releasing.md anchors",
				);
			} else if (facts.policy !== undefined) {
				const slugs = policyHeadingSlugs(facts.policy);
				for (const token of anchors) {
					const slug = PROCEDURE_ANCHOR_RE.exec(token)[1];
					if (!slugs.has(slug)) {
						errors.push(
							row.channel +
								": procedure anchor " +
								token +
								" has no matching release policy heading",
						);
					}
				}
			}
			if (!exactVersionList(row.sveltekit)) {
				errors.push(
					row.channel +
						": sveltekit must be space-separated exact SvelteKit versions in ascending order",
				);
			}
		}
	}
	if (current) {
		if (!matchesSeries(pkg.version, current.adapter)) {
			errors.push(
				"package version " +
					pkg.version +
					" is outside current adapter series " +
					current.adapter,
			);
		}
		if (!current.dist_tag) errors.push("current channel has no dist tag");
		if (current.adapter_version !== pkg.version)
			errors.push(
				"current adapter release identity disagrees with package.json",
			);
		if (current.provenance !== "workspace")
			errors.push("current channel provenance must be workspace");
		if (current.node !== pkg.engines?.node)
			errors.push(
				current.channel + ": Node floor disagrees with package.json",
			);
		if (
			current.uwebsockets !== pkg.optionalDependencies?.["uWebSockets.js"]
		) {
			errors.push(
				current.channel +
					": uWebSockets.js pin disagrees with package.json",
			);
		}
		// The ecosystem releases svelte-adapter-uws, svelte-realtime, and
		// svelte-adapter-uws-extensions in lockstep series, and pkg.version is
		// the only sibling fact this repository can authenticate offline. The
		// digest binding authenticates the immutable published rows; this
		// binds the one row that moves, so a hand-edited sibling series can
		// no longer ride a green gate. If the lockstep release policy ever
		// changes, this rule is where the new policy gets declared.
		for (const field of ["realtime", "extensions"]) {
			if (current[field] !== current.adapter) {
				errors.push(
					current.channel +
						": " +
						field +
						" series " +
						current[field] +
						" does not match the lockstep adapter series " +
						current.adapter,
				);
			}
		}
		// The heads the current row claims the packed cross-repo gate exercised
		// are the workflow's own single-quoted env pins, and the frozen wire
		// revision is whatever protocol.schema.json declares - both facts live
		// in this repository, so drift between the manifest and either source
		// is refused rather than published.
		if (TRAIN_FACT_FIELDS.every((field) => current[field])) {
			if (facts.workflow !== undefined) {
				for (const [field, pinName] of [
					["realtime_head", "REALTIME_REF"],
					["extensions_head", "EXTENSIONS_REF"],
				]) {
					const pin = workflowRefPin(facts.workflow, pinName);
					if (pin === null) {
						errors.push(
							"cross-repo workflow does not pin " + pinName,
						);
					} else if (current[field] !== pin) {
						errors.push(
							current.channel +
								": " +
								field +
								" disagrees with the cross-repo workflow " +
								pinName +
								" pin",
						);
					}
				}
			}
			if (
				facts.protocolSchema !== undefined &&
				Number(current.wire_protocol) !==
					schemaProtocolRevision(facts.protocolSchema)
			) {
				errors.push(
					current.channel +
						": wire_protocol disagrees with the protocol schema revision",
				);
			}
			if (
				facts.sveltekit !== undefined &&
				current.sveltekit !== facts.sveltekit.join(" ")
			) {
				errors.push(
					current.channel +
						": sveltekit disagrees with the SvelteKit versions the release gate builds against (" +
						facts.sveltekit.join(" ") +
						")",
				);
			}
		}
		const expectedChannel = pkg.version.includes("-")
			? "prerelease"
			: "stable";
		if (current.channel !== expectedChannel)
			errors.push(
				"current channel does not match package version stability",
			);
		if (pkg.publishConfig?.tag !== current.dist_tag)
			errors.push("publishConfig.tag disagrees with current dist tag");
	}
	for (const row of rows.filter(
		(candidate) => candidate.dist_tag && candidate !== current,
	)) {
		const expected = PUBLISHED_BASELINE_DIGESTS.get(row.provenance);
		if (
			expected === undefined ||
			row.provenance !== `npm:${pkg.name}@${row.adapter_version}`
		) {
			errors.push(
				row.channel + ": published baseline provenance is not pinned",
			);
		} else if (publishedBaselineDigest(row) !== expected) {
			errors.push(
				row.channel +
					": published baseline facts disagree with the pinned registry identity",
			);
		}
	}
	return [...errors, ...validateLifecycleScripts(pkg)];
}

/**
 * docs/install-channels.v1.json names, per npm dist-tag, the exact ecosystem
 * tuple a tool may install: three exact package versions with their registry
 * identities, the native addon spec in the form the adapter declares, the
 * prerequisite ranges the whole tuple accepts, and how the tuple was
 * qualified. The CSV above describes release trains (series plus the
 * workspace candidate); this file describes only what is installable, so a
 * staged candidate can never stand in for a published channel.
 */
export const INSTALL_CHANNELS_RELATIVE_PATH = "docs/install-channels.v1.json";
export const ECOSYSTEM_PACKAGES = [
	"svelte-adapter-uws",
	"svelte-realtime",
	"svelte-adapter-uws-extensions",
];
const INSTALL_CHANNEL_ORDER = ["latest", "next"];
const INSTALL_CHANNEL_ROWS = new Map([
	["latest", "stable"],
	["next", "prerelease"],
]);
const INSTALL_CHANNEL_KEYS = [
	"channel",
	"train",
	"packages",
	"native",
	"requires",
	"tested",
	"preflight",
	"qualification",
];
const INSTALL_PACKAGE_KEYS = [
	"version",
	"integrity",
	"publishedAt",
	"node",
	"peerDependencies",
];
const INSTALL_REQUIREMENTS = ["node", "@sveltejs/kit", "svelte"];
const QUALIFICATION_EVIDENCE = new Set(["release-row", "install-graph"]);
const QUALIFICATION_PLATFORM_RE = /^(?:linux|darwin|win32)-(?:x64|arm64)$/;
const PREFLIGHT_BIN = "svelte-adapter-uws-preflight";
const NPM_REGISTRY = "https://registry.npmjs.org/";
const CANONICAL_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NPM_INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]+={0,2}$/;

function plainObject(value) {
	// Tag-based, not prototype identity: a contract parsed or cloned in
	// another realm is still a plain JSON object.
	return Object.prototype.toString.call(value) === "[object Object]";
}

function exactKeys(value, keys, label, errors) {
	if (!plainObject(value)) {
		errors.push(label + " must be an object");
		return false;
	}
	const actual = Object.keys(value);
	const missing = keys.filter((key) => !actual.includes(key));
	const extra = actual.filter((key) => !keys.includes(key));
	if (missing.length || extra.length) {
		errors.push(
			label +
				" must have exactly the keys " +
				keys.join(", ") +
				(missing.length ? "; missing " + missing.join(", ") : "") +
				(extra.length ? "; unexpected " + extra.join(", ") : ""),
		);
		return false;
	}
	return true;
}

// Peer and prerequisite ranges obey the same single-line canonical grammar
// as the manifest Node column.
const singleLineRange = validNodeRange;

/**
 * The adapter's own published identities, parsed from the immutable
 * "Published releases" table of docs/release-manifest.md.
 *
 * @param {string} manifest
 * @returns {Map<string, { channel: string, integrity: string, publishedAt: string }>}
 */
export function publishedAdapterReleases(manifest) {
	const lines = manifest.replace(/\r\n/g, "\n").split("\n");
	const start = lines.indexOf("## Published releases");
	if (start === -1)
		throw new Error("release manifest has no Published releases section");
	const releases = new Map();
	let headers = null;
	for (const line of lines.slice(start + 1)) {
		if (line.startsWith("## ")) break;
		if (!line.startsWith("|")) continue;
		const cells = line
			.split("|")
			.slice(1, -1)
			.map((value) => value.trim());
		if (headers === null) {
			headers = cells;
			continue;
		}
		if (cells.every((value) => /^-+$/.test(value))) continue;
		const row = Object.fromEntries(
			headers.map((header, index) => [header, cells[index] ?? ""]),
		);
		if (row.Package !== "svelte-adapter-uws") continue;
		releases.set(row.Version, {
			channel: row["Target channel"],
			integrity: row["npm integrity"],
			publishedAt: row["Published UTC"],
		});
	}
	return releases;
}

/**
 * @param {unknown} contract - parsed docs/install-channels.v1.json
 * @param {Array<Record<string, string>>} rows - parsed compatibility manifest
 * @param {object} pkg - this package.json
 * @param {Map<string, { channel: string, integrity: string, publishedAt: string }>} [releases]
 *   the adapter's published identities; when absent the ledger binding is
 *   skipped, as for every other repository fact
 * @returns {string[]}
 */
export function validateInstallChannels(contract, rows, pkg, releases) {
	const errors = [];
	if (
		!exactKeys(
			contract,
			["schemaVersion", "owner", "registry", "channels"],
			"install channels",
			errors,
		)
	)
		return errors;
	if (contract.schemaVersion !== 1)
		errors.push("install channels: unsupported schemaVersion");
	if (contract.owner !== pkg.name)
		errors.push("install channels: owner does not match package name");
	if (contract.registry !== NPM_REGISTRY)
		errors.push("install channels: registry must be " + NPM_REGISTRY);
	if (!Array.isArray(contract.channels)) {
		errors.push("install channels: channels must be an array");
		return errors;
	}
	const names = contract.channels.map((entry) => entry?.channel);
	if (names.join(",") !== INSTALL_CHANNEL_ORDER.join(",")) {
		errors.push(
			"install channels must be exactly " +
				INSTALL_CHANNEL_ORDER.join(", ") +
				" in that order, each once",
		);
	}
	for (const [index, entry] of contract.channels.entries()) {
		const label =
			"install channel " +
			(typeof entry?.channel === "string" ? entry.channel : "#" + index);
		if (!exactKeys(entry, INSTALL_CHANNEL_KEYS, label, errors)) continue;
		const isNext = entry.channel === "next";
		if (!TRAIN_SERIES_RE.test(entry.train)) {
			errors.push(label + ": train must be a major.minor release train");
			continue;
		}
		if (
			!exactKeys(
				entry.packages,
				ECOSYSTEM_PACKAGES,
				label + " packages",
				errors,
			)
		)
			continue;
		let packagesValid = true;
		for (const name of ECOSYSTEM_PACKAGES) {
			const record = entry.packages[name];
			const where = label + " " + name;
			if (!exactKeys(record, INSTALL_PACKAGE_KEYS, where, errors)) {
				packagesValid = false;
				continue;
			}
			if (validVersion(record.version) !== record.version) {
				errors.push(where + ": version must be an exact SemVer version");
				packagesValid = false;
				continue;
			}
			if (
				semverMajor(record.version) + "." + semverMinor(record.version) !==
				entry.train
			) {
				errors.push(
					where +
						": " +
						record.version +
						" mixes release generations with train " +
						entry.train,
				);
			}
			if ((semverPrerelease(record.version) !== null) !== isNext) {
				errors.push(
					where +
						": " +
						record.version +
						(isNext
							? " is a stable version on the prerelease channel"
							: " is a prerelease on the stable channel"),
				);
			}
			if (!NPM_INTEGRITY_RE.test(record.integrity))
				errors.push(where + ": integrity must be an npm sha512 identity");
			if (!CANONICAL_UTC_RE.test(record.publishedAt))
				errors.push(where + ": publishedAt must be a canonical UTC time");
			if (!validNodeRange(record.node))
				errors.push(where + ": node must be a canonical npm semver range");
			if (!plainObject(record.peerDependencies)) {
				errors.push(where + ": peerDependencies must be an object");
				packagesValid = false;
			} else {
				for (const [peer, range] of Object.entries(
					record.peerDependencies,
				)) {
					if (!singleLineRange(range)) {
						errors.push(
							where + ": peer range for " + peer + " is not a valid range",
						);
						packagesValid = false;
					}
				}
			}
		}
		const native = entry.native;
		if (exactKeys(native, ["name", "spec"], label + " native", errors)) {
			if (native.name !== "uWebSockets.js")
				errors.push(label + ": native addon must be uWebSockets.js");
			if (uwsRefFromSpec(native.spec) === null)
				errors.push(
					label +
						": native spec must name an exact tagged GitHub source",
				);
		}
		let requiresValid = exactKeys(
			entry.requires,
			INSTALL_REQUIREMENTS,
			label + " requires",
			errors,
		);
		if (requiresValid) {
			for (const requirement of INSTALL_REQUIREMENTS) {
				if (!singleLineRange(entry.requires[requirement])) {
					errors.push(
						label + ": requires " + requirement + " is not a valid range",
					);
					requiresValid = false;
				}
			}
		}
		// The tuple is installable only when its own peer graph closes: every
		// sibling accepts this exact adapter, and every prerequisite range the
		// tuple advertises is one that each package declaring it accepts.
		if (packagesValid) {
			const adapter = entry.packages["svelte-adapter-uws"];
			for (const name of ECOSYSTEM_PACKAGES.slice(1)) {
				const range =
					entry.packages[name].peerDependencies["svelte-adapter-uws"];
				if (range === undefined) {
					errors.push(
						label + " " + name + ": declares no svelte-adapter-uws peer range",
					);
				} else if (
					!satisfies(adapter.version, range, { includePrerelease: true })
				) {
					errors.push(
						label +
							" " +
							name +
							": peer range " +
							range +
							" does not accept svelte-adapter-uws@" +
							adapter.version,
					);
				}
			}
			if (requiresValid) {
				for (const name of ECOSYSTEM_PACKAGES) {
					const record = entry.packages[name];
					const declared = {
						...record.peerDependencies,
						node: record.node,
					};
					for (const requirement of INSTALL_REQUIREMENTS) {
						if (declared[requirement] === undefined) continue;
						if (
							!semverSubset(
								entry.requires[requirement],
								declared[requirement],
							)
						) {
							errors.push(
								label +
									": requires " +
									requirement +
									" " +
									entry.requires[requirement] +
									" is wider than " +
									name +
									" accepts (" +
									declared[requirement] +
									")",
							);
						}
					}
				}
			}
		}
		if (
			exactKeys(entry.tested, ["@sveltejs/kit"], label + " tested", errors)
		) {
			const tested = entry.tested["@sveltejs/kit"];
			if (
				!Array.isArray(tested) ||
				tested.length === 0 ||
				!exactVersionList(tested.join(" "))
			) {
				errors.push(
					label +
						": tested @sveltejs/kit must list exact versions in ascending order",
				);
			} else if (requiresValid) {
				for (const version of tested) {
					if (!satisfies(version, entry.requires["@sveltejs/kit"]))
						errors.push(
							label +
								": tested @sveltejs/kit " +
								version +
								" is outside requires " +
								entry.requires["@sveltejs/kit"],
						);
				}
			}
		}
		if (entry.preflight !== null && entry.preflight !== PREFLIGHT_BIN)
			errors.push(
				label + ": preflight must be null or " + PREFLIGHT_BIN,
			);
		const qualification = entry.qualification;
		if (
			exactKeys(
				qualification,
				["status", "verifiedAt", "evidence", "platforms"],
				label + " qualification",
				errors,
			)
		) {
			if (qualification.status !== "qualified")
				errors.push(label + ": only a qualified tuple may be consumable");
			if (
				!CALENDAR_DATE_RE.test(qualification.verifiedAt) ||
				Number.isNaN(Date.parse(qualification.verifiedAt + "T00:00:00Z"))
			) {
				errors.push(label + ": qualification verifiedAt must be a date");
			} else if (packagesValid) {
				// Qualification installs the published artifacts, so it cannot
				// predate the publication of any member.
				for (const name of ECOSYSTEM_PACKAGES) {
					if (
						entry.packages[name].publishedAt.slice(0, 10) >
						qualification.verifiedAt
					)
						errors.push(
							label +
								": qualification predates the publication of " +
								name,
						);
				}
			}
			for (const [field, allowed] of [
				["evidence", (value) => QUALIFICATION_EVIDENCE.has(value)],
				["platforms", (value) => QUALIFICATION_PLATFORM_RE.test(value)],
			]) {
				const list = qualification[field];
				if (
					!Array.isArray(list) ||
					list.length === 0 ||
					new Set(list).size !== list.length ||
					!list.every((value) => typeof value === "string" && allowed(value))
				) {
					errors.push(
						label +
							": qualification " +
							field +
							" must be a non-empty list of known values without duplicates",
					);
				}
			}
		}
		if (!packagesValid) continue;
		const adapter = entry.packages["svelte-adapter-uws"];
		if (releases !== undefined) {
			const published = releases.get(adapter.version);
			if (published === undefined) {
				errors.push(
					label +
						": svelte-adapter-uws@" +
						adapter.version +
						" has no published release identity; a staged candidate is not installable",
				);
			} else {
				if (published.channel !== entry.channel)
					errors.push(
						label +
							": svelte-adapter-uws@" +
							adapter.version +
							" was published for " +
							published.channel,
					);
				if (published.integrity !== adapter.integrity)
					errors.push(
						label +
							": svelte-adapter-uws integrity disagrees with the release manifest",
					);
				if (published.publishedAt !== adapter.publishedAt)
					errors.push(
						label +
							": svelte-adapter-uws publishedAt disagrees with the release manifest",
					);
			}
		}
		const row = rows.find(
			(candidate) =>
				candidate.channel === INSTALL_CHANNEL_ROWS.get(entry.channel),
		);
		if (row === undefined) continue;
		if (row.train !== entry.train)
			errors.push(
				label + ": train disagrees with the " + row.channel + " row",
			);
		if (row.current === "true") {
			// The workspace candidate becomes this channel only after it is
			// published; until then the channel keeps the last published tuple.
			if (
				row.provenance === "workspace" &&
				validVersion(row.adapter_version) === row.adapter_version &&
				!semverLte(adapter.version, row.adapter_version)
			) {
				errors.push(
					label +
						": svelte-adapter-uws@" +
						adapter.version +
						" is newer than the current candidate " +
						row.adapter_version,
				);
			}
		} else {
			// A published row carries that release's own facts.
			if (row.adapter_version !== adapter.version)
				errors.push(
					label +
						": svelte-adapter-uws@" +
						adapter.version +
						" disagrees with the " +
						row.channel +
						" row " +
						row.adapter_version,
				);
			if (native && row.uwebsockets !== native.spec)
				errors.push(
					label +
						": native spec disagrees with the " +
						row.channel +
						" row",
				);
			if (row.node !== adapter.node)
				errors.push(
					label + ": adapter node disagrees with the " + row.channel + " row",
				);
		}
		if (adapter.version === pkg.version) {
			if (native && native.spec !== pkg.optionalDependencies?.["uWebSockets.js"])
				errors.push(label + ": native spec disagrees with package.json");
			if (adapter.node !== pkg.engines?.node)
				errors.push(label + ": adapter node disagrees with package.json");
			if (
				JSON.stringify(adapter.peerDependencies) !==
				JSON.stringify(pkg.peerDependencies)
			)
				errors.push(
					label + ": adapter peerDependencies disagree with package.json",
				);
			if (entry.preflight !== (pkg.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null))
				errors.push(label + ": preflight disagrees with package.json bin");
		}
	}
	return errors;
}

/**
 * Compare the contract with registry metadata. Network-free: the caller
 * supplies each package's packument and, for every channel that cites
 * `release-row` evidence, the compatibility rows packed inside that adapter
 * tarball.
 *
 * @param {any} contract
 * @param {Record<string, any>} packuments - name -> registry packument
 * @param {Map<string, Array<Record<string, string>>>} releaseRows - adapter version -> its packed rows
 * @returns {string[]}
 */
export function validateInstallChannelsAgainstRegistry(
	contract,
	packuments,
	releaseRows,
) {
	const errors = [];
	const same = (a, b) =>
		JSON.stringify(sortedObject(a)) === JSON.stringify(sortedObject(b));
	for (const entry of contract.channels) {
		const label = "install channel " + entry.channel;
		for (const name of ECOSYSTEM_PACKAGES) {
			const record = entry.packages[name];
			const where = label + " " + name + "@" + record.version;
			const manifest = packuments[name]?.versions?.[record.version];
			if (!manifest) {
				errors.push(where + ": not published on the registry");
				continue;
			}
			if (manifest.dist?.integrity !== record.integrity)
				errors.push(where + ": integrity disagrees with the registry");
			if (packuments[name].time?.[record.version] !== record.publishedAt)
				errors.push(where + ": publishedAt disagrees with the registry");
			if ((manifest.engines?.node ?? "") !== record.node)
				errors.push(where + ": node disagrees with the registry engines");
			if (!same(manifest.peerDependencies ?? {}, record.peerDependencies))
				errors.push(where + ": peerDependencies disagree with the registry");
			if (name === "svelte-adapter-uws") {
				if (manifest.optionalDependencies?.["uWebSockets.js"] !== entry.native.spec)
					errors.push(
						where +
							": native spec is not the adapter's declared optional dependency",
					);
				if ((manifest.bin?.[PREFLIGHT_BIN] ? PREFLIGHT_BIN : null) !== entry.preflight)
					errors.push(where + ": preflight disagrees with the published bin");
			}
		}
		if (entry.qualification.evidence.includes("release-row")) {
			const adapter = entry.packages["svelte-adapter-uws"].version;
			const packed = releaseRows.get(adapter);
			const row = packed?.find((candidate) => candidate.current === "true");
			if (!row) {
				errors.push(
					label + ": release-row evidence needs the packed current row of " + adapter,
				);
			} else if (
				row.adapter_version !== adapter ||
				row.realtime_version !== entry.packages["svelte-realtime"].version ||
				row.extensions_version !==
					entry.packages["svelte-adapter-uws-extensions"].version ||
				row.uwebsockets !== entry.native.spec
			) {
				errors.push(
					label +
						": the packed compatibility row of " +
						adapter +
						" does not name this tuple",
				);
			}
		}
	}
	return errors;
}

function sortedObject(value) {
	return Object.fromEntries(
		Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	);
}

/** One file out of a gzipped npm tarball, by its path inside the archive. */
function tarballEntry(gzipped, wanted) {
	const archive = gunzipSync(gzipped);
	for (let offset = 0; offset + 512 <= archive.length; ) {
		const header = archive.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const field = (start, length) =>
			header
				.subarray(start, start + length)
				.toString("utf8")
				.replace(/\0[\s\S]*$/, "");
		const prefix = field(345, 155);
		const name = (prefix ? prefix + "/" : "") + field(0, 100);
		const size = parseInt(field(124, 12).trim() || "0", 8);
		const body = offset + 512;
		if (name === wanted)
			return archive.subarray(body, body + size).toString("utf8");
		offset = body + Math.ceil(size / 512) * 512;
	}
	return null;
}

async function registryEvidence(contract) {
	const packuments = {};
	for (const name of ECOSYSTEM_PACKAGES) {
		const response = await fetch(NPM_REGISTRY + name);
		if (!response.ok)
			throw new Error("registry returned " + response.status + " for " + name);
		packuments[name] = await response.json();
	}
	const releaseRows = new Map();
	for (const entry of contract.channels) {
		if (!entry.qualification.evidence.includes("release-row")) continue;
		const version = entry.packages["svelte-adapter-uws"].version;
		const tarball =
			packuments["svelte-adapter-uws"].versions?.[version]?.dist?.tarball;
		if (!tarball) continue;
		const response = await fetch(tarball);
		if (!response.ok)
			throw new Error("registry returned " + response.status + " for " + tarball);
		const csv = tarballEntry(
			Buffer.from(await response.arrayBuffer()),
			"package/docs/compatibility.v1.csv",
		);
		if (csv !== null) releaseRows.set(version, parseCompatibilityRows(csv));
	}
	return { packuments, releaseRows };
}

/**
 * Header-tolerant row parser for a compatibility manifest of another
 * release, whose column set may predate or postdate this checkout's.
 */
function parseCompatibilityRows(text) {
	const lines = text.trim().split(/\r?\n/);
	const headers = lines.shift().split(",");
	return lines.map((line) => {
		const values = line.split(",");
		return Object.fromEntries(
			headers.map((header, index) => [header, values[index] ?? ""]),
		);
	});
}

function boundedBlockBounds(source, startMarker, endMarker, label) {
	const starts = source.split(startMarker).length - 1;
	const ends = source.split(endMarker).length - 1;
	if (starts !== 1 || ends !== 1)
		throw new Error(
			label + " must contain exactly one compatibility block",
		);
	const start = source.indexOf(startMarker);
	const endMarkerStart = source.indexOf(endMarker);
	const ownsLine = (offset, marker) =>
		(offset === 0 || source[offset - 1] === "\n") &&
		(offset + marker.length === source.length ||
			source[offset + marker.length] === "\r" ||
			source[offset + marker.length] === "\n");
	if (
		start === -1 ||
		endMarkerStart === -1 ||
		endMarkerStart < start ||
		!ownsLine(start, startMarker) ||
		!ownsLine(endMarkerStart, endMarker)
	) {
		throw new Error(
			label +
				" compatibility markers must be ordered and occupy complete lines",
		);
	}
	if (!markersRenderInNormalFlow(source, [startMarker, endMarker])) {
		throw new Error(
			label + " compatibility block must render in normal Markdown flow",
		);
	}
	return { start, end: endMarkerStart + endMarker.length };
}

function compatibilityBlockBounds(readme) {
	return boundedBlockBounds(
		readme,
		COMPATIBILITY_START,
		COMPATIBILITY_END,
		"README",
	);
}

function migrationCompatibilityBlockBounds(migration) {
	return boundedBlockBounds(
		migration,
		MIGRATION_COMPATIBILITY_START,
		MIGRATION_COMPATIBILITY_END,
		"MIGRATION.md",
	);
}

function htmlChildren(node) {
	const children = [...(node.childNodes || [])];
	if (node.tagName === "template" && node.content)
		children.push(...(node.content.childNodes || []));
	return children;
}

function walkHtml(node, visit, ancestors = []) {
	visit(node, ancestors);
	const childAncestors = node.tagName ? [...ancestors, node] : ancestors;
	for (const child of htmlChildren(node))
		walkHtml(child, visit, childAncestors);
}

function parseRenderedMarkdown(source) {
	const environment = {};
	const tokens = markdown.parse(source, environment);
	const html = markdown.renderer.render(
		tokens,
		markdown.options,
		environment,
	);
	return { tokens, document: parseFragment(html) };
}

function renderedMarkdownDocument(source) {
	return parseRenderedMarkdown(source).document;
}

function hiddenRenderedElement(node) {
	if (!node.tagName) return false;
	if (
		node.tagName === "template" ||
		node.tagName === "script" ||
		node.tagName === "style"
	)
		return true;
	const attributes = new Map(
		(node.attrs || []).map((attribute) => [
			attribute.name.toLowerCase(),
			attribute.value.toLowerCase(),
		]),
	);
	if (attributes.has("hidden") || attributes.has("inert")) return true;
	if (attributes.get("aria-hidden") === "true") return true;
	const style = attributes.get("style") || "";
	const winners = new Map();
	for (const declaration of style.split(";")) {
		const colon = declaration.indexOf(":");
		if (colon === -1) continue;
		const property = declaration
			.slice(0, colon)
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.trim()
			.toLowerCase();
		if (property !== "display" && property !== "visibility") continue;
		let value = declaration
			.slice(colon + 1)
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.trim()
			.toLowerCase();
		const important = /!\s*important\s*$/i.test(value);
		value = value
			.replace(/!\s*important\s*$/i, "")
			.replace(/\s+/g, "")
			.trim();
		const previous = winners.get(property);
		if (!previous || important || !previous.important)
			winners.set(property, { value, important });
	}
	return (
		winners.get("display")?.value === "none" ||
		["hidden", "collapse"].includes(winners.get("visibility")?.value)
	);
}

function hiddenRenderedContext(node, ancestors = []) {
	return hiddenRenderedElement(node) || ancestors.some(hiddenRenderedElement);
}

function renderedNodeText(node) {
	if (node.nodeName === "#text") return node.value;
	if (node.nodeName === "#comment") return "";
	if (hiddenRenderedElement(node)) return "";
	const text = htmlChildren(node).map(renderedNodeText).join("");
	return node.tagName && HTML_TEXT_BREAKS.has(node.tagName)
		? "\n" + text + "\n"
		: text;
}

function markersRenderInNormalFlow(source, markers) {
	const matches = new Map(
		markers.map((marker) => [marker.slice(4, -3).trim(), []]),
	);
	walkHtml(renderedMarkdownDocument(source), (node, ancestors) => {
		if (node.nodeName !== "#comment") return;
		const markerMatches = matches.get(node.data.trim());
		if (markerMatches) markerMatches.push(ancestors);
	});
	return [...matches.values()].every(
		(markerMatches) =>
			markerMatches.length === 1 && markerMatches[0].length === 0,
	);
}

function sourceOutsideCompatibilityBlock(readme) {
	const { start, end } = compatibilityBlockBounds(readme);
	return readme.slice(0, start) + "\n" + readme.slice(end);
}

function sourceOutsideMigrationCompatibilityBlock(migration) {
	const { start, end } = migrationCompatibilityBlockBounds(migration);
	return migration.slice(0, start) + "\n" + migration.slice(end);
}

function renderedTableMatrices(document) {
	const matrices = [];
	walkHtml(document, (node, ancestors) => {
		if (node.tagName !== "table" || hiddenRenderedContext(node, ancestors))
			return;
		const rows = [];
		walkHtml(node, (row, ancestors) => {
			if (
				row.tagName !== "tr" ||
				hiddenRenderedContext(row, ancestors) ||
				ancestors.some(
					(ancestor) =>
						ancestor !== node && ancestor.tagName === "table",
				)
			)
				return;
			const cells = htmlChildren(row)
				.filter(
					(child) => child.tagName === "th" || child.tagName === "td",
				)
				.map((cell) =>
					renderedNodeText(cell)
						.replace(/\s+/g, " ")
						.trim()
						.toLowerCase(),
				);
			if (cells.length) rows.push(cells);
		});
		if (rows.length) matrices.push(rows);
	});
	return matrices;
}

// Hand-written matrices can restate manifest rows under short column labels
// (Adapter | Realtime | Extensions | Native addon) instead of full package
// names, which the full-identity counter cannot see. Those short labels only
// identify the ecosystem when they appear as whole cells, so exact-cell
// matching keeps prose tables that merely mention the word adapter somewhere
// inside a longer cell out of scope.
const SHORT_ECOSYSTEM_CELL_LABELS = [
	"adapter",
	"realtime",
	"extensions",
	"native addon",
	"uwebsockets.js",
	"uws",
];

function shortLabelIdentityCount(table) {
	const labels = new Set();
	for (const row of table) {
		for (const cell of row) {
			const normalized = cell
				.replace(/`/g, "")
				.replace(/\s+/g, " ")
				.trim()
				.toLowerCase();
			if (SHORT_ECOSYSTEM_CELL_LABELS.includes(normalized))
				labels.add(normalized);
		}
	}
	return labels.size;
}

function tableClaimsCompatibility(table) {
	const contents = table.flat().join(" ");
	if (compatibilityFactCount(contents) < 2) return false;
	return (
		ecosystemIdentityCount(contents) >= 2 ||
		shortLabelIdentityCount(table) >= 2
	);
}

function renderedClaimDocuments(parsed) {
	const documents = [parsed.document];
	for (const token of parsed.tokens) {
		if (token.type === "fence" || token.type === "code_block") {
			documents.push(renderedMarkdownDocument(token.content));
		}
	}
	return documents;
}

function directHtmlChildren(node, tagName) {
	return htmlChildren(node).filter((child) => child.tagName === tagName);
}

function structuredCompatibilityUnits(node) {
	if (
		node.tagName === "ul" ||
		node.tagName === "ol" ||
		node.tagName === "menu"
	) {
		return directHtmlChildren(node, "li").map(renderedNodeText);
	}
	if (node.tagName === "dl") {
		const units = [];
		let term = "";
		for (const child of htmlChildren(node)) {
			if (child.tagName === "dt") term = renderedNodeText(child);
			else if (child.tagName === "dd" && term)
				units.push(term + " " + renderedNodeText(child));
		}
		return units;
	}
	const classes =
		(node.attrs || [])
			.find((attribute) => attribute.name.toLowerCase() === "class")
			?.value.toLowerCase()
			.split(/\s+/) || [];
	if (classes.includes("compatibility")) {
		const childUnits = htmlChildren(node)
			.filter((child) => child.tagName && !hiddenRenderedElement(child))
			.map(renderedNodeText)
			.map((unit) => unit.replace(/\s+/g, " ").trim())
			.filter(Boolean);
		if (childUnits.length >= 2) return childUnits;
	}
	// Raw HTML and component-authored Markdown commonly render version cards as
	// mixed text, line breaks and nested inline elements. Render the container,
	// then use its visible line boundaries as units.
	if (!node.tagName || node.tagName === "table") return [];
	return renderedNodeText(node)
		.split(/\n+/)
		.map((unit) => unit.trim())
		.filter(Boolean);
}

function compatibilityFactCount(source) {
	return [
		...source.matchAll(
			/@(?:latest|next)\b|\bv?\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\.x)?\b/gi,
		),
	].length;
}

function hasStructuredCompatibilityMatrix(document) {
	let found = false;
	walkHtml(document, (node, ancestors) => {
		if (found || hiddenRenderedContext(node, ancestors)) return;
		const factualUnits = structuredCompatibilityUnits(node).filter(
			(unit) =>
				ecosystemIdentityCount(unit) > 0 &&
				compatibilityFactCount(unit) > 0,
		);
		if (
			factualUnits.length >= 2 &&
			ecosystemIdentityCount(factualUnits.join(" ")) >= 2
		) {
			found = true;
			return;
		}
		// Inline cards do not need a particular author-chosen class name. Two
		// visible sibling elements that each pair an ecosystem identity with a
		// version are the same public matrix whether the container is named
		// compatibility, compatibility-card, or nothing at all.
		const inlineFacts = htmlChildren(node)
			.filter(
				(child) =>
					child.tagName &&
					!HTML_TEXT_BREAKS.has(child.tagName) &&
					!hiddenRenderedElement(child),
			)
			.map(renderedNodeText)
			.filter(
				(unit) =>
					ecosystemIdentityCount(unit) > 0 &&
					compatibilityFactCount(unit) > 0,
			);
		if (
			inlineFacts.length >= 2 &&
			ecosystemIdentityCount(inlineFacts.join(" ")) >= 2
		) {
			found = true;
			return;
		}
		// A visible same-line matrix can mix text nodes with inline elements, or
		// use plain text with a pipe separator. Its ownership does not depend on
		// author-chosen wrappers, so classify the rendered line as a whole.
		const colocatedLine = renderedNodeText(node)
			.split(/\n+/)
			.map((line) => line.replace(/\s+/g, " ").trim())
			.find(
				(line) =>
					compatibilityFactCount(line) >= 2 &&
					ecosystemIdentityCount(line) >= 2,
			);
		if (colocatedLine) {
			found = true;
			return;
		}
		const attributes = new Map(
			(node.attrs || []).map((attribute) => [
				attribute.name.toLowerCase(),
				attribute.value.toLowerCase(),
			]),
		);
		const semanticName =
			(attributes.get("class") || "") +
			" " +
			(attributes.get("id") || "");
		const visible = renderedNodeText(node);
		if (
			/\bcompatibility(?:[-_]\w+)?\b/i.test(semanticName) &&
			compatibilityFactCount(visible) >= 2 &&
			ecosystemIdentityCount(visible) >= 2
		)
			found = true;
	});
	return found;
}

function hasAdjacentCompatibilityProse(document) {
	let found = false;
	walkHtml(document, (node, ancestors) => {
		if (found || hiddenRenderedContext(node, ancestors)) return;
		const children = htmlChildren(node).filter((child) => child.tagName);
		for (let index = 0; index < children.length; index++) {
			for (
				let length = 2;
				length <= 4 && index + length <= children.length;
				length++
			) {
				const window = children.slice(index, index + length);
				if (
					window.some(
						(child) =>
							child.tagName !== "p" ||
							hiddenRenderedElement(child),
					)
				)
					break;
				const units = window.map(renderedNodeText);
				if (
					ecosystemIdentityCount(units[0]) === 0 ||
					compatibilityFactCount(units[0]) === 0 ||
					ecosystemIdentityCount(units.at(-1)) === 0 ||
					compatibilityFactCount(units.at(-1)) === 0
				) {
					continue;
				}
				const adjacent = units.join(" ");
				if (
					/\b(?:compatible with|works with|pairs with|requires|supports)\b/i.test(
						adjacent,
					) &&
					compatibilityFactCount(adjacent) >= 2 &&
					ecosystemIdentityCount(adjacent) >= 2
				) {
					found = true;
					return;
				}
			}
		}
	});
	return found;
}

function hasOwnedCompatibilityPresentation(
	source,
	parsed = parseRenderedMarkdown(source),
) {
	return renderedClaimDocuments(parsed).some(
		(document) =>
			renderedTableMatrices(document).some(tableClaimsCompatibility) ||
			hasStructuredCompatibilityMatrix(document) ||
			hasAdjacentCompatibilityProse(document),
	);
}

function ecosystemIdentityCount(source) {
	let normalized =
		" " +
		source
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, " ")
			.trim() +
		" ";
	let count = 0;
	for (const identity of [
		" svelte adapter uws extensions ",
		" svelte adapter uws ",
		" svelte realtime ",
	]) {
		if (!normalized.includes(identity)) continue;
		count++;
		normalized = normalized.replaceAll(identity, " ");
	}
	return count;
}

function hasCompatibilityProse(visible) {
	const sentences = visible
		.split(/(?:[.!?](?:\s|$)|\r?\n)/)
		.map((sentence) => sentence.trim())
		.filter(Boolean);
	for (let index = 0; index < sentences.length; index++) {
		const sentence = sentences[index];
		if (
			!/\b(?:compatible with|works with|pairs with|requires|supports)\b/i.test(
				sentence,
			)
		)
			continue;
		if (compatibilityFactCount(sentence) === 0) continue;
		if (ecosystemIdentityCount(sentence) >= 2) return true;
	}
	for (const paragraph of visible.split(/\r?\n\s*\r?\n/)) {
		if (
			!/\b(?:compatible with|works with|pairs with|requires|supports)\b/i.test(
				paragraph,
			)
		)
			continue;
		if (compatibilityFactCount(paragraph) < 2) continue;
		if (ecosystemIdentityCount(paragraph) >= 2) return true;
	}
	return false;
}

export function normalizeShellContinuations(source) {
	return source.replace(/(?:\\|\^|`)\r?\n/g, "");
}

function hasInstallInstruction(visibleSource) {
	const visible = normalizeShellContinuations(visibleSource).replace(
		/\\([-.])/g,
		"$1",
	);
	// Commands are recognized wherever Markdown renders them, including prose,
	// inline code, indented code, fenced examples and shell wrappers. Options may
	// appear before the install verb, but the governed package must occur in the
	// same logical command after platform continuation lines are joined.
	const manager =
		/\b(?:npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?(?:@[^\s;&|"']+)?\b/gi;
	const installAliases = new Set([
		"install",
		"install-test",
		"add",
		"i",
		"in",
		"ins",
		"inst",
		"insta",
		"instal",
		"it",
		"isnt",
		"isnta",
		"isntal",
		"isntall",
	]);
	const npmInstallCommands = ["install", "install-ci-test", "install-test"];
	const otherManagerOptionValues = new Set([
		"--access",
		"--before",
		"--cache",
		"--cafile",
		"--cert",
		"--cidr",
		"--depth",
		"--diff-dst-prefix",
		"--diff-src-prefix",
		"--diff-unified",
		"--editor",
		"--fetch-retries",
		"--fetch-retry-factor",
		"--fetch-retry-maxtimeout",
		"--fetch-retry-mintimeout",
		"--fetch-timeout",
		"--git",
		"--globalconfig",
		"--heading",
		"--https-proxy",
		"--init-author-email",
		"--init-author-name",
		"--init-author-url",
		"--init-license",
		"--init-module",
		"--init-version",
		"--install-strategy",
		"--key",
		"--local-address",
		"--location",
		"--lockfile-version",
		"--loglevel",
		"--logs-dir",
		"--logs-max",
		"--maxsockets",
		"--message",
		"--node-options",
		"--noproxy",
		"--omit",
		"--otp",
		"--pack-destination",
		"--prefix",
		"--proxy",
		"--registry",
		"--replace-registry-host",
		"--save-prefix",
		"--scope",
		"--script-shell",
		"--shell",
		"--tag",
		"--tag-version-prefix",
		"--umask",
		"--user-agent",
		"--userconfig",
		"--viewer",
		"--workspace",
		"--cwd",
		"--dir",
		"--global-dir",
		"-C",
		"-w",
	]);
	const shellTokenValue = (token) => {
		let value = "";
		let quote = null;
		for (let index = 0; index < token.length; index++) {
			const character = token[index];
			if (quote !== null) {
				if (character === quote) quote = null;
				else if (
					quote === '"' &&
					character === "\\" &&
					index + 1 < token.length
				)
					value += token[++index];
				else value += character;
				continue;
			}
			if (character === '"' || character === "'") quote = character;
			else if (character === "\\" && index + 1 < token.length)
				value += token[++index];
			else value += character;
		}
		return quote === null ? value : token;
	};
	// Tokenize complete shell words before interpreting the npm grammar. This
	// joins adjacent quote fragments and keeps escaped whitespace inside one
	// option value, manager name, or package identity.
	const shellCommands = (source) => {
		const commands = [];
		let tokens = [];
		let value = "";
		let raw = "";
		let started = false;
		let quote = null;
		const finishToken = () => {
			if (!started) return;
			tokens.push({ value: quote === null ? value : raw });
			value = "";
			raw = "";
			started = false;
		};
		const finishCommand = () => {
			finishToken();
			if (tokens.length > 0) commands.push(tokens);
			tokens = [];
		};
		for (let index = 0; index < source.length; index++) {
			const character = source[index];
			if (quote !== null) {
				// Rendered block boundaries are command boundaries. Do not let an
				// apostrophe in prose consume every later paragraph as a shell quote.
				if (character === "\n" && source[index + 1] === "\n") {
					quote = null;
					finishCommand();
					continue;
				}
				raw += character;
				if (character.charCodeAt(0) === quote) quote = null;
				else if (
					quote === 34 &&
					character === "\\" &&
					index + 1 < source.length
				) {
					raw += source[++index];
					value += source[index];
				} else value += character;
				continue;
			}
			const code = character.charCodeAt(0);
			if (code === 34 || code === 39) {
				started = true;
				quote = code;
				raw += character;
			} else if (character === "\\" && index + 1 < source.length) {
				started = true;
				raw += character + source[++index];
				value += source[index];
			} else if (/\s/.test(character)) {
				finishToken();
				if (character === "\n" || character === "\r") finishCommand();
			} else if (/[;&|]/.test(character)) {
				finishCommand();
			} else {
				started = true;
				raw += character;
				value += character;
			}
		}
		finishCommand();
		return commands;
	};
	const canonicalNpmOption = (token) => {
		const lowered = token.toLowerCase();
		if (NPM_OPTIONS.has(lowered)) return lowered;
		const matches = [...NPM_OPTIONS].filter((option) =>
			option.startsWith(lowered),
		);
		return matches.length === 1 ? matches[0] : null;
	};
	const npmOptionConsumesNext = (token, next) => {
		if (!next || token.includes("=")) return false;
		if (token.startsWith("--")) {
			if (/^--no-/i.test(token)) return false;
			const option = canonicalNpmOption(token);
			if (option === "--color")
				return /^(?:always|true|false)$/i.test(next);
			if (option && NPM_VALUE_OPTIONS.has(option)) return true;
			return /^(?:true|false)$/i.test(next);
		}
		const shorthand = token.slice(1);
		if (NPM_VALUE_SHORTHANDS.has(shorthand)) return true;
		if (NPM_BOOLEAN_SHORTHANDS.has(shorthand))
			return /^(?:true|false)$/i.test(next);
		if (NPM_FIXED_VALUE_SHORTHANDS.has(shorthand)) return false;
		// Nopt also expands clusters of one-character shorthands. A value-taking
		// member consumes the following word only when it is the final character;
		// otherwise the remaining characters are its attached value.
		for (let index = 0; index < shorthand.length; index++) {
			const member = shorthand[index];
			if (NPM_VALUE_SHORTHANDS.has(member))
				return index === shorthand.length - 1;
			if (
				!NPM_BOOLEAN_SHORTHANDS.has(member) &&
				!NPM_FIXED_VALUE_SHORTHANDS.has(member)
			)
				return false;
		}
		return false;
	};
	const normalizeCommand = (command) =>
		command
			.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
			.toLowerCase();
	const isInstallAction = (managerName, command) => {
		const normalized = normalizeCommand(command);
		if (installAliases.has(normalized)) return true;
		if (
			!/^npm(?:\.cmd|\.exe)?(?:@|$)/i.test(managerName) ||
			!normalized.includes("-")
		)
			return false;
		const candidates = npmInstallCommands.filter((candidate) =>
			candidate.startsWith(normalized),
		);
		return candidates.length === 1 && candidates[0] === "install-test";
	};
	const hasGovernedPackage = (command) => {
		// The three ecosystem packages release in lockstep series, so an
		// unqualified `npm install svelte-realtime` in packaged docs resolves
		// the wrong dist-tag line exactly like an unqualified adapter install
		// would. All three identities are governed, with or without a
		// @tag/@version suffix.
		if (
			/\b(?:svelte-adapter-uws(?:-extensions)?|svelte-realtime)(?:@|\b)/i.test(
				command,
			)
		)
			return true;
		for (const token of command.match(/[^\s;&|"'`<>]+/g) || []) {
			let decoded;
			try {
				decoded = decodeURIComponent(token);
			} catch {
				decoded = token;
			}
			if (/uNetworking\/uWebSockets\.js(?:\.git)?(?:#|\b)/i.test(decoded))
				return true;
			const gitPath = decoded
				.replace(/^.*?(?:github:|(?:www\.)?github\.com[:/])/i, "")
				.split(/[?#]/, 1)[0];
			const parts = [];
			for (const part of gitPath.replace(/\\/g, "/").split("/")) {
				if (!part || part === ".") continue;
				if (part === "..") parts.pop();
				else parts.push(part);
			}
			if (
				parts.length === 2 &&
				parts[0].toLowerCase() === "unetworking" &&
				parts[1].replace(/\.git$/i, "").toLowerCase() ===
					"uwebsockets.js"
			)
				return true;
		}
		return false;
	};
	const trimPunctuation = (token) => token.replace(/^[,:(]+|[),.:]+$/g, "");
	for (const command of shellCommands(visible)) {
		for (
			let managerIndex = 0;
			managerIndex < command.length;
			managerIndex++
		) {
			const managerName = trimPunctuation(command[managerIndex].value);
			manager.lastIndex = 0;
			if (!manager.test(managerName)) continue;
			const npmManager = /^npm(?:\.cmd|\.exe)?(?:@|$)/i.test(managerName);
			const args = command.slice(managerIndex + 1);
			let action = null;
			for (let index = 0; index < args.length; index++) {
				const token = trimPunctuation(args[index].value);
				if (token === "--") {
					action = args[index + 1] || null;
					break;
				}
				if (token.startsWith("-")) {
					const next = args[index + 1]?.value || null;
					if (
						npmManager
							? npmOptionConsumesNext(token, next)
							: !token.includes("=") &&
								otherManagerOptionValues.has(token)
					)
						index++;
					continue;
				}
				action = args[index];
				break;
			}
			if (action === null) continue;
			let actionWord = action.value.match(/[A-Za-z][A-Za-z-]*/)?.[0];
			if (
				/^yarn(?:\.cmd|\.exe)?(?:@|$)/i.test(managerName) &&
				actionWord?.toLowerCase() === "global"
			) {
				const next = args[args.indexOf(action) + 1];
				action = next || action;
				actionWord = next?.value.match(/[A-Za-z][A-Za-z-]*/)?.[0];
			}
			if (!actionWord || !isInstallAction(managerName, actionWord))
				continue;
			if (
				hasGovernedPackage(
					args
						.slice(args.indexOf(action) + 1)
						.map((token) => token.value)
						.join(" "),
				)
			)
				return true;
		}
	}
	return false;
}

function validateUnownedPublishedSource(relative, source) {
	const errors = [];
	const parsed = parseRenderedMarkdown(source);
	const visible = renderedNodeText(parsed.document);
	if (
		hasOwnedCompatibilityPresentation(source, parsed) ||
		hasCompatibilityProse(visible) ||
		/@(?:latest|next)\b/i.test(visible)
	) {
		errors.push(
			relative +
				" contains a compatibility presentation outside an owned generated block",
		);
	}
	if (hasInstallInstruction(visible)) {
		errors.push(
			relative +
				" contains an install instruction outside an owned generated block",
		);
	}
	return errors;
}

export function validateReadmeCompatibility(readme, rows) {
	const errors = [];
	const current = rows.find((row) => row.current === "true");
	const nodeFacts = [...readme.matchAll(/Node is `([^`]+)`/g)].map(
		(match) => match[1],
	);
	if (nodeFacts.length !== 1 || !current || nodeFacts[0] !== current.node) {
		errors.push(
			"README Node prerequisite disagrees with current compatibility row",
		);
	}
	try {
		for (const error of validateUnownedPublishedSource(
			"README",
			sourceOutsideCompatibilityBlock(readme),
		)) {
			errors.push(
				error.includes("compatibility presentation")
					? "README contains a competing compatibility presentation outside the generated block"
					: "README contains an install instruction outside the generated compatibility block",
			);
		}
	} catch (error) {
		errors.push(error.message);
	}
	return errors;
}

function cell(value) {
	if (/[\r\n\u2028\u2029`]/.test(value))
		throw new Error(
			"compatibility table cells must be single-line and backtick-free",
		);
	return value ? "`" + value.replaceAll("|", "\\|") + "`" : "n/a";
}

/**
 * @param {Array<Record<string, string>>} rows
 * @param {any} [channels] - parsed docs/install-channels.v1.json; when given,
 *   the published install lines name its exact tuples instead of dist-tags
 */
export function renderCompatibility(rows, channels) {
	const current = rows.find((row) => row.current === "true");
	const stable = rows.find((row) => row.channel === "stable");
	if (!current || !stable)
		throw new Error(
			"current and stable channels are required to render compatibility",
		);
	const currentIsStaged = current.provenance === "workspace";
	const channelNotice = currentIsStaged
		? "> **Prerelease channel:** This branch documents the staged, unpublished `" +
			current.adapter_version +
			"` candidate. Maintainers publish all three ecosystem packages together before the exact candidate is installable. The moving `@" +
			current.dist_tag +
			"` tag may currently resolve an earlier published candidate; `@" +
			stable.dist_tag +
			"` remains the stable `" +
			stable.adapter +
			"` line."
		: "> **Prerelease channel:** This branch documents the `" +
			current.adapter +
			"` line. Install all three ecosystem packages from `@" +
			current.dist_tag +
			"`; `@" +
			stable.dist_tag +
			"` remains the stable `" +
			stable.adapter +
			"` line.";
	const lines = [
		COMPATIBILITY_START,
		channelNotice,
		"",
		"| Channel | `svelte-adapter-uws` | `svelte-realtime` | `svelte-adapter-uws-extensions` | SvelteKit | Install tag | Runtime |",
		"|---|---|---|---|---|---|---|",
	];
	const versionCells = (value) =>
		value ? value.split(" ").map(cell).join(", ") : "n/a";
	for (const row of rows) {
		const runtime = row.node
			? "Node " +
				cell(row.node) +
				"; uWS " +
				cell(uwsRefFromSpec(row.uwebsockets))
			: "n/a";
		const installTag = row.dist_tag
			? row === current && currentIsStaged
				? "`@" +
					row.dist_tag +
					"` after publish; may currently be older"
				: "`@" + row.dist_tag + "`"
			: "n/a";
		lines.push(
			"| " +
				row.channel +
				" | " +
				cell(row.adapter_version || row.adapter) +
				" | " +
				cell(row.realtime_version || row.realtime) +
				" | " +
				cell(row.extensions_version || row.extensions) +
				" | " +
				versionCells(row.sveltekit) +
				" | " +
				installTag +
				" | " +
				runtime +
				" |",
		);
	}
	if (channels) {
		lines.push(
			"",
			"Installable tuples, each published and qualified together (machine-readable in [`" +
				INSTALL_CHANNELS_RELATIVE_PATH +
				"`](./" +
				INSTALL_CHANNELS_RELATIVE_PATH +
				")):",
			"",
			"| Install tag | `svelte-adapter-uws` | `svelte-realtime` | `svelte-adapter-uws-extensions` | SvelteKit | Runtime |",
			"|---|---|---|---|---|---|",
		);
		for (const entry of channels.channels) {
			lines.push(
				"| `@" +
					entry.channel +
					"` | " +
					ECOSYSTEM_PACKAGES.map((name) =>
						cell(entry.packages[name].version),
					).join(" | ") +
					" | " +
					cell(entry.requires["@sveltejs/kit"]) +
					" | Node " +
					cell(entry.requires.node) +
					"; uWS " +
					cell(uwsRefFromSpec(entry.native.spec)) +
					" |",
			);
		}
	}
	lines.push(
		"",
		channels
			? "Choose one complete tuple; do not mix rows. Install the adapter with its native addon, then only the sibling packages you use:"
			: "Choose one complete adapter/native-addon tuple; do not mix rows:",
		"",
		"```bash",
	);
	if (channels) {
		for (const entry of channels.channels) {
			const adapter = entry.packages["svelte-adapter-uws"].version;
			lines.push(
				"# @" + entry.channel + ": svelte-adapter-uws " + adapter,
				"npm install " +
					"svelte-adapter-uws@" +
					adapter +
					" " +
					uwsDeclaredInstallSpec(entry.native.spec),
				"npm install " +
					ECOSYSTEM_PACKAGES.slice(1)
						.map((name) => name + "@" + entry.packages[name].version)
						.join(" "),
			);
			if (entry.preflight)
				lines.push("npm exec -- " + entry.preflight);
		}
	}
	for (const row of rows.filter((candidate) => candidate.dist_tag)) {
		const staged = row === current && currentIsStaged;
		if (channels && !staged) continue;
		lines.push(
			staged
				? "# " +
						row.channel +
						" " +
						row.adapter_version +
						" (staged; run only after coordinated publication)"
				: "# " +
						row.channel +
						" " +
						row.adapter_version +
						" (@" +
						row.dist_tag +
						")",
			"npm install " +
				row.owner +
				"@" +
				(staged ? row.adapter_version : row.dist_tag) +
				" " +
				uwsDeclaredInstallSpec(row.uwebsockets),
		);
		if (staged)
			lines.push(
				"# @" +
					row.dist_tag +
					" is moving and may still resolve an earlier published candidate.",
			);
	}
	lines.push("```");
	lines.push(COMPATIBILITY_END);
	return lines.join("\n");
}

export function replaceCompatibilityBlock(readme, rendered) {
	const claims = validateUnownedPublishedSource(
		"README",
		sourceOutsideCompatibilityBlock(readme),
	);
	if (claims.some((claim) => claim.includes("compatibility presentation"))) {
		throw new Error(
			"README contains a competing compatibility presentation outside the generated block",
		);
	}
	if (claims.length)
		throw new Error(
			"README contains an install instruction outside the generated compatibility block",
		);
	const { start, end } = compatibilityBlockBounds(readme);
	return readme.slice(0, start) + rendered + readme.slice(end);
}

export function renderMigrationCompatibility(rows) {
	const current = rows.find((row) => row.current === "true");
	const stable = rows.find((row) => row.channel === "stable");
	if (!current || !stable)
		throw new Error(
			"current and stable channels are required to render migration guidance",
		);
	return [
		MIGRATION_COMPATIBILITY_START,
		"For the archived [0.4.x to 0.5.x guide](./docs/migrations/0.4-to-0.5.md), pin `" +
			stable.owner +
			"@" +
			stable.adapter_version +
			"`. " +
			"The `@latest` and `@next` dist-tags move as releases are promoted; `@next` currently follows the `" +
			current.adapter +
			"` prerelease line. The active [0.5.x to 0.6.x guide](./docs/migrations/0.5-to-0.6.md) follows that prerelease line. See the generated compatibility table in the " +
			"[README](./README.md#version-compatibility) before choosing a dist-tag.",
		MIGRATION_COMPATIBILITY_END,
	].join("\n");
}

export function replaceMigrationCompatibilityBlock(migration, rendered) {
	const claims = validateUnownedPublishedSource(
		"MIGRATION.md",
		sourceOutsideMigrationCompatibilityBlock(migration),
	);
	if (claims.length) throw new Error(claims[0]);
	const { start, end } = migrationCompatibilityBlockBounds(migration);
	return migration.slice(0, start) + rendered + migration.slice(end);
}

export function validateMigrationCompatibility(migration) {
	try {
		return validateUnownedPublishedSource(
			"MIGRATION.md",
			sourceOutsideMigrationCompatibilityBlock(migration),
		);
	} catch (error) {
		return [error.message];
	}
}

export const MIGRATION_GUIDE_RELATIVE_PATH = "docs/migrations/0.5-to-0.6.md";
const MIGRATION_GUIDE_TUPLE_HEADER = [
	"purpose",
	"adapter",
	"realtime",
	"extensions",
	"native addon",
];

function markdownTableRowCells(line) {
	const trimmed = line.trim();
	if (
		trimmed.length < 2 ||
		!trimmed.startsWith("|") ||
		!trimmed.endsWith("|")
	)
		return null;
	return trimmed
		.slice(1, -1)
		.split("|")
		.map((cell) => cell.replace(/`/g, "").replace(/\s+/g, " ").trim());
}

function cellVersionTokens(cell) {
	return [
		...cell.matchAll(/\bv?\d+\.\d+(?:\.(?:x|\d+))?(?:-[0-9A-Za-z.*]+)?/g),
	].map((match) => match[0]);
}

/**
 * The 0.5-to-0.6 guide restates manifest facts in a short-label tuple table
 * so the guide stays readable offline. That restatement is only allowed
 * because this binding drift-checks every version-bearing cell of both bound
 * rows against docs/compatibility.v1.csv, then excises the bound table so the
 * generic ownership detectors govern the rest of the guide. Any other
 * short-label matrix in packaged docs is an unowned compatibility claim.
 */
export function validateMigrationGuideTupleTable(source, rows) {
	const stable = rows.find((row) => row.channel === "stable");
	const current = rows.find((row) => row.current === "true");
	if (!stable || !current) return { errors: [], remainder: source };
	const lines = source.split(/\r?\n/);
	const headerIndex = lines.findIndex((line) => {
		const cells = markdownTableRowCells(line);
		return (
			cells !== null &&
			cells.map((cell) => cell.toLowerCase()).join("|") ===
				MIGRATION_GUIDE_TUPLE_HEADER.join("|")
		);
	});
	if (headerIndex === -1) return { errors: [], remainder: source };
	let end = headerIndex + 1;
	while (end < lines.length && lines[end].trim().startsWith("|")) end++;
	const errors = [];
	const label = MIGRATION_GUIDE_RELATIVE_PATH + " tuple table";
	const expectations = new Map([
		[
			"rollback baseline",
			[
				stable.adapter_version,
				stable.realtime,
				stable.extensions,
				uwsRefFromSpec(stable.uwebsockets),
			],
		],
		[
			"upgrade candidate",
			[
				current.adapter,
				current.realtime,
				current.extensions,
				uwsRefFromSpec(current.uwebsockets),
			],
		],
	]);
	const seen = new Set();
	for (const line of lines.slice(headerIndex + 1, end)) {
		const cells = markdownTableRowCells(line);
		if (cells === null) {
			errors.push(label + " contains a malformed row: " + line.trim());
			continue;
		}
		if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
		const rowName = cells[0].toLowerCase();
		const expected = expectations.get(rowName);
		if (!expected) {
			errors.push(
				label +
					" row " +
					(cells[0] || line.trim()) +
					" is not bound to a compatibility channel",
			);
			continue;
		}
		seen.add(rowName);
		if (cells.length !== MIGRATION_GUIDE_TUPLE_HEADER.length) {
			errors.push(
				label +
					" " +
					cells[0] +
					" row must have exactly the bound columns",
			);
			continue;
		}
		for (let column = 0; column < expected.length; column++) {
			// A wildcard suffix (0.6.0-next.*) restates a series; strip it
			// before the exact comparison so a superstring like 0.5.80 cannot
			// ride a substring check.
			const tokens = cellVersionTokens(cells[column + 1]);
			if (
				tokens.length === 0 ||
				tokens.some(
					(token) =>
						token.replace(/\.\*$/, "") !== expected[column],
				)
			) {
				errors.push(
					label +
						" " +
						cells[0] +
						" " +
						MIGRATION_GUIDE_TUPLE_HEADER[column + 1] +
						" cell disagrees with docs/compatibility.v1.csv (expected " +
						expected[column] +
						")",
				);
			}
		}
	}
	for (const rowName of expectations.keys()) {
		if (!seen.has(rowName))
			errors.push(label + " is missing its " + rowName + " row");
	}
	return {
		errors,
		remainder: [
			...lines.slice(0, headerIndex),
			"",
			...lines.slice(end),
		].join("\n"),
	};
}

export function validatePublishedCompatibilityDocuments(documents, rows) {
	const errors = [];
	for (const [relative, source] of Object.entries(documents)) {
		if (relative === "README.md") {
			errors.push(...validateReadmeCompatibility(source, rows));
			continue;
		}
		if (relative === "MIGRATION.md") {
			errors.push(...validateMigrationCompatibility(source));
			continue;
		}
		if (relative === MIGRATION_GUIDE_RELATIVE_PATH) {
			const bound = validateMigrationGuideTupleTable(source, rows);
			errors.push(
				...bound.errors,
				...validateUnownedPublishedSource(relative, bound.remainder),
			);
			continue;
		}
		errors.push(...validateUnownedPublishedSource(relative, source));
	}
	return errors;
}

function publishedMarkdownDocuments(pkg) {
	const paths = new Set();
	const visit = (absolute, relativePath) => {
		if (!existsSync(absolute)) return;
		const stat = statSync(absolute);
		if (stat.isDirectory()) {
			for (const entry of readdirSync(absolute))
				visit(join(absolute, entry), join(relativePath, entry));
			return;
		}
		if (stat.isFile() && relativePath.toLowerCase().endsWith(".md")) {
			paths.add(relativePath.split("\\").join("/"));
		}
	};
	for (const entry of pkg.files || []) visit(join(root, entry), entry);
	for (const npmIncluded of ["README.md", "MIGRATION.md"])
		visit(join(root, npmIncluded), npmIncluded);
	return Object.fromEntries(
		[...paths]
			.sort()
			.map((relativePath) => [
				relativePath,
				readFileSync(join(root, relativePath), "utf8"),
			]),
	);
}

/**
 * Cross-check the current workspace row against the sibling checkouts that
 * are actually present next to this repository. The lockstep rule inside
 * validateCompatibility is the hermetic bound; this escalates it to the real
 * sibling package.json whenever the workspace the row's provenance names is
 * reachable, and stays silent on a checkout (CI, a consumer) that has no
 * siblings - absence is not drift, it is a different machine.
 */
export function validateWorkspaceSiblings(rows, readSibling) {
	const errors = [];
	const current = rows.find((row) => row.current === "true");
	if (!current || current.provenance !== "workspace") return errors;
	for (const [field, name] of [
		["realtime", "svelte-realtime"],
		["extensions", "svelte-adapter-uws-extensions"],
	]) {
		const sibling = readSibling(name);
		if (sibling === null) continue;
		if (sibling.unreadable === true) {
			// The directory is present, so this is a distinguishable anomaly,
			// not a machine without the workspace - report it rather than
			// mapping a corrupt file onto absence.
			errors.push(
				current.channel +
					": workspace sibling " +
					name +
					" package.json is unreadable",
			);
			continue;
		}
		if (sibling.name !== name || typeof sibling.version !== "string") {
			errors.push(
				current.channel +
					": workspace sibling directory " +
					name +
					" does not contain that package",
			);
			continue;
		}
		if (!matchesSeries(sibling.version, current[field])) {
			errors.push(
				current.channel +
					": workspace sibling " +
					name +
					"@" +
					sibling.version +
					" is outside the declared " +
					field +
					" series " +
					current[field],
			);
		}
	}
	return errors;
}

function readWorkspaceSibling(name) {
	const siblingPath = resolve(root, "..", name, "package.json");
	if (!existsSync(siblingPath)) return null;
	try {
		return JSON.parse(readFileSync(siblingPath, "utf8"));
	} catch {
		return { unreadable: true };
	}
}

/**
 * Adapter version literals written by hand OUTSIDE the generated block must
 * still agree with the manifest.
 *
 * The generated block is regenerated on every bump, so it cannot drift - but
 * the same versions were also typed into surrounding prose and a release link,
 * where nothing checked them. Only one prose fact (the Node range) was bound,
 * so a `-next.N` bump silently left stale mentions pointing at a candidate
 * that no longer exists.
 *
 * Series like `0.5.x` are deliberately not matched: those name a line, not a
 * release, and are correct across bumps.
 *
 * @param {Array<{path: string, text: string}>} documents - with any generated
 *   block already removed
 * @param {Array<Record<string, string>>} rows
 */
export function validateUnownedVersionLiterals(documents, rows) {
	const errors = [];
	const current = rows.find((row) => row.current === "true");
	const stable = rows.find((row) => row.channel === "stable");
	const expected = [
		[/\b0\.6\.0-next\.\d+\b/g, current?.adapter_version, "prerelease"],
		[/\b0\.5\.\d+\b/g, stable?.adapter_version, "stable"],
	];
	for (const { path, text } of documents) {
		for (const [pattern, want, channel] of expected) {
			if (!want) continue;
			for (const match of text.matchAll(pattern)) {
				if (match[0] === want) continue;
				const line = text.slice(0, match.index).split("\n").length;
				errors.push(
					path + ":" + line + " names " + channel + " " + match[0] +
						", but the manifest records " + want,
				);
			}
		}
	}
	return errors;
}

async function main() {
	const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
	const rows = parseCompatibility(readFileSync(manifestPath, "utf8"));
	const readme = readFileSync(readmePath, "utf8");
	const migration = readFileSync(migrationPath, "utf8");
	const publishedDocuments = publishedMarkdownDocuments(pkg);
	// The generated block regenerates on every bump, so only the prose AROUND
	// it can go stale; strip the block before scanning.
	const withoutBlock = (text) => {
		const start = text.indexOf(COMPATIBILITY_START);
		const end = text.indexOf(COMPATIBILITY_END);
		if (start === -1 || end === -1) return text;
		return text.slice(0, start) + text.slice(end);
	};
	// The repository checkout carries all three fact sources, so the full
	// train binding runs there - and a REPOSITORY checkout that has lost one
	// refuses rather than silently skipping, or a deleted workflow would
	// disarm the pin binding forever. A package-shaped tree (the packed
	// checker running without Git) has no .github workflow and may lack the
	// schema; as with workspace siblings, absence is a different machine,
	// not drift, and validateCompatibility skips only the validations that
	// need the missing fact.
	const repositoryShaped = existsSync(join(root, ".git"));
	const optionalText = (path) => {
		if (existsSync(path)) return readFileSync(path, "utf8");
		if (repositoryShaped) {
			throw new Error(
				"compatibility train fact source is missing from the repository checkout: " + path,
			);
		}
		return undefined;
	};
	const protocolSchemaPath = join(root, "protocol.schema.json");
	const facts = {
		policy: optionalText(join(root, "docs", "releasing.md")),
		workflow: optionalText(
			join(root, ".github", "workflows", "cross-repo-heads.yml"),
		),
		protocolSchema: (() => {
			const text = optionalText(protocolSchemaPath);
			return text === undefined ? undefined : JSON.parse(text);
		})(),
		sveltekit: (() => {
			// The release gate builds the root fixture against the locked
			// SvelteKit 2 and the kit3 fixture against its exact pin.
			const lock = optionalText(join(root, "package-lock.json"));
			const kit3 = optionalText(
				join(root, "test", "fixtures", "kit3", "package.json"),
			);
			if (lock === undefined || kit3 === undefined) return undefined;
			return [
				JSON.parse(lock).packages?.["node_modules/@sveltejs/kit"]?.version,
				JSON.parse(kit3).dependencies?.["@sveltejs/kit"],
			].sort((a, b) => (semverLte(a, b) ? -1 : 1));
		})(),
	};
	const channels = JSON.parse(readFileSync(installChannelsPath, "utf8"));
	const releases = publishedAdapterReleases(
		readFileSync(releaseManifestPath, "utf8"),
	);
	if (process.argv.includes("--registry")) {
		const evidence = await registryEvidence(channels);
		const registryErrors = validateInstallChannelsAgainstRegistry(
			channels,
			evidence.packuments,
			evidence.releaseRows,
		);
		if (registryErrors.length) {
			console.error("check-compatibility --registry FAILED:");
			for (const error of registryErrors) console.error("  x " + error);
			process.exit(1);
		}
		console.log(
			"check-compatibility: install channels agree with the npm registry.",
		);
	}
	const errors = [
		...validateCompatibility(rows, pkg, facts),
		...validateInstallChannels(channels, rows, pkg, releases),
		...validateWorkspaceSiblings(rows, readWorkspaceSibling),
		...validatePublishedCompatibilityDocuments(publishedDocuments, rows),
		...validateUnownedVersionLiterals(
			[
				{ path: "README.md", text: withoutBlock(readme) },
			],
			rows,
		),
	];
	if (errors.length) {
		console.error("check-compatibility FAILED:");
		for (const error of errors) console.error("  x " + error);
		process.exit(1);
	}

	const rendered = renderCompatibility(rows, channels);
	const updated = replaceCompatibilityBlock(readme, rendered);
	const renderedMigration = renderMigrationCompatibility(rows);
	const updatedMigration = replaceMigrationCompatibilityBlock(
		migration,
		renderedMigration,
	);
	if (process.argv.includes("--write")) {
		// Written with LF, like every other generated artifact here, so a rewrite
		// on a CRLF working copy cannot leave the file with mixed endings.
		writeFileSync(readmePath, normalizeGeneratedText(updated));
		writeFileSync(migrationPath, normalizeGeneratedText(updatedMigration));
		console.log(
			"check-compatibility: README and MIGRATION.md blocks regenerated.",
		);
		return;
	}
	// Compared on CONTENT, not byte for byte. The rendered block is built with
	// LF, while a CRLF working copy (before the LF checkout attribute, every
	// fresh Windows clone under `core.autocrlf=true`) holds the committed file
	// as CRLF - so splicing one into the other differed in nothing but line
	// endings and reported such a tree as stale, which no `--write` could fix
	// because the next checkout restored the CRLF.
	if (
		normalizeGeneratedText(updated) !== normalizeGeneratedText(readme) ||
		normalizeGeneratedText(updatedMigration) !==
			normalizeGeneratedText(migration)
	) {
		console.error(
			"check-compatibility FAILED: generated documentation is stale; run node scripts/check-compatibility.js --write",
		);
		process.exit(1);
	}
	console.log(
		"check-compatibility: " +
			rows.length +
			" channels agree with " +
			pkg.name +
			"@" +
			pkg.version +
			" and published docs.",
	);
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
	await main();
