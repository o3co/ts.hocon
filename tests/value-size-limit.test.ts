// The size of a value (xx.hocon resolution-model §10.4, E25): substitutions add
// at most 5,000,000 weight units to the document's own size; past that the
// resolve is a ResolutionLimitError, not an out-of-memory crash. The shapes and
// outcomes are those of xx.hocon generate/reference-model/limit_probes.py.

import { describe, expect, it, vi } from 'vitest'
import { parse, parseAsync, parseStringWithOptions, ResolutionLimitError, ResolveError } from '../src/index.js'
import { Copied } from '../src/internal/resolver/copied.js'
import { Flagged } from '../src/internal/resolver/flagged.js'
import { SubstitutionResolver } from '../src/internal/resolver/substitution-resolver.js'
import type { Val } from '../src/internal/resolver/values.js'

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

  it('what grows part by part stops before a part takes it past the limit', () => {
    expectTooLarge(resolving(`${keptStacks(18)}${'b = ${s18}\n'.repeat(400)}`, true))
    expectTooLarge(resolving(`${doubling('x${missing}', join, 18)}b = ${'${a18}'.repeat(400)}\n`, true))
  }, TIMEOUT)

  it('merged objects count by the fields that are put together when they are read', () => {
    expectTooLarge(resolving(`r = \${a60.x}\ny = 1\n${doubling('{ x = ${y} }', (p) => p, 60).repeat(2)}`))
    expectTooLarge(resolving(doubling('{ x = [${missing}] }', join, 60), true))
    expectTooLarge(resolving(doubling('{ x = 1 }', (p) => `{ x = ${p}, y = ${p} }`, 60).repeat(2)))
  }, TIMEOUT)

  it('a value that is resolved already is not copied when a walk meets it again', () => {
    // a_i holds a_(i-1) and what a_(i-1).x holds: a few hundred values, written out a Fibonacci number of them
    const src = (n: number) => `a0 = { x = 1 }\n${lines(n, (i) => `a${i + 1} = \${?a${i}.x}\na${i + 1} = { x = { z = \${a${i}} } }\n`)}`
    expect(resolving(src(20))).toBeUndefined()
    expectTooLarge(resolving(src(60)))
  }, TIMEOUT)

  it('one text referenced 50,000 times in one concatenation loads', () => {
    expect(resolving(`t = abcdefgh\na = ${'${t}'.repeat(50_000)}\n`)).toBeUndefined()
  }, TIMEOUT)

  it('whether a list is resolved is asked once per list, however often it stands in a value', () => {
    expectTooLarge(resolving(`a = [1]\n${'a += [${a}, ${a}]\n'.repeat(40)}`))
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

  it.each([
    ['list', `l = [1${', 1'.repeat(49_999)}]\n`, {}],
    ['object', `l = {${lines(50_000, (i) => `k${i} = 1\n`)}}\n`, {}],
    ['environment list', 'x = 1\n', Object.fromEntries(Array.from({ length: 50_000 }, (_, i) => [`l_${i}`, '1']))],
  ])('resolveWith puts one %s in 12,000 places without copying it', (name, source, env) => {
    // 600 million copies would not fit in memory
    const ref = name === 'environment list' ? '${l[]}' : '${l}'
    const receiver = parseStringWithOptions(lines(12_000, (i) => `f${i} = ${ref}\n`), { env, resolveSubstitutions: false })
    expectTooLarge(failure(() => receiver.resolveWith(parse(source, { env: {} }))))
  }, TIMEOUT)

  it('a list joined to an object with numeric keys is not resolved again where it is read again', () => {
    // r would make each of its 2^40 parts
    const src = doubling('${o} [2]', (p) => `[${p}, ${p}]`, 40)
    expectTooLarge(resolving(`o = { "0" = 1 }\n${src}w = { v = \${a40} }\ns = \${w}\nr = \${s.v}\n`))
  }, TIMEOUT)

  it('resolveWith goes through a list of the source once, not at each of 5,000 places', () => {
    // 2.5 billion items otherwise: far past the default timeout
    const receiver = unresolved(lines(5000, (i) => `f${i} = \${t}\n`))
    expectTooLarge(failure(() => receiver.resolveWith(parse(`t = [1${', 1'.repeat(499_999)}]\n`, { env: {} }))))
  })

  it.each([
    ['in a concatenation', (i: number) => `f${i} = \${t} { extra = 1 }\n`],
    ['in two assignments', (i: number) => `f${i} = \${t}\nf${i} = { extra = 1 }\n`],
  ])('the size of the result is checked before all of it is put together: a key added %s', (_name, field) => {
    // an object of 50,000 keys in 6,000 fields: 300 million fields would not fit in memory
    expectTooLarge(resolving(`t = {${lines(50_000, (i) => `k${i} = 1\n`)}}\n${lines(6000, field)}`))
  }, TIMEOUT)

  it('a value both too deep and too large is reported as too large', () => {
    // w_i = ${s_i} ${s_i} / s_i = {x = ${w_(i-1)}}: each holds its own copy, i levels deep
    const w = (n: number) => `w0 = {q = 1}\n${lines(n, (i) => `s${i + 1} = {x = \${w${i}}}\nw${i + 1} = \${s${i + 1}} \${s${i + 1}}\n`)}`
    expectTooLarge(resolving(w(3500)))
  }, TIMEOUT)
})

// A resolved value that is read again is a value of its own, though it is not
// copied until something reads it: what its fields are goes by where they stand
// (xx.hocon resolution-model §10.2 item 11). Lightbend 1.4.10 gives the first
// result and rejects the second document too.
describe('a resolved value that is read again', () => {
  it('has fields of its own', () => {
    expect(parse('b = ${?a.x} {}\na.x.x = 0\na.x.x = ${?b}\na.x.x = ${b.x}\n', { env: {} }).toObject()).toEqual({ a: { x: { x: 0 } }, b: { x: 0 } })
  })

  it('does not hide a cycle', () => {
    const src = 'c.x = ${?c}\nb.x.y = ${c}\na = { z = ${?b.x} } { x = { y = ${a.x} }, z = ${a.x}, x = { y = ${b.x} } }\n' + 'a.x.x = [ ${?a} ]\nc.x = ${b}\na = ${?b} ${c.x}\n'
    expect(() => parse(src, { env: {} })).toThrow(/circular|cycle/)
  })
})

describe('an object that replaces a list ignores fallbacks from there on', () => {
  it('setting the flag does not copy the object', () => {
    // one of 5,000 keys gets the flag in 2,000 places, which the limit stops; the
    // fields are not made 2,000 times before that
    const receiver = unresolved(lines(2000, (i) => `p${i} = [1]\np${i} = \${s}\n`))
    const source = parse(`s {\n${lines(5000, (i) => `k${i} = 1\n`)}}\n`, { env: {} })
    const made = vi.spyOn(Copied.prototype, 'fields', 'get')
    const asked = vi.spyOn(Flagged.prototype, 'fields', 'get')
    try {
      expect(() => receiver.resolveWith(source)).toThrow(/too large/)
      expect(made).not.toHaveBeenCalled()
      expect(asked).not.toHaveBeenCalled()
    } finally {
      made.mockRestore()
      asked.mockRestore()
    }
  }, TIMEOUT)

  it('the flag is kept in the result, and not by what is read through the object', () => {
    const c = parse('s = {k = {x = 1}}\nc = ${s}\na = [1]\na = ${c}\nb = ${a}\n', { env: {} })
    const merged = c.withFallback(parse('a.y = 2\na.k.y = 2\nb.y = 2\nc.y = 2\n', { env: {} }))
    expect(['a.y', 'a.k.y', 'a.k.x', 'b.y', 'c.y'].map((p) => merged.has(p))).toEqual([false, false, true, true, true])
  })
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

  it('a value that keeps something unresolved is resolved again where it is read again', () => {
    const c = unresolved('a = {}\na = [${U}]\np.b = { x = ${a} }\np.b = { x = { w = 3 } }\nc = ${p.b}\n').resolve({ allowUnresolved: true })
    expect(c.getNumber('c.x.w')).toBe(3)
  })

  it('what a later assignment hides is not joined in the document that is kept', () => {
    // 600 texts of 1,000,000 characters are more than one string may hold
    const text = unresolved(`x = ${'${t}'.repeat(600)}\nx = 0\ny = \${missing}\n`)
    expect(text.resolveWith(parse(`t = ${textOf(62_500)}\n`, { env: {} }), { allowUnresolved: true }).getNumber('x')).toBe(0)
    const list = unresolved(`x = ${'${t}'.repeat(100)}\nx = \${u}\ny = \${missing}\n`)
    const source = parse(`u = 0\nt = [1${', 1'.repeat(399_999)}]\n`, { env: {} })
    expect(list.resolveWith(source, { allowUnresolved: true }).getNumber('x')).toBe(0)
  }, TIMEOUT)

  it('a placeholder found deep in a shared value marks every value on the way', () => {
    // a_i = [a_(i-1)], a_0 = [${m}]: each field holds the chain at its own depth
    const c = unresolved(`a0 = [\${m}]\n${lines(2000, (i) => `a${i + 1} = [\${a${i}}]\n`)}`).resolve({ allowUnresolved: true })
    expect(c.isResolved()).toBe(false)
    expect(c.keys()).toEqual([]) // every a_i holds the placeholder, so each is dropped
  }, TIMEOUT)
})

describe('what a resolve builds and the size of its result, as the reference model counts them (§10.4)', () => {
  const rows: Array<[string, string, boolean, number, number]> = [
    ['joined texts', `a = ${X16}\nb = \${a}\${a}\nc = \${b} \${b}\n`, false, 11, 11],
    ['appended list', 'a = [1]\na += 2\na += 3\n', false, 9, 5],
    ['merged objects', 't = { x = { p = 1 } }\na = ${t}\na = { x = { q = 2 } }\nb = ${t} ${a}\n', false, 20, 12],
    ['objects read through a path', 'r = ${c.x}\ny = 1\na = { x = ${y} }\nb = ${a}\nb = ${a}\nc = ${b}\nc = ${b}\n', false, 22, 9],
    ['list and object', 'r = ${?b.x}\ny = 1\na = [${y}]\na = { x = ${y} }\nb = ${a}\nb = ${a}\n', false, 7, 6],
    ['numeric object and list', 't = { 0 = { x = 1 }, k = { p = 1 } }\na = ${t}\na = { 0 = { y = 2 }, k = { q = 2 } }\nb = ${a} [3]\n', false, 21, 18],
    ['kept concatenation', 'a = x${missing}\nb = ${a}${a}\nc = ${b}y${b}\n', true, 18, 19],
    ['kept stack', 'a = [${missing}]\nb = ${a}\nb = ${a}\nc = ${b}\nc = ${b}\n', true, 8, 15],
    ['list kept in merged objects', 'a = { x = [${missing}] }\nb = ${a}${a}\nc = ${b}${b}\n', true, 26, 18],
  ]
  it.each(rows)('%s', (_name, src, allowUnresolved, built, size) => {
    const resolver = new SubstitutionResolver(unresolved(src)._resObjRoot!, {
      env: {},
      baseDir: undefined,
      readFileSync: () => '',
      allowUnresolved,
      useSystemEnvironment: false,
    })
    const result = resolver.resolve()
    const limits = resolver.limits as unknown as { builtWeight: number; weigh(v: Val, done: Map<Val, number>, cap: number, keys: boolean): number }
    expect([limits.builtWeight, limits.weigh(result, new Map(), Infinity, true)]).toEqual([built, size])
  })
})
