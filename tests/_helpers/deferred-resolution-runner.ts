// Copyright 2026 1o1 Co. Ltd.
// SPDX-License-Identifier: Apache-2.0
//
// tests/_helpers/deferred-resolution-runner.ts
// The runner for the deferred-resolution scenario YAML (xx.hocon
// docs/fixture-conventions.md "Scenario YAML fixtures"): it builds a scenario's
// result, rejects keys it does not know, and turns the getter assertions and
// the JSON comparison into Failures for tests/_helpers/known-gaps.ts.

import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { ZodType } from 'zod'
import type { Scenario, Source, BuildOp, GetterAssert } from './yaml-scenario.js'
import type { Failure } from './known-gaps.js'
import { empty, fromMap } from '../../src/value-factory.js'
import { parse, parseStringWithOptions } from '../../src/parse.js'
import { NotResolvedError, ParseError, ResolutionLimitError, ResolveError, ConfigError } from '../../src/errors.js'
import { getValidated } from '../../src/zod.js'
import type { Config } from '../../src/config.js'

// ── Keys the runner knows ─────────────────────────────────────────────────────
// A key outside these fails the scenario rather than being ignored: a fixture
// that asserts something this runner does not check must not pass here.

const SCENARIO_KEYS: ReadonlySet<string> = new Set(['description', 'xref', 'lightbendSkip', 'sources', 'build', 'expect'])

const SOURCE_KEYS: ReadonlySet<string> = new Set(['parseString', 'fromMap', 'parseOptions'])

const PARSE_OPTION_KEYS: ReadonlySet<string> = new Set(['resolveSubstitutions', 'originDescription'])

/** Each build op and the fields it takes. */
const OP_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['take', new Set(['op', 'source', 'as'])],
  ['withFallback', new Set(['op', 'this', 'other', 'as'])],
  ['resolve', new Set(['op', 'this', 'allowUnresolved', 'useSystemEnvironment', 'as'])],
  ['resolveWith', new Set(['op', 'this', 'source', 'allowUnresolved', 'useSystemEnvironment', 'as'])],
  ['extract', new Set(['op', 'this', 'path', 'as'])],
])

const EXPECT_KEYS: ReadonlySet<string> = new Set([
  'outcome', 'isResolved', 'json', 'getter', 'errorAt', 'errorCategory', 'errorContains',
])

/** The `expect…` keys of a getter assertion; an assertion sets exactly one. */
const GETTER_EXPECT_KEYS: readonly string[] = [
  'expectString', 'expectInt', 'expectDouble', 'expectFloat', 'expectBoolean', 'expectNull', 'expectArray', 'expectError',
]

const GETTER_KEYS: ReadonlySet<string> = new Set(['path', 'probe', ...GETTER_EXPECT_KEYS])

const EXPECT_ERRORS: ReadonlySet<string> = new Set(['NotResolved', 'Missing', 'TypeError', 'WrongType'])

/** What is wrong with the scenario's keys: empty when the runner knows them all. */
export function scenarioKeyProblems(scenario: Scenario): string[] {
  const problems: string[] = []
  for (const k of Object.keys(scenario)) {
    if (!SCENARIO_KEYS.has(k)) problems.push(`unknown scenario key ${JSON.stringify(k)}`)
  }
  const sources = scenario.sources as unknown
  const sourceEntries = sources !== null && typeof sources === 'object' ? Object.entries(sources) : []
  if (sourceEntries.length === 0) problems.push('sources is not a non-empty mapping')
  for (const [alias, src] of sourceEntries) {
    if (src === null || typeof src !== 'object') {
      problems.push(`sources.${alias} is not a mapping`)
      continue
    }
    for (const k of Object.keys(src)) {
      if (!SOURCE_KEYS.has(k)) problems.push(`sources.${alias}: unknown source key ${JSON.stringify(k)}`)
    }
    if (('parseString' in src) === ('fromMap' in src)) {
      problems.push(`sources.${alias}: sets ${'parseString' in src ? 'both' : 'neither'} of parseString and fromMap`)
    }
    const opts = (src as { parseOptions?: unknown }).parseOptions
    if (opts !== null && typeof opts === 'object') {
      for (const k of Object.keys(opts)) {
        if (!PARSE_OPTION_KEYS.has(k)) problems.push(`sources.${alias}: unknown parseOptions key ${JSON.stringify(k)}`)
      }
    }
  }
  const build = scenario.build as unknown
  if (!Array.isArray(build)) problems.push('build is not a list')
  else {
    build.forEach((op: unknown, i) => {
      const fields = op !== null && typeof op === 'object' ? Object.keys(op) : []
      const name = fields.includes('op') ? (op as { op: unknown }).op : undefined
      const known = OP_FIELDS.get(String(name))
      if (known === undefined) {
        problems.push(`build[${i}]: unknown op ${JSON.stringify(name)}`)
        return
      }
      for (const k of fields) {
        if (!known.has(k)) problems.push(`build[${i}]: unknown ${String(name)} field ${JSON.stringify(k)}`)
      }
    })
  }
  const exp = scenario.expect as unknown
  if (exp === null || typeof exp !== 'object') return [...problems, 'expect is not a mapping']
  for (const k of Object.keys(exp)) {
    if (!EXPECT_KEYS.has(k)) problems.push(`unknown expect key ${JSON.stringify(k)}`)
  }
  const getters = scenario.expect.getter as unknown
  if (getters === undefined) return problems
  if (!Array.isArray(getters)) return [...problems, 'expect.getter is not a list']
  getters.forEach((g: unknown, i) => {
    const at = `getter[${i}]`
    if (g === null || typeof g !== 'object') {
      problems.push(`${at} is not a mapping`)
      return
    }
    const ga = g as Record<string, unknown>
    for (const k of Object.keys(ga)) {
      if (!GETTER_KEYS.has(k)) problems.push(`${at}: unknown getter key ${JSON.stringify(k)}`)
    }
    if (typeof ga.path !== 'string') problems.push(`${at}: path is not a string`)
    const set = GETTER_EXPECT_KEYS.filter(k => k in ga)
    if (set.length !== 1) problems.push(`${at}: sets ${set.length} expect… keys (${set.join(', ')}), not exactly one`)
    if ('expectError' in ga && !EXPECT_ERRORS.has(String(ga.expectError))) {
      problems.push(`${at}: unknown expectError ${JSON.stringify(ga.expectError)}`)
    }
    if ('probe' in ga) {
      if (ga.probe !== 'int' && ga.probe !== 'double') problems.push(`${at}: unknown probe ${JSON.stringify(ga.probe)}`)
      if (!('expectError' in ga)) problems.push(`${at}: probe without expectError`)
    }
  })
  return problems
}

// ── Source builder ────────────────────────────────────────────────────────────

function buildSource(src: Source): Config {
  if ('parseString' in src) {
    const opts = src.parseOptions ?? {}
    if (opts.resolveSubstitutions === false) {
      return parseStringWithOptions(src.parseString, {
        resolveSubstitutions: false,
        originDescription: opts.originDescription,
      })
    }
    return parse(src.parseString)
  }
  // fromMap
  return fromMap(src.fromMap)
}

// ── Op executor ───────────────────────────────────────────────────────────────

export function executeOps(
  build: BuildOp[],
  sources: Record<string, Source>,
): { result: Config; errorAt: number | null; error: unknown } {
  const env: Map<string, Config> = new Map()

  // Pre-build sources (step -1: parseString / fromMap).
  // errorAt for source build failures uses -1 (not in build ops range).
  for (const [alias, src] of Object.entries(sources)) {
    try {
      env.set(alias, buildSource(src))
    } catch (e) {
      return { result: empty(), errorAt: -1, error: e }
    }
  }

  for (let i = 0; i < build.length; i++) {
    const op = build[i]
    try {
      if (op.op === 'take') {
        const s = env.get(op.source)
        if (s === undefined) throw new Error(`Unknown source alias: ${op.source}`)
        env.set(op.as, s)
      } else if (op.op === 'withFallback') {
        const receiver = env.get(op.this)
        const fallback = env.get(op.other)
        if (receiver === undefined) throw new Error(`Unknown alias: ${op.this}`)
        if (fallback === undefined) throw new Error(`Unknown alias: ${op.other}`)
        env.set(op.as, receiver.withFallback(fallback))
      } else if (op.op === 'resolve') {
        const target = env.get(op.this)
        if (target === undefined) throw new Error(`Unknown alias: ${op.this}`)
        const resolved = target.resolve({
          allowUnresolved: op.allowUnresolved ?? false,
          useSystemEnvironment: op.useSystemEnvironment ?? true,
        })
        env.set(op.as, resolved)
      } else if (op.op === 'resolveWith') {
        const receiver = env.get(op.this)
        const srcConfig = env.get(op.source)
        if (receiver === undefined) throw new Error(`Unknown alias: ${op.this}`)
        if (srcConfig === undefined) throw new Error(`Unknown alias: ${op.source}`)
        const resolved = receiver.resolveWith(srcConfig, {
          allowUnresolved: op.allowUnresolved ?? false,
          useSystemEnvironment: op.useSystemEnvironment ?? true,
        })
        env.set(op.as, resolved)
      } else if (op.op === 'extract') {
        const target = env.get(op.this)
        if (target === undefined) throw new Error(`Unknown alias: ${op.this}`)
        const extracted = target.getConfig(op.path)
        env.set(op.as, extracted)
      } else {
        throw new Error(`Unknown op: ${String((op as { op: unknown }).op)}`)
      }
    } catch (e) {
      return { result: empty(), errorAt: i, error: e }
    }
  }

  const result = env.get('result')
  if (result === undefined) throw new Error('Build ops did not produce a "result" alias')
  return { result, errorAt: null, error: null }
}

// ── Checks ────────────────────────────────────────────────────────────────────

const show = (v: unknown): string => {
  if (typeof v === 'string') return JSON.stringify(v)
  try {
    return JSON.stringify(v) ?? String(v)
  } catch {
    return String(v)
  }
}

const errText = (e: unknown): string => {
  if (e instanceof z.ZodError) return `ZodError: ${e.issues.map(i => i.message).join('; ')}`
  return e instanceof Error ? `${e.constructor.name}: ${e.message}` : String(e)
}

/** A failure unless `read` gives a value `matches` accepts. */
function valueCheck(
  check: string,
  read: () => unknown,
  want: unknown,
  matches: (got: unknown) => boolean = got => isDeepStrictEqual(got, want),
): Failure | undefined {
  let got: unknown
  try {
    got = read()
  } catch (e) {
    return { check, kind: 'threw', detail: `want ${show(want)}, got ${errText(e)}` }
  }
  return matches(got) ? undefined : { check, kind: 'wrong-value', detail: `want ${show(want)}, got ${show(got)}` }
}

/** A failure unless `read` raises an error `matches` accepts. */
function errorCheck(check: string, read: () => unknown, want: string, matches: (e: unknown) => boolean): Failure | undefined {
  let got: unknown
  try {
    got = read()
  } catch (e) {
    return matches(e) ? undefined : { check, kind: 'wrong-error', detail: `want ${want}, got ${errText(e)}` }
  }
  return { check, kind: 'no-error', detail: `want ${want}, got ${show(got)}` }
}

// Lightbend's WrongType (the fixtures spell it TypeError): the getter rejects
// the type, neither NotResolved nor a missing path.
const isMissing = (e: unknown): boolean =>
  e instanceof ConfigError && !(e instanceof NotResolvedError) && /path not found/.test((e as Error).message)

const isWrongType = (e: unknown): boolean =>
  e instanceof ConfigError && !(e instanceof NotResolvedError) && !/path not found/.test((e as Error).message)


// The typed number readers (xx.hocon#171): ts has no integer getter, so the
// integer getter is getNumber, as the double getter is. The decode path (the
// zod entry points) asserts the same expectations: z.number().int() for the
// integer getter, z.number() for the double getter.
const NUMBER_SCHEMA: Record<'int' | 'double', { label: string; schema: () => ZodType }> = {
  int: { label: 'zod z.number().int()', schema: () => z.number().int() },
  double: { label: 'zod z.number()', schema: () => z.number() },
}

/** The failed checks of one getter assertion (keys already validated). */
export function getterFailures(config: Config, ga: GetterAssert): Failure[] {
  const out: Array<Failure | undefined> = []
  const p = ga.path
  const name = (k: string, reader: string) => `${p} ${k}${ga.probe !== undefined ? ` probe=${ga.probe}` : ''} via ${reader}`

  if (ga.expectError !== undefined) {
    const e = ga.expectError
    if (e === 'Missing') {
      out.push(valueCheck(name('expectError=Missing', 'has'), () => config.has(p), false))
      if (ga.probe !== undefined) {
        // The probed readers must not find a value there either.
        const { label, schema } = NUMBER_SCHEMA[ga.probe]
        out.push(errorCheck(name('expectError=Missing', 'getNumber'), () => config.getNumber(p), e, isMissing))
        out.push(errorCheck(name('expectError=Missing', label), () => getValidated(config, p, schema()), e,
          x => x instanceof z.ZodError && !config.has(p)))
      }
      return out.filter(f => f !== undefined)
    }
    const typeErr = e === 'TypeError' || e === 'WrongType'
    if (ga.probe === undefined) {
      out.push(errorCheck(name(`expectError=${e}`, 'getString'), () => config.getString(p), e,
        typeErr ? isWrongType : x => x instanceof NotResolvedError))
    } else {
      const { label, schema } = NUMBER_SCHEMA[ga.probe]
      out.push(errorCheck(name(`expectError=${e}`, 'getNumber'), () => config.getNumber(p), e,
        typeErr ? isWrongType : x => x instanceof NotResolvedError))
      out.push(errorCheck(name(`expectError=${e}`, label), () => getValidated(config, p, schema()), e,
        // A missing path reaches the schema as undefined, which it rejects as
        // well: that is not a WrongType.
        typeErr ? x => x instanceof z.ZodError && config.has(p) : x => x instanceof NotResolvedError))
    }
    return out.filter(f => f !== undefined)
  }

  if (ga.expectString !== undefined) {
    out.push(valueCheck(name('expectString', 'getString'), () => config.getString(p), ga.expectString))
  }
  if (ga.expectInt !== undefined) {
    out.push(valueCheck(name('expectInt', 'getNumber'), () => config.getNumber(p), ga.expectInt))
    out.push(valueCheck(name('expectInt', NUMBER_SCHEMA.int.label),
      () => getValidated(config, p, NUMBER_SCHEMA.int.schema()), ga.expectInt))
  }
  if (ga.expectDouble !== undefined) {
    out.push(valueCheck(name('expectDouble', 'getNumber'), () => config.getNumber(p), ga.expectDouble))
    out.push(valueCheck(name('expectDouble', NUMBER_SCHEMA.double.label),
      () => getValidated(config, p, NUMBER_SCHEMA.double.schema()), ga.expectDouble))
  }
  if (ga.expectFloat !== undefined) {
    const want = ga.expectFloat
    out.push(valueCheck(name('expectFloat', 'getNumber'), () => config.getNumber(p), want,
      got => typeof got === 'number' && Math.abs(got - want) < 0.005))
  }
  if (ga.expectBoolean !== undefined) {
    out.push(valueCheck(name('expectBoolean', 'getBoolean'), () => config.getBoolean(p), ga.expectBoolean))
  }
  if (ga.expectNull !== undefined) {
    out.push(valueCheck(name('expectNull', 'toObject'), () =>
      p.split('.').reduce((o: unknown, k) => {
        if (o !== null && typeof o === 'object') return (o as Record<string, unknown>)[k]
        return undefined
      }, config.toObject() as unknown), null))
  }
  if (ga.expectArray !== undefined) {
    out.push(valueCheck(name('expectArray', 'getList'), () => config.getList(p), ga.expectArray))
  }
  return out.filter(f => f !== undefined)
}

/**
 * The text of the scenario's Lightbend `<stem>-expected.json` in `expectedDir`
 * (the scenario file name without `.yaml`, matched whole), or undefined when
 * xx.hocon generated none for it.
 */
export function readLightbendJson(expectedDir: string, filename: string): string | undefined {
  const path = join(expectedDir, `${basename(filename, '.yaml')}-expected.json`)
  return existsSync(path) ? readFileSync(path, 'utf-8') : undefined
}

/**
 * The tree a resolved success scenario must render (xx.hocon
 * deferred-resolution README): Lightbend's `-expected.json` when xx.hocon
 * generated one, else the YAML `expect.json`. Neither, or both with different
 * values, is a fault of the fixture in xx.hocon, not a gap of ts: it throws, so
 * no KNOWN_GAPS entry can accept it.
 */
export function expectedTree(scenario: Scenario, lightbendJson: string | undefined): unknown {
  const fromYaml: unknown = scenario.expect.json === undefined ? undefined : JSON.parse(scenario.expect.json)
  if (lightbendJson === undefined) {
    if (fromYaml === undefined) {
      throw new Error('a resolved success scenario with no Lightbend -expected.json and no expect.json: nothing checks its tree')
    }
    return fromYaml
  }
  const fromLightbend: unknown = JSON.parse(lightbendJson)
  if (fromYaml !== undefined && !isDeepStrictEqual(fromLightbend, fromYaml)) {
    throw new Error(
      `the fixture disagrees with itself (fix it in xx.hocon): Lightbend -expected.json is ${show(fromLightbend)}, expect.json is ${show(fromYaml)}`,
    )
  }
  return fromLightbend
}

/**
 * The failed checks of a success scenario's result: every getter assertion
 * (before the JSON comparison, so a gap's getters are checked whatever the
 * comparison finds), then, unless the scenario wants its result unresolved,
 * the JSON comparison against `expectedTree` (given the text of the scenario's
 * Lightbend `-expected.json`, if any): on a resolved result, and on an
 * unresolved one when a tree is expected (which then fails).
 */
export function successFailures(result: Config, scenario: Scenario, lightbendJson?: string): Failure[] {
  const out: Failure[] = []
  for (const ga of scenario.expect.getter ?? []) out.push(...getterFailures(result, ga))
  if (scenario.expect.isResolved === false) return out
  const hasTree = lightbendJson !== undefined || scenario.expect.json !== undefined
  if (result.isResolved() || hasTree) {
    const want = expectedTree(scenario, lightbendJson)
    if (!result.isResolved()) {
      // A tree is expected, so the result must be resolved (whether or not the
      // scenario says isResolved: true).
      out.push({ check: 'json', kind: 'wrong-value', detail: `want ${show(want)}, got an unresolved result` })
    } else {
      const got: unknown = JSON.parse(result._renderJSONForTest())
      if (!isDeepStrictEqual(got, want)) {
        out.push({ check: 'json', kind: 'wrong-value', detail: `want ${show(want)}, got ${show(got)}` })
      }
    }
  }
  return out
}

// ── Error category matcher ────────────────────────────────────────────────────

export function matchesCategory(err: unknown, category: string): boolean {
  // Each category is told apart from the others and from an internal error:
  // a fixture that pins one kind of error fails on any other.
  const msg = err instanceof Error ? err.message : ''
  const plainResolve = err instanceof ResolveError && !(err instanceof ResolutionLimitError) && !/internal:/.test(msg)
  // Lightbend UnresolvedSubstitution: an undefined required substitution.
  if (category === 'ResolveError') return plainResolve && /could not resolve substitution/.test(msg)
  // ts.hocon raises a cycle as a ResolveError (no separate CycleError class).
  if (category === 'CycleError') return plainResolve && /circular substitution|part of a cycle/.test(msg)
  if (category === 'NotResolved') return err instanceof NotResolvedError
  // A WrongType (Lightbend ConfigException.WrongType): ts raises a value
  // concatenation of mismatched kinds (S10) as a ResolveError or ParseError
  // saying "cannot concatenate".
  if (category === 'TypeError') {
    return (err instanceof ResolveError || err instanceof ParseError) && /cannot concatenate/.test(msg)
  }
  if (category === 'ParseError') return err instanceof ParseError
  return false // an unknown category never matches
}
