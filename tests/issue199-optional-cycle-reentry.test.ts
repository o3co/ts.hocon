/**
 * The ts counterpart of go.hocon#218 / rs.hocon#199 — a substitution cycle
 * written twice (`a = ${?b}` / `b = ${?a}` twice) — and the limits that bound
 * resolution after a cycle break.
 *
 * 1.14.4 survived these with an interim guard (ts#241: a re-entry snapshot,
 * a value budget and a work budget, armed for the whole resolve at the first
 * cut). The resolution layer (xx.hocon docs/resolution-model.md) replaces it:
 * the cycle markers of §6.1 and the look-back views of §4 make every resolve
 * terminate, and the post-cut limits of §10.3 (E24) bound the work inside the
 * region of an optional cycle break. Values are Lightbend 1.4.10's, or the
 * reference model's where Lightbend's answer depends on key names (noted).
 *
 * Fixtures (o3co/xx.hocon#136; the .conf files are tracked, the expected
 * sidecars are fetched by `make testdata` — the fixture block skips when they
 * are absent):
 *   tests/lightbend/testdata/hocon/optional-cycle-repeat/oc01-oc06
 * The §10.3 fixtures (rv139–rv149) run in resolution-window-fixtures.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ResolutionLimitError, ResolveError } from '../src/errors.js'
import { parse, parseFile, parseStringWithOptions } from '../src/index.js'

const ocDir = fileURLToPath(new URL('./lightbend/testdata/hocon/optional-cycle-repeat', import.meta.url))
const ocExpectedDir = fileURLToPath(new URL('./lightbend/testdata/expected/optional-cycle-repeat', import.meta.url))

const load = (src: string): unknown => parse(src, { env: {} }).toObject()
const twice = (lines: string[]): string => `${lines.join('\n')}\n${lines.join('\n')}\n`

describe('a cycle written twice (go.hocon#218 / rs.hocon#199)', () => {
  const cases: ReadonlyArray<readonly [string, string, unknown]> = [
    ['optional twice', 'a = ${?b}\nb = ${?a}\na = ${?b}\nb = ${?a}\n', {}],
    ['optional thrice', 'a = ${?b}\nb = ${?a}\na = ${?b}\nb = ${?a}\na = ${?b}\nb = ${?a}\n', {}],
    ['three keys twice', 'a = ${?b}\nb = ${?c}\nc = ${?a}\na = ${?b}\nb = ${?c}\nc = ${?a}\n', {}],
    ['nested path', 'o.a = ${?o.b}\no.b = ${?o.a}\no.a = ${?o.b}\no.b = ${?o.a}\n', { o: {} }],
    ['referenced in a concat', 'a = ${?b}\nb = ${?a}\na = ${?b}\nb = ${?a}\nc = ${?a}x\n', { c: 'x' }],
    ['a later value breaks it', 'a = ${?b}\nb = ${?a}\na = ${?b}\nb = ${?a}\na = 1\n', { a: 1, b: 1 }],
    ['self-ref chain', 'a = 1\na = ${a}x\na = ${a}y\nb = ${a}\n', { a: '1xy', b: '1xy' }],
    ['cycle once', 'a = ${?b}\nb = ${?a}\na = ${?b}\n', {}],
    // Formerly pinned to the guard's own values; now Lightbend's.
    ['field-path state', 'o = { y = ${?k} }\nk = [${?o.y}]\nk = ${?m}\nm = ${?k}\no = ${?k}\n', { o: [], k: [], m: [] }],
    ['field-path state, two elements', 'o = { y = ${?k} }\nk = [${?o.y}, 1]\nk = ${?m}\nm = ${?k}\no = ${?k}\n', { o: [1], k: [1], m: [1] }],
    // Before the window this gave a value other than Lightbend's.
    ['through a concatenation', 'a = ${?b}x\nb = ${?a}y\na = ${?b}x\nb = ${?a}y\n', { a: 'yxyx', b: 'yxy' }],
    ['u00187', 'a = 5\na.a += { a = ${?a} }\na.a += ${?b.a}\n', { a: { a: [] } }],
    ['t19411', 'o.x = ${?o.y}\no.y = ${?o}\no.y.z = [${?o.y}]\n', { o: { x: { z: [] }, y: { z: [] } } }],
  ]
  for (const [name, src, want] of cases) {
    it(`${name}: ${JSON.stringify(want)}`, () => {
      expect(load(src)).toEqual(want)
    })
  }

  // Errors, as in Lightbend 1.4.10. A required substitution that closes a
  // cycle aborts the whole resolve (§6.3).
  for (const [name, src] of [
    ['required twice', 'a = ${b}\nb = ${a}\na = ${b}\nb = ${a}\n'],
    ['mixed twice', 'a = ${?b}\nb = ${a}\na = ${?b}\nb = ${a}\n'],
    ['prefix self-reference over a cycle', 'o = ${?k}z\no.y = ${?o.y}\nk = ${?o.x}\nk = ${k}z\n'],
    ['prefix self-reference over a cycle, deeper', 'o = ${?k}z\no.y.z = ${?o.y.z}\nk = ${?o.x}\nk = ${k}z\n'],
    ['c1', 'x = ${a}\nx = ${a}\na = ${?x.y}\na = ${?a}ok\n'],
    ['h03845', 'o.y.z = { y += 7, z = ${?o.x} ${p.q} }\np.q += ${?p}\no.y.z = { y += 7, z = ${?o.x} ${p.q} }\np.q += ${?p}\n'],
  ] as const) {
    it(`${name}: a ResolveError`, () => {
      expect(() => load(src)).toThrow(ResolveError)
    })
  }

  // Lightbend 1.4.10 gives {a: [[3]], o: {x: 5, y: [[3]]}} here only for
  // these key names: with `o` renamed to `p` it errors (key-hash order). The
  // contract resolves in document order whatever the names (E23, §11), and
  // gives the error in both.
  it('o.y read through a field written before its += : a cycle, whatever the key names', () => {
    for (const k of ['o', 'p']) {
      expect(() => load(`${k} = { y = \${?a} }\na = \${${k}.y}\n${k}.x = 5\n${k}.y += [3]\n`)).toThrow(/is part of a cycle/)
    }
  })

  // The guard stopped these with "resolved value too large"; they load. The
  // values are the reference model's (Lightbend orders by key hash here).
  it('r3d loads', () => {
    expect(
      load("o.x = 2\no.x = ${?o}\no.y = { z = ${?o.y.z} }\no.y.z = ${?o}\no.x = ${?o.x}\no.y = { x = ${?o.y} }\no.y = ${?o.y.z}\no.y.q = ${?o.x}\no.y.q = ${?o.x}\n"),
    ).toEqual({ o: { x: { x: 2, y: { z: { x: 2, y: {} }, x: 2, y: {}, q: 2 } }, y: { z: { x: 2, y: {} }, x: 2, y: {}, q: 2 } } })
  })
  it('r3c loads', () => {
    expect(
      load("o.x = 2\no.x = ${?o}\no.y = { z = ${?o.y.z} }\no.y.z = ${?o}\no.x = ${?o.x}\no.y = { x = ${?o.y} }\no.y = { q = ${?o.y.z} }\n"),
    ).toEqual({ o: { x: { x: 2, y: { z: { x: 2, y: {} }, q: { x: 2, y: {} } } }, y: { z: { x: 2, y: {} }, q: { x: 2, y: {} } } } })
  })
})

// §10.3: limits after a cycle break. The probes of xx.hocon
// generate/reference-model/limit_probes.py pin the large shapes; these are
// small ones of each kind. No time or memory is asserted.
const LIMIT_TIMEOUT = 60_000

describe('limits after a cycle break (resolution-model §10.3, E24)', () => {
  const ring = (n: number, element: (next: number) => string): string =>
    twice(Array.from({ length: n }, (_, i) => `a${i} = ${element((i + 1) % n)}`))
  const dense = (k: number): string => {
    const all = Array.from({ length: k }, (_, i) => `\${?k${i}}`).join('')
    return twice(Array.from({ length: k }, (_, i) => `k${i} = ${all}`))
  }

  it('a doubling string ring is stopped by the weight limit', () => {
    let err: unknown
    try {
      load(ring(16, (j) => `\${?a${j}}\${?a${j}}x`))
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ResolutionLimitError)
    expect(err).toBeInstanceOf(ResolveError) // a catch for ResolveError still handles it
    expect((err as Error).message).toMatch(/resolution limit exceeded after a cycle break: more than \d+ weight units/)
  }, LIMIT_TIMEOUT)

  it('a dense web of optional cycles is stopped by the lookup limit (dense5, rv140)', () => {
    expect(() => load(dense(5))).toThrow(/resolution limit exceeded after a cycle break: more than 100000 lookups/)
  }, LIMIT_TIMEOUT)

  it('the error keeps the origin description in front', () => {
    expect(() => parse(dense(5), { env: {}, originDescription: 'app.conf' })).toThrow(
      /^app\.conf: resolution limit exceeded after a cycle break/,
    )
  }, LIMIT_TIMEOUT)

  it('no optional substitution catches it', () => {
    // The ring is read through an optional: the limit still aborts.
    expect(() => load(`${ring(16, (j) => `\${?a${j}}\${?a${j}}x`)}r = \${?a0}\n`)).toThrow(ResolutionLimitError)
  }, LIMIT_TIMEOUT)

  it('shapes inside the limits load (dense4, wide8, the 16-key list ring)', () => {
    expect(load(dense(4))).toEqual({})
    const refs = (k: string) => Array(8).fill(`\${?${k}}`).join('')
    expect(load(twice([`a = ${refs('b')}`, `b = ${refs('a')}`]))).toEqual({})
    const lists = load(ring(16, (j) => `[\${?a${j}}, \${?a${j}}]`)) as Record<string, unknown>
    expect(Object.keys(lists)).toHaveLength(16)
  }, LIMIT_TIMEOUT)

  it('x = ${?x} arms nothing, so a large value after it is not charged', () => {
    const lines = ['a0 = [1]']
    for (let i = 1; i <= 14; i++) lines.push(`a${i} = [\${a${i - 1}}, \${a${i - 1}}]`)
    lines.push('x = ${?x}', 'y = ${a14}')
    const obj = load(lines.join('\n')) as Record<string, unknown>
    expect(obj).not.toHaveProperty('x')
    expect(JSON.stringify(obj.y).length).toBeGreaterThan(30_000)
  }, LIMIT_TIMEOUT)

  // The region ends with the outermost substitution frame: a cycle in one
  // field never charges a field resolved beside or after it.
  it('an optional cycle written twice, then an independent 500-level chain', () => {
    const chain = `z = ${'{ a = '.repeat(500)}1${' }'.repeat(500)}`
    const obj = load(`a = \${?b}\nb = \${?a}\na = \${?b}\nb = \${?a}\n${chain}\n`) as Record<string, unknown>
    expect(Object.keys(obj)).toEqual(['z'])
    let n = 0
    for (let cur = obj.z as Record<string, unknown>; cur && typeof cur === 'object' && 'a' in cur; cur = cur.a as Record<string, unknown>) n++
    expect(n).toBe(500)
  }, LIMIT_TIMEOUT)
})

// A billion-laughs document has no cycle break, so nothing arms (§10.3
// "Acyclic growth is outside this rule").
describe('acyclic input is never limited', () => {
  it('billion-laughs, 12 levels (4096 leaves)', () => {
    const lines = ['a0 = {v = 1}']
    for (let n = 1; n <= 12; n++) lines.push(`a${n} = { x = \${a${n - 1}}, y = \${a${n - 1}} }`)
    const obj = load(lines.join('\n')) as Record<string, unknown>
    const leaves = (v: unknown): number =>
      v && typeof v === 'object' ? Object.values(v as object).reduce((n: number, c) => n + leaves(c), 0) : 1
    expect(leaves(obj.a12)).toBe(4096)
  })
  it('500 nested objects', () => {
    const obj = load(`${'a { '.repeat(500)}x = 1${' }'.repeat(500)}`)
    let n = 0
    for (let cur = obj as Record<string, unknown>; cur && typeof cur === 'object' && 'a' in cur; cur = cur.a as Record<string, unknown>) n++
    expect(n).toBe(500)
  })
})

describe('allowUnresolved after a cycle break', () => {
  it('returns a partially resolved Config', () => {
    const src = 'a = ${?b}\nb = ${?a}\na = ${?b}\nb = ${?a}\nu = ${missing}\nv = [${missing2}, { w = ${missing3} }]\nk = 1\n'
    const cfg = parseStringWithOptions(src, { resolveSubstitutions: false }).resolve({
      allowUnresolved: true,
      useSystemEnvironment: false,
    })
    expect(cfg.isResolved()).toBe(false)
    expect(cfg.getNumber('k')).toBe(1)
  })
})

describe('o3co/xx.hocon#136 fixture conformance (oc01-oc06)', () => {
  // `-inner.conf` files are include targets, not fixtures.
  const names = existsSync(ocDir)
    ? readdirSync(ocDir)
        .filter((f) => f.endsWith('.conf') && !f.endsWith('-inner.conf'))
        .map((f) => f.slice(0, -'.conf'.length))
        .sort()
    : []
  const errorNames = names.filter((n) => existsSync(join(ocExpectedDir, `${n}.error`)))
  const successNames = names.filter((n) => existsSync(join(ocExpectedDir, `${n}-expected.json`)))
  const present = errorNames.length + successNames.length > 0
  it.skipIf(!present)('discovered the fixtures (testdata present)', () => {
    expect(errorNames.length + successNames.length).toBe(names.length)
    expect(names.length).toBeGreaterThanOrEqual(6)
  })
  for (const name of errorNames) {
    it(`${name}: rejected with a ResolveError (.error sidecar)`, () => {
      expect(() => parseFile(join(ocDir, `${name}.conf`), { env: {} })).toThrow(ResolveError)
    })
  }
  for (const name of successNames) {
    it(`${name}: parses to expected JSON`, () => {
      const want = JSON.parse(readFileSync(join(ocExpectedDir, `${name}-expected.json`), 'utf-8'))
      expect(parseFile(join(ocDir, `${name}.conf`), { env: {} }).toObject()).toEqual(want)
    })
  }
})
