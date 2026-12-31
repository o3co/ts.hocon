# Contributing to ts.hocon

Thank you for your interest in contributing!

## Reporting Bugs

Please open a [GitHub Issue](https://github.com/o3co/ts.hocon/issues) and include:

- Node.js version (`node --version`)
- @o3co/ts.hocon version
- A minimal reproducing HOCON snippet
- Expected vs. actual behavior

## Proposing Features

Open an issue first to discuss the proposal before sending a PR. This avoids wasted effort if the direction doesn't fit the project scope.

## Development Setup

```bash
git clone https://github.com/o3co/ts.hocon.git
cd ts.hocon
pnpm install
make testdata   # fetch the shared conformance fixtures from o3co/xx.hocon
pnpm test
```

`make testdata` downloads the fixtures and expected values the Lightbend,
deferred-resolution, emitter round-trip, model-corpora and other conformance
suites read (into `tests/lightbend/testdata/`, `tests/testdata/emitter-roundtrip/`
and `tests/testdata/model-corpora/`).
xx.hocon is the single source of these files: none of them is tracked here,
and each suite fails when its fixture directory is missing or empty. Run it
once after cloning and again when xx.hocon changes (it is a no-op when the
local copy is current).

## Running Tests

```bash
# All tests
pnpm test

# Watch mode
pnpm test:watch

# With coverage
pnpm coverage

# Type check only
pnpm typecheck

# Lightbend spec compliance suite (needs `make testdata`)
pnpm vitest run tests/lightbend/

# Build, then load and use every entrypoint from dist/ under require() and import()
pnpm smoke
```

`pnpm smoke` checks the built package, which `pnpm test` (run against `src/`)
cannot see: every export loads and works in both module systems, declares its
own types, shares the root's classes (`instanceof`), and the CJS output names no
`__filename` / `__dirname` / `import.meta`. CI runs it on every pull request
and push to develop / main, and before each release.

The Test workflow also runs nightly on `develop` (schedule), so a change to
xx.hocon `main` that breaks this package shows up within a day. GitHub disables
scheduled workflows after 60 days without repository activity; if the nightly
stops, re-enable it in the Actions tab.

## Code Style

- TypeScript strict mode throughout — no `any` unless unavoidable
- Keep public API consistent with the existing throwing / `undefined`-return dual pattern
- New features must include tests
- Internal modules (`src/internal/`) are not part of the public API

## Submitting a Pull Request

1. Fork the repository and create a branch from `develop`
2. Write tests for your change
3. Ensure `pnpm test`, `pnpm typecheck` and `pnpm smoke` pass
4. Open a PR against `develop` with a clear description of what and why

## Releasing

**The tag is the version.** `package.json` stays at `0.0.0-snapshot` on
`develop`; the release workflow writes the real version from the tag before it
publishes. Do not bump `package.json` in a PR — a release-prep PR that pre-sets
it is what broke the v1.4.0 publish, and while the workflow now skips the bump
when the two already agree, the manifest is still not where a version is
decided.

Releasing is therefore just a tag on a merged commit:

```bash
git checkout develop && git pull
git tag v1.4.0
git push origin v1.4.0
```

CI (`.github/workflows/release.yml`) then runs three jobs. `test` fetches the
test data (`make testdata`), type-checks and runs the tests. `build` sets the
version from the tag, builds, runs the entrypoint smoke gate, packs, and
extracts the matching `## [1.4.0]` section of `CHANGELOG.md`. When both pass,
`publish` creates the GitHub Release and only then publishes the packed file to
npm. Only `publish` has the rights to do so, and it installs and builds nothing. Any failure before the publish step stops the release with
nothing published — so the CHANGELOG section has to exist and be committed
*before* the tag is pushed.

> **Do not** run `pnpm publish` locally — CI handles it, and npm does not allow
> republishing a version.

### GitHub Packages

A project can take the whole `@o3co` scope from GitHub Packages, and then has no
fallback to npm for it. For such a project a maintainer copies a version npm
already holds, by hand, one at a time:

```bash
gh workflow run github-packages.yml --repo o3co/ts.hocon -f version=1.14.5
```

The workflow (`.github/workflows/github-packages.yml`) takes the file from npm,
holds it to the integrity npm gives, and publishes that same file, so a lockfile
made against either registry holds the same bytes. It builds nothing. `latest`
moves there only when the version is npm's `latest`; an older one is tagged
`older`.

## License

By contributing, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE).
