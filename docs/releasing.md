# Releasing

## Prerelease publication

The dev branch publishes prereleases to `next`. Main publishes stable versions
to `latest`. The package's `publishConfig.tag` selects the channel for a plain
`npm publish` from the checkout.

Use the local packages together before publishing. In each consuming checkout,
`npm run siblings` installs tarballs of the local commits. Run the tests on
those packages, including the SvelteKit 2 and 3 fixtures. Use `npm ci` to
return to the registry dependencies.

Update the package version, lockfiles and [changelog](../CHANGELOG.md). Run
`npm test`, `npm run check:publish` and `npm publish --dry-run` from the adapter
root. Publish the adapter before packages that require its new exports.

## Install tuples

The package's `installTuple` describes its own wire revision, Node and peer
ranges and tested SvelteKit versions. Its optional dependency names the
upstream uWebSockets.js archive. Check the installed versions with
`npm ls svelte-adapter-uws svelte-realtime svelte-adapter-uws-extensions`
and run `npm exec -- svelte-adapter-uws-preflight` on the deployment host.

## Abort

If an install, build or runtime test fails, stop publication. Restore the last
working application lockfile and deployment together. A published version
cannot be reused. Publish corrections under a new version.

## Trusted publication workflow

The optional tag-triggered `release.yml` workflow uses an annotated
`svelte-adapter-uws@<version>` tag. The verify job checks the tagged source,
tests the package and hashes the tarball. Only the publish job has OIDC
permission. It verifies the retained tarball before publishing to the
`candidate` tag. Configure the npm trusted publisher for the workflow and
the `npm-release` environment with required reviewers. There is no token fallback.
