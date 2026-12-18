// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/deferred-resolution-fixtures.test.ts
// Layer-2 YAML scenario runner for E12 deferred-resolution fixtures.
// Reads YAML scenarios from tests/lightbend/testdata/hocon/deferred-resolution/
// and runs them against the ts.hocon public API. A resolved success scenario's
// tree is compared with its Lightbend -expected.json from
// tests/lightbend/testdata/expected/deferred-resolution/ (else its expect.json).

import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import type { Scenario } from './_helpers/yaml-scenario.js'
import { executeOps, matchesCategory, originsOf, readLightbendJson, scenarioKeyProblems, successFailures } from './_helpers/deferred-resolution-runner.js'
import { gapVerdict, missingMessage, planGapCases, unpublishedTitle, warnIfStaleMarker } from './_helpers/known-gaps.js'
import { EXPECTED_DIR, guardFixtureDir } from './_helpers/fixture-group.js'
import type { FailureKind, KnownGap } from './_helpers/known-gaps.js'

// ── Paths ─────────────────────────────────────────────────────────────────────

const FIXTURE_DIR = new URL(
  './lightbend/testdata/hocon/deferred-resolution',
  import.meta.url
).pathname

/** Lightbend's expected output for the scenarios (xx.hocon expected/hocon/deferred-resolution/). */
const EXPECTED_DR_DIR = join(EXPECTED_DIR, 'deferred-resolution')

// ── Per-impl skip list ────────────────────────────────────────────────────────
// dr17: E11 package-include (shipped in v1.4.0). The YAML scenario format has
// no way to supply a package resolver, so the YAML runner skips it; dr17 runs
// programmatically in tests/deferred-resolution.test.ts, and the include-package
// fixtures (ipk01-ipk14) in tests/conformance/include-package.test.ts.

const SKIP: Set<string> = new Set([
  'dr17-e11-package-include-deferred.yaml',
])

// ── Per-impl known gaps ───────────────────────────────────────────────────────
// Typed known gaps (tests/_helpers/known-gaps.ts): a listed scenario must fail
// with exactly the checks its entry lists, each with its kind. Every other
// check (a step error, isResolved, the runner's key check) runs as usual. A
// gap whose scenario is not in the corpus yet is reported as a skipped test.

// The typed number getters on a number string (o3co/xx.hocon#172, dr62–dr72).
// ts reads expectInt and expectDouble with getNumber, and the decode path with
// z.number().int() / z.number().
const numberReaders = (key: 'expectInt' | 'expectDouble', getter: FailureKind, schema: FailureKind) => [
  { check: `a ${key} via getNumber`, kind: getter },
  { check: `a ${key} via zod z.number()${key === 'expectInt' ? '.int()' : ''}`, kind: schema },
]

// ≤ U+0020 padding around the number: Lightbend trims it; ts's getNumber and
// the zod coercion do not read the string as a number.
const XX171_PADDING: KnownGap = {
  reason: 'pending o3co/xx.hocon#171: padding of code points <= U+0020 around a number string (Lightbend trims it)',
  failures: [...numberReaders('expectInt', 'threw', 'threw'), ...numberReaders('expectDouble', 'threw', 'threw')],
}

// "1.5" through the integer getter: Lightbend truncates it to 1; ts has no
// integer getter (getNumber gives 1.5) and z.number().int() rejects it.
const XX171_FRACTION: KnownGap = {
  reason: 'pending o3co/xx.hocon#171: the integer getter on "1.5" (Lightbend truncates it to 1)',
  failures: numberReaders('expectInt', 'wrong-value', 'threw'),
}

const KNOWN_GAPS: ReadonlyMap<string, KnownGap> = new Map([
  ['dr63-number-string-trailing-space.yaml', XX171_PADDING],
  ['dr64-number-string-trailing-tab.yaml', XX171_PADDING],
  ['dr65-number-string-leading-space.yaml', XX171_PADDING],
  ['dr66-number-string-trailing-space-int.yaml', XX171_PADDING],
  ['dr72-number-string-fraction.yaml', XX171_FRACTION],
])

// ── Main fixture runner ───────────────────────────────────────────────────────

describe('deferred-resolution YAML fixtures: the fetch', () => {
  guardFixtureDir('deferred-resolution', FIXTURE_DIR, f => f.endsWith('.yaml'))
  guardFixtureDir('expected/deferred-resolution', EXPECTED_DR_DIR, f => f.endsWith('-expected.json'))
})

if (existsSync(FIXTURE_DIR)) {
  const entries = readdirSync(FIXTURE_DIR).sort().filter(f => f.endsWith('.yaml'))
  const { run, unpublished, missing } = planGapCases(entries, KNOWN_GAPS)

  describe('deferred-resolution YAML fixtures', () => {
    for (const { name, gap } of unpublished) it.skip(unpublishedTitle(name, gap), () => {})
    for (const { name, gap } of missing) it(name, () => expect.fail(missingMessage(name, gap)))

    for (const { name: filename, gap } of run) {
      const filePath = join(FIXTURE_DIR, filename)
      const raw = readFileSync(filePath, 'utf-8')
      const scenario = loadYaml(raw) as Scenario | null

      if (scenario === null) {
        // An empty file has nothing to run; a gap on it would go unreported.
        if (gap !== undefined) it(filename, () => expect.fail(`${filename}: a KNOWN_GAPS entry on an empty file`))
        continue
      }

      const testName = `${filename}: ${scenario.description}`

      if (SKIP.has(filename)) {
        if (gap !== undefined) it(filename, () => expect.fail(`${filename}: in both SKIP and KNOWN_GAPS`))
        it.skip(`${testName} (YAML runner has no package resolver; dr17 runs in deferred-resolution.test.ts)`, () => {})
        // Its keys are still checked: a skipped scenario does not hide one this runner does not know.
        it(`${filename}: keys known (scenario skipped)`, () => {
          expect(scenarioKeyProblems(scenario), 'keys this runner does not know').toEqual([])
        })
        continue
      }

      it(gap === undefined ? testName : `${testName} (known gap: see KNOWN_GAPS)`, () => {
        if (gap !== undefined) warnIfStaleMarker(filename, gap)
        // A key the runner does not know fails the scenario, not skips it.
        expect(scenarioKeyProblems(scenario), 'keys this runner does not know').toEqual([])
        if (gap !== undefined) {
          expect(scenario.expect.outcome, 'a KNOWN_GAPS entry must be a success scenario').toBe('success')
        }
        const { result, errorAt, error } = executeOps(scenario.build, scenario.sources)

        if (scenario.expect.outcome === 'error') {
          // Must have errored somewhere
          expect(error, `Expected an error but succeeded`).not.toBeNull()

          // Every pinned error names its category, and it is compared.
          expect(scenario.expect.errorCategory, 'an error scenario must name its errorCategory').toBeDefined()
          expect(
            matchesCategory(error, scenario.expect.errorCategory!, originsOf(scenario.sources)),
            `Expected error category ${scenario.expect.errorCategory}, got ${String(error)}`
          ).toBe(true)

          if (scenario.expect.errorAt !== undefined) {
            expect(errorAt).toBe(scenario.expect.errorAt)
          }

          if (scenario.expect.errorContains !== undefined) {
            const msg = error instanceof Error ? error.message : String(error)
            expect(msg).toContain(scenario.expect.errorContains)
          }
          return
        }

        // outcome === 'success'
        expect(scenario.expect.outcome, 'outcome must be success or error').toBe('success')
        expect(error, `Unexpected error: ${String(error)}`).toBeNull()

        if (scenario.expect.isResolved !== undefined) {
          expect(result.isResolved()).toBe(scenario.expect.isResolved)
        }

        const verdict = gapVerdict(gap, successFailures(result, scenario, readLightbendJson(EXPECTED_DR_DIR, filename)))
        if (verdict !== undefined) expect.fail(verdict)
      })
    }
  })
}
