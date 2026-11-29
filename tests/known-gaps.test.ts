// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/known-gaps.test.ts
// The typed known-gap mechanism (tests/_helpers/known-gaps.ts) and the
// deferred-resolution runner's key check, on synthetic fixtures: a gap whose
// fixture is absent is "not yet published" (neither a pass nor a fail), and
// becomes an ordinary typed gap once the fixture is there.

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import type { Scenario } from './_helpers/yaml-scenario.js'
import { executeOps, scenarioKeyProblems, successFailures } from './_helpers/deferred-resolution-runner.js'
import { gapVerdict, missingMessage, planGapCases, unpublishedTitle } from './_helpers/known-gaps.js'
import type { Failure, KnownGap } from './_helpers/known-gaps.js'

// A number string read with the typed number getters, as dr62–dr72 do.
const numberScenario = (value: string): string => `
description: synthetic number-string scenario
sources:
  receiver:
    parseString: |
      a = ${JSON.stringify(value)}
build:
  - { op: take, source: receiver, as: r0 }
  - { op: resolve, this: r0, allowUnresolved: false, useSystemEnvironment: false, as: result }
expect:
  outcome: success
  isResolved: true
  getter:
    - { path: "a", expectInt: 1 }
    - { path: "a", expectDouble: 1.0 }
`

const GAPPED = 'dr99-synthetic-padding.yaml'
const OTHER = 'dr98-synthetic-plain.yaml'

const PADDING_GAP: KnownGap = {
  reason: 'synthetic: padding around a number string',
  failures: [
    { check: 'a expectInt via getNumber', kind: 'threw' },
    { check: 'a expectInt via zod z.number().int()', kind: 'threw' },
    { check: 'a expectDouble via getNumber', kind: 'threw' },
    { check: 'a expectDouble via zod z.number()', kind: 'threw' },
  ],
  fixtureFrom: 'o3co/xx.hocon#999',
}

/** What the deferred-resolution runner decides for each scenario in `dir`. */
function runDir(dir: string, gaps: ReadonlyMap<string, KnownGap>) {
  const names = readdirSync(dir).filter(f => f.endsWith('.yaml')).sort()
  const { run, unpublished, missing } = planGapCases(names, gaps)
  expect(missing).toEqual([])
  const verdicts = run.map(({ name, gap }) => {
    const scenario = loadYaml(readFileSync(join(dir, name), 'utf-8')) as Scenario
    expect(scenarioKeyProblems(scenario)).toEqual([])
    const { result, error } = executeOps(scenario.build, scenario.sources)
    expect(error).toBeNull()
    return { name, verdict: gapVerdict(gap, successFailures(result, scenario)) }
  })
  return { verdicts, unpublished }
}

describe('gapVerdict', () => {
  const f = (check: string, kind: Failure['kind']): Failure => ({ check, kind, detail: 'd' })
  const gap: KnownGap = { reason: 'r', failures: [{ check: 'parse', kind: 'no-error' }] }

  it('no gap: passes with no failures, fails with any', () => {
    expect(gapVerdict(undefined, [])).toBeUndefined()
    expect(gapVerdict(undefined, [f('parse', 'no-error')])).toMatch(/failed checks/)
  })

  it('a gap holds when the failures are exactly the listed ones', () => {
    expect(gapVerdict(gap, [f('parse', 'no-error')])).toBeUndefined()
  })

  it('a gap whose fixture passes fails loudly', () => {
    expect(gapVerdict(gap, [])).toMatch(/listed as a known gap but passes — remove the entry \(r\)/)
  })

  it('a failure of another kind fails', () => {
    expect(gapVerdict(gap, [f('parse', 'wrong-error')])).toMatch(/not listed: parse: wrong-error[\s\S]*no longer fails — remove it: parse: no-error/)
  })

  it('an unlisted failure next to the listed one fails', () => {
    expect(gapVerdict(gap, [f('parse', 'no-error'), f('json', 'wrong-value')])).toMatch(/not listed: json: wrong-value/)
  })

  it('failures are counted: a listed failure accounts for one occurrence', () => {
    expect(gapVerdict(gap, [f('parse', 'no-error'), f('parse', 'no-error')])).toMatch(/not listed: parse: no-error/)
    const twice: KnownGap = { reason: 'r', failures: [{ check: 'parse', kind: 'no-error' }, { check: 'parse', kind: 'no-error' }] }
    expect(gapVerdict(twice, [f('parse', 'no-error'), f('parse', 'no-error')])).toBeUndefined()
    expect(gapVerdict(twice, [f('parse', 'no-error')])).toMatch(/no longer fails — remove it: parse: no-error/)
  })

  it('a listed failure that closed fails', () => {
    const two: KnownGap = { reason: 'r', failures: [{ check: 'a', kind: 'threw' }, { check: 'b', kind: 'threw' }] }
    expect(gapVerdict(two, [f('a', 'threw')])).toMatch(/no longer fails — remove it: b: threw/)
  })
})

describe('a known gap in two states (synthetic deferred-resolution dir)', () => {
  let dir: string
  const gaps: ReadonlyMap<string, KnownGap> = new Map([[GAPPED, PADDING_GAP]])

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ts-hocon-known-gaps-'))
    writeFileSync(join(dir, OTHER), numberScenario('1.0'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('fixture absent: the gap is unpublished, not run, and the run is green', () => {
    const { verdicts, unpublished } = runDir(dir, gaps)
    expect(unpublished).toEqual([{ name: GAPPED, gap: PADDING_GAP }])
    expect(unpublishedTitle(GAPPED, PADDING_GAP)).toMatch(/fixture not yet published \(o3co\/xx.hocon#999; /)
    // Only the other scenario runs, with no gap, and it passes: nothing reads
    // the absent gap as passing.
    expect(verdicts).toEqual([{ name: OTHER, verdict: undefined }])
  })

  it('fixture present: the gap runs as a typed gap and holds', () => {
    writeFileSync(join(dir, GAPPED), numberScenario('1.0 '))
    const { verdicts, unpublished } = runDir(dir, gaps)
    expect(unpublished).toEqual([])
    expect(verdicts).toEqual([
      { name: OTHER, verdict: undefined },
      { name: GAPPED, verdict: undefined },
    ])
  })

  it('fixture present: a failure of another kind than listed fails', () => {
    writeFileSync(join(dir, GAPPED), numberScenario('1.0 '))
    const wrongKind: KnownGap = {
      ...PADDING_GAP,
      failures: PADDING_GAP.failures.map(x => ({ ...x, kind: 'wrong-value' as const })),
    }
    const { verdicts } = runDir(dir, new Map([[GAPPED, wrongKind]]))
    expect(verdicts[1]!.verdict).toMatch(/not listed: a expectInt via getNumber: threw/)
  })

  it('fixture present: a listed gap whose scenario passes fails loudly', () => {
    writeFileSync(join(dir, GAPPED), numberScenario('1.0'))
    const { verdicts } = runDir(dir, gaps)
    expect(verdicts[1]!.verdict).toMatch(/listed as a known gap but passes — remove the entry/)
  })

  it('an unpublished gap on a parse fixture (uf-style) is reported, not dropped', () => {
    const uf: KnownGap = {
      reason: 'synthetic uf',
      failures: [{ check: 'parse', kind: 'no-error' }],
      fixtureFrom: 'o3co/xx.hocon#999',
    }
    const { run, unpublished, missing } = planGapCases(['uf01-x', 'uf04-y'], new Map([['uf05-z', uf]]))
    expect(run.every(c => c.gap === undefined)).toBe(true)
    expect(unpublished).toEqual([{ name: 'uf05-z', gap: uf }])
    expect(missing).toEqual([])
    const present = planGapCases(['uf01-x', 'uf05-z'], new Map([['uf05-z', uf]]))
    expect(present.unpublished).toEqual([])
    expect(present.run.find(c => c.name === 'uf05-z')?.gap).toBe(uf)
  })
})

describe('an absent fixture whose gap names no PR', () => {
  it('is missing, not unpublished: a misspelt or removed fixture fails the run', () => {
    const gap: KnownGap = { reason: 'r', failures: [{ check: 'parse', kind: 'no-error' }] }
    const { run, unpublished, missing } = planGapCases(['uf05-colon-in-value'], new Map([['uf05-colon-in-values', gap]]))
    expect(run).toEqual([{ name: 'uf05-colon-in-value', gap: undefined }])
    expect(unpublished).toEqual([])
    expect(missing).toEqual([{ name: 'uf05-colon-in-values', gap }])
    expect(missingMessage('uf05-colon-in-values', gap)).toMatch(/fixture is absent, and the entry names no PR/)
  })
})

describe('the deferred-resolution runner rejects keys it does not know', () => {
  const base = (): Scenario => loadYaml(numberScenario('1.0')) as Scenario
  const withGetter = (g: Record<string, unknown>): Scenario => {
    const s = base()
    s.expect.getter = [g as never]
    return s
  }

  it('a scenario with known keys has no problems', () => {
    expect(scenarioKeyProblems(base())).toEqual([])
    expect(scenarioKeyProblems(withGetter({ path: 'a', probe: 'int', expectError: 'TypeError' }))).toEqual([])
    expect(scenarioKeyProblems(withGetter({ path: 'a', probe: 'double', expectError: 'TypeError' }))).toEqual([])
  })

  it('an unknown getter key fails', () => {
    expect(scenarioKeyProblems(withGetter({ path: 'a', expectLong: 1 }))).toEqual([
      'getter[0]: unknown getter key "expectLong"',
      'getter[0]: sets 0 expect… keys (), not exactly one',
    ])
    // Lightbend's runner knows expectObject; this one does not, so it fails.
    expect(scenarioKeyProblems(withGetter({ path: 'a', expectObject: {} }))).toContain(
      'getter[0]: unknown getter key "expectObject"',
    )
  })

  it('an unknown expectation key fails', () => {
    const s = base()
    ;(s.expect as unknown as Record<string, unknown>).warnings = []
    expect(scenarioKeyProblems(s)).toEqual(['unknown expect key "warnings"'])
  })

  it('an unknown scenario key, parseOptions key or op fails', () => {
    const s = base()
    ;(s as unknown as Record<string, unknown>).requires = ['x']
    ;(s.sources.receiver as { parseOptions?: unknown }).parseOptions = { resolveSubstitutions: false, strict: true }
    s.build.push({ op: 'merge' } as never)
    expect(scenarioKeyProblems(s)).toEqual([
      'unknown scenario key "requires"',
      'sources.receiver: unknown parseOptions key "strict"',
      'build[2]: unknown op "merge"',
    ])
    const { error } = executeOps(s.build, s.sources)
    expect(String(error)).toMatch(/Unknown op: merge/)
  })

  it('an unknown source key, or a source with neither or both of parseString and fromMap, fails', () => {
    const s = base()
    ;(s.sources as Record<string, unknown>).file = { parseFile: 'a.conf' }
    ;(s.sources as Record<string, unknown>).both = { parseString: 'a = 1', fromMap: { a: 1 } }
    expect(scenarioKeyProblems(s)).toEqual([
      'sources.file: unknown source key "parseFile"',
      'sources.file: sets neither of parseString and fromMap',
      'sources.both: sets both of parseString and fromMap',
    ])
  })

  it('more than one expect… key, or a bad probe, fails', () => {
    expect(scenarioKeyProblems(withGetter({ path: 'a', expectInt: 1, expectDouble: 1.0 }))).toEqual([
      'getter[0]: sets 2 expect… keys (expectInt, expectDouble), not exactly one',
    ])
    expect(scenarioKeyProblems(withGetter({ path: 'a', probe: 'long', expectError: 'TypeError' }))).toEqual([
      'getter[0]: unknown probe "long"',
    ])
    expect(scenarioKeyProblems(withGetter({ path: 'a', probe: 'int', expectInt: 1 }))).toEqual([
      'getter[0]: probe without expectError',
    ])
    expect(scenarioKeyProblems(withGetter({ path: 'a', expectError: 'Overflow' }))).toEqual([
      'getter[0]: unknown expectError "Overflow"',
    ])
  })
})

describe('the typed number readers (expectDouble, probe)', () => {
  const run = (value: string, getter: Record<string, unknown>[]): Failure[] => {
    const s = loadYaml(numberScenario(value)) as Scenario
    s.expect.getter = getter as never
    const { result } = executeOps(s.build, s.sources)
    return successFailures(result, s)
  }
  const checks = (fs: Failure[]) => fs.map(x => `${x.check}: ${x.kind}`)

  it('expectDouble reads with getNumber and zod z.number()', () => {
    expect(run('1.5', [{ path: 'a', expectDouble: 1.5 }])).toEqual([])
    expect(checks(run('1.5', [{ path: 'a', expectDouble: 2.5 }]))).toEqual([
      'a expectDouble via getNumber: wrong-value',
      'a expectDouble via zod z.number(): wrong-value',
    ])
  })

  it('probe: int / double expects an error from getNumber and from the zod schema', () => {
    expect(run('1_000', [{ path: 'a', probe: 'int', expectError: 'TypeError' }])).toEqual([])
    expect(run('1_000', [{ path: 'a', probe: 'double', expectError: 'TypeError' }])).toEqual([])
    expect(checks(run('1000', [{ path: 'a', probe: 'int', expectError: 'TypeError' }]))).toEqual([
      'a expectError=TypeError probe=int via getNumber: no-error',
      'a expectError=TypeError probe=int via zod z.number().int(): no-error',
    ])
    // A missing path is not a WrongType.
    expect(checks(run('1000', [{ path: 'b', probe: 'double', expectError: 'TypeError' }]))).toEqual([
      'b expectError=TypeError probe=double via getNumber: wrong-error',
      'b expectError=TypeError probe=double via zod z.number(): wrong-error',
    ])
  })
})
