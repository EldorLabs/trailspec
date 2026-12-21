# Releasing Trailspec to npm

For maintainers. The package is `@eldorlabs/trailspec` (public, scoped). Nothing here publishes by itself:
the last step is a tag you push on purpose.

## Once

1. The npm organization `eldorlabs` must exist and you must be a member with publish rights
   (`npm org ls eldorlabs`). Turn on two-factor authentication for the account.
2. Create a **granular access token** on npmjs.com limited to the `@eldorlabs` scope with read and write on
   packages, and save it as the repository secret `NPM_TOKEN` (GitHub: Settings, Secrets and variables, Actions).
   Never commit a token. Prefer a short expiry and rotate it.

## Each release

1. Pick the version (semantic versioning; before 1.0 a minor bump may include breaking changes).
2. Update **three places together**: `package.json` `version`, `src/core/version.ts` `VERSION` (a test fails if they
   differ) and the `CHANGELOG.md` heading (`## [Não lançado]` becomes `## [x.y.z] - YYYY-MM-DD`).
3. `npm run typecheck && npm test` must be green; `npm pack --dry-run` shows what ships (a test checks that tests,
   sources and the contributor skill are NOT in it).
4. Smoke test the tarball the way a user gets it:
   ```bash
   npm pack --pack-destination /tmp/pack
   cd $(mktemp -d) && npm init -y && npm i /tmp/pack/eldorlabs-trailspec-x.y.z.tgz
   npx trailspec --version && npx trailspec --help
   ```
5. Commit, then tag and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. The `Release` workflow checks that
   the tag equals `package.json`, runs the tests and runs `npm publish --provenance --access public`.
6. After it is live (`npm view @eldorlabs/trailspec version`), change the README and USER-GUIDE install section
   from "build from source" to `npm install -g @eldorlabs/trailspec`, and create the GitHub release notes from the
   changelog.

A published version cannot be replaced: fix forward with a new patch version (`npm deprecate` the bad one).

## Manual publish (without the workflow)

```bash
npm login                      # your own account, with 2FA
npm publish --access public    # prepublishOnly runs the whole test suite first
```

## Licensing note

The license field is `SEE LICENSE IN LICENSE` because the Trailspec License (MIT + Attribution) is not an SPDX
identifier. Some license scanners will flag it as "custom": that is expected, and `LICENSE` ships in the package.
