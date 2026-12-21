# Releasing Trailspec

For maintainers. Releases go to **GitHub Releases** as an installable package; publishing to the npm registry is
optional and kept for when the npm account is available. Nothing here publishes by itself: the last step is a tag
you push on purpose.

Users install with (no registry account or token):

```bash
npm install -g https://github.com/EldorLabs/trailspec/releases/latest/download/eldorlabs-trailspec.tgz
```

## Each release

1. Pick the version (semantic versioning; before 1.0 a minor bump may include breaking changes).
2. Update **three places together**: `package.json` `version`, `src/core/version.ts` `VERSION` (a test fails if they
   differ) and the `CHANGELOG.md` heading (`## [Não lançado]` becomes `## [x.y.z] - YYYY-MM-DD`; the release notes are
   taken from that section).
3. `npm run typecheck && npm test` must be green; `npm pack --dry-run` shows what ships (a test checks that tests,
   sources and the contributor skill are NOT in it).
4. Smoke test the tarball the way a user gets it:
   ```bash
   npm pack --pack-destination /tmp/pack
   cd $(mktemp -d) && npm init -y && npm i /tmp/pack/eldorlabs-trailspec-x.y.z.tgz
   npx trailspec --version && npx trailspec --help
   ```
5. Commit and push `main`, then tag and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. The `Release`
   workflow checks that the tag equals `package.json`, runs typecheck and tests, packs the tarball and creates the
   GitHub release with two files: `eldorlabs-trailspec-X.Y.Z.tgz` (pinnable) and `eldorlabs-trailspec.tgz` (stable
   name, used by `releases/latest/download/...`). It needs no secrets: it uses the `GITHUB_TOKEN`.
6. Check the release page and run the install command above on a clean machine.

A release cannot be un-published cleanly: fix forward with a new patch version and mark the bad release as a
pre-release or delete it from the releases page.

## Later: the npm registry (optional)

The package is `@eldorlabs/trailspec` (public, scoped). When the npm account works:

1. The npm organization `eldorlabs` must exist and you must be a member with publish rights (`npm org ls eldorlabs`),
   with two-factor authentication on.
2. Either `npm login` and `npm publish --access public` (`prepublishOnly` runs the whole test suite first), or create a
   **granular access token** limited to the `@eldorlabs` scope, save it as the repository secret `NPM_TOKEN` and run the
   **Publish to npm (manual)** workflow from the Actions tab. Never commit a token.
3. After it is live (`npm view @eldorlabs/trailspec version`), add `npm install -g @eldorlabs/trailspec` to the
   README and USER-GUIDE install sections.

## Licensing note

The license field is `SEE LICENSE IN LICENSE` because the Trailspec License (MIT + Attribution) is not an SPDX
identifier. Some license scanners will flag it as "custom": that is expected, and `LICENSE` ships in the package.
