// tests/deferred-resolution.test.ts
// Layer-1 programmatic tests for E12 spec edges not expressible in YAML.
// These tests use the public API directly (no YAML harness).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse, parseStringWithOptions } from '../src/parse.js'
import { fromMap, empty } from '../src/value-factory.js'
import { NotResolvedError, ResolveError } from '../src/errors.js'

// ─── isResolved basic ────────────────────────────────────────────────────────

describe('Config.isResolved', () => {
  it('fused parse() is resolved', () => {
    expect(parse('a = 1').isResolved()).toBe(true)
  })

  it('parseStringWithOptions(resolveSubstitutions=false) with subst is not resolved', () => {
    const c = parseStringWithOptions('a = ${b}', { resolveSubstitutions: false })
    expect(c.isResolved()).toBe(false)
  })

  it('parseStringWithOptions(resolveSubstitutions=false) without subst is resolved', () => {
    const c = parseStringWithOptions('a = 1', { resolveSubstitutions: false })
    expect(c.isResolved()).toBe(true)
  })
})

// ─── getter NotResolved ───────────────────────────────────────────────────────

describe('getter on unresolved path', () => {
  it('getString throws NotResolvedError', () => {
    const c = parseStringWithOptions('a = ${b}', { resolveSubstitutions: false })
    expect(() => c.getString('a')).toThrow(NotResolvedError)
  })

  it('getString on resolved-literal path in partially-unresolved Config succeeds', () => {
    const c = parseStringWithOptions('lit = "ok"\nsub = ${MISSING}', { resolveSubstitutions: false })
    expect(c.getString('lit')).toBe('ok')
  })
})

// ─── withFallback ─────────────────────────────────────────────────────────────

describe('Config.withFallback (unresolved-aware)', () => {
  it('both resolved — preserves existing semantics', () => {
    const a = parse('a = 1\nb = 2')
    const b = parse('b = 99\nc = 3')
    const m = a.withFallback(b)
    expect(m.isResolved()).toBe(true)
    expect(m.getNumber('a')).toBe(1)
    expect(m.getNumber('b')).toBe(2)
    expect(m.getNumber('c')).toBe(3)
  })

  it('receiver unresolved + resolved fallback → result unresolved', () => {
    const r = parseStringWithOptions('a = ${b}', { resolveSubstitutions: false })
    const f = parse('b = 7')
    const m = r.withFallback(f)
    expect(m.isResolved()).toBe(false)
  })
})

// ─── S13a × WithFallback — dr04-06 ───────────────────────────────────────────

describe('S13a × WithFallback — optional self-ref across fallback (dr04)', () => {
  it('a = ${?a} extra, fallback a = base → a = "base extra"', () => {
    const r = parseStringWithOptions('a = ${?a} extra', { resolveSubstitutions: false })
    const f = parseStringWithOptions('a = base', { resolveSubstitutions: false })
    const resolved = r.withFallback(f).resolve({ useSystemEnvironment: false })
    expect(resolved.getString('a')).toBe('base extra')
  })
})

describe('S13a × WithFallback — required self-ref with prior (dr05)', () => {
  it('a = ${a} extra, fallback a = base → a = "base extra"', () => {
    const r = parseStringWithOptions('a = ${a} extra', { resolveSubstitutions: false })
    const f = parseStringWithOptions('a = base', { resolveSubstitutions: false })
    const resolved = r.withFallback(f).resolve({ useSystemEnvironment: false })
    expect(resolved.getString('a')).toBe('base extra')
  })
})

describe('S13a × WithFallback — required self-ref without prior (dr06)', () => {
  it('required self-ref with no fallback prior must error', () => {
    const r = parseStringWithOptions('a = ${a} extra', { resolveSubstitutions: false })
    expect(() => r.resolve({ useSystemEnvironment: false })).toThrow()
  })
})

// ─── Transitive cross-layer — dr21 ───────────────────────────────────────────

describe('Transitive cross-layer substitution (dr21)', () => {
  it('a = ${b}, b = ${c}, c = 1 → a = 1', () => {
    const r = parseStringWithOptions('a = ${b}', { resolveSubstitutions: false })
    const f1 = parseStringWithOptions('b = ${c}', { resolveSubstitutions: false })
    const f2 = parseStringWithOptions('c = 1', { resolveSubstitutions: false })
    const resolved = r.withFallback(f1).withFallback(f2).resolve({ useSystemEnvironment: false })
    expect(resolved.getNumber('a')).toBe(1)
  })
})

// ─── Hidden substitutions — dr23 ─────────────────────────────────────────────

describe('Hidden substitution across layers (dr23)', () => {
  it('receiver foo = 42, fallback foo = ${nonexist} → { foo: 42 } (no error)', () => {
    const r = parseStringWithOptions('foo = 42', { resolveSubstitutions: false })
    const f = parseStringWithOptions('foo = ${nonexist}', { resolveSubstitutions: false })
    const resolved = r.withFallback(f).resolve({ useSystemEnvironment: false })
    expect(resolved.getNumber('foo')).toBe(42)
  })
})

// ─── Cross-layer cycle — dr18 ────────────────────────────────────────────────

describe('Cross-layer cycle (dr18)', () => {
  it('a = ${b}, b = ${a} across layers → ResolveError', () => {
    const r = parseStringWithOptions('a = ${b}', { resolveSubstitutions: false })
    const f = parseStringWithOptions('b = ${a}', { resolveSubstitutions: false })
    expect(() => r.withFallback(f).resolve({ useSystemEnvironment: false })).toThrow(ResolveError)
  })
})

// ─── Optional substitution materialisation ────────────────────────────────────

describe('Optional substitution materialisation — standalone (dr24)', () => {
  it('a = ${?x}, x absent → field a is omitted', () => {
    const r = parseStringWithOptions('a = ${?x}', { resolveSubstitutions: false })
    const resolved = r.resolve({ useSystemEnvironment: false })
    expect(resolved.has('a')).toBe(false)
  })
})

describe('Optional substitution materialisation — string concat (dr25)', () => {
  it('a = ${?x} "tail", x absent → a = " tail" (leading space preserved)', () => {
    const r = parseStringWithOptions('a = ${?x} "tail"', { resolveSubstitutions: false })
    const resolved = r.resolve({ useSystemEnvironment: false })
    expect(resolved.getString('a')).toBe(' tail')
  })
})

// ─── Composition barrier — dr10 ──────────────────────────────────────────────

describe('Composition barrier (dr10)', () => {
  it('receiver a{x=1}, fb1 a="scalar", fb2 a{y=2} → a.y absent in result', () => {
    const r = parseStringWithOptions('a { x = 1 }', { resolveSubstitutions: false })
    const fb1 = parseStringWithOptions('a = "scalar"', { resolveSubstitutions: false })
    const fb2 = parseStringWithOptions('a { y = 2 }', { resolveSubstitutions: false })
    const resolved = r.withFallback(fb1).withFallback(fb2).resolve({ useSystemEnvironment: false })
    expect(resolved.getNumber('a.x')).toBe(1)
    expect(resolved.getConfig('a').has('y')).toBe(false)
  })
})

// ─── fromMap + empty ─────────────────────────────────────────────────────────

describe('fromMap — scalar types', () => {
  it('round-trips multiple types', () => {
    const c = fromMap({ flag: true, count: 42, ratio: 3.14, label: 'hello' })
    expect(c.getBoolean('flag')).toBe(true)
    expect(c.getNumber('count')).toBe(42)
    expect(c.getNumber('ratio')).toBeCloseTo(3.14)
    expect(c.getString('label')).toBe('hello')
    expect(c.isResolved()).toBe(true)
  })
})

describe('empty as fallback', () => {
  it('c.withFallback(empty()) is no-op', () => {
    const c = parse('a = 1')
    const m = c.withFallback(empty())
    expect(m.getNumber('a')).toBe(1)
  })

  it('empty().withFallback(c) exposes c keys', () => {
    const c = parse('a = 1\nb = 2')
    const m = empty().withFallback(c)
    expect(m.getNumber('a')).toBe(1)
    expect(m.getNumber('b')).toBe(2)
  })
})

// ─── _renderJSONForTest helper ────────────────────────────────────────────────

describe('Config._renderJSONForTest', () => {
  it('renders scalars and objects to canonical JSON', () => {
    const c = parse('a = 1\nb = "hello"\nc {\n  x = true\n  y = null\n}\nd = [1, 2, 3]')
    const got = c._renderJSONForTest()
    const expected = JSON.stringify({ a: 1, b: 'hello', c: { x: true, y: null }, d: [1, 2, 3] })
    // Parse both to compare structurally (key order may differ from JSON.stringify)
    expect(JSON.parse(got)).toEqual(JSON.parse(expected))
  })

  // xx.hocon#50: leading-zero numeric VALUE literals must render as valid,
  // canonical JSON numbers matching Lightbend/rs.hocon ("023"->23, "08.53"->8.53,
  // "-023"->-23). Previously ts emitted the raw lexeme verbatim ("023"), which is
  // not valid JSON and diverged from rs/Lightbend. Asserted on the exact string
  // (not via JSON.parse, which would throw on the old invalid output and mask the
  // regression). Render-only: getString still returns the preserved lexeme
  // (S10.11) — see config.test.ts getString('0100').
  it('canonicalizes leading-zero numeric values (xx.hocon#50)', () => {
    const c = parse('a = 01\nb = 023\nc = 08.53\nd = -023\ne = 007\nf = 00\ng = 000.5\nh = 0\ni = 0.5\nj = 1.0\nk = 100\nl = -08.53')
    expect(c._renderJSONForTest()).toBe(
      '{"a":1,"b":23,"c":8.53,"d":-23,"e":7,"f":0,"g":0.5,"h":0,"i":0.5,"j":1.0,"k":100,"l":-8.53}',
    )
  })

  // xx.hocon#50 is intentionally scoped to leading zeros. The broader
  // numeric-canonical family (exponent, trailing-zero, negative-zero) still
  // renders verbatim and diverges from Lightbend/rs (which emit 1000.0 / 1.5 / 0).
  // Valid JSON, just not yet canonical. Pinned so the follow-up full-canonical
  // work (xx.hocon#53) must update this test deliberately, not silently. Output
  // is byte-identical to go.hocon's TestRenderJSONForTest_DeferredNumericFamilyUnchanged.
  it('leaves the deferred numeric-canonical family verbatim (xx.hocon#53)', () => {
    const c = parse('a = 1e3\nb = 1.50\nc = -0\nd = 0e5')
    expect(c._renderJSONForTest()).toBe('{"a":1e3,"b":1.50,"c":-0,"d":0e5}')
  })

  // Number lexemes that Lightbend reads as numbers but that are not JSON
  // numbers as written (`1.`, `-1.`, `1.e5`; xx.hocon us60-us62) render as JSON
  // numbers with the missing digit filled in, as Lightbend does and go.hocon
  // does since go#208 — not as quoted strings. Valid JSON either way.
  // (`-.5`, us63, is text since Lightbend 1.4.10, xx.hocon#140.)
  it('fills in the digit a number lexeme lacks for JSON (us60-us62)', () => {
    const c = parse('a = 1.\nb = -1.\nc = -.5\nd = 1.e5\ne = 1.e+5\nf = -1.e-5')
    expect(c._renderJSONForTest()).toBe('{"a":1.0,"b":-1.0,"c":"-.5","d":1.0e5,"e":1.0e+5,"f":-1.0e-5}')
    expect(JSON.parse(c._renderJSONForTest())).toEqual({ a: 1, b: -1, c: '-.5', d: 100000, e: 100000, f: -0.00001 })
  })

  // Every unquoted-starts fixture Lightbend reads renders to JSON equal to its
  // expected JSON (the differential harness compares this render).
  it('renders the unquoted-starts fixtures as Lightbend does', () => {
    const confDir = fileURLToPath(new URL('./lightbend/testdata/hocon/unquoted-starts', import.meta.url))
    const expectedDir = fileURLToPath(new URL('./lightbend/testdata/expected/unquoted-starts', import.meta.url))
    const names = readdirSync(confDir).filter((f) => f.endsWith('.conf')).map((f) => f.slice(0, -5))
    let checked = 0
    for (const name of names) {
      const expectedPath = join(expectedDir, `${name}-expected.json`)
      if (!existsSync(expectedPath)) continue
      const rendered = parse(readFileSync(join(confDir, `${name}.conf`), 'utf-8'))._renderJSONForTest()
      expect([name, JSON.parse(rendered)]).toEqual([name, JSON.parse(readFileSync(expectedPath, 'utf-8'))])
      checked++
    }
    expect(checked).toBeGreaterThan(30)
  })
})

// ─── E11 package include with deferred (dr17, programmatic) ──────────────────
// The YAML runner cannot register packages, so dr17 runs here: an in-memory
// packageResolver + readFileSync stand in for the package registry. The
// include is expanded at parse time (E12 include timing); the substitution in
// the included file stays deferred until resolve.
it('dr17: E11 package-include + deferred — expanded at parse, resolved later', () => {
  const files: Record<string, string> = { '/pkgs/github.com/example/test-pkg/ref.conf': 'inner = ${EXTERNAL}' }
  const reads: string[] = []
  const receiver = parse('outer = "top"\ninclude package("github.com/example/test-pkg", "ref.conf")', {
    resolveSubstitutions: false,
    packageResolver: (id, file) => `/pkgs/${id}/${file}`,
    readFileSync: (p) => {
      reads.push(p)
      return files[p]
    },
  })
  expect(receiver.isResolved()).toBe(false)
  expect(reads).toEqual(['/pkgs/github.com/example/test-pkg/ref.conf'])
  const result = receiver
    .withFallback(fromMap({ EXTERNAL: 'injected' }))
    .resolve({ allowUnresolved: false, useSystemEnvironment: false })
  expect(result.isResolved()).toBe(true)
  expect(result.toObject()).toEqual({ EXTERNAL: 'injected', inner: 'injected', outer: 'top' })
  expect(result.getString('outer')).toBe('top')
  expect(result.getString('inner')).toBe('injected')
  // No file is read after parse.
  expect(reads).toHaveLength(1)
})
