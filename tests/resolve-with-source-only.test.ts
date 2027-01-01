/**
 * `resolveWith` looks substitutions up in the source only (o3co/xx.hocon#202;
 * resolution-model §8.4).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type Config, ResolveError, parse, parseFile } from '../src/index.js'
import { MAX_VALUE_DEPTH } from '../src/internal/depth.js'
import { nearlyFull } from './helpers/deep-caller.js'

const ERROR = 'error'
const ONCE = { useSystemEnvironment: false }
const PARTIAL = { useSystemEnvironment: false, allowUnresolved: true }

const deferred = (text: string) => parse(text, { resolveSubstitutions: false })
const source = (text: string) => parse(text, { env: {} })

function resolved(receiver: Config, src: string): unknown {
  try {
    return receiver.resolveWith(source(src), ONCE).toObject()
  } catch (e) {
    if (e instanceof ResolveError) return ERROR
    throw e
  }
}

// Receiver, source, result. Every result is Lightbend 1.4.10's.
const LIGHTBEND: Array<[string, string, unknown]> = [
  ['x = ${a}\na = 1', 'a = 2', { a: 1, x: 2 }],
  ['x = ${a}\na = 1', 'b = 2', ERROR],
  ['x = ${?a}\na = 1', 'b = 2', { a: 1 }],
  ['x = ${a}', 'a = 2\nb = 3', { x: 2 }],
  ['x = ${a}', 'a = null', { x: null }],
  ['x = ${a.b}', 'a.b = 2', { x: 2 }],
  ['x = ${a.b}', 'a = 2', ERROR],
  ['x = ${x}', 'x = 2', { x: 2 }],
  ['x = ${?x}', 'y = 2', {}],
  ['a.x = ${?m}', 'a.x = 2', { a: {} }],
  ['v = ${?m}', 'v = 2', {}],
  ['a += 2', 'a = [7]', { a: [7, 2] }],
  ['a = ${a} [2]', 'a = [7]', { a: [7, 2] }],
  ['a += 2', 'b = 1', { a: [2] }],
  ['a = {x = 1, y = ${a.x}}', 'a.x = 5', { a: { x: 1, y: 5 } }],
  ['a = {x = 1}\na = {y = ${a.x}}', 'a.x = 5', { a: { x: 1, y: 5 } }],
  ['a = {x = 1}\na = {y = ${a.x}}', 'b = 1', ERROR],
  ['a = [1]\na = [${a}]', 'a = 5', { a: [5] }],
  ['a = [1]\na = [${a}]', 'b = 5', ERROR],
  ['a = null\na = {x = ${a}}', 'a = 5', { a: { x: 5 } }],
  ['x = ${o}', 'o = {k = 1}', { x: { k: 1 } }],
  ['x = ${o}{c = 1}', 'o = {d = 2}', { x: { c: 1, d: 2 } }],
  ['x = ${o}[3]', 'o = [1, 2]', { x: [1, 2, 3] }],
  ['x = ${a}${b}', 'a = 1\nb = 2', { x: '12' }],
  ['x = ${a}[1]', 'a = 2', ERROR],
  ['x = ${a} ${?m} s', 'a = 1', { x: '1  s' }],
  ['x = ${?m}${?n}', 'a = 1', {}],
  ['x = [${?m}, ${a}, 3]', 'a = 1', { x: [1, 3] }],
  ['x = [{y = ${a}}]', 'a = 1', { x: [{ y: 1 }] }],
  ['x = ${m}\ny = ${x}', 'x = 3\nm = 4', { x: 4, y: 3 }],
  ['x = ${m}\nx = 5', 'a = 1', { x: 5 }],
  ['x = {y = ${m}}\nx = 5', 'a = 1', { x: 5 }],
  // a scalar or a list hides what is assigned before it
  ['a = {k = [1]}\na = [5]\na.k += 2', 'a.k = [7]', { a: { k: [7, 2] } }],
]

// Lightbend has no answer here (ConfigException.BugOrBroken): a field with
// several assignments left. Its own earlier ones are read by a look-back, and
// merged as in any document.
const SEVERAL_ASSIGNMENTS: Array<[string, string, unknown]> = [
  ['a = [1]\na += 2', 'a = [7]', { a: [1, 2] }],
  ['a = [1]\na = ${a} [2]', 'b = 1', { a: [1, 2] }],
  ['a = {x = 1}\na = ${a}{y = 2}', 'b = 1', { a: { x: 1, y: 2 } }],
  ['a = {b = {c = 1}}\na = ${a.b}', 'a.b = {d = 5}', { a: { b: { c: 1 }, c: 1 } }],
  ['a = ${?m}\na += 2', 'a = [7]', { a: [7, 2] }],
  ['a = {x = 1}\na = ${b}', 'b = {y = 2}', { a: { x: 1, y: 2 } }],
  ['a = ${b}\na = {x = 1}', 'b = {z = 3}\na = {y = 2}', { a: { x: 1, z: 3 } }],
  ['a = 1\na = ${?m}', 'b = 1', { a: 1 }],
  ['a = ${m}\na = ${b}', 'b = 5', { a: 5 }],
  ['a = ${m}\na = ${b}', 'b = {k = 1}', ERROR],
  ['x = ${o}\nx.k += 2', 'o = {k = [1]}\nx.k = [7]', { x: { k: [1, 2] } }],
  ['x = ${o}\nx.j.k = ${x.j.k} [2]', 'o.j.k = [1]', { x: { j: { k: [1, 2] } } }],
  ['x = {k = [1]}\nx = ${?m}\nx.k += 2', 'b = 1', { x: { k: [1, 2] } }],
  // a scalar or a list hides what is assigned before it
  ['a = ${o}\na = ${s}\na.k += 2', 'o.k = [1]\ns = 3\na.k = [7]', { a: { k: [7, 2] } }],
  ['a = ${o}\na = ${s} x\na.k += 2', 'o.k = [1]\ns = y\na.k = [7]', { a: { k: [7, 2] } }],
  ['a = ${o}\na = ${l} [1]\na.k += 2', 'o.k = [1]\nl = [3]\na.k = [7]', { a: { k: [7, 2] } }],
  // nothing inside a list is looked back to
  ['a = [{b = 1, b = ${?a.b}}]', 'a.b = 2', { a: [{ b: 2 }] }],
  ['a = [{b = 1, b = ${a.b}}]', 'a.b = 2', { a: [{ b: 2 }] }],
  ['a = [[{b = {c = 1}, b = {c = ${a.b.c}}}]]', 'a.b.c = 2', { a: [[{ b: { c: 2 } }]] }],
  ['a = [{b = 1, b = ${a.b}}]', 'c = 2', ERROR],
]

// Receiver, source, fallback, result: resolved with the source as far as it
// goes, then with the fallback. Every result is Lightbend 1.4.10's.
const PARTLY: Array<[string, string, string, unknown]> = [
  ['x = ${a}\ny = ${m}', 'a = 1', 'm = 2', { m: 2, x: 1, y: 2 }],
  ['x = ${a}\ny = ${m}', 'a = 1', 'a = 9\nm = 2', { a: 9, m: 2, x: 1, y: 2 }],
  ['x = ${?a}\ny = ${m}', 'b = 1', 'a = 9\nm = 2', { a: 9, m: 2, y: 2 }],
  ['x = ${a}${m}', 'a = 1', 'm = 2', { m: 2, x: '12' }],
  ['x = [${?a}, ${m}]', 'b = 1', 'a = 9\nm = 2', { a: 9, m: 2, x: [2] }],
  ['x = ${m}\ny = ${x}', 'x = 3', 'm = 9', { m: 9, x: 9, y: 3 }],
  ['x = ${m}\nm = 1', 'a = 1', 'b = 2', { b: 2, m: 1, x: 1 }],
  ['x = ${o}\ny = ${m}', 'o = {k = 1}', 'x = {j = 2}\nm = 3', { m: 3, x: { j: 2, k: 1 }, y: 3 }],
  ['x = ${o}\ny = ${m}', 'o = null\no = {k = 1}', 'x = {j = 2}\nm = 3', { m: 3, x: { j: 2, k: 1 }, y: 3 }],
  ['a = null\na = {k = ${v}}\ny = ${m}', 'v = 1', 'a = {j = 2}\nm = 3', { a: { k: 1 }, m: 3, y: 3 }],
  ['a.x = ${v}\ny = ${m}', 'a.z = 1\nv = 2', 'm = 3', { a: { x: 2 }, m: 3, y: 3 }],
  ['x = ${o} ${p} {j = 2}\ny = ${m}', 'o = {k = 1, l = {a = 1}}\np = {k = 3, l = {b = 2}}', 'm = 1', { m: 1, x: { j: 2, k: 3, l: { a: 1, b: 2 } }, y: 1 }],
  ['a = {k = [1]}\na = [5]\na.k += 2\nz = ${m}', 'a.k = [7]', 'm = 1', { a: { k: [7, 2] }, m: 1, z: 1 }],
  ['a = ${o}\na = [${u}]\na.k += 2\nz = ${m}', 'o.k = [1]\na.k = [7]', 'm = 1\nu = 1', { a: { k: [7, 2] }, m: 1, u: 1, z: 1 }],
]

describe('resolveWith (#202)', () => {
  it.each([...LIGHTBEND, ...SEVERAL_ASSIGNMENTS])('%j with %j', (receiver, src, want) => {
    const config = deferred(receiver)
    // Nothing is left to resolve where a later value dropped it.
    expect(config.isResolved() ? config.toObject() : resolved(config, src)).toEqual(want)
  })

  it.each(PARTLY)('what is left is a document of its own: %j with %j, then %j', (receiver, src, fallback, want) => {
    const left = deferred(receiver).resolveWith(source(src), PARTIAL)
    expect(left.isResolved()).toBe(false)
    expect(left.withFallback(source(fallback)).resolve(ONCE).toObject()).toEqual(want)
  })

  it('a partial result does not remember the source', () => {
    const left = deferred('x = ${m}\ny = ${?a}').resolveWith(source('a = { k = 1 }\nb = 2'), PARTIAL)
    expect(() => left.withFallback(deferred('m = ${b}')).resolve(ONCE)).toThrow(ResolveError)
    expect(left.withFallback(source('m = 3')).resolve(ONCE).toObject()).toEqual({ x: 3, y: { k: 1 }, m: 3 })
  })

  it('a value used twice is not changed by what is written on it', () => {
    const src = source('o = { k = 1, l = { a = 1 } }')
    for (const x of ['x = ${o}{ j = 1 }', 'x = { j = 1 }${o}', 'x = ${o}\nx.j = 1', 'x = { j = 1 }\nx = ${o}']) {
      const left = deferred(`${x}\nx.k = 5\nx.l.a = 6\ny = \${o}\nz = \${m}`).resolveWith(src, PARTIAL)
      expect(left.withFallback(source('m = 2')).resolve(ONCE).toObject()).toEqual({
        x: { k: 5, l: { a: 6 }, j: 1 },
        y: { k: 1, l: { a: 1 } },
        z: 2,
        m: 2,
      })
    }
    expect(src.toObject()).toEqual({ o: { k: 1, l: { a: 1 } } })
  })

  // Lightbend has no answer here (ConfigException.BugOrBroken).
  it.each([
    // never joined: a later value hides it
    ['x = ${a}[1]\nx = ${b}\ny = ${m}', 'a = 2\nb = 5', 'm = 3', { x: 5, y: 3, m: 3 }],
    // a scalar or a list hides what is assigned before it
    ['a = ${o}\na = ${s}\na.k += 2\nz = ${m}', 'o.k = [1]\ns = 3\na.k = [7]', 'm = 1', { a: { k: [7, 2] }, m: 1, z: 1 }],
    // joined once the object can be read as a list
    ['x = ${l}{ 0 = 1, 0 = ${m} }', 'l = [7]', 'm = 2', { x: [7, 2], m: 2 }],
  ])('what is left, where Lightbend has no answer: %j with %j', (receiver, src, fallback, want) => {
    const left = deferred(receiver).resolveWith(source(src), PARTIAL)
    expect(left.withFallback(source(fallback)).resolve(ONCE).toObject()).toEqual(want)
  })

  it('a receiver nested as deep as a document may be', () => {
    const deep = `x = ${'{ a = '.repeat(2000)}\${v}${' }'.repeat(2000)}\ny = \${m}`
    const left = deferred(deep).resolveWith(source('v = 1'), PARTIAL)
    const key = `x${'.a'.repeat(2000)}`
    expect(left.withFallback(source('m = 2')).resolve(ONCE).getNumber(key)).toBe(1)
  })

  it('a source value and an assignment that overlap many levels deep, from a deep caller', () => {
    const path = '.a'.repeat(MAX_VALUE_DEPTH - 10)
    const receiver = deferred(`x = \${o}\nx${path} = 2\ny = \${m}`)
    const src = source(`o${path} = 1`)
    const left = nearlyFull(() => receiver.resolveWith(src, PARTIAL))
    expect(left.withFallback(source('m = 2')).resolve(ONCE).getNumber(`x${path}`)).toBe(2)
  })

  it('an included substitution reads its full path, then its own', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-hocon-resolve-with-'))
    try {
      writeFileSync(join(dir, 'i.conf'), 'x = ${v}\nv = 1')
      writeFileSync(join(dir, 'main.conf'), 'p { include "i.conf" }')
      const receiver = parseFile(join(dir, 'main.conf'), { resolveSubstitutions: false })
      expect(resolved(receiver, 'p.v = 2\nv = 3')).toEqual({ p: { x: 2, v: 1 } })
      expect(resolved(receiver, 'v = 3')).toEqual({ p: { x: 3, v: 1 } })
      expect(resolved(receiver, 'q = 3')).toBe(ERROR)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('the environment is read after the source', () => {
    const env = { RW_ONLY: 'env', RW_LIST_0: 'e0' }
    const receiver = parse('x = ${RW_ONLY}\ny = ${?RW_LIST[]}\nz = ${m}\nRW_ONLY = own', { resolveSubstitutions: false, env })
    const want = { x: 'env', y: ['e0'], z: 1, RW_ONLY: 'own' }
    expect(receiver.resolveWith(source('m = 1')).toObject()).toEqual(want)
    expect(receiver.resolveWith(source('m = 1\nRW_ONLY = src')).toObject()).toEqual({ ...want, x: 'src' })
    // Put in place also when something else is left unresolved.
    const left = receiver.resolveWith(source('a = 1'), { allowUnresolved: true })
    expect(left.withFallback(source('m = 1')).resolve(ONCE).toObject()).toEqual({ ...want, m: 1 })
  })
})
