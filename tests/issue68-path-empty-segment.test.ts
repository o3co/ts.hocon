/**
 * xx.hocon#68 — two spec-compliance gaps found by probing all four sibling
 * implementations against Lightbend typesafe-config 1.4.3.
 *
 * S11.7 (HOCON.md L515-519): "If a path element is an empty string, it must
 * always be quoted. That is, `a."".b` is a valid path with three elements, and
 * the middle element is an empty string. But `a..b` is invalid and should
 * generate an error. Following the same rule, a path that starts or ends with
 * a `.` is invalid and should generate an error."
 * ts.hocon already rejected the trailing-dot form and every substitution-path
 * form; only the KEY-position parser silently collapsed the empty segments.
 *
 * S8.1 (HOCON.md L245-247): the forbidden set for unquoted strings is
 * `$ " { } [ ] : = , + # ` ^ ? ! @ * & \`. Backtick was the only member of
 * that set the ts.hocon lexer let through. Backtick inside a QUOTED string
 * stays ordinary content. `:` and `=` ended an unquoted string in the lexer,
 * but the parser joined them to the value as text (#261).
 *
 * Fixtures (xx.hocon, fetched by `make testdata`): every fixture in
 * testdata/hocon/path-empty-segment/ and testdata/hocon/unquoted-forbidden/.
 */
import { describe, expect, it } from 'vitest'
import { parse } from '../src/index.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'
import type { Fixture } from './_helpers/fixture-group.js'

describe('S11.7 — empty path segments in key position (xx.hocon#68)', () => {
  it('a..b: adjacent dots are an error, not a collapsed two-element path', () => {
    // Was parsing to {"a":{"b":3}} — the empty middle element was dropped.
    expect(() => parse('a..b: 3')).toThrow(/empty key segment/)
  })

  it('.a: a leading dot is an error, not a one-element path', () => {
    // Was parsing to {"a":3}.
    expect(() => parse('.a: 3')).toThrow(/empty key segment/)
  })

  it('a...c: three dots are an error', () => {
    // Was parsing to {"a":{"c":4}}.
    expect(() => parse('a...c: 4')).toThrow(/empty key segment/)
  })

  it('a..b nested inside an object is an error too', () => {
    expect(() => parse('o { a..b: 3 }')).toThrow(/empty key segment/)
  })

  it('a...c."": a quoted empty tail does not excuse the unquoted empties', () => {
    // Was parsing to {"a":{"c":{"":4}}}.
    expect(() => parse('a...c."": 4')).toThrow(/empty key segment/)
  })

  it('"a"..b: an empty segment after a quoted segment is an error', () => {
    expect(() => parse('"a"..b: 3')).toThrow(/empty key segment/)
  })

  it('a."".b: a QUOTED empty segment is still legal (S11.6)', () => {
    expect(parse('a."".b: 3').toObject()).toEqual({ a: { '': { b: 3 } } })
  })

  it('a.: a trailing dot still errors (regression guard — already correct)', () => {
    expect(() => parse('a.: 3')).toThrow(/trailing period/)
  })

  it('substitution paths still reject empty segments (regression guard)', () => {
    expect(() => parse('x = 1\ny = ${?a..b}')).toThrow(/empty segment in path/)
    expect(() => parse('x = 1\ny = ${?.a}')).toThrow(/empty segment in path/)
    expect(() => parse('x = 1\ny = ${?a.}')).toThrow(/empty segment in path/)
  })

  it('E13 path-expression whitespace around dots still parses (regression guard)', () => {
    // A dot next to whitespace is a separator, not an empty segment — the
    // whitespace itself becomes segment text. See tests/path-expr-whitespace.
    expect(parse('a .b = 1').toObject()).toEqual({ 'a ': { b: 1 } })
    expect(parse('a . b = 1').toObject()).toEqual({ 'a ': { ' b': 1 } })
    expect(parse('a. .b = 1').toObject()).toEqual({ a: { ' ': { b: 1 } } })
  })
})

describe('S8.1 — backtick is forbidden in unquoted strings (xx.hocon#68)', () => {
  it('backtick in value position is an error', () => {
    // Was parsing to {"a":"`t`"}.
    expect(() => parse('a = `t`')).toThrow()
  })

  it('backtick in key position is an error', () => {
    // Was parsing to {"`k`":1}.
    expect(() => parse('`k` = 1')).toThrow()
  })

  it('backtick mid-token is an error', () => {
    // Was parsing to {"a":"x`y"}.
    expect(() => parse('a = x`y')).toThrow()
  })

  it('backtick inside a quoted string is ordinary content', () => {
    expect(parse('a = "x`y"').toObject()).toEqual({ a: 'x`y' })
    expect(parse('"`k`" = 1').toObject()).toEqual({ '`k`': 1 })
  })

  it('parentheses are still NOT forbidden (xx.hocon#34 regression guard)', () => {
    expect(parse('a = (internal)').toObject()).toEqual({ a: '(internal)' })
  })
})

describe('S8.1 — `:` and `=` are forbidden in unquoted strings (#261)', () => {
  // The forms xx.hocon's unquoted-forbidden uf05–uf11 do not hold.
  it.each([
    ['a += x:y', ':', 1, 7],
    ['a = x: y', ':', 1, 6],
    ['a = x :y', ':', 1, 7],
    ['a = "x":y', ':', 1, 8],
    ['a = {b = 1}:x', ':', 1, 12],
    ['a = [1]=x', '=', 1, 8],
    ['[x:y]', ':', 1, 3],
    ['a = 1\nb = ${a}=', '=', 2, 9],
  ])('%j is a parse error at the %j', (text, sep, line, col) => {
    const error = expect.objectContaining({
      name: 'ParseError', line, col,
      message: expect.stringContaining(`got '${sep}' ('${sep}' is not allowed in an unquoted value`),
    })
    expect(() => parse(text)).toThrow(error)
    // At the parse, before any resolve.
    expect(() => parse(text, { resolveSubstitutions: false })).toThrow(error)
  })

  it('a separator with no value before it is still a missing value', () => {
    expect(() => parse('a = :x')).toThrow(/expected value/)
    expect(() => parse('a : = x')).toThrow(/expected value/)
  })
})

describe('xx.hocon#68 fixture conformance (path-empty-segment, unquoted-forbidden)', () => {
  // Every fixture in both groups (tests/_helpers/fixture-group.ts): a `.error`
  // sidecar means parse throws, an `-expected.json` that toObject() matches it.
  const pe = listFixtures('path-empty-segment')
  const uf = listFixtures('unquoted-forbidden')
  const check = (f: Fixture) => sidecarFailures(f, () => parse(f.text()).toObject())

  // Lower bounds, not exact counts, so a fixture xx.hocon adds needs no edit.
  it('discovered the error fixtures and the success guards (pe07, uf04)', () => {
    expect([...pe, ...uf].filter(f => f.sidecar === 'error').length).toBeGreaterThanOrEqual(10)
    expect([...pe, ...uf].filter(f => f.sidecar === 'json').map(f => f.id)).toEqual(
      expect.arrayContaining(['pe07-quoted-empty-segment-ok', 'uf04-backtick-quoted-ok']),
    )
  })

  runFixtureGroup({ group: 'path-empty-segment', fixtures: pe, check })
  runFixtureGroup({ group: 'unquoted-forbidden', fixtures: uf, check })
})
