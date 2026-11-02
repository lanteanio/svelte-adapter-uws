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

1. Select explicit adapter, extensions and realtime commits. Record all three
   full SHAs in the release pull request.
2. Freeze those commits for release-only changes. New product work waits; a
   required fix restarts preflight from the new SHAs.
3. Require clean working trees and reconciled changelogs, versions, declarations,
   generated files, protocol artifacts and lockfiles. Run
   `node scripts/check-release-notes.js` and resolve every consumer-summary
   failure before freeze.
4. Run each repository's required static, unit, real-runtime, simulation,
   browser, database and platform lanes. The cross-repository heads workflow
   must pack and install the selected commits together; a skipped rung is not a
   pass.
5. Run `npm pack --json` in each clean checkout and retain the tarball, file
   list and pack output as release artifacts. Run
   `node scripts/check-pack-line-endings.js <tarball>` and
   `node scripts/check-native-package.js <tarball>` on each adapter tarball,
   which refuse a tarball carrying a CRLF text file or an unverified bundled
   native payload. Install those exact tarballs into the disposable
   cross-repository consumer.
6. Confirm that the target version does not exist and the target Git tag does
   not exist locally or remotely. Record the current `latest`, `next` and
   quarantine `candidate` dist-tags for rollback before moving any pointer.
7. Append a `proposed` candidate event per package. It records the candidate
   package and version, event UTC, full Git head, planned tag, target channel,
   and retained-artifact evidence. It has no npm integrity, npm shasum or
   Published UTC because no registry identity exists yet. The full Git head names the
   frozen source commit already checked and packed in steps 1-5. Append this
   event in a subsequent ledger-only bookkeeping commit; do not change the
   frozen source to include its own SHA. Review both commits, and point the
   release tag at the frozen source commit, never the bookkeeping commit.

Abort before tagging if any input changes or any required rung is incomplete.

## Prerelease publication

Prerelease versions come from `dev` and use the `next` channel.

1. Create and push the immutable annotated Git tag only after preflight passes.
2. Append a `tagged` candidate event after the remote tag is visible. The tag
   remains on the reviewed frozen source commit; the later event does not retarget
   it.
3. From a clean checkout at the frozen tagged commit, publish under the
   quarantine `candidate` dist-tag with a plain `npm publish --tag candidate`.
   Publish from the clean Git checkout rather than a prepacked tarball file:
   publishing a tarball omits `gitHead` from npm registry metadata (which
   step 4 requires for every release, and `check-compatibility --registry` via
   `trainHeadErrors` requires for sibling packages). Never let publication move
   `next` or `latest` before verification, and never modify the tree between
   review and publish (the `npm pack --json` tarball retained in preflight
   stays as verification, native-payload, and line-ending evidence).
4. Query the exact version until npm returns its actual `gitHead`,
   `dist.integrity`, `dist.shasum` and publication time. Compare those values
   with the tagged commit and retained artifact. An ambiguous publish response
   is resolved by this registry query, not by publishing again.
5. In one manifest-only commit, append the complete immutable published row
   from that registry metadata, append the candidate's `published` event, and
   append exactly one opening `routed` event for the quarantine pointer mutation
   caused by publication. Its from-version is the `candidate` value captured at
   preflight and its to-version is the new immutable version. This commit is
   necessarily after the release tag and does not claim that the unknowable
   registry metadata existed inside the tagged commit. Give the `published`
   event and quarantine route observation UTCs no earlier than npm's Published
   UTC, with the route no earlier than the `published` event. A non-legacy
   published identity is invalid without this route in the same manifest state,
   and that immutable identity can never open another quarantine transaction.
6. Install the registry versions by exact version together and rerun the packed
   consumer smoke/type rung.
7. Move `next` only after verification. Confirm
   `npm view <package> dist-tags --json`, then append a `routed` event with
   the exact old and new pointer. Remove the quarantine `candidate` pointer or
   restore the pointer recorded at preflight, verify that mutation, and append
   its own `routed` event.

For a coordinated ecosystem prerelease, publish immutable versions in dependency
order: adapter, extensions, then realtime. Keep the prior `next` map recorded.
Once both siblings publish, record their exact registry Git heads on dev and run
the registry check in [Publishing a tuple](#publishing-a-tuple).
Do not move any package's `next` pointer until all candidate versions exist and
the exact-version consumer passes.

## Stable promotion

Stable versions come from `main` and use `latest`. Promotion is an evidence
decision before it is a procedure: every item of the exit contract below must
be demonstrated at promotion time, before step 1 begins.

- **The verification contract is green where it gates.** The complete check
  chain and test suite pass on the platforms the repository gates,
  including the packed-tarball consumer suites.
- **The train row is current and bound.** The compatibility manifest's
  prerelease row carries the exact qualified sibling versions and
  qualification heads, those heads equal the cross-repo gate's pins, and
  that gate is green at those pins.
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

The compatibility manifest's train columns record, per coordinated release
train, the exact qualified sibling versions, the qualification heads (which
must equal the cross-repo workflow's `REALTIME_REF` and `EXTENSIONS_REF`
pins - the compatibility gate enforces that equality), the frozen
wire-protocol revision (parsed from `protocol.schema.json`, never duplicated
by hand), the procedure anchors into this document, and the exact SvelteKit
versions the release gate builds against (the root lockfile and the kit3
fixture pin). A new train row is filled in when the cross-repo gate's pins
move. On a coordinated prerelease, the frozen row can name qualification commits
that predate the siblings' final adapter pins. After both siblings publish,
record their published Git heads on the dev branch as described in
[Publishing a tuple](#publishing-a-tuple), before verifying or moving the channel.

The `realtime_adapter_floor` and `extensions_adapter_floor` columns record the
lowest exact `svelte-adapter-uws` release each sibling train accepts: the
minimum of the `svelte-adapter-uws` peer range declared by the sibling release
the row pairs with (the current row's `realtime_version` and
`extensions_version`, a published row's `installTuple.published` siblings).
Every row with a dist-tag carries both, each an exact version inside the row's
adapter series and no higher than its `adapter_version`; the untagged legacy
row leaves them empty. The compatibility gate checks the current row against a
workspace sibling checkout at that exact version, and
`node scripts/check-compatibility.js --registry` checks every tagged row
against the registry. A floor changes only when the row is paired with a
different sibling release. The published-baseline digest does not cover the
floors, since they were added after that row was pinned; the registry check
is what binds them.

## Install tuples

Each adapter release declares the ecosystem tuple it installs with, in
`package.json` under `installTuple`. Because it is part of the package
manifest, the npm registry serves it with every version's metadata, and an
installed copy exposes it as `svelte-adapter-uws/package.json`. It is not the
train table: the CSV row describes the train being built, the tuple names the
exact sibling versions this release installs with. A tool never trusts a
tuple packed into some other version to say what a dist-tag means today; it
reads the version the dist-tag names.

`installTuple` holds:

- `schemaVersion` - `1`.

- `siblings` - the exact `svelte-realtime` and `svelte-adapter-uws-extensions`
  versions, equal to the current train row's `realtime_version` and
  `extensions_version`, in the adapter's train and stability class.

- `requires` - the Node, SvelteKit and Svelte ranges the whole tuple accepts.
  Each is declared by at least one member and lies inside every member's
  declaration of it. Each is the adapter's own declaration (its peer range,
  or its Node engine), with whitespace and the order of alternatives ignored.

- `tested` - the exact SvelteKit versions the release gate builds against
  that lie inside `requires`: every one of them, and no others.

- `published` - immutable records for adapter versions published before
  their manifest carried the field. A record names `adapter`, `siblings`, the
  `native` spec and `node` range that adapter declared, `requires`, `tested`,
  `preflight`, and its `qualification`: `verifiedAt` (the date of the newest
  report, never in the future) and the committed `reports` under
  `docs/qualification/<adapter>/`.

The adapter facts are never repeated: its version, Node engine, peer ranges,
the uWebSockets.js development acquisition spec in `optionalDependencies` (a
`github:` spec stays `github:`, a tag archive stays an archive), its native bundle declaration, and the
`svelte-adapter-uws-preflight` binary all come from the same manifest.

### Resolving the tuple for a dist-tag

A tool that installs `--channel latest` or `next` fetches the three
packuments (`GET https://registry.npmjs.org/<name>`) and resolves the tuple
with the procedure `resolveInstallTuple` in `scripts/install-tuple.js`
implements:

1. Start at the version `dist-tags[channel]` of `svelte-adapter-uws` names, and
   walk back through earlier adapter versions of the same `major.minor` train
   and stability class, newest first.
2. A version's tuple is its own manifest's `installTuple` or, for a version
   that predates the field, the newest `installTuple.published` record for it
   in any version's manifest.
3. Skip the version while its tuple is incomplete or withdrawn: a sibling it
   names is not published yet, it or a sibling is deprecated, its tuple is
   malformed (a range where an exact version belongs, a sibling outside the
   adapter's train or stability class), or the peer graph does not close.
   Each skip is reported with its reason. Closure uses npm's
   semantics (loose ranges, no implicit prereleases, as `--strict-peer-deps`
   resolves them): each member's peer on another member accepts that exact
   version, every pair of members declaring the same third-party peer leaves
   a common version, and `requires` lies inside every declaration.
4. Install the first complete tuple exactly: the three package versions, then
   run its preflight. The resolver returns `bundledNative: true` when the selected
   adapter manifest bundles uWebSockets.js; retain that fact with qualified
   tuples and published records. In that case `native` is an acquisition
   identity, never an extra root dependency. For an unbundled historical release,
   install its native spec verbatim as well.

A dist-tag therefore never resolves to a candidate whose siblings are still
unpublished, and it moves to a new tuple the moment that tuple is complete.

Resolution fails loudly instead of falling back in three cases: the version
the dist-tag names declares no tuple and no record covers it, it declares a
malformed one, or any version declares a `schemaVersion` the resolver does not
read. So every release that moves a channel tag must declare `installTuple`,
or be covered by an `installTuple.published` record, before the tag moves; a
release cut from a line without the field gets a record first.
`schemaVersion` 1 is append-only: fields may be added, never renamed,
retyped or given a new meaning. A resolver also fails, naming the package,
when a packument is missing or a registry fetch exceeds its timeout.

Tools can resolve from 0.6.0-next.97 on: it is the first release that carries
`installTuple`, published on `next` with the records for 0.5.12 and
0.6.0-next.96. No registry metadata before it holds a tuple.

### Publishing a tuple

A release's own tuple is qualified against the artifacts the registry serves,
after the release is published under the quarantine `candidate` tag and before
the channel tag moves. The primary path is by hand, the same way the release is
published:

1. From a clean checkout at the frozen commit, publish under the quarantine
   tag: `npm publish --tag candidate`. Publish from the clean Git checkout
   rather than a prepacked tarball file so npm records `gitHead` in registry
   metadata: tarball publication omits `gitHead`, which the release manifest
   (`Prerelease publication` step 4) and rollback verification require for the
   release (and `check-compatibility --registry` via `trainHeadErrors` requires
   for the sibling packages).
2. On Linux and on Windows, in a checkout with `npm ci` run (the script needs
   the repository's own dependencies): `node scripts/qualify-install-tuple.js
   --adapter <version>`. Either the release tag or the current dev head
   works, because the script reads the tuple from the registry metadata of
   that version. It writes the qualified tuple (`tuple.json`) and one report
   per tested SvelteKit version to `docs/qualification/<version>/`, and exits
   non-zero if any install, `npm ls --all`, preflight or import failed. When a
   sibling the release names is published after the adapter, run it once that
   sibling is. The install lives in a fresh directory under the OS temp
   directory (or `--work`). The script refuses to start while a
   `node_modules` directory sits in it or any ancestor, following any junction
   or symlink in the path, because the import probes would resolve an
   undeclared package from there. It also refuses while a global CommonJS
   folder (`~/.node_modules`, `~/.node_libraries`, `<prefix>/lib/node`)
   exists: `require()`, in the native-load probe or a CommonJS package of the
   graph, consults those, though ESM `import` does not. npm and the probes
   run without `NODE_OPTIONS` and `NODE_PATH`, so a flag such as
   `--use-system-ca` set there does not reach them; supply a custom CA with
   `NODE_EXTRA_CA_CERTS`, which they keep.
3. If a platform fails, its report records `ok: false`. Leave the channel tag
   where it is and delete that run's `docs/qualification/<version>/` folder
   from the working tree, not only from the commit: the gate checks every
   folder that exists, so a failed report left on disk fails `npm run check`
   in that checkout. Then fix the cause outside the release (a sibling or
   registry problem) and run step 2 again, or withdraw the version (see
   [Abort](#abort)) and cut a new one.
4. Once both platforms passed, copy their folders into one
   `docs/qualification/<version>/` (their `tuple.json` files are identical,
   so keep one), holding `tuple.json`, the linux-x64 reports and the
   win32-x64 reports.
5. On the dev branch, read the full Git head of each **exact** published
   sibling version from the current row in `docs/compatibility.v1.csv` with
   `npm view svelte-realtime@<realtime_version> gitHead` and
   `npm view svelte-adapter-uws-extensions@<extensions_version> gitHead`.
   Registry `gitHead` exists only when the sibling was published from its clean
   Git checkout rather than from a prepacked tarball file; if a newly published
   sibling's metadata has not appeared yet, wait for it to propagate, and if it
   was published from a tarball, publish a replacement version from its clean
   Git checkout. Set the row's `realtime_head` and `extensions_head` to those
   values, update `REALTIME_REF` and `EXTENSIONS_REF` in
   `.github/workflows/cross-repo-heads.yml`, and update the matching literals
   in `test/compatibility-contract.test.js`. Commit any changes together on
   dev. The release tag and published package keep their frozen contents.
6. In the `dev` checkout holding the combined `docs/qualification/<version>/`
   folder from step 4 (after committing step 5), run
   `node scripts/check-compatibility.js --registry`. It holds the combined
   folder to the tuple and artifacts the registry serves, verifies sibling
   `gitHead` entries via `trainHeadErrors`, and holds every `withdrawn.json`
   to a version that exists and is deprecated, so a bad folder or mismatched
   head from this or an earlier release stops the tag move.
7. Move the channel tag only after step 6 passed:
   `npm dist-tag add svelte-adapter-uws@<version> <channel>`.
8. Commit the folder in the next dev commit. Once the release manifest lists
   a published version that declares `installTuple` and the checkout's
   version has moved past it, `node scripts/check-compatibility.js` requires
   that folder: a `tuple.json` for the version and passing reports for both
   linux-x64 and win32-x64, for every tested SvelteKit version, each showing
   that exact tuple installed with strict peers, a clean graph, the native
   addon loaded and every export imported, or the `withdrawn.json` of a
   version that never became installable (see [Abort](#abort)). Every folder
   under `docs/qualification/` is checked, and `--registry` additionally
   holds each one to the tuple and artifacts the registry serves. Nothing is
   required before such a release is published.

The requirement starts at `TUPLE_FIELD_SINCE` in `scripts/install-tuple.js`
(0.6.0-next.97, the first release that declares `installTuple`), so it covers
the 0.6 train and every later release; no 0.5.x release is ever required on
this line. If main adopts `installTuple` for a 0.5.x release, port the gate
there with `TUPLE_FIELD_SINCE` set to that first 0.5.x release and qualify and
commit each later 0.5.x release on main the same way. A checkout only
requires releases older than itself, so main is not asked for the 0.6
prereleases the release manifest lists. Until main declares the field, a
0.5.x release that moves `latest` needs an `installTuple.published` record
before the tag moves.

The `qualify-install-tuple` workflow does step 2 on GitHub-hosted Linux and
Windows runners when started by hand with the version; it holds contents read
only, publishes nothing, moves no dist-tag, and retains the reports of the
validated version's folder as an artifact per platform to combine, check and
commit as in steps 4 to 8.

### Gates and qualification

`node scripts/check-compatibility.js` (part of `npm run check`) refuses a
tuple whose siblings disagree with the train row, cross trains or stability,
or are not exact; a range where an exact version belongs; a `requires` range
that is not the adapter's own declaration, spelled the same way apart from
spacing and the order of `||` alternatives; a prerequisite the adapter
declares no valid range for; `tested`
versions outside `requires` or outside what the gate builds, or a built
version inside `requires` left out of `tested`; a peer graph that does
not close against workspace siblings at those exact versions; a record without
a published adapter identity in the release manifest, dated in the future or
before that publication, or whose reports do not show the record's exact tuple
installed with strict peers, a clean `npm ls --all`, the native addon loaded
and every export imported, for every tested SvelteKit version.

`node scripts/check-compatibility.js --registry` runs the registry half in the
release workflow before the tarball is retained: once the siblings this
release names are published, they must close the graph with it; every record
must match what the registry serves; and both dist-tags must resolve to a
complete tuple.

`node scripts/qualify-install-tuple.js --adapter <version>` (or
`--channel latest|next`) installs a tuple from the registry into a fresh
project per tested SvelteKit version and writes the report a record cites;
run it on each platform a record claims, then commit the reports and the
record together.
