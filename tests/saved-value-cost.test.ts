/**
 * Objects merged over each other must not cost time and memory that double
 * with every level of nesting. Before, each merge kept a full copy of the
 * lower object, copies inside it included: 20 lines 20 levels deep ran out of
 * heap, so the larger documents here never finished.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { parse, parseAsync, parseFile, parseStringWithOptions, ResolveError } from '../src/index.js'
import { MAX_SAVED_WORK, savedWorkLimit, withLimitsForTesting } from '../src/internal/resolver/limits.js'

const DEEP = 40
const above = (depth: number) => 'k.'.repeat(depth)
/** `k.k.….k0 = <value>`, `k.k.….k1 = <value>`, …: all in one object `depth` levels down. */
const siblings = (depth: number, lines: number, value: (i: number) => string): string =>
  Array.from({ length: lines }, (_, i) => `${above(depth)}k${i} = ${value(i)}\n`).join('')
const at = (v: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], v)
const env = {}

describe('plain objects merged over each other', () => {
  const src = siblings(DEEP, DEEP, String)

  it('load at any depth, sync and async', async () => {
    for (const cfg of [parse(src, { env }), await parseAsync(src, { env })]) {
      const v = cfg.toObject()
      for (let i = 0; i < DEEP; i++) expect(at(v, `${above(DEEP)}k${i}`)).toBe(i)
    }
  })

  it('a deep key written again keeps the last value', () => {
    const key = `${above(60)}v`
    expect(parse(`${key} = 1\n${key} = 2\n${key} = 3\n`, { env }).getNumber(key)).toBe(3)
  })

  it('text of several words and lists of objects need no saved value either', () => {
    for (const value of ['10 s', '[{ a = 1 }]']) {
      const text = siblings(DEEP, DEEP, () => value)
      expect(() => withLimitsForTesting({ savedWork: 0 }, () => parse(text, { env })), value).not.toThrow()
    }
  })

  it('keep a substitution below them', () => {
    for (const lines of ['b.c = 1\nb.d = 2', 'b { c = 1 }\nb { d = 2 }', 'b { c = 0 }\nb.d = 2\nb.c = 1']) {
      const v = parse(`x { k = 1 }\nb = \${x}\n${lines}\n`, { env }).toObject()
      expect(v, lines).toEqual({ x: { k: 1 }, b: { k: 1, c: 1, d: 2 } })
    }
  })

  it('merge in an unresolved config', () => {
    const deferred = (s: string) => parseStringWithOptions(s, { env, resolveSubstitutions: false })
    const cfg = deferred(src).withFallback(deferred(siblings(DEEP, DEEP + 1, () => '0'))).resolve()
    expect(cfg.getNumber(`${above(DEEP)}k3`)).toBe(3)
    expect(cfg.getNumber(`${above(DEEP)}k${DEEP}`)).toBe(0)
  })

  it('leave no out-of-date value behind', () => {
    const json = (s: string) => parse(s, { env }).toObject()
    expect(json('c.b = ${c.b} [1]\nc.b = 9\nc.b = 1\n')).toEqual({ c: { b: 1 } })
    // p.q.r is gone once p.q is a string; its old value was still read.
    expect(json('p.w = 5\np.q.r = 1\np.q = v\nout = ${?p.q.r}\n')).toEqual({ p: { w: 5, q: 'v' } })
  })
})

describe.sequential('objects that hold substitutions', () => {
  const src = `x = 7\n${siblings(10, 60, () => '${x}')}`

  it('load at an ordinary depth', () => {
    const v = parse(src, { env }).toObject()
    for (let i = 0; i < 60; i++) expect(at(v, `${above(10)}k${i}`)).toBe(7)
  })

  it('fail with a ResolveError past the limit', () => {
    expect(savedWorkLimit()).toBe(MAX_SAVED_WORK)
    const deep = siblings(DEEP, DEEP, i => `\${?undefined${i}}`)
    const run = () => withLimitsForTesting({ savedWork: 10_000 }, () => parse(deep, { env }))
    expect(run).toThrow(ResolveError)
    expect(run).toThrow('too many overridden values to resolve')
    // Lists count by their length, not as one field.
    const lists = siblings(4, 10, i => (i === 0 ? `[${Array(400).fill('1').join(',')}]` : '${?undefined}'))
    expect(() => withLimitsForTesting({ savedWork: 1_000 }, () => parse(lists, { env }))).toThrow('too many overridden')
    // Nothing is counted without a saved value.
    const plain = siblings(DEEP, DEEP, String)
    expect(() => withLimitsForTesting({ savedWork: 0 }, () => parse(plain, { env }))).not.toThrow()
  })
})

describe('a file included under a key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hocon-saved-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const include = (text: string): string => {
    writeFileSync(join(dir, 'inner.conf'), text)
    writeFileSync(join(dir, 'outer.conf'), 'w { include "inner.conf" }\n')
    return join(dir, 'outer.conf')
  }

  it('has every substitution path rewritten once, also in shared saved values', () => {
    const v = parseFile(include(`x = 7\n${siblings(10, 30, () => '${x}')}`), { env }).toObject()
    for (let i = 0; i < 30; i++) expect(at(v, `w.${above(10)}k${i}`)).toBe(7)
    // `${a}` twice in one value shares what it stands for; its paths used to be
    // prefixed twice (`w.w.b`), so the value was missing.
    const twice = 'b = 1\na = [${?b}]\na = ${a}${a}\na = ${a} [2]\nc = ${a}\n'
    expect(parseFile(include(twice), { env }).toObject()).toEqual({ w: { b: 1, a: [1, 1, 2], c: [1, 1, 2] } })
  })
})
