# Releasing

This is the release and rollback contract for `svelte-adapter-uws`. The
extensions and realtime repositories must carry the same lifecycle before an
ecosystem promotion is treated as coordinated.

The immutable publication identity is the tuple of package name, version, Git
commit, Git tag, npm integrity, npm shasum and publication time recorded in the
published-release table in [`release-manifest.md`](./release-manifest.md). The
same row records the target dist-tag as routing intent, not immutable identity.
The publication identity cannot exist until the registry has accepted the
version. Before publication, an append-only candidate event records only facts
that are already knowable. A version and its Git tag are immutable. npm
dist-tags are routing pointers and may move during promotion or rollback.
Versions in every log use canonical npm SemVer without build metadata, so one
SemVer precedence has exactly one immutable registry identity in the ledger.
All log timestamps use the full canonical UTC instant form
`YYYY-MM-DDTHH:mm:ss.sssZ`; date-only values, offsets and
normalized-but-noncanonical dates are invalid.

## Branch roles

- `dev` is the integration branch and the source of `next` prereleases.
- `main` is the stable branch and the source of `latest` releases.
- `hotfix/<stable-version>/<slug>` starts from the exact stable release
  identity in the manifest. It never starts from the current tip by habit.
- Release preparation happens on the relevant branch. Do not create a
  long-lived release branch that can acquire an unreviewed history of its own.

Both `dev` and `main` are protected by review and the required checks. A
promotion uses a normal reviewed commit; it is never assembled by editing the
registry or branch directly.

## Consumer release notes

Every newest release block starts with one bounded consumer summary before its
engineering detail. Historical releases are records and are not rewritten to
fit a later template. Each current summary entry uses this exact shape:

```markdown
- **Added: capability.** One outcome sentence whose complete lead is 40-60 words.
  - **Affects:** The consumers or operators whose behavior can change.
  - **Action:** A concrete next step, or an explicit statement that none is needed.
  - **Requires:** Runtime, configuration, dependency, or evidence prerequisites.
  - **Compatibility:** Breaking, additive, or unchanged behavior at the boundary.
  - **Detail:** [Added engineering detail](#added).
```

Use `Breaking Changes`, `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`, or
`Security` to match the linked engineering section, in that order. A breaking
entry links to `#breaking-changes`.
Keep failure history, implementation mechanics, test transcripts, and benchmark
conditions in that detail section; the lead states one consumer outcome. The
summary must cover exactly the change sections the newest release actually contains:
a Fixed-only release passes with
Fixed-only coverage, a release with a `### Changed` section fails without
Changed coverage, and an entry may not point at a section the release does not
have. Engineering bullets in releases after `0.6.0-next.91` are bounded to
2000 characters each; earlier history is frozen as written, and an oversized
bullet is split into focused bullets rather than raising the bound.

The generated `docs/releases/<version>.md` page links engineering detail to the
release's own version-heading anchor in `CHANGELOG.md` (for example
`## [0.6.0-next.91] - 2026-08-10` produces `#060-next91---2026-08-10`), never
to the file-first `#added` style anchors, which resolve to whichever release is
newest when the page is read. `docs/releases/` holds only the current page:
`--write` writes it and removes the page of any earlier dated release, whose
summary stays in `CHANGELOG.md`. Anything else there - a page that names no
dated release, another file, a directory - fails the check and is never
removed; only macOS's `.DS_Store`, which npm never packs, is ignored.
`README.md` and `MIGRATION.md` must both carry the current
`./docs/releases/<version>.md` link.
`node scripts/check-release-notes.js` is the preflight gate for marker
placement, field order, lead length, one-sentence outcomes, per-section
coverage, the bullet bound, version-pinned detail anchors, a release directory
holding only the current page, and the current-release links; regenerate the
page with `node scripts/check-release-notes.js --write`.

## Release identity and immutable tags

Every new publication gets an annotated Git tag:

```text
svelte-adapter-uws@<version>
```

The tag must point at the `gitHead` embedded in the npm version metadata and
at the commit recorded in the manifest. Never delete, reuse, or retarget a
pushed release tag. If a release is wrong, publish a new version or move the
dist-tag back to a known-good immutable version.

Releases without Git tags - historical ones, and any direct publication that
created no tag at publication time - are recorded as `legacy-none`; the npm
`gitHead`, integrity and shasum remain their rollback identity. Do not invent a
tag after the fact and imply that it existed at publication.

## Trusted publication workflow

The primary publication path is by hand with a plain `npm publish` from a clean
checkout at the frozen commit (`main` for stable releases, `dev` for
prereleases). `.github/workflows/release.yml` is an optional trusted-publishing
alternative that requires external setup before use: configure the package on
npm with an npm trusted publisher for repository lanteanio/svelte-adapter-uws,
workflow filename release.yml, environment npm-release, and permission to run
npm publish. Configure the matching GitHub npm-release environment with
required reviewers and a deployment rule limited to tags matching
svelte-adapter-uws@*. Protect the same tag pattern against unreviewed creation.

The workflow has no manual or branch trigger and no token fallback. It runs as
separate verify and publish jobs on GitHub-hosted runners, because id-token:
write is granted per job and would otherwise cover every dependency install
and test in the same job. Qualifying the published install tuple is a
separate step after publication (see [Publishing a tuple](#publishing-a-tuple)).

The verify job holds only contents: read, so it can mint no publication
identity at all. It rejects any tag that is not the exact annotated
svelte-adapter-uws@<package version> tag on its clean commit or is outside the
required dev prerelease / main stable lineage, runs the complete pull-request
verification contract and prepublishOnly, packs exactly one npm-pack tarball,
and retains it as a build artifact. The source prepack gate requires the accepted
native payload. After packing, `node scripts/check-native-package.js <tarball>`
verifies every bundled native file before retention and hashing; the publish job
receives only that verified file. Manual publication runs the same archive check
on the preflight `npm pack --json` tarball as verification evidence before
running plain `npm publish --tag candidate` from the clean checkout.

The pack lifecycle is closed to the pinned prepack gate. npm pack runs prepack,
prepare, and postpack around tarball creation - after every explicit
verification step - and npm run executes the pre/post companions of every
script it runs, so any unexpected script name can put code between the checks
and the bytes that are hashed, leaving the digest authenticating an artifact
nothing tested. check-release-workflow therefore holds the manifest's scripts
object to a closed inventory of names AND bodies - additions, removals, and
edits all refuse - and the refusal runs inside the same checked-in gate the
workflow body is pinned by. The body pins are what couple the workflow to the
verification it claims to run: without them, one edit could reduce a check
the release path runs by name to a no-op while every name stayed green, so
changing what a script does means moving its pin in the same commit, where
the gate's own diff shows what the release path will now run. The publish
job is outside this window entirely: npm runs lifecycle scripts only when
publishing a directory, and it is handed a prebuilt tarball, which packs
nothing and executes nothing.

The publish job receives contents: read and id-token: write. It never installs
a dependency tree and never executes repository code: it installs the pinned
OIDC-capable npm CLI, downloads the artifact the verify job retained, and
publishes that exact file to the quarantine candidate dist-tag. Because this
optional workflow publishes a prebuilt tarball rather than from a Git checkout,
it does not populate `gitHead` in npm registry metadata. Trusted publishing
supplies short-lived OIDC authentication and automatic provenance; never add
NODE_AUTH_TOKEN or a long-lived npm secret as fallback.

The verify job's outputs - the artifact name and its digest - reach the
publish job only through the environment of the steps that read them, and
each script checks them there as data before using them. They are never
written into a script as `${{ }}` expression text: the runner pastes such text
into the script before the shell reads it, and the verify job runs
third-party install scripts that can write any text as an output, so a pasted
output would run as code under the publication identity.
check-release-workflow pins the two env blocks exactly and refuses expression
text in the run or shell of any step, and in a run default, of every workflow
in this repository. The publish command names the tarball as
./release-artifacts/<name>: npm reads a bare release-artifacts/<name> as a
GitHub repository by its shape alone, without checking for a file, and would
clone that repository, run its install scripts inside the publish job and
publish it instead of the verified bytes. A pull request that changes any
workflow runs the test workflow, so the check sees every change to one.

The npm trusted publisher and protected environment are external controls. Set
them before the first tag; without them the job must fail closed. Once the OIDC
path is proven, revoke legacy automation tokens and disable token publication
for this package. Extensions and realtime require their own repository-local
workflow and trusted-publisher identity; this adapter workflow cannot attest
their source.

## Preflight and freeze

### Naming rule for shipped files

Every file packed into a release tarball (`package.json`, `docs/compatibility.v2.csv`,
`README.md`, `CHANGELOG.md`, and shipped docs) follows one strict naming rule:

- A shipped file **may name already-published versions and earlier members of
  the release set** (in dependency/publish order: `adapter, extensions, then
  realtime`).
- A shipped file **must never name later unpublished set members or unpublished
  commit SHAs**.

In particular, `svelte-adapter-uws` ships only its own release facts in
`package.json` `installTuple` (`schemaVersion: 2`: `wireProtocol`, `requires`,
`tested`) and release series in `docs/compatibility.v2.csv`. Sibling commit
SHAs live only in CI-only `.github/workflows/cross-repo-heads.yml`; historical
and post-publish train pairings live only in dev-side `docs/train-records.json`
(excluded from `package.json` `files`).

### Sequential publish-order freeze-and-pack

Freeze and pack the three packages in exact dependency and publish order
(`adapter, extensions, then realtime`) into one shared candidate directory with
a `candidates.json` manifest (`schemaVersion: 1`):

```json
{
  "schemaVersion": 1,
  "packedWith": { "node": "v22.23.4", "npm": "11.5.1", "platform": "linux-x64" },
  "packages": [
    {
      "name": "svelte-adapter-uws",
      "version": "<ver>",
      "commit": "<40-hex>",
      "tarball": "svelte-adapter-uws-<ver>.tgz",
      "integrity": "sha512-<base64>",
      "shasum": "<40-hex>"
    },
    { "name": "svelte-adapter-uws-extensions", "...": "..." },
    { "name": "svelte-realtime", "...": "..." }
  ]
}
```

1. Select explicit adapter, extensions and realtime commits. Freeze those
   commits for release-only changes. New product work waits; any fix restarts
   freeze-and-pack from the modified repository onward in publish order.
2. Require clean working trees and reconciled changelogs, versions, declarations,
   generated files, protocol artifacts and lockfiles. Run
   `node scripts/check-release-notes.js` and resolve every consumer-summary
   failure before freeze.
3. **Lockfile integrity rule:** When verifying an earlier packed candidate
   inside a downstream repository (extensions against packed adapter, realtime
   against packed adapter and extensions), install the packed tarball only into
   a disposable overlay or consumer directory. Never commit a `package-lock.json`
   entry referencing a local `file:` tarball or an unpublished candidate
   integrity; committed lockfiles bind only to published registry artifacts.
4. Pack each frozen clean checkout in publish order (`adapter, extensions, then
   realtime`):
   - **Step 1 (`svelte-adapter-uws`):** Run `npm run verify:pr` and
     `npm run prepublishOnly`, run `npm pack --json --pack-destination <dir>`,
     verify `node scripts/check-pack-line-endings.js <archive>` and
     `node scripts/check-native-package.js <archive>`, and record entry 1 with
     `node scripts/train-candidates.js record --candidates <dir>/candidates.json ...`.
   - **Step 2 (`svelte-adapter-uws-extensions`):** May name the already-frozen
     adapter version in peer ranges (respecting the lockfile integrity rule),
     run its checks and suites against the packed adapter archive, pack into
     `<dir>`, and record entry 2 in `candidates.json`.
   - **Step 3 (`svelte-realtime`):** May name the already-frozen adapter and
     extensions versions (respecting the lockfile integrity rule), run its
     checks and suites against the packed adapter and extensions archives, pack
     into `<dir>`, and record entry 3 in `candidates.json`.
5. Verify the complete three-package manifest and every tarball's sha512 SRI
   `integrity` and sha1 `shasum` bytes with
   `node scripts/train-candidates.js verify --candidates <dir>/candidates.json`.
6. **Joint qualification against packed candidates:** Before tagging or
   publishing any package of the set, qualify all three packed tarballs together
   from `candidates.json` (peer closure, strict types, runtime/E2E/demo
   scenarios; a skipped rung is not a pass). Emit joint qualification report(s)
   (`schemaVersion: 1`):
   `{ schemaVersion: 1, ok, platform, node, commit, packages: [{ name, version, commit, integrity }], scenarios: [{ name, status, passed, failed, skipped, failedTitles }] }`.
   Validate with
   `node scripts/train-candidates.js verify-qualification --candidates <dir>/candidates.json --report <report.json>`:
   evidence is valid **only** when `ok` is `true`, every scenario passed with
   zero failures and zero skips, and all three package integrities (plus
   versions and commits) match `candidates.json`.
7. Confirm that no target version exists on npm and no target Git tag exists
   locally or remotely. Record the current `latest`, `next` and quarantine
   `candidate` dist-tags for rollback before moving any pointer.
8. Append a `proposed` candidate event per package in `docs/release-manifest.md`.
   It records the candidate package and version, event UTC, full Git head,
   planned tag, target channel, and retained-artifact evidence. It has no npm
   integrity, npm shasum or Published UTC because no registry identity exists
   yet. The full Git head names the frozen source commit already checked and
   packed in steps 1-6. Append this event in a subsequent ledger-only
   bookkeeping commit; do not change the frozen source to include its own SHA.
   Review both commits, and point the release tag at the frozen source commit,
   never the bookkeeping commit.

Abort before tagging or publishing if any input changes, any tarball hash
disagrees with `candidates.json`, or any required qualification scenario fails
or is skipped.

## Prerelease publication

Prerelease versions come from `dev` and use the `next` channel. Publish all
three qualified candidates only after joint pre-publish qualification against
`candidates.json` passes.

### By-hand `npm publish` vs hosted `candidate` quarantine dist-tag

- **By-hand `npm publish` (primary path):** From clean checkouts at each frozen
  tagged commit, publish all three packages in dependency order (`adapter,
  extensions, then realtime`) under the quarantine `candidate` dist-tag with a
  plain `npm publish --tag candidate`. Publishing from a clean Git checkout
  populates `gitHead` in npm registry metadata, whereas publishing a prebuilt
  archive omits `gitHead`. Never let publication move `next` or `latest` before
  all three packages are live and verified, and never modify a frozen tree
  between qualification and publish.
- **Hosted `candidate` quarantine workflow (optional alternative):** Pushing
  the annotated `svelte-adapter-uws@<version>` tag triggers
  `.github/workflows/release.yml`, which verifies and packs the archive in
  `verify`, checks its SHA-256 digest in `publish`, and publishes that exact
  prebuilt archive to `--tag candidate` via trusted OIDC (without `gitHead`).
  In both paths, promotion to `next` or `latest` is an explicit operator step
  after all three registry identities are verified.

1. Create and push the immutable annotated Git tags only after preflight and
   joint qualification pass.
2. Append a `tagged` candidate event after the remote tag is visible. The tag
   remains on the reviewed frozen source commit; the later event does not retarget
   it.
3. Publish all three packages in dependency order (`adapter, extensions, then
   realtime`) under the quarantine `candidate` dist-tag (`npm publish --tag
   candidate` from each clean frozen checkout, or the hosted workflow for
   trusted OIDC quarantine publication).
4. Query each exact version until npm returns its actual `gitHead` (for Git
   checkout publishes), `dist.integrity`, `dist.shasum` and publication time.
   Compare those values with the frozen commits and `candidates.json`. An
   ambiguous publish response is resolved by this registry query, not by
   publishing again.
5. In one ledger-only dev commit (with **zero correction commits** to any
   shipped package file):
   - Append the complete immutable published row, the candidate's `published`
     event, and exactly one opening `routed` event for the quarantine pointer
     mutation in `docs/release-manifest.md` (with `published` and route UTCs no
     earlier than npm's Published UTC, and the route no earlier than `published`).
   - Append **one** post-publish train record in dev-side `docs/train-records.json`
     constructed directly from npm registry metadata together with the committed
     qualification report(s) under `docs/qualification/<version>/`.
   - Run `node scripts/check-compatibility.js --registry` to verify the train
     record and qualification evidence against live registry packuments.
6. Move `next` for all three packages only after all three candidate versions
   exist and step 5 passes. Confirm `npm view <package> dist-tags --json`, then
   append a `routed` event with the exact old and new pointer. Remove or restore
   each quarantine `candidate` pointer, verify that mutation, and append its
   own `routed` event.

For a coordinated ecosystem prerelease, publish immutable versions in dependency
order: adapter, extensions, then realtime. Keep the prior `next` map recorded.
Do not move any package's `next` pointer until all three candidate versions
exist on npm and the post-publish registry check passes.

## Stable promotion

Stable versions come from `main` and use `latest`. Promotion is an evidence
decision before it is a procedure: every item of the exit contract below must
be demonstrated at promotion time, before step 1 begins.

- **The verification contract is green where it gates.** The complete check
  chain and test suite pass on the platforms the repository gates,
  including the packed-tarball consumer suites.
- **The train row and candidate set are bound.** `docs/compatibility.v2.csv`
  matches the release's own series, wire protocol revision, procedure anchors,
  and built SvelteKit versions; `.github/workflows/cross-repo-heads.yml` pins
  the exact sibling commits and is green; and all three packed candidates in
  `candidates.json` have passing joint qualification evidence binding all three
  tarball integrities.
- **The wire protocol is frozen.** The manifest's recorded revision equals
  the revision parsed from `protocol.schema.json`, with no incompatible
  schema change pending.
- **The error reference is complete.** Every registry entry is driven from
  the condition it claims or carries a recorded unreachability reason.
- **The documentation describes what ships.** README, MIGRATION, and the
  docs tree claim no capability above or below the promoted bytes, and the
  migration guide's surface marker is current.
- **No reachable open defect.** No known defect on the prerelease line is
  reachable through a documented surface without a documented workaround.
- **The ledger is reconciled.** Every published identity of the line is
  recorded in the release manifest before the promotion row joins it.

An item that cannot be demonstrated blocks promotion; the answer is to
produce the evidence or fix the gap, never to shrink the list in the same
change that claims it. The steps below are the mechanics of a promotion the
evidence already justifies.

1. Start from the reviewed prerelease lineage. Reconcile the final changelog and
   migration guidance; remove prerelease-only version suffixes in a dedicated
   promotion commit.
2. On a local `main` checkout, merge the reviewed promotion without squashing
   away the commit recorded by the manifest, and flip the documentation's
   same-repo `blob/dev` source links to `blob/main` in that commit: the
   content they name is now on `main`'s lineage, and `scripts/check-links.js`
   validates each link against the tree its ref names - on the `main` branch
   that is the very tree being built, so the full verify runs green BEFORE
   the push. (A `dev` checkout cannot green those links, deliberately: a
   `blob/main` link is a claim about `main`.) Flipping the links also turns
   the two tests that pin them verbatim red -
   `test/content-destinations.test.js` and
   `test/cursor-accessibility.test.js` - so update those pins in the same
   commit; they exist to make the flip a conscious edit.
3. Push, then repeat the complete preflight against `main`; prior prerelease
   evidence is useful context, not a substitute. Re-verifying an OLD stable
   tag after a later promotion fails the link gate's snapshot staleness check
   by design - the tag's snapshot records the published `main` of its own era
   - so rollback uses the retained artifact, never a re-verify of a
   superseded tag.
4. Follow the same proposed -> tagged -> quarantine publication -> immutable
   published-row transaction as a prerelease, using `latest` as the target
   channel. Verify exact-version installation before moving any `latest`
   pointer.
5. Move `latest` in dependency order. After each confirmed pointer move, append
   its `routed` event immediately. Then remove or restore each quarantine
   `candidate` pointer, verify the resulting three-package install, and record
   the previous and new channel map in the release handoff.
6. Back on `dev`, regenerate the published-main file list so the next
   prerelease cycle validates `blob/main` links against the tree that now
   exists: `node scripts/check-links.js --write-main-tree` (the gate fails
   with this exact instruction until it is done).

There is no partial-success fiction. If one package cannot publish or the final
consumer fails, stop and use the abort or rollback procedure.

## Abort

- After a `proposed` event but before tagging: append an `aborted` candidate
  event, stop and unfreeze. No published row and no registry mutation exist.
- After a `tagged` event but before publication: keep the pushed tag immutable,
  append an `aborted` candidate event, and use a new version for a replacement.
  There is still no published row.
- If publication returns ambiguously, query the exact version. If it does not
  exist, append `aborted`. If it exists, publication is an immutable fact:
  append the published row, `published` event and one opening quarantine route
  from registry metadata and observed dist-tags. Never append `aborted` for a
  version that exists.
- After publication but before a target-channel move: leave the immutable
  published row intact, remove or restore the quarantine `candidate` pointer,
  verify the resulting dist-tags, append a `routing-aborted` event from the
  published version to the restored prior pointer or `none`, and publish a
  corrected version. The destination must be the exact `candidate` pointer
  captured at preflight.
- After any target dist-tag moved: run rollback immediately for every pointer
  already changed, then verify the restored exact-version consumer and append
  the rollback event. Record later quarantine restoration as `routed`, not
  `routing-aborted`, because target routing already occurred. The rolled-back
  transaction may only restore or clear its quarantine pointer; it can never
  route that immutable version forward again. Fix forward with a new version.
- A published release that declares `installTuple` but never becomes
  installable (its tuple never qualifies, or a sibling it names is never
  published): deprecate it so resolution skips it,
  `npm deprecate svelte-adapter-uws@<version> "<reason>"`, and commit
  `docs/qualification/<version>/withdrawn.json` holding exactly
  `{ "adapter": "<version>", "reason": "<reason>" }` and nothing else in
  that folder. It takes the place of the qualification the gate would
  otherwise require once the checkout moves past that version, so later
  checkouts are not blocked by reports that can never exist. The gate
  accepts it only for a version the release manifest lists, never for the
  checkout's own version, and `--registry` requires that version to be
  deprecated. Fix forward with a new version.

Never use `npm unpublish` as rollback and never overwrite a version.

## Stable hotfix

1. Resolve the current stable manifest row and create
   `hotfix/<stable-version>/<slug>` from its exact Git commit or immutable tag.
2. Make the smallest fix, add a regression test, bump the patch version, and
   add a changelog entry that states the affected stable line.
3. Review and merge the hotfix into `main` before freezing or tagging, so the
   release source is in the stable lineage required by the publication workflow.
4. Run the full stable and cross-repository preflight against that frozen main
   source. Follow the same proposed -> tagged -> quarantine publication ->
   immutable published-row transaction, using a subsequent ledger-only commit
   for the proposed event. Move `latest` only after verification and append its
   `routed` event.
5. Merge or cherry-pick the same logical fix into `dev`. Resolve version/changelog
   differences explicitly; do not silently leave the integration line vulnerable.

## Dist-tag rollback

Rollback changes what new installs receive; it does not remove deployed code.

1. Pick a known-good immutable published row that previously occupied the
   affected channel according to the validated routing ledger. Never use a
   merely published but never-routed identity, or a proposed, tagged or aborted
   candidate event, as rollback identity. Verify its npm integrity, shasum and
   `gitHead` again.
2. Restore the pointer with
   `npm dist-tag add <package>@<known-good-version> <latest-or-next>`.
3. Verify the complete channel map and install all three exact routed versions
   into a clean consumer.
4. Append a rollback event whose from-version is the bad immutable version and
   whose to-version is the restored immutable version. Include a unique event
   ID, UTC time, incident and operator evidence, and the follow-up version in
   notes. Update public incident communication where appropriate.
5. Fix forward with a new version. Never move an immutable Git tag.

Rollback the smallest affected set only when compatibility is proven. If the
bad version changed a peer floor or wire contract, restore a tested three-package
set rather than one package in isolation.

## Manifest maintenance

All three logs in `release-manifest.md` are append-only. State changes append a
candidate event; they never edit the proposed event. A candidate follows one of
these paths:

```text
proposed -> aborted
proposed -> tagged -> aborted
proposed -> tagged -> published
```

Only the last path has an immutable published row, appended in the same commit
as the `published` event and exactly one candidate-opening route after actual
registry metadata exists. Every non-legacy published identity must have all
three facts in the checked manifest state. An immutable identity can open the
quarantine route only once, even after abort or cleanup. A published
version never becomes aborted; a later routing failure is a `routing-aborted`
or rollback event. Every candidate event repeats one immutable Git head,
planned tag and target channel, and the published row must match all three.
Stable versions can target only `latest`; prerelease versions can target only
`next`.

Routing events form a continuous per-channel ledger from the verified legacy
baseline. Each from-version must equal that channel's preceding to-version,
and every non-`none` endpoint must resolve to an immutable published row.
Every effective `routed` transition on `latest` or `next`, including one
produced by a correction, must strictly increase npm SemVer precedence from
its from-version to its to-version. A public pointer may move to a lower
version only through `rollback`, whose destination must have previously
occupied that same channel; a forward move cannot be labelled as rollback.
The quarantine route must follow registry publication and the candidate's
`published` event. A target route must consume the active quarantine identity.
Before target routing, `routing-aborted` restores its exact captured prior
pointer; after target routing, successful cleanup is `routed`. Rollback can
select only an identity that previously occupied that public channel. Each
rollback permanently rejects its from-identity for later public routing in the
effective ledger, even after quarantine cleanup and whether a later transition
is labelled `routed` or `rollback`. Only candidate-pointer restoration or
cleanup may remain for that transaction; fix forward with a distinct immutable
version. Append-only corrections may replace a mistaken rollback fact, in which
case validation derives rejection from the corrected effective history.

Correct a mistaken routing fact by appending a `correction` row that names the
event it supersedes and carries the complete replacement event type, effective
UTC, pointer fields, evidence and notes. The correction row's own Event UTC is
the append time. A further correction names the latest correction in that
chain. Do not rewrite the original row. The manifest test checks schemas,
candidate transitions, identity continuity, duplicate identities, routing
continuity and time, quarantine state, rollback history, complete correction
chains, full Git heads and registry digests without contacting npm.

The compatibility manifest (`docs/compatibility.v2.csv`, `schema_version = 2`)
records only the adapter's own release-train facts plus the ecosystem series
(`adapter`, `realtime`, `extensions`): `wire_protocol` (parsed from
`protocol.schema.json`, never duplicated by hand), `procedure` anchors into this
document, and `sveltekit` (the exact SvelteKit versions the release gate builds
against). It never carries sibling versions, sibling commit SHAs, or sibling
peer floors. CI sibling pins stay solely in
`.github/workflows/cross-repo-heads.yml`. Exact historical and post-publish
three-package train pairings live solely in dev-side `docs/train-records.json`
(excluded from `package.json` `files`), written once post-publish from actual
npm registry metadata and verified by
`node scripts/check-compatibility.js --registry`.

## Install tuples

Each adapter release declares its own release facts in `package.json` under
`installTuple` (`schemaVersion: 2`). Because it is part of the package manifest,
the npm registry serves it with every version's metadata, and an installed copy
exposes it as `svelte-adapter-uws/package.json`. Following the naming rule, it
never carries unpublished sibling versions, sibling commit SHAs, or historical
`published` records.

`installTuple` (`schemaVersion: 2`) holds:

- `schemaVersion` - `2`.

- `wireProtocol` - the positive integer wire-protocol revision matching
  `protocol.schema.json` and the current row of `docs/compatibility.v2.csv`.

- `requires` - the Node, SvelteKit and Svelte ranges the adapter accepts. Each
  is the adapter's own declaration (its peer range, or its Node engine), with
  whitespace and the order of alternatives ignored.

- `tested` - the exact SvelteKit versions the release gate builds against
  that lie inside `requires`: every one of them, and no others.

The remaining adapter facts are never repeated: its version, Node engine, peer
ranges, the uWebSockets.js development acquisition spec in
`optionalDependencies` (a `github:` spec stays `github:`, a tag archive stays an
archive), its native bundle declaration, and the `svelte-adapter-uws-preflight`
binary all come from the same manifest.

Historical and post-publish three-package pairings live in the dev-side record
`docs/train-records.json` (`schemaVersion: 1`, excluded from `package.json`
`files` and never shipped in the tarball). Each record names `adapter`,
`siblings`, `native`, `node`, `requires`, `tested`, `preflight`, optional
`wireProtocol` and `bundledNative`, `registry` (for post-publish train records:
each package's `version`, `commit`, `integrity`, `shasum`, and `publishedAt`
read directly from npm registry metadata), and `qualification` (`verifiedAt` and
the committed report paths under `docs/qualification/<adapter>/`).

### Resolving the tuple for a dist-tag

A tool that installs `--channel latest` or `next` fetches the three
packuments (`GET https://registry.npmjs.org/<name>`) and resolves the tuple
with the procedure `resolveInstallTuple` in `scripts/install-tuple.js`:

1. Start at the version `dist-tags[channel]` of `svelte-adapter-uws` names, and
   walk back through earlier adapter versions of the same `major.minor` train
   and stability class, newest first.
2. Handle all three manifest eras transparently:
   - **Pre-field historical releases** (such as `0.5.12` and `0.6.0-next.96`):
     read from dev-side `docs/train-records.json` (when supplied) or from
     historical `schemaVersion: 1` `installTuple.published` records already
     published on npm.
   - **Schema v1 releases** (such as already-published `0.6.0-next.97`): read
     their embedded `siblings`, `requires`, and `tested`.
   - **Schema v2 releases** (`0.6.0-next.98` and later): use the matching
     dev-side train record in `docs/train-records.json` when supplied; otherwise
     select the newest non-deprecated published sibling versions in the same
     `major.minor` train and stability class (preferring each sibling's channel
     dist-tag when compatible) whose peer graph closes with the adapter under
     npm semantics.
3. Skip a candidate while its tuple is incomplete or withdrawn: a named or
   compatible sibling is not published yet, it or a sibling is deprecated, its
   shape is invalid, or the peer graph does not close under npm's semantics
   (loose ranges, no implicit prereleases, as `--strict-peer-deps` resolves
   them). Each skip is reported with its reason.
4. Install the first complete tuple: the three package versions, then run its
   preflight. The resolver returns `bundledNative: true` when the selected
   adapter manifest bundles uWebSockets.js; in that case `native` is an
   acquisition identity, never an extra root dependency. For an unbundled
   historical release, install its native spec verbatim as well.

Resolution fails loudly instead of falling back in three cases: the version
the dist-tag names declares no tuple and no record covers it, it declares a
malformed one, or any version declares a `schemaVersion` the resolver does not
read (anything outside `[1, 2]`). A resolver also fails, naming the package,
when a packument is missing or a registry fetch exceeds its timeout.

### Publishing a tuple

In the train release model, all three packages are qualified **together before
publish** against packed candidate tarballs, then published together with **zero
correction commits**:

1. Freeze and pack all three repositories in publish order (`adapter,
   extensions, then realtime`) into a shared candidate directory and record each
   tarball in `candidates.json` (`node scripts/train-candidates.js record ...`).
2. Qualify all three packed tarballs together from `candidates.json` and emit
   joint qualification report(s) (`schemaVersion: 1`) binding all three
   integrities. Verify with
   `node scripts/train-candidates.js verify-qualification --candidates <dir>/candidates.json --report <report.json>`.
   If any scenario fails or skips, fix before publishing anything and re-pack
   from the modified repo onward in publish order.
3. Publish all three frozen checkouts in dependency order (`adapter, extensions,
   then realtime`) using `npm publish --tag candidate` from each clean Git
   checkout (or the optional hosted workflow for trusted OIDC quarantine
   publication). Verify each package's actual npm `dist.integrity`,
   `dist.shasum`, `gitHead`, and publication timestamp.
4. Write **one** post-publish train record in dev-side `docs/train-records.json`
   directly from the npm registry metadata together with the committed
   qualification report(s) under `docs/qualification/<version>/`, alongside the
   `docs/release-manifest.md` ledger commit. Because no shipped file ever named
   an unpublished sibling version or commit SHA, this requires **zero
   correction commits** to any published package.
5. Run `node scripts/check-compatibility.js --registry` to verify the new train
   record, all historical records, every committed qualification report, and
   both `latest` and `next` dist-tag resolution against live npm packuments.
6. Move the channel dist-tag (`next` or `latest`) for all three packages only
   after step 5 passes, then clear or restore each quarantine `candidate` tag.

For post-publish install-graph re-verification from npm on Linux and Windows,
`node scripts/qualify-install-tuple.js --adapter <version>` (or the manual
`qualify-install-tuple` GitHub workflow, which holds `contents: read` only,
publishes nothing, and moves no dist-tag) remains available. It isolates the
install directory against ancestor `node_modules`, global CommonJS folders
(`~/.node_modules`, `~/.node_libraries`, `<prefix>/lib/node`), `NODE_OPTIONS`,
and `NODE_PATH` (supply a custom CA via `NODE_EXTRA_CA_CERTS`).

Once the release manifest lists a published version `>= TUPLE_FIELD_SINCE`
(`0.6.0-next.97`) and the checkout's version has moved past it,
`node scripts/check-compatibility.js` requires either a validated train record
in `docs/train-records.json`, a legacy qualification folder under
`docs/qualification/<version>/`, or `withdrawn.json` (see [Abort](#abort)).

### Gates and qualification

`node scripts/check-compatibility.js` (part of `npm run check`) enforces:
- `package.json` `installTuple` is `schemaVersion: 2` with only `wireProtocol`,
  `requires`, and `tested` (refusing `siblings` and `published`), matching the
  adapter's own `protocol.schema.json` revision, `engines.node`,
  `peerDependencies`, and built SvelteKit versions.
- `docs/compatibility.v2.csv` carries `schema_version = 2` and only adapter
  facts plus series columns (no sibling versions, sibling heads, or adapter
  floors), bound to `package.json`, `protocol.schema.json`, `docs/releasing.md`,
  and the lockfiles.
- Dev-side `docs/train-records.json` (not shipped in `package.json` `files`)
  and every folder under `docs/qualification/` validate cleanly against
  `docs/release-manifest.md`.
- `node scripts/check-compatibility.js --registry` verifies every train record
  (versions, peer-graph closure, registry `integrity`, `shasum`, `gitHead`, and
  qualification reports) and checks `latest` and `next` dist-tag resolution
  against npm.

`node scripts/train-candidates.js` validates `candidates.json` (`schemaVersion:
1`) tarball hashes in publish order and verifies joint qualification reports
(`schemaVersion: 1`) against all three candidate integrities before publish.
