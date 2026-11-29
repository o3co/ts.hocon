// tests/s13a13-self-ref-lookback.test.ts
//
// S13a.13 — Optional self-ref in value concatenation look-back.
// Fixture-driven conformance against xx.hocon/testdata/hocon/self-ref-lookback/.
//
// Core fix: a = ${?a}foo → "foo" (no prior a) — spec L841.
// Positive regressions: with-prior cases continue to work.
// Boundary: required self-ref with no prior → ResolveError.
// Array variant: a = ${?a} [2] → [2] (no prior).
// Nested path: foo.a = ${?foo.a}bar → foo.a = "bar".
// Mutual-ref regression: sr11 (non-self-ref forward-ref) unaffected.
//
// Fixture path: tests/lightbend/testdata/hocon/self-ref-lookback/
// Expected JSON: tests/lightbend/testdata/expected/self-ref-lookback/
import { describe, it, expect } from 'vitest'
import { parse } from '../src/index.js'
import { ResolveError } from '../src/errors.js'
import { listFixtures, runFixtureGroup, sidecarFailures } from './_helpers/fixture-group.js'

// Every fixture in testdata/hocon/self-ref-lookback/ (tests/_helpers/fixture-group.ts):
//   <name>.error → parse/resolve throws ResolveError
//   <name>-expected.json → toObject() matches the JSON
describe('S13a.13 — self-ref look-back conformance (self-ref-lookback)', () => {
  runFixtureGroup({
    group: 'self-ref-lookback',
    minFixtures: 16,
    fixtures: listFixtures('self-ref-lookback'),
    check: f => sidecarFailures(f, () => parse(f.text()).toObject(), e => e instanceof ResolveError),
  })
})

// Inline smoke tests for dotted-path-at-root cycle scenarios (Fix 2 alignment).
// These exercise the cycle-guard branch (resolving.has(key)), which previously
// used s.prefixLen > 0 (wrong for dotted-path-at-root where prefixLen=0 but
// segments.length=2).  After the fix both branches use s.segments.length > 1.
// subst() builds a HOCON substitution token without embedding '${' in a string
// literal, which avoids both the no-template-curly-in-string lint warning and
// the prefer-template lint warning simultaneously.
function subst(path: string, optional = false): string {
  const mark = optional ? '?': ''
  return `${'$'}{${mark}${path}}`
}
describe('S13a.13 — dotted-path-at-root cycle-guard alignment', () => {
  it('foo.a = ${foo.a} (required, no prior) — ResolveError', () => {
    expect(() => parse(`foo.a = ${subst('foo.a')}`)).toThrow(ResolveError)
  })

  it('foo.a = "x"; foo.a = ${foo.a} (required, prior) — resolves to "x"', () => {
    const config = parse(`foo.a = "x"\nfoo.a = ${subst('foo.a')}`)
    expect(config.toObject()).toEqual({ foo: { a: 'x' } })
  })
})

// Regression: shouldFoldNested gate was too conservative — skipped foldNestedSelfRefs
// when newVal is not a ResObj (e.g. newVal = Subst(${?o})). This left ${?o.a} unfolded
// inside the saved prior ResObj. When the prior was later resolved, ${?o.a} resolved
// against the current root where root.o = Subst(not a ResObj), so lookupPath returned
// undefined and the prior concat literal "bar" was used without the "x" prefix.
// Fix: always call foldNestedSelfRefs when existing is a ResObj, regardless of newVal type.
// Ref: PR #136 must-fix item 1 (Codex P1 + Claude Important #1 multi-reviewer convergence).
describe('S13a.13 — shouldFoldNested correctness regression', () => {
  it('o.a = "x"; o.a = ${?o.a}bar; o = ${?o} — o.a resolves to "xbar"', () => {
    const config = parse(
      `o.a = "x"\no.a = ${subst('o.a', true)}bar\no = ${subst('o', true)}`,
    )
    expect(config.toObject()).toEqual({ o: { a: 'xbar' } })
  })

  it('foo.a = "x"; foo.a = ${?foo.a}bar; foo.b = ${foo.a}; foo = ${?foo} — all fields correct', () => {
    const config = parse(
      `foo.a = "x"\nfoo.a = ${subst('foo.a', true)}bar\nfoo.b = ${subst('foo.a')}\nfoo = ${subst('foo', true)}`,
    )
    expect(config.toObject()).toEqual({ foo: { a: 'xbar', b: 'xbar' } })
  })
})
