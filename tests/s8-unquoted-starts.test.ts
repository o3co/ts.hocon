// tests/s8-unquoted-starts.test.ts
//
// S8.6 — Unquoted strings at value-position MAY begin with `-` (treated as
// unquoted text when not followed by a digit) or with digits (greedy Java
// numeric semantics, fall back to unquoted on parse failure). Concat-
// continuation positions (after ${...}, "...", a prior unquoted run, etc.)
// accept any unquoted-permissible character except `+` as a continuation of
// the existing unquoted run.
//
// This reading was established by the E8 amendment in
// xx.hocon/docs/extra-spec-conventions.md (rewritten 2026-05-20 as
// xx.hocon#32 / commit dd102e8, driven by external issue xx.hocon#31). It
// adopts Lightbend's pragmatic reading of HOCON.md L270-276 — "begin" =
// value-position begin (first component of a concatenation), not
// token-position begin at any lexer offset.
//
// Subst-body path expressions (${-foo}) and key-path segments (a.-foo = 1)
// keep their existing strict checks — those rules are about path-element
// composition, not value-position unquoted strings, and remain out of E8
// scope.
import { describe, it, expect } from 'vitest'
import { parse } from '../src/index.js'
import { ParseError } from '../src/errors.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

// Every unquoted-starts fixture from xx.hocon, by its sidecar
// (tests/_helpers/fixture-group.ts): an `.error` file means Lightbend 1.4.6
// rejects it, with a ParseError here; otherwise `-expected.json` is its value.
// This covers us01-us30 (the E8 amendment and the concat-continuation probe
// groups), us31-us67 (xx.hocon#110: the `+` rule and the number-lex edges) and
// any fixture added later.
describe('unquoted-starts fixtures (xx.hocon#110)', () => {
  runFixtureGroup({
    group: 'unquoted-starts',
    minFixtures: 67,
    fixtures: listFixtures('unquoted-starts'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject()),
    overrides: {
      // us15 (`a = 1e+x`), E8 step 4: a number-lex run that contains `+` and
      // does not parse as a number is a reserved-character error, with no
      // fallback to an unquoted string.
      'us15-incomplete-exp': f => {
        expect(() => parse(f.text())).toThrow(/reserved character '\+'/)
      },
    },
  })
})

describe('S8.6 — unquoted-starts conformance (post-E8 amendment)', () => {
  // S8.1 + E8 step 4: outside quotes, `+` is allowed only as the exponent
  // sign inside a number run; anywhere else it is a reserved-character error.
  // Every row of the table measured on Lightbend 1.4.6 (2026-10-16), the
  // baseline; go.hocon differs on the five ★ rows.
  it.each([
    ['1e+x', 'error'],
    ['1+2', 'error'],
    ['1.2.3+build', 'error'],
    ['1.0.0+abc', 'error'],
    ['+1', 'error'],
    ['1e+5', 100000],
    ['1x+2', 'error'],
    ['abc+1', 'error'],
    ['abc+', 'error'],
    ['a+b', 'error'],
    ['1e+5ms', '1e+5ms'],
    ['1e+5 ms', '1e+5 ms'],
    ['1.5e+3s', '1.5e+3s'],
    ['1e+5x', '1e+5x'],
    ['1e-x', '1e-x'],
    ['1e-5e5', '1e-5e5'],
    ['-1.5e+3', -1500],
    ['x1e+5', 'error'],
    ['.5e+3', 'error'],
    ['1e+5.5', 'error'], // ★ go: string
    ['1e+5.2', 'error'], // ★ go: string
    ['1e+5e5', 'error'], // ★ go: string
    ['1e+5-', 'error'], // ★ go: string
    ['1.e+5', 100000], // ★ go: error
    // Lightbend 1.4.10 (xx.hocon#140): a run starting with "-." is not a
    // number, so this is a run with '+' that is not a number (was -500).
    ['-.5e+3', 'error'],
  ] as const)('a = %s → %j (Lightbend 1.4.6; "-." runs 1.4.10)', (text, expected) => {
    if (expected === 'error') {
      expect(() => parse(`a = ${text}`)).toThrow(/reserved character '\+'|unexpected character: "\+"/)
    } else {
      expect(parse(`a = ${text}`).get('a')).toBe(expected)
    }
  })

  // Number-lex edges without `+` (S8.4), Lightbend 1.4.6; "-." runs 1.4.10.
  it.each([
    ['1.', 1],
    ['1.e5', 100000],
    ['-1.', -1],
    ['-0.5', -0.5],
    ['-5.', -5],
    // Text since Lightbend 1.4.10 (xx.hocon#140), like '.5' (was -0.5).
    ['-.5', '-.5'],
    ['-.5e3', '-.5e3'],
    ['-.5e999', '-.5e999'],
    ['-.5ms', '-.5ms'],
    ['1.5.', '1.5.'],
    ['.5', '.5'],
    ['-.', '-.'],
    ['1.e', '1.e'],
  ] as const)('a = %s → %j (Lightbend 1.4.6; "-." runs 1.4.10)', (text, expected) => {
    expect(parse(`a = ${text}`).get('a')).toBe(expected)
  })

  // A run that starts with "-." in every position (Lightbend 1.4.10,
  // xx.hocon#140): it is text, and with a `+` it is an error.
  it.each([
    ['-.5 = 1', { '-': { '5': 1 } }],
    ['-.5e+3 = 1', 'error'],
    ['a = x -.5e+3', 'error'],
    ['a = -.5 b', { a: '-.5 b' }],
    ['a = [-.5]', { a: ['-.5'] }],
    ['a = [-.5e+3]', 'error'],
    ['b = 1\na = ${b}-.5', { a: '1-.5', b: 1 }],
    ['b = 1\na = ${b}-.5e+3', 'error'],
    ['a = -.5e+3ms', 'error'],
  ] as const)('"-." run: %j → %j (Lightbend 1.4.10)', (text, expected) => {
    if (expected === 'error') {
      expect(() => parse(text)).toThrow(/reserved character '\+'/)
    } else {
      expect(parse(text).toObject()).toEqual(expected)
    }
  })

  // Where a number run holds a `+` it may not have, the error points at the
  // run's first `+` (as in go and rs), not at the start of the run (#244).
  it.each([
    ['a = -.5e+3', 1, 9],
    ['a = 1e+5.5', 1, 7],
    ['a = 1e+5+5', 1, 7],
    ['a = 1+2', 1, 6],
    ['b = 1\na = [x, 1e+x]', 2, 11],
    ['1 = [1]\n1+= 2', 2, 2],
    ['a = 1e+5ms+2', 1, 11], // the run is a number, so its own `+` is fine
    ['a = foo+bar', 1, 8],
  ])('%j: the error is at the `+` (%i:%i)', (text, line, col) => {
    expect(() => parse(text)).toThrow(expect.objectContaining({ name: 'ParseError', line, col }))
  })

  it('getNumber still reads the string "-.5" as -0.5', () => {
    expect(parse('a = -.5').getNumber('a')).toBe(-0.5)
  })

  it.each([
    ['1e+5 = 1', { '1e+5': 1 }],
    ['1e+5x = 1', { '1e+5x': 1 }],
    ['a+b = 1', 'error'],
    ['a.1e+5 = 1', 'error'],
    ['x = [1]\nx += 2', { x: [1, 2] }],
    ['1 = [1]\n1+= 2', 'error'], // the number run swallows the + of +=, as in Lightbend
    ['x = [1]\n-.5+= 2', 'error'], // '-' still starts a number run (xx.hocon#140)
  ] as const)('key position: %j → %j (Lightbend 1.4.6; "-." runs 1.4.10)', (text, expected) => {
    if (expected === 'error') {
      expect(() => parse(text)).toThrow(/reserved character '\+'/)
    } else {
      expect(parse(text).toObject()).toEqual(expected)
    }
  })

  it.each([
    'a = -1+x',
    'a = 1e+',
    'a = 1e+5+1',
    'a = [1, 2e+x]',
    'b = 1, a = ${b}1e+x',
    'b = 1, a = ${b}x+y',
    'a = foo1e+5',
    '1e+x = 1',
    'a+b = 1',
  ])('rejects %j', (text) => {
    expect(() => parse(text)).toThrow(/reserved character '\+'/)
  })

  it.each([
    ['a = 1.5e+2', 150],
    ['a = -2e+1', -20],
  ])('reads %j as a number', (text, value) => {
    expect(parse(text).getNumber('a')).toBe(value)
  })

  it('leaves the += operator alone', () => {
    expect(parse('a = [1]\na += 2\nb=[1]\nb+=2').toObject()).toEqual({ a: [1, 2], b: [1, 2] })
  })

  it('takes linear time on a long run that ends in +', () => {
    const start = performance.now()
    expect(() => parse(`${'1'.repeat(40000)}+x = 1`)).toThrow(ParseError)
    expect(() => parse(`a = ${'1'.repeat(40000)}+x`)).toThrow(ParseError)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it('accepts the same text quoted', () => {
    expect(parse('a = "1e+x"').getString('a')).toBe('1e+x')
    expect(parse('a = "1+2"').getString('a')).toBe('1+2')
  })

  // --- Out-of-E8-scope strict checks (unchanged) ---------------------------
  //
  // The following rules apply to path-element composition (substitution body
  // paths and dotted key segments), not to value-position unquoted strings.
  // E8 amendment did not touch these — the strict rule is preserved.

  // Substitution-body path-element rule: an unquoted segment beginning with
  // '-' (not followed by a digit) inside ${...} is still a lex error.
  it('S8.6 in substitution path: ${-foo} is rejected (path element rule)', () => {
    expect(() => parse('x = ${-foo}')).toThrow(ParseError)
  })

  // E13 amendment (xx.hocon#42): S8.6 is NOT enforced on key path segments.
  // The rule is value-position lexer-disambiguation; key paths are governed by
  // path-element parsing rules. Lightbend accepts `a.-foo = 1` verbatim per the
  // kh07 fixture (xx.hocon path-expr-whitespace/key-hyphen-position/).
  it('E13: S8.6 in key path: a.-foo = 1 is accepted (was rejected pre-E13)', () => {
    expect(parse('a.-foo = 1').toObject()).toEqual({ a: { '-foo': 1 } })
  })

  // Regression guard: parseSubstBody S8.6 check must fire only at segment
  // start (gated on !curStarted). Quoted+unquoted concat within a segment —
  // e.g. ${"a"-foo} building key "a-foo" — must remain accepted.
  it('S8.6 in substitution: ${"a"-foo} (quoted+unquoted concat) is accepted', () => {
    const input = '"a-foo" = 1\nx = ${"a"-foo}'
    expect(() => parse(input)).not.toThrow()
  })

  // --- E8 amendment explicit value-position tests --------------------------

  it('E8: a = -foo lexes as unquoted "-foo" (was lex error)', () => {
    expect(parse('a = -foo').toObject()).toEqual({ a: '-foo' })
  })

  it('E8: a = - lexes as unquoted "-" (was lex error)', () => {
    expect(parse('a = -').toObject()).toEqual({ a: '-' })
  })

  it('E8 BREAKING (F3): a = 01 resolves to number 1 (was string "01" or unquoted)', () => {
    expect(parse('a = 01').toObject()).toEqual({ a: 1 })
  })

  it('E8: a = +foo still rejected (HOCON += operator reservation)', () => {
    expect(() => parse('a = +foo')).toThrow()
  })

  // --- E8 concat-continuation explicit tests -------------------------------
  // HOCON's `${X}` substitution syntax overlaps with JS template literal
  // placeholders, so single-quote string literals below trigger eslint's
  // no-template-curly-in-string rule. Silenced for this block — these
  // strings are HOCON source, not JS templates.
  /* eslint-disable no-template-curly-in-string */

  it('E8 concat-continuation: b = ${a}-bar resolves to "foo-bar"', () => {
    expect(parse('a = foo\nb = ${a}-bar').toObject()).toEqual({ a: 'foo', b: 'foo-bar' })
  })

  it('E8 concat-continuation: b = "foo"-bar resolves to "foo-bar"', () => {
    expect(parse('b = "foo"-bar').toObject()).toEqual({ b: 'foo-bar' })
  })

  it('E8 concat-continuation: b = ${a}1bar resolves to "foo1bar"', () => {
    expect(parse('a = foo\nb = ${a}1bar').toObject()).toEqual({ a: 'foo', b: 'foo1bar' })
  })

  it('E8 concat-continuation: b = ${a}.bar resolves to "foo.bar"', () => {
    expect(parse('a = foo\nb = ${a}.bar').toObject()).toEqual({ a: 'foo', b: 'foo.bar' })
  })

  it('E8 concat-continuation: b = ${a}+bar still rejected (+ reservation in concat too)', () => {
    expect(() => parse('a = foo\nb = ${a}+bar')).toThrow()
  })

  /* eslint-enable no-template-curly-in-string */
})
