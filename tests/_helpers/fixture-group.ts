// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/_helpers/fixture-group.ts
// Directory-enumerating runners for the xx.hocon fixture groups that
// `make testdata` fetches into tests/lightbend/testdata/ (xx.hocon is the single
// source; nothing there is tracked).
//
// A group runner reads every fixture in the group's directory, so a fixture
// xx.hocon adds runs here as soon as it is fetched:
// - a fixture with a `.error` or `-expected.json` sidecar is checked against
//   it: an error must be of the sidecar's category (tests/_helpers/error-category.ts);
// - ts-specific assertions are overrides keyed by fixture ID, run on top of
//   the sidecar check (or in its place, for a group without sidecars);
// - a fixture with neither a sidecar nor an override fails: nothing checks it;
// - an override that names no fixture in the group fails;
// - a fixture that fails is a typed known gap (known-gaps.ts) or a failure.
// The group's directory missing or empty fails too (guardFixtureDir), so a
// broken fetch cannot pass silently.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { expect, it } from 'vitest'
import { categoryOf, sidecarCategory } from './error-category.js'
import { gapVerdict, missingMessage, planGapCases, unpublishedTitle, warnIfStaleMarker } from './known-gaps.js'
import type { Failure, KnownGap } from './known-gaps.js'

/** xx.hocon testdata/hocon/, as `make testdata` fetches it. */
export const HOCON_DIR = fileURLToPath(new URL('../lightbend/testdata/hocon/', import.meta.url))
/** xx.hocon expected/hocon/. */
export const EXPECTED_DIR = fileURLToPath(new URL('../lightbend/testdata/expected/', import.meta.url))

/** How a runner registers its tests: vitest's `it` (a test can pass its own). */
export interface Registrar {
  test(title: string, fn: () => void): void
  skip(title: string): void
}

export const vitestRegistrar: Registrar = {
  test: (title, fn) => it(title, fn),
  skip: title => it.skip(title, () => {}),
}

/**
 * Register a test that fails unless `dir` exists and holds at least one entry
 * `keep` accepts: a group whose fetch broke must not pass by running nothing.
 */
export function guardFixtureDir(
  label: string,
  dir: string,
  keep: (entry: string) => boolean = () => true,
  reg: Registrar = vitestRegistrar,
): void {
  reg.test(`${label}: fixture directory fetched and not empty (make testdata)`, () => {
    expect(existsSync(dir) && statSync(dir).isDirectory(), `${dir} is missing; run \`make testdata\``).toBe(true)
    expect(readdirSync(dir).filter(keep).length, `${dir} holds no fixture`).toBeGreaterThan(0)
  })
}

export type Sidecar = 'error' | 'json' | 'none'

export interface Fixture {
  /** The file name without its extension: the key for gaps and overrides. */
  readonly id: string
  readonly file: string
  readonly path: string
  readonly dir: string
  readonly sidecar: Sidecar
  /** The fixture's text. */
  text(): string
  /** The parsed `-expected.json` (only for `sidecar: 'json'`). */
  expectedJson(): unknown
  /**
   * The error category the sidecar names (only for `sidecar: 'error'`); throws
   * when it names none, a fault of the fixture.
   */
  expectedCategory(): string
}

export interface ListOptions {
  /** The extensions that make a fixture (default `.conf`). */
  readonly ext?: readonly string[]
  /** Leave out files that are not fixtures of their own (an include target). */
  readonly skipFile?: (file: string) => boolean
  /**
   * Only files with a sidecar are fixtures; the others are inputs they read
   * (the Lightbend root mirror, where xx.hocon generates expectations for some
   * files and keeps the rest as include targets).
   */
  readonly sidecarOnly?: boolean
  /** Read the group from these directories instead of the fetched ones. */
  readonly roots?: { readonly hocon: string; readonly expected: string }
}

/** The fixtures in a group (`[]` when the directory is missing). */
export function listFixtures(group: string, options: ListOptions = {}): Fixture[] {
  const dir = join(options.roots?.hocon ?? HOCON_DIR, group)
  const expectedDir = join(options.roots?.expected ?? EXPECTED_DIR, group)
  if (!existsSync(dir)) return []
  const exts = options.ext ?? ['.conf']
  return readdirSync(dir)
    .filter(file => exts.some(e => file.endsWith(e)) && statSync(join(dir, file)).isFile())
    .filter(file => !(options.skipFile?.(file) ?? false))
    .sort()
    .map(file => {
      const id = file.slice(0, file.lastIndexOf('.'))
      const jsonPath = join(expectedDir, `${id}-expected.json`)
      // `.error`, or `-expected-error.json` (the Lightbend generator's spelling
      // in the root mirror and subst-tokenize/).
      const isError = existsSync(join(expectedDir, `${id}.error`)) || existsSync(join(expectedDir, `${id}-expected-error.json`))
      const sidecar: Sidecar = isError ? 'error' : existsSync(jsonPath) ? 'json' : 'none'
      const path = join(dir, file)
      return {
        id,
        file,
        path,
        dir,
        sidecar,
        text: () => readFileSync(path, 'utf-8'),
        expectedJson: () => JSON.parse(readFileSync(jsonPath, 'utf-8')) as unknown,
        expectedCategory: () => sidecarCategory(expectedDir, id),
      }
    })
    .filter(f => !(options.sidecarOnly === true && f.sidecar === 'none'))
}

// The value with every object made a plain one, so a null-prototype object (the
// properties parser builds those) compares by its entries, as toEqual does.
function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plain)
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))
  }
  return v
}

const describeError = (e: unknown): string => (e instanceof Error ? `${e.constructor.name}: ${e.message}` : String(e))

/**
 * The failures of a fixture against its sidecar: with `.error`, `read` must
 * raise an error of the sidecar's category; with `-expected.json`, `read` must
 * give a value deep-equal to it. `read` parses the fixture and returns its
 * value. `category` maps an error to its category (default: the one mapping,
 * error-category.ts). A wrong category's check names both categories, so a
 * known gap holds for exactly that pair. A sidecar without a category throws
 * before `read` runs: a fault of the fixture, which no gap accepts.
 */
export function sidecarFailures(
  fixture: Fixture,
  read: () => unknown,
  category: (e: unknown) => string | undefined = categoryOf,
): Failure[] {
  if (fixture.sidecar === 'none') return []
  const want = fixture.sidecar === 'error' ? fixture.expectedCategory() : undefined
  let got: unknown
  try {
    got = read()
  } catch (e) {
    if (want !== undefined) {
      const have = category(e)
      return have === want
        ? []
        : [{ check: `parse (want ${want}, got ${have ?? 'no category'})`, kind: 'wrong-error', detail: describeError(e) }]
    }
    return [{ check: 'parse', kind: 'threw', detail: describeError(e) }]
  }
  if (fixture.sidecar === 'error') {
    return [{ check: 'parse', kind: 'no-error', detail: `parsed to ${JSON.stringify(got)}` }]
  }
  const wantJson = fixture.expectedJson()
  return isDeepStrictEqual(plain(got), plain(wantJson))
    ? []
    : [{ check: 'parse', kind: 'wrong-value', detail: `want ${JSON.stringify(wantJson)}, got ${JSON.stringify(got)}` }]
}

export interface GroupRun {
  /** The group's directory under testdata/hocon/ (for messages). */
  readonly group: string
  /** The name tests use for the group (default: `group`). */
  readonly label?: string
  /** The directories the guards check (default: the group's fetched ones). */
  readonly dir?: string
  readonly expectedDir?: string
  /**
   * Whether the group has sidecars: then its expected/ directory is guarded
   * too (default true; false for a group whose assertions are all overrides).
   */
  readonly sidecars?: boolean
  /** The fewest fixtures the group may have (default 1). */
  readonly minFixtures?: number
  readonly fixtures: readonly Fixture[]
  /** The sidecar check of one fixture (not called for `sidecar: 'none'`). */
  readonly check: (fixture: Fixture) => Failure[]
  /** ts-specific assertions, keyed by fixture ID. */
  readonly overrides?: Readonly<Record<string, (fixture: Fixture) => void>>
  /** Fixtures ts.hocon does not run, keyed by ID, with the reason. */
  readonly notRun?: Readonly<Record<string, string>>
  readonly gaps?: ReadonlyMap<string, KnownGap>
  /** The test title of a fixture. */
  readonly title?: (fixture: Fixture) => string
}

/**
 * Register the group's tests (call inside a describe): the directory guard,
 * then one test per fixture, as the file header describes.
 */
export function runFixtureGroup(run: GroupRun, reg: Registrar = vitestRegistrar): void {
  const { group, fixtures } = run
  const label = run.label ?? group
  const overrides = run.overrides ?? {}
  const notRun = run.notRun ?? {}
  const gaps = run.gaps ?? new Map<string, KnownGap>()
  guardFixtureDir(label, run.dir ?? join(HOCON_DIR, group), undefined, reg)
  if (run.sidecars ?? true) guardFixtureDir(`expected/${label}`, run.expectedDir ?? join(EXPECTED_DIR, group), undefined, reg)
  const min = run.minFixtures ?? 1
  // The directory holding files is not enough: the filters may leave none.
  reg.test(`${label}: found at least ${min} fixture${min === 1 ? '' : 's'}`, () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(min)
  })

  const ids = new Set(fixtures.map(f => f.id))
  const unknown = [...Object.keys(overrides), ...Object.keys(notRun)].filter(id => !ids.has(id))
  reg.test(`${label}: every override and not-run entry names a fixture`, () => {
    expect(unknown, 'entries for fixtures the group does not have').toEqual([])
  })

  const { run: cases, unpublished, missing } = planGapCases(
    fixtures.map(f => f.id),
    gaps,
  )
  for (const { name, gap } of unpublished) reg.skip(unpublishedTitle(name, gap))
  for (const { name, gap } of missing) reg.test(name, () => expect.fail(missingMessage(name, gap)))

  const byId = new Map(fixtures.map(f => [f.id, f]))
  for (const { name, gap } of cases) {
    const fixture = byId.get(name)!
    const reason = notRun[name]
    if (reason !== undefined) {
      reg.skip(`${fixture.file} (not run: ${reason})`)
      continue
    }
    const override = overrides[name]
    const base = run.title?.(fixture) ?? defaultTitle(fixture, override !== undefined)
    reg.test(gap === undefined ? base : `${base} (known gap: see KNOWN_GAPS)`, () => {
      if (gap !== undefined) warnIfStaleMarker(name, gap)
      if (fixture.sidecar === 'none' && override === undefined) {
        expect.fail(`${fixture.file}: no .error or -expected.json sidecar and no ts assertion — nothing checks it`)
      }
      const failures = fixture.sidecar === 'none' ? [] : run.check(fixture)
      const verdict = gapVerdict(gap, failures)
      if (verdict !== undefined) expect.fail(verdict)
      override?.(fixture)
    })
  }
}

function defaultTitle(fixture: Fixture, override: boolean): string {
  const what =
    fixture.sidecar === 'error' ? 'rejected (.error sidecar)' : fixture.sidecar === 'json' ? 'matches -expected.json' : 'ts assertion'
  return `${fixture.file}: ${what}${override && fixture.sidecar !== 'none' ? ' + ts assertion' : ''}`
}
