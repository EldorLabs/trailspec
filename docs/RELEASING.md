# Releasing Trailspec

For maintainers. The package is **`@eldorlabs-oss/trailspec`** on the npm registry (public, scoped to the `eldorlabs-oss`
organization) and each release also attaches the tarball to a GitHub release. Nothing here publishes by itself: the
last step is a tag you push on purpose.

```bash
npm install -g @eldorlabs-oss/trailspec
```

## Once

1. The npm organization `eldorlabs-oss` (free plan, public packages) and your account as a member with publish
   rights (`npm org ls eldorlabs-oss`). Two-factor authentication by authenticator app, not by e-mail, and a
   verified e-mail address.
2. On npmjs.com create a **granular access token** with read and write permission on the **scope** `@eldorlabs-oss`
   (not on a single package: a per-package token needs the package to exist, a scope token can create it), a short
   expiry, and save it as the repository secret `NPM_TOKEN` (GitHub: Settings, Secrets and variables, Actions).
   Never commit a token. Without the secret the workflow still creates the GitHub release but skips npm.
3. The first version can go out through the pipeline (push the tag, below). If the token is refused, fall back to
   the manual first publish at the end of this page.
4. Afterwards switch to **trusted publishing**: on the package's settings page at npmjs.com authorize the
   repository `EldorLabs/trailspec` and the workflow `release.yml`; GitHub then publishes through OIDC and you can
   delete `NPM_TOKEN`. (It can only be configured once the package exists.)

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
   cd $(mktemp -d) && npm init -y && npm i /tmp/pack/eldorlabs-oss-trailspec-x.y.z.tgz
   npx trailspec --version && npx trailspec --help
   ```
5. Commit and push `main`, then tag and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. The `Release`
   workflow checks that the tag equals `package.json`, runs typecheck and tests, publishes to npm with provenance
   (when `NPM_TOKEN` is set) and creates the GitHub release with `eldorlabs-oss-trailspec-X.Y.Z.tgz`.
6. Check `npm view @eldorlabs-oss/trailspec version` and run `npm install -g @eldorlabs-oss/trailspec` on a clean machine.

A published npm version cannot be replaced: fix forward with a new patch version and `npm deprecate` the bad one.

## Manual publish (fallback)

```bash
npm login                 # the account that is a member of the eldorlabs-oss organization, with 2FA
npm publish --dry-run     # review the file list
npm publish               # prepublishOnly runs the whole test suite first; publishConfig makes it public
```

## Licensing note

The license field is `SEE LICENSE IN LICENSE` because the Trailspec License (MIT + Attribution) is not an SPDX
identifier. Some license scanners will flag it as "custom": that is expected, and `LICENSE` ships in the package.
