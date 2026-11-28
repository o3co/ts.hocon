/**
 * Behaviour of the resolution layer's parts that the fixture groups do not
 * reach: §2.3 parse errors, §10.2 laziness (lazy merges and patches answer
 * "resolved" and "carries ignored fallbacks" without building their field
 * maps), §10.3 weighing details (counts pinned to the reference model), and
 * the deferred API around resolved trees.
 */
import { describe, expect, it } from 'vitest'
import { ParseError, ResolutionLimitError, ResolveError } from '../src/errors.js'
import { fromMap, parse, parseStringWithOptions } from '../src/index.js'
import { tokenize } from '../src/internal/lexer/lexer.js'
import { parseTokens } from '../src/internal/parser/parser.js'
import { utf8Length } from '../src/internal/resolver/limits.js'
import { Overlay, fallback } from '../src/internal/resolver/merge.js'
import { buildTree } from '../src/internal/resolver/resolver.js'
import { Substituted } from '../src/internal/resolver/substituted.js'
import { SubstitutionResolver } from '../src/internal/resolver/substitution-resolver.js'
import { Obj, Patch, Scalar, Slot, Subst, type Val } from '../src/internal/resolver/values.js'

const D = '$'
const load = (src: string): unknown => parse(src, { env: {} }).toObject()
const deferred = (src: string, files: Record<string, string> = {}) =>
  parseStringWithOptions(src, {
    resolveSubstitutions: false,
    baseDir: '/x',
    readFileSync: (p: string) => {
      const f = files[p]
      if (f === undefined) throw Object.assign(new Error(`not found: ${p}`), { code: 'ENOENT' })
      return f
    },
  })

describe('§2.3 parse errors (as Lightbend\'s parser)', () => {
  it('+= inside a list value is a ParseError', () => {
    expect(() => load('a = [{ b += 1 }]')).toThrow(ParseError)
    expect(() => load('a = [{ b += 1 }]')).toThrow(/'\+=' is not supported inside a list value/)
  })
  it('+= inside the value of another += is a ParseError', () => {
    expect(() => load('a += { b += 1 }')).toThrow(ParseError)
  })
  it('an include with substitutions inside a list value is a ParseError', () => {
    expect(() => deferred('a = [{ include "inc.conf" }]', { '/x/inc.conf': `x = ${D}{y}` })).toThrow(
      /an include with substitutions is not supported inside a list value/,
    )
  })
  it('a resolved include inside a list value is fine', () => {
    const cfg = deferred('a = [{ include "inc.conf" }]', { '/x/inc.conf': 'x = 1' })
    expect(cfg.resolve().toObject()).toEqual({ a: [{ x: 1 }] })
  })
})

describe('§1.3 joins at resolve time', () => {
  it('a list followed by an unresolved object stays unresolved under allowUnresolved', () => {
    const cfg = deferred(`a = {x = ${D}{nope}}\nb = [1] ${D}{a}`).resolve({ allowUnresolved: true, useSystemEnvironment: false })
    expect(cfg.isResolved()).toBe(false)
  })
  it('a numeric-key object next to a list converts (S15)', () => {
    expect(load(`o = {"0" = a, "1" = b}\nl = [z]\nx = ${D}{l} ${D}{o}`)).toEqual({ o: { 0: 'a', 1: 'b' }, l: ['z'], x: ['z', 'a', 'b'] })
  })
  it('an object without numeric keys next to a list is a type error', () => {
    expect(() => load(`o = {k = 1}\nl = [z]\nx = ${D}{l} ${D}{o}`)).toThrow(/requires same-kind operands/)
  })
})

describe('§5.5 substituted objects', () => {
  it('an object that came through a substitution, substituted again, keeps its values', () => {
    expect(load(`o = {y = {z = 1}}\na = {x = ${D}{o}}\nb = ${D}{a}\nc = ${D}{b.x.y.z}`)).toEqual({
      o: { y: { z: 1 } },
      a: { x: { y: { z: 1 } } },
      b: { x: { y: { z: 1 } } },
      c: 1,
    })
  })
  it('a substituted object carries no ignored fallbacks and answers from its base', () => {
    const base = new Obj(new Map([['k', new Slot('k', [new Subst(['u'], true)], ['k'])]]), true)
    const sub = new Substituted(base, new Subst(['b'], false), ['b'])
    expect(sub.carries()).toBe(false)
    expect(sub.carryingKeys()).toEqual([])
    expect([...sub.unresolvedKeys()]).toEqual(['k'])
  })
})

// §10.2 item 5: "resolved" and "carries" without building a field map.
describe('§10.2 lazy objects', () => {
  const scalar = (v: string): Val => new Scalar(v, 'number', false)
  const obj = (fields: Record<string, Val[]>, flag = false): Obj =>
    new Obj(new Map(Object.entries(fields).map(([k, st]) => [k, new Slot(k, st, [k])])), flag)
  const wide = (n: number): Record<string, Val[]> =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, [scalar(String(i))]]))

  it('an overlay answers "resolved" from the unresolved keys only', () => {
    const overlay = new Overlay([obj({ u: [new Subst(['nope'], true)] }), obj(wide(100))])
    expect(overlay.isResolved()).toBe(false)
    expect(overlay.fieldsBuilt).toBe(false)
  })
  it('an overlay of resolved layers is resolved; a layer met twice is looked at once', () => {
    const pending = obj({ u: [new Subst(['nope'], true)] })
    const resolved = obj(wide(3))
    expect(new Overlay([resolved, obj(wide(2))]).isResolved()).toBe(true)
    const twice = new Overlay([pending, pending, resolved])
    expect([...twice.unresolvedKeys()]).toEqual(['u'])
  })
  it('a key resolved in the top layer hides an unresolved one below it (F2)', () => {
    const overlay = new Overlay([obj({ u: [scalar('1')] }), obj({ u: [new Subst(['nope'], true)] })])
    expect(overlay.isResolved()).toBe(true)
  })
  it('an overlay carries ignored fallbacks exactly (the fold can flag a child, F6)', () => {
    const top = obj({ c: [obj({ x: [scalar('1')] })] })
    const below = obj({ c: [scalar('5')] })
    expect(new Overlay([top, below]).carries()).toBe(true)
    expect(new Overlay([top, obj({})]).carries()).toBe(false)
  })
  it('a patch answers "resolved" and "carries" from its base and the one key', () => {
    const rest = wide(99)
    const base = obj({ k0: [new Subst(['nope'], true)], ...rest })
    const patch = new Patch(base, 'k0', new Slot('k0', [scalar('1')], ['k0']))
    expect(patch.isResolved()).toBe(true)
    expect(patch.carries()).toBe(false)
    expect(patch.fieldsBuilt).toBe(false)
    const flagged = new Obj(new Map([['x', new Slot('x', [scalar('1')], ['x'])]]), true)
    const carrying = new Patch(obj({ c: [flagged], d: [scalar('2')] }), 'd', undefined)
    expect(carrying.carries()).toBe(true)
    const replaced = new Patch(obj({ c: [flagged] }), 'c', new Slot('c', [scalar('2')], ['c']))
    expect(replaced.carries()).toBe(false)
  })
  it('a patch builds its field map, with the key replaced or removed, when iterated', () => {
    const base = obj({ a: [scalar('1')], b: [scalar('2')] })
    expect([...new Patch(base, 'a', undefined).fields.keys()]).toEqual(['b'])
    const patched = new Patch(base, 'b', new Slot('b', [scalar('3')], ['b']))
    expect(patched.getField('b')!.stack[0]).toBeInstanceOf(Scalar)
    expect([...patched.fields.keys()]).toEqual(['a', 'b'])
  })
  it('an unflagged object over a scalar is flagged once resolved (F6)', () => {
    const merged = fallback([obj({ x: [scalar('1')] })], [scalar('5')], true)
    expect(merged).toHaveLength(1)
    expect((merged[0] as Obj).flag).toBe(true)
  })
})

describe('§10.3 weighing (counts pinned to the reference model)', () => {
  const counts = (src: string, allowUnresolved = false) => {
    const opts = { env: {}, baseDir: undefined, readFileSync: (): string => { throw new Error('no files') }, allowUnresolved }
    const r = new SubstitutionResolver(buildTree(parseTokens(tokenize(src)), opts), opts)
    let error: unknown
    try {
      r.resolve()
    } catch (e) {
      error = e
    }
    return { lookups: r.limits.lookupCount, weight: r.limits.weightCount, error }
  }

  it('UTF-8 bytes: 1–4 per character; a lone surrogate counts as U+FFFD', () => {
    expect(utf8Length('a')).toBe(1)
    expect(utf8Length('é')).toBe(2)
    expect(utf8Length('€')).toBe(3)
    expect(utf8Length('😀')).toBe(4)
    expect(utf8Length('\ud83d')).toBe(3)
    expect(utf8Length('\ud83dx')).toBe(4)
    expect(utf8Length('\ude00')).toBe(3)
  })

  it('whitespace dropped after a list is not weighed in a join', () => {
    expect(counts(`p = ${D}{?q}\nq = ${D}{?p}${D}{z}\nl = [1]\nz = ${D}{l} ${D}{l}\n`)).toMatchObject({ lookups: 3, weight: 17 })
  })

  it('a kept merge stack weighs every entry it keeps (allowUnresolved)', () => {
    expect(counts(`p = ${D}{?q}\nq = ${D}{?p} ${D}{a}\na = ${D}{U}\na = {x = 1}\n`, true)).toMatchObject({ lookups: 2, weight: 11 })
  })

  it('a large acyclic value read inside a region is charged, saturating at the budget', () => {
    const lines = [`p = ${D}{?q}`, `q = ${D}{?p}${D}{a18}`, 'a0 = {v = 1}']
    for (let i = 1; i <= 18; i++) lines.push(`a${i} = { x = ${D}{a${i - 1}}, y = ${D}{a${i - 1}} }`)
    const r = counts(lines.join('\n'))
    expect(r.error).toBeInstanceOf(ResolutionLimitError)
    expect(r).toMatchObject({ lookups: 36, weight: 786392 })
  })

  it('the limit can be passed at a join; the error names the concatenation', () => {
    // V = 6, B = 60,000. Each ${s} lookup charges 20,000, then the join
    // charges both pieces again.
    const s = 'x'.repeat(16 * 19_999)
    expect(() => load(`p = ${D}{?q}\nq = ${D}{?p}${D}{s}${D}{s}\ns = "${s}"\n`)).toThrow(
      /more than 60000 weight units built \(at concatenation in q\)/,
    )
  })
})

describe('the deferred API around resolved trees', () => {
  it('a resolved fallback with lists merges as one resolve of the same text', () => {
    const fb = parse('a = [1, " ", [2]]\nb = {c = [3]}')
    expect(deferred(`x = ${D}{a}\ny = ${D}{b.c}`).withFallback(fb).resolve().toObject()).toEqual({
      x: [1, ' ', [2]],
      y: [3],
      a: [1, ' ', [2]],
      b: { c: [3] },
    })
  })
  it('resolveWith reads lists from a resolved source', () => {
    expect(deferred(`x = ${D}{a}`).resolveWith(fromMap({ a: [1, [2]] })).toObject()).toEqual({ x: [1, [2]] })
  })
  it('a resolve that exhausts the stack is a ResolveError naming the origin', () => {
    const n = 20_000
    const lines = [`c0 = ${D}{?c${n}}`]
    for (let i = 1; i <= n; i++) lines.push(`c${i} = { v = ${D}{?c${i - 1}} }`)
    const src = lines.join('\n')
    const cfg = parseStringWithOptions(src, { resolveSubstitutions: false, originDescription: 'deep.conf' })
    let err: unknown
    try {
      cfg.resolve()
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ResolveError)
    expect((err as Error).message).toMatch(/^deep\.conf: input is nested too deeply/)
    expect(() => parseStringWithOptions(src, { resolveSubstitutions: false }).resolve()).toThrow(/^input is nested too deeply/)
  }, 60_000)
})
