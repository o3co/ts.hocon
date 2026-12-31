// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/known-gaps.test.ts
// The typed known-gap mechanism (tests/_helpers/known-gaps.ts) and the
// deferred-resolution runner's key check and JSON comparison, on synthetic
// fixtures: a gap whose fixture is absent is "not yet published" (neither a
// pass nor a fail), and becomes an ordinary typed gap once the fixture is there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { load as loadYaml } from 'js-yaml'
import type { Scenario } from './_helpers/yaml-scenario.js'
import { executeOps, getterFailures, matchesCategory, readLightbendJson, scenarioKeyProblems, successFailures } from './_helpers/deferred-resolution-runner.js'
import { ParseError, ResolveError } from '../src/errors.js'
import { parse, parseStringWithOptions } from '../src/parse.js'
import { gapVerdict, missingMessage, planGapCases, staleMarkerWarning, unpublishedTitle, warnIfStaleMarker } from './_helpers/known-gaps.js'
import type { Failure, KnownGap } from './_helpers/known-gaps.js'

// A number string read with the typed number getters, as dr62–dr72 do. Its
// tree is the YAML expect.json (dr62–dr72 have Lightbend's -expected.json).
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
  json: ${JSON.stringify(JSON.stringify({ a: value }))}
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
  const warnings: string[] = []
  const verdicts = run.map(({ name, gap }) => {
    if (gap !== undefined) warnIfStaleMarker(name, gap, m => warnings.push(m))
    const scenario = loadYaml(readFileSync(join(dir, name), 'utf-8')) as Scenario
    expect(scenarioKeyProblems(scenario)).toEqual([])
    const { result, error } = executeOps(scenario.build, scenario.sources)
    expect(error).toBeNull()
    return { name, verdict: gapVerdict(gap, successFailures(result, scenario)) }
  })
  return { verdicts, unpublished, warnings }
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

  it('fixture absent: no stale-marker warning', () => {
    expect(runDir(dir, gaps).warnings).toEqual([])
  })

  it('fixture present with fixtureFrom still set: a warning, and the run stays green', () => {
    writeFileSync(join(dir, GAPPED), numberScenario('1.0 '))
    const { verdicts, warnings } = runDir(dir, gaps)
    expect(warnings).toEqual([
      `known gap ${GAPPED}: fixtureFrom o3co/xx.hocon#999 is set but the fixture is published; remove the marker`,
    ])
    expect(verdicts.every(v => v.verdict === undefined)).toBe(true)
  })

  it('fixture present, marker removed: no warning', () => {
    writeFileSync(join(dir, GAPPED), numberScenario('1.0 '))
    const { fixtureFrom: _, ...unmarked } = PADDING_GAP
    const { verdicts, warnings } = runDir(dir, new Map([[GAPPED, unmarked]]))
    expect(warnings).toEqual([])
    expect(verdicts.every(v => v.verdict === undefined)).toBe(true)
  })

  it('the stale-marker warning goes to console.warn by default', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      warnIfStaleMarker(GAPPED, PADDING_GAP)
      expect(spy).toHaveBeenCalledWith(staleMarkerWarning(GAPPED, PADDING_GAP))
    } finally {
      spy.mockRestore()
    }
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

  // xx.hocon docs/fixture-conventions.md, the runner contract: a parseString
  // source is resolved only when its parseOptions say so (#265).
  it.each([
    [undefined, false],
    [{ originDescription: 'app' }, false],
    [{ resolveSubstitutions: false }, false],
    [{ resolveSubstitutions: true }, true],
  ])('a parseString source with parseOptions %j is resolved: %s', (parseOptions, resolved) => {
    const { result, error } = executeOps(
      [{ op: 'take', source: 's', as: 'result' }],
      { s: { parseString: 'a = 1, b = ${a}', parseOptions } },
    )
    expect(error).toBeNull()
    expect(result.isResolved()).toBe(resolved)
  })

  it('a source keeps its originDescription without resolveSubstitutions', () => {
    const { error } = executeOps([], { s: { parseString: '[]', parseOptions: { originDescription: 'app' } } })
    expect(String(error)).toMatch(/ app: 1:1: document has type array/)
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

describe('the runner on malformed scenarios and the other readers', () => {
  const base = (): Scenario => loadYaml(numberScenario('1.0')) as Scenario
  const checks = (fs: Failure[]) => fs.map(x => `${x.check}: ${x.kind}`)

  it('a part of the scenario that is not a mapping, or a path that is not a string, fails', () => {
    const s = base()
    ;(s.sources as Record<string, unknown>).bad = 'a = 1'
    s.expect.getter = ['a' as never, { expectInt: 1 } as never]
    expect(scenarioKeyProblems(s)).toEqual([
      'sources.bad is not a mapping',
      'getter[0] is not a mapping',
      'getter[1]: path is not a string',
    ])
    const t = base() as unknown as Record<string, unknown>
    t.expect = 'success'
    t.sources = undefined
    t.build = { op: 'take' }
    expect(scenarioKeyProblems(t as unknown as Scenario)).toEqual([
      'sources is not a non-empty mapping',
      'build is not a list',
      'expect is not a mapping',
    ])
    const u = base()
    u.build = [null as never]
    u.expect.getter = {} as never
    expect(scenarioKeyProblems(u)).toEqual(['build[0]: unknown op undefined', 'expect.getter is not a list'])
    const v = base()
    v.build[1] = { ...v.build[1], useSystemEnvironmnt: false } as never
    expect(scenarioKeyProblems(v)).toEqual(['build[1]: unknown resolve field "useSystemEnvironmnt"'])
  })

  it('an unknown alias, or no "result", is an error of the build', () => {
    const srcs = base().sources
    const at = (build: unknown[]) => {
      const { errorAt, error } = executeOps(build as never, srcs)
      return [errorAt, String(error)]
    }
    expect(at([{ op: 'take', source: 'x', as: 'result' }])).toEqual([0, 'Error: Unknown source alias: x'])
    expect(at([{ op: 'withFallback', this: 'x', other: 'receiver', as: 'result' }])).toEqual([0, 'Error: Unknown alias: x'])
    expect(at([{ op: 'withFallback', this: 'receiver', other: 'x', as: 'result' }])).toEqual([0, 'Error: Unknown alias: x'])
    expect(at([{ op: 'resolve', this: 'x', as: 'result' }])).toEqual([0, 'Error: Unknown alias: x'])
    expect(at([{ op: 'resolveWith', this: 'x', source: 'receiver', as: 'result' }])).toEqual([0, 'Error: Unknown alias: x'])
    expect(at([{ op: 'resolveWith', this: 'receiver', source: 'x', as: 'result' }])).toEqual([0, 'Error: Unknown alias: x'])
    expect(at([{ op: 'extract', this: 'x', path: 'a', as: 'result' }])).toEqual([0, 'Error: Unknown alias: x'])
    expect(() => executeOps([], srcs)).toThrow(/did not produce a "result" alias/)
  })

  it('resolve and resolveWith pass their options, with the defaults when absent', () => {
    const srcs = { r: { parseString: 'a = ${m}', parseOptions: { resolveSubstitutions: false } }, s: { parseString: 'm = 1' } }
    expect(String(executeOps([{ op: 'resolve', this: 'r', as: 'result' }], srcs).error)).toMatch(/could not resolve/)
    const kept = executeOps([{ op: 'resolve', this: 'r', allowUnresolved: true, useSystemEnvironment: false, as: 'result' }], srcs)
    expect(kept.error).toBeNull()
    expect(kept.result.isResolved()).toBe(false)
    const withS = executeOps([{ op: 'resolveWith', this: 'r', source: 's', as: 'result' }], srcs)
    expect(withS.result.getNumber('a')).toBe(1)
    const withOpts = executeOps(
      [{ op: 'resolveWith', this: 'r', source: 's', allowUnresolved: true, useSystemEnvironment: false, as: 'result' }],
      srcs,
    )
    expect(withOpts.result.getNumber('a')).toBe(1)
  })

  it('a reader that throws a non-Error is shown with String()', () => {
    const config = { getString: () => { throw 'boom' } } as never
    expect(getterFailures(config, { path: 'a', expectString: 'x' })[0]!.detail).toBe('want "x", got boom')
  })

  it('Missing, NotResolved with a probe, and the float, boolean and null readers', () => {
    const c = parse('a = 1.25\nb = yes\nn = null')
    expect(getterFailures(c, { path: 'z', expectError: 'Missing' })).toEqual([])
    expect(getterFailures(c, { path: 'z', probe: 'int', expectError: 'Missing' })).toEqual([])
    expect(checks(getterFailures(c, { path: 'a', probe: 'double', expectError: 'Missing' }))).toEqual([
      'a expectError=Missing probe=double via has: wrong-value',
      'a expectError=Missing probe=double via getNumber: no-error',
      'a expectError=Missing probe=double via zod z.number(): no-error',
    ])
    // A reader that raises something else on a missing path fails too.
    const odd = { has: () => false, getNumber: () => { throw new Error('boom') }, getValue: () => undefined, get: () => undefined } as never
    expect(checks(getterFailures(odd, { path: 'z', probe: 'int', expectError: 'Missing' }))).toEqual([
      'z expectError=Missing probe=int via getNumber: wrong-error',
    ])
    expect(checks(getterFailures(c, { path: 'a', expectError: 'Missing' }))).toEqual([
      'a expectError=Missing via has: wrong-value',
    ])
    expect(getterFailures(c, { path: 'a', expectFloat: 1.25 })).toEqual([])
    expect(checks(getterFailures(c, { path: 'a', expectFloat: 2 }))).toEqual(['a expectFloat via getNumber: wrong-value'])
    expect(getterFailures(c, { path: 'b', expectBoolean: true })).toEqual([])
    expect(getterFailures(c, { path: 'n', expectNull: true })).toEqual([])
    expect(checks(getterFailures(c, { path: 'a.x', expectNull: true }))).toEqual(['a.x expectNull via toObject: wrong-value'])
    const u = parseStringWithOptions('a = ${m}', { resolveSubstitutions: false })
    expect(getterFailures(u, { path: 'a', probe: 'int', expectError: 'NotResolved' })).toEqual([])
    expect(checks(getterFailures(c, { path: 'a', probe: 'double', expectError: 'NotResolved' }))).toEqual([
      'a expectError=NotResolved probe=double via getNumber: no-error',
      'a expectError=NotResolved probe=double via zod z.number(): no-error',
    ])
  })

  it('a failure names what was wanted and what came, as text', () => {
    const c = parse('s = x')
    const [f] = getterFailures(c, { path: 's', expectString: 'y' })
    expect(f!.detail).toBe('want "y", got "x"')
    // A value JSON cannot write is shown with String().
    const [g] = getterFailures(c, { path: 's', expectArray: [10n] as never })
    expect(g!.detail).toMatch(/^want 10, got ConfigError/)
  })

  it('the JSON comparison is a check', () => {
    const s = base()
    s.expect.getter = undefined
    s.expect.json = '{"a": "2.0"}'
    const { result } = executeOps(s.build, s.sources)
    expect(checks(successFailures(result, s))).toEqual(['json: wrong-value'])
  })

  it('matchesCategory: ParseError, and an unknown category never matches', () => {
    expect(matchesCategory(new ParseError('x', 1, 1), 'ParseError')).toBe(true)
    expect(matchesCategory(new ParseError('x', 1, 1), 'Overflow')).toBe(false)
    expect(matchesCategory('not an Error', 'ParseError')).toBe(false)
    // TypeError: a ResolveError saying "cannot concatenate " (ts.hocon raises
    // no ParseError for a concatenation; a ParseError is a ParseError).
    expect(matchesCategory(new ResolveError('cannot concatenate x', 'a', 1, 1), 'TypeError')).toBe(true)
    expect(matchesCategory(new ParseError('cannot concatenate x', 1, 1), 'TypeError')).toBe(false)
    expect(matchesCategory(new Error('cannot concatenate x'), 'TypeError')).toBe(false)
  })
})

describe("the JSON comparison against Lightbend's -expected.json (synthetic scenario dir)", () => {
  let root: string
  let scenarios: string
  let expected: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ts-hocon-dr-expected-'))
    scenarios = join(root, 'hocon')
    expected = join(root, 'expected')
    mkdirSync(scenarios)
    mkdirSync(expected)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  /** numberScenario('1.0') (tree {"a":"1.0"}) with this expect.json, or none. */
  const scenario = (json: string | undefined): string => {
    const s = loadYaml(numberScenario('1.0')) as Scenario
    if (json === undefined) delete s.expect.json
    else s.expect.json = json
    return JSON.stringify(s)
  }
  const write = (name: string, yamlText: string, lightbend?: string) => {
    writeFileSync(join(scenarios, name), yamlText)
    if (lightbend !== undefined) writeFileSync(join(expected, `${name.slice(0, -'.yaml'.length)}-expected.json`), lightbend)
  }
  /** The checks the runner fails for the scenario `name`, as the fixture test reads it. */
  const failures = (name: string): string[] => {
    const s = loadYaml(readFileSync(join(scenarios, name), 'utf-8')) as Scenario
    const { result, error } = executeOps(s.build, s.sources)
    expect(error).toBeNull()
    return successFailures(result, s, readLightbendJson(expected, name)).map(f => `${f.check}: ${f.kind}`)
  }

  it('the file is found by the whole scenario stem', () => {
    writeFileSync(join(expected, 'dr98-a-b-expected.json'), '{}')
    expect(readLightbendJson(expected, 'dr98-a.yaml')).toBeUndefined()
    expect(readLightbendJson(expected, 'dr98-a-b.yaml')).toBe('{}')
  })

  it('a scenario with only the Lightbend file is compared against it', () => {
    write('dr97-match.yaml', scenario(undefined), '{"a": "1.0"}')
    write('dr96-differ.yaml', scenario(undefined), '{"a": "2.0"}')
    expect(failures('dr97-match.yaml')).toEqual([])
    expect(failures('dr96-differ.yaml')).toEqual(['json: wrong-value'])
  })

  it('with no Lightbend file, the YAML expect.json is compared', () => {
    write('dr95-match.yaml', scenario('{"a": "1.0"}'))
    write('dr94-differ.yaml', scenario('{"a": "2.0"}'))
    expect(failures('dr95-match.yaml')).toEqual([])
    expect(failures('dr94-differ.yaml')).toEqual(['json: wrong-value'])
  })

  it('both, equal as values (formatting differs): no conflict, no failure', () => {
    write('dr93-both.yaml', scenario('{"a":"1.0"}'), '{\n  "a" : "1.0"\n}\n')
    expect(failures('dr93-both.yaml')).toEqual([])
  })

  it('both, different: the scenario fails naming both', () => {
    write('dr92-conflict.yaml', scenario('{"a": "1.0"}'), '{"a": "1"}')
    expect(() => failures('dr92-conflict.yaml')).toThrow(
      'the fixture disagrees with itself (fix it in xx.hocon): Lightbend -expected.json is {"a":"1"}, expect.json is {"a":"1.0"}',
    )
  })

  it('neither, on a resolved result: the scenario fails, nothing checks its tree', () => {
    write('dr91-neither.yaml', scenario(undefined))
    expect(() => failures('dr91-neither.yaml')).toThrow(/no Lightbend -expected.json and no expect.json: nothing checks its tree/)
  })

  /** `a = ${m}` resolved with allowUnresolved, so the result is unresolved; `isResolved` as given. */
  const unresolved = (isResolved: string) => `
description: synthetic unresolved scenario
sources:
  receiver:
    parseString: |
      a = \${m}
    parseOptions: { resolveSubstitutions: false }
build:
  - { op: take, source: receiver, as: r0 }
  - { op: resolve, this: r0, allowUnresolved: true, useSystemEnvironment: false, as: result }
expect:
  outcome: success
${isResolved}`

  it('a scenario that wants its result unresolved is not compared, even with a tree', () => {
    write('dr90-unresolved.yaml', unresolved('  isResolved: false'))
    expect(failures('dr90-unresolved.yaml')).toEqual([])
    write('dr89-unresolved-tree.yaml', unresolved('  isResolved: false'), '{"a": "x"}')
    expect(failures('dr89-unresolved-tree.yaml')).toEqual([])
  })

  it('an unresolved result where a tree is expected fails the comparison', () => {
    // No isResolved in the YAML, so only the comparison can catch it.
    write('dr88-unresolved-want-tree.yaml', unresolved(''), '{"a": "x"}')
    expect(failures('dr88-unresolved-want-tree.yaml')).toEqual(['json: wrong-value'])
    write('dr87-unresolved-no-tree.yaml', unresolved(''))
    expect(failures('dr87-unresolved-no-tree.yaml')).toEqual([])
  })
})
