// The size of a value (xx.hocon resolution-model §10.4, E25): substitutions add
// at most 5,000,000 weight units to the document's own size; past that the
// resolve is a ResolutionLimitError, not an out-of-memory crash. The shapes and
// outcomes are those of xx.hocon generate/reference-model/limit_probes.py.

import { describe, expect, it } from 'vitest'
import { parse, parseAsync, parseStringWithOptions, ResolutionLimitError, ResolveError } from '../src/index.js'

const TIMEOUT = 60_000
const TOO_LARGE = /^resolved value too large: more than \d+ weight units/
const unresolved = (src: string) => parseStringWithOptions(src, { env: {}, resolveSubstitutions: false })

/** What resolving `src` throws, or undefined if it loads. */
const failure = (fn: () => unknown): unknown => {
  try {
    fn()
    return undefined
  } catch (e) {
    return e
  }
}
const resolving = (src: string, allowUnresolved = false) => failure(() => unresolved(src).resolve({ allowUnresolved, useSystemEnvironment: false }))
const expectTooLarge = (e: unknown): void => {
  expect(e).toBeInstanceOf(ResolutionLimitError)
  expect((e as Error).message).toMatch(TOO_LARGE)
}

const X16 = 'x'.repeat(16)
const lines = (n: number, line: (i: number) => string): string => Array.from({ length: n }, (_, i) => line(i)).join('')
/** a0 = first and a_i = body(a_(i-1)): no cycle. */
const doubling = (first: string, body: (p: string) => string, n: number): string =>
  `a0 = ${first}\n${lines(n, (i) => `a${i + 1} = ${body(`\${a${i}}`)}\n`)}`
const keptStacks = (n: number): string => `s0 = [\${missing}]\n${lines(n, (i) => `s${i + 1} = \${s${i}}\n`.repeat(2))}`
/** A quoted string that weighs w. */
const textOf = (w: number): string => `"${'x'.repeat(16 * (w - 1))}"`
/** A document that adds 5,000,000 + extra to its own size. */
const pastSize = (extra: number): string => `t = ${textOf(50_001)}\nb = ${'${t}'.repeat(100)}\ne = ${textOf(100 + extra)}\nc = \${e}\n`

const list = (p: string) => `[${p}, ${p}]`
const join = (p: string) => `${p}${p}`

describe('value size: substitutions add at most 5,000,000 weight units', () => {
  // build, the last n that loads, allowUnresolved
  const shapes: Array<[string, (n: number) => string, number, boolean]> = [
    ['list', (n) => doubling('[1]', list, n), 19, false],
    ['object', (n) => doubling('{ v = 1 }', (p) => `{ x = ${p}, y = ${p} }`, n), 19, false],
    ['text', (n) => doubling(X16, join, n), 21, false],
    ['joined list', (n) => doubling('[1]', (p) => `${p} ${p}`, n), 21, false],
    ['wide list', (n) => doubling(`[${Array(2000).fill('1').join(', ')}]`, list, n), 10, false],
    ['long key', (n) => doubling(`{ ${'k'.repeat(100_000)} = 1 }`, list, n), 8, false],
    ['kept concatenation', (n) => doubling('x${missing}', join, n), 20, true],
    ['kept stack', keptStacks, 20, true],
  ]
  it.each(shapes)('a doubled %s', (_name, build, last, allowUnresolved) => {
    expect(resolving(build(last), allowUnresolved)).toBeUndefined()
    for (const n of [last + 1, 60]) expectTooLarge(resolving(build(n), allowUnresolved))
  }, TIMEOUT)

  it('exactly the limit loads, one more is the typed error, from every entry point', async () => {
    const opts = { env: {}, originDescription: 'big.conf' }
    const message = 'big.conf: resolved value too large: more than 5050204 weight units'
    parse(pastSize(0), opts)
    await parseAsync(pastSize(0), opts)
    const e = failure(() => parse(pastSize(1), opts)) as ResolutionLimitError
    expect(e).toBeInstanceOf(ResolveError)
    expect([e.name, e.message, e.path]).toEqual(['ResolutionLimitError', message, ''])
    await expect(parseAsync(pastSize(1), opts)).rejects.toThrow(message)
    expect(() => parseStringWithOptions(pastSize(1), { ...opts, resolveSubstitutions: false }).resolve()).toThrow(message)
  }, TIMEOUT)

  it('what is built is summed, so many values under the limit do not get past it', () => {
    const text20 = doubling(X16, join, 20)
    expectTooLarge(resolving(text20 + lines(40, (i) => `b${i} = \${a20}x\n`)))
    expectTooLarge(resolving(`${text20}b = x\nb = \${a20}x\${b}\n${'b = ${b}x\n'.repeat(40)}`))
    expectTooLarge(resolving(`${text20}b = ${'${a20}'.repeat(40)}\${missing}\n`, true))
    expectTooLarge(resolving(`z = \${?a60.x.y}\n${doubling('${missing}', (p) => p, 60).repeat(2)}`, true))
  }, TIMEOUT)

  it('a value appended to 4,000 times loads (V² / 8 makes room for it)', () => {
    expect(resolving(lines(4000, (i) => `a += ${i}\n`))).toBeUndefined()
    expect(resolving(`a = x\n${lines(4000, (i) => `a = \${a}" line ${i} of a text"\n`)}`)).toBeUndefined()
  }, TIMEOUT)

  it('no optional substitution catches it, and it names the field it was passed at', () => {
    const e = resolving(`z = \${?a20}\n${doubling(X16, join, 30)}`) as ResolutionLimitError
    expectTooLarge(e)
    expect(e.message).toMatch(/weight units built \(at a\d+\)$/)
    expect(e.path).toMatch(/^a\d+$/)
    expect(e.line).toBeGreaterThan(0)
  })

  it('resolveWith counts the receiver, before its substitutions are replaced, and the source', () => {
    // 103 and 50,506 + 1 + w
    const receiver = unresolved(`b = ${'${t}'.repeat(100)}\nc = \${u}\nd = \${u}\n`)
    const withText = (w: number) => failure(() => receiver.resolveWith(parse(`t = ${textOf(50_506)}\nu = ${textOf(w)}\n`, { env: {} })))
    expect(withText(108)).toBeUndefined()
    expectTooLarge(withText(109))
  }, TIMEOUT)

  it('a value both too deep and too large is reported as too large', () => {
    // w_i = ${s_i} ${s_i} / s_i = {x = ${w_(i-1)}}: each holds its own copy, i levels deep
    const w = (n: number) => `w0 = {q = 1}\n${lines(n, (i) => `s${i + 1} = {x = \${w${i}}}\nw${i + 1} = \${s${i + 1}} \${s${i + 1}}\n`)}`
    expectTooLarge(resolving(w(3500)))
  }, TIMEOUT)
})

describe('a large value under allowUnresolved', () => {
  it('an object shared between places keeps its resolved fields at each of them', () => {
    // p0 holds a placeholder; p18 holds it at 2^18 places
    const src = `p0 = { a = \${m}, b = 1 }\n${lines(18, (i) => `p${i + 1} = { l = \${p${i}}, r = \${p${i}} }\n`)}`
    const c = unresolved(src).resolve({ allowUnresolved: true })
    expect(c.isResolved()).toBe(false)
    expect(c.getValue(`p18${'.l'.repeat(18)}.b`)?.kind).toBe('scalar')
    expect(c.getValue(`p18${'.r'.repeat(18)}.b`)?.kind).toBe('scalar')
    expect(c.has(`p18${'.r'.repeat(18)}.a`)).toBe(true) // the placeholder, in the pending view
  }, TIMEOUT)

  it('a placeholder found deep in a shared value marks every value on the way', () => {
    // a_i = [a_(i-1)], a_0 = [${m}]: each field holds the chain at its own depth
    const c = unresolved(`a0 = [\${m}]\n${lines(2000, (i) => `a${i + 1} = [\${a${i}}]\n`)}`).resolve({ allowUnresolved: true })
    expect(c.isResolved()).toBe(false)
    expect(c.keys()).toEqual([]) // every a_i holds the placeholder, so each is dropped
  }, TIMEOUT)
})
