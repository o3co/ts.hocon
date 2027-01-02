/**
 * Behaviour of the resolution layer's parts that the fixture groups do not
 * reach: §2.3 parse errors, §10.2 laziness (lazy merges and patches answer
 * "resolved" and "carries ignored fallbacks" without building their field
 * maps), §10.3 weighing details (counts pinned to the reference model), and
 * the deferred API around resolved trees.
 */
import { describe, expect, it } from 'vitest'
import { NotResolvedError, ParseError, ResolutionLimitError, ResolveError } from '../src/errors.js'
import { fromMap, parse, parseStringWithOptions } from '../src/index.js'
import { tokenize } from '../src/internal/lexer/lexer.js'
import { parseTokens } from '../src/internal/parser/parser.js'
import { utf8Length } from '../src/internal/resolver/limits.js'
import { Overlay, fallback } from '../src/internal/resolver/merge.js'
import { buildTree } from '../src/internal/resolver/resolver.js'
import { Substituted } from '../src/internal/resolver/substituted.js'
import { run } from '../src/internal/resolver/task.js'
import { SubstitutionResolver } from '../src/internal/resolver/substitution-resolver.js'
import { Lst, Obj, Patch, Scalar, Slot, Subst, UnresolvedKeys, type Val, inert } from '../src/internal/resolver/values.js'
import { UNMETERED, overlayOf } from './_helpers/unmetered.js'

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
  it('a list followed by an unresolved object is a type error under allowUnresolved too (§8.2, dr49)', () => {
    expect(() =>
      deferred(`a = {x = ${D}{nope}}\nb = [1] ${D}{a}`).resolve({ allowUnresolved: true, useSystemEnvironment: false }),
    ).toThrow(/requires same-kind operands/)
  })
  it('a numeric-key object next to a list converts (S15)', () => {
    expect(load(`o = {"0" = a, "1" = b}\nl = [z]\nx = ${D}{l} ${D}{o}`)).toEqual({ o: { 0: 'a', 1: 'b' }, l: ['z'], x: ['z', 'a', 'b'] })
  })
  it('an object that still holds a substitution next to a list converts once resolved (S15, both orders)', () => {
    expect(load(`y = 1\na = {"0" = ${D}{y}} [2]\nb = [2] {"0" = ${D}{y}}`)).toEqual({ y: 1, a: [1, 2], b: [2, 1] })
    expect(() => load(`y = 1\na = {k = ${D}{y}} [2]`)).toThrow(/requires same-kind operands/)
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
    const overlay = overlayOf([obj({ u: [new Subst(['nope'], true)] }), obj(wide(100))])
    expect(overlay.isResolved()).toBe(false)
    expect(overlay.fieldsBuilt).toBe(false)
  })
  it('an overlay of resolved layers is resolved; a layer met twice is looked at once', () => {
    const pending = obj({ u: [new Subst(['nope'], true)] })
    const resolved = obj(wide(3))
    expect(overlayOf([resolved, obj(wide(2))]).isResolved()).toBe(true)
    const twice = overlayOf([pending, pending, resolved])
    expect([...twice.unresolvedKeys()]).toEqual(['u'])
  })
  it('a key resolved in the top layer hides an unresolved one below it (F2)', () => {
    const overlay = overlayOf([obj({ u: [scalar('1')] }), obj({ u: [new Subst(['nope'], true)] })])
    expect(overlay.isResolved()).toBe(true)
  })
  it('an overlay carries ignored fallbacks exactly (the fold can flag a child, F6)', () => {
    const top = obj({ c: [obj({ x: [scalar('1')] })] })
    const below = obj({ c: [scalar('5')] })
    expect(overlayOf([top, below]).carries()).toBe(true)
    expect(overlayOf([top, obj({})]).carries()).toBe(false)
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
  it('answers are cached, and keys unresolved in several layers are merged once', () => {
    const u = (): Val[] => [new Subst(['nope'], true)]
    const overlay = overlayOf([obj({ u: u(), v: u() }), obj({ u: u() }), obj({}, true)])
    expect([...overlay.unresolvedKeys()]).toEqual(['u', 'v'])
    expect(overlay.isResolved()).toBe(false)
    expect(overlay.isResolved()).toBe(false)
    expect(overlay.carries()).toBe(true) // the bottom layer's flag (F5)
    expect(overlay.carries()).toBe(true)
    const base = obj({ k0: u(), k1: u() })
    const patch = new Patch(base, 'k0', new Slot('k0', [scalar('1')], ['k0']))
    expect([...patch.unresolvedKeys()]).toEqual(['k1'])
    expect(patch.isResolved()).toBe(false)
    expect(patch.isResolved()).toBe(false)
    expect(patch.carries()).toBe(false)
    expect(patch.carries()).toBe(false)
    expect(patch.getField('k1')!.stack).toHaveLength(1)
    const plain = obj({ a: [scalar('1')], b: [scalar('1'), scalar('2')] })
    expect(plain.carries()).toBe(true) // a multi-entry stack that ignores fallbacks
    expect(plain.carries()).toBe(true)
    expect([...plain.unresolvedKeys()]).toEqual(['b'])
    expect([...plain.unresolvedKeys()]).toEqual(['b'])
  })
  it('a lazy object inside a plain one answers "resolved" for itself', () => {
    const lazy = overlayOf([obj({ u: [new Subst(['nope'], true)] })])
    expect(obj({ a: [lazy] }).isResolved()).toBe(false)
    expect(obj({ a: [overlayOf([obj({ x: [scalar('1')] })])] }).isResolved()).toBe(true)
  })
  it('a slot reads its pending tops (parse-time appends) on top of its stack', () => {
    const slot = new Slot('a', [scalar('1')], ['a'])
    slot.pushTops([new Subst(['x'], true)])
    expect(slot.top).toBeInstanceOf(Subst)
    expect(slot.depth).toBe(2)
    expect(slot.stack.map((e) => e.constructor.name)).toEqual(['Subst', 'Scalar'])
  })
  it('a patch builds its field map, with the key replaced or removed, when iterated', () => {
    const base = obj({ a: [scalar('1')], b: [scalar('2')] })
    expect([...new Patch(base, 'a', undefined).fields.keys()]).toEqual(['b'])
    const patched = new Patch(base, 'b', new Slot('b', [scalar('3')], ['b']))
    expect(patched.getField('b')!.stack[0]).toBeInstanceOf(Scalar)
    expect([...patched.fields.keys()]).toEqual(['a', 'b'])
  })
  // §10.2 item 7: "carries ignored fallbacks" without a field map.
  it('an overlay answers "carries" from the widest layer\'s carrying keys and the other layers\' keys', () => {
    const flagged = new Obj(new Map([['x', new Slot('x', [scalar('1')], ['x'])]]), true)
    const widest = obj({ ...wide(100), c: [flagged] })
    const overlay = overlayOf([obj({ u: [new Subst(['nope'], true)] }), widest])
    expect(overlay.carries()).toBe(true)
    expect(overlay.carryingKeys()).toEqual(['c'])
    expect(overlay.fieldsBuilt).toBe(false)
    // A key in a narrower layer is merged and looked at: the fold flags it (F6).
    const folded = overlayOf([obj({ k1: [obj({ y: [scalar('2')] })] }), obj(wide(100))])
    expect(folded.carryingKeys()).toEqual(['k1'])
    expect(folded.fieldsBuilt).toBe(false)
    expect(overlayOf([obj({ u: [new Subst(['nope'], true)] }), obj(wide(100))]).carries()).toBe(false)
  })
  it('a §5.5 wrapper lists and counts its base\'s keys', () => {
    const base = obj(wide(3))
    const wrapped = new Substituted(base, new Subst(['p'], false), ['p'])
    expect(wrapped.fieldKeys()).toEqual(['k0', 'k1', 'k2'])
    expect(wrapped.nkeys()).toBe(3)
    expect(wrapped.fieldsBuilt).toBe(false)
  })
  it('a patch lists its keys and its carrying keys from its base and the one key', () => {
    const flagged = new Obj(new Map([['x', new Slot('x', [scalar('1')], ['x'])]]), true)
    const base = obj({ ...wide(3), c: [flagged] })
    const removed = new Patch(base, 'c', undefined)
    expect(removed.carryingKeys()).toEqual([])
    expect(removed.fieldKeys()).toEqual(['k0', 'k1', 'k2'])
    expect(removed.nkeys()).toBe(3)
    const replaced = new Patch(base, 'k1', new Slot('k1', [flagged], ['k1']))
    expect(replaced.carryingKeys()).toEqual(['c', 'k1'])
    expect(replaced.nkeys()).toBe(4)
    expect(removed.fieldsBuilt || replaced.fieldsBuilt).toBe(false)
  })
  // §10.2 item 6: an overlay lists its keys once, through wrappers.
  it('a nested overlay walked first keeps its keys as a prefix of the outer list', () => {
    const inner = overlayOf([obj({ b: [scalar('1')] }), obj({ a: [scalar('1')] })])
    const outer = overlayOf([obj({ c: [scalar('1')] }), inner])
    expect(outer.fieldKeys()).toEqual(['a', 'b', 'c'])
    expect(outer.fieldKeys()).toBe(outer.fieldKeys()) // listed once
    expect(inner.fieldKeys()).toEqual(['a', 'b'])
    expect(outer.nkeys()).toBe(3)
    expect(inner.fieldsBuilt || outer.fieldsBuilt).toBe(false)
    // A nested overlay whose keys are known is not walked again.
    const again = overlayOf([obj({ d: [scalar('1')] }), inner, inner])
    expect(again.fieldKeys()).toEqual(['a', 'b', 'd'])
  })
  it('a plain object answers a field read and "resolved" as tasks too', () => {
    const plain = obj({ a: [scalar('1')] })
    expect(run(plain.fieldTask('a'))).toBe(plain.getField('a'))
    expect(run(plain.resolvedTask())).toBe(true)
    expect(plain.lazy).toBe(false)
  })
  it('inert values (§10.2 item 9): scalars, document lists, resolved built lists, objects of inert entries', () => {
    const subst = new Subst(['r'], false)
    expect(inert(scalar('1'))).toBe(true)
    expect(inert(new Lst([subst]))).toBe(true) // a document list, even holding a substitution
    expect(inert(new Lst([subst], true))).toBe(false) // built while resolving and not resolved
    expect(inert(new Lst([scalar('1')], true))).toBe(true)
    expect(inert(subst)).toBe(false)
    const deep = obj({ a: [obj({ b: [new Lst([subst])] })] })
    expect(inert(deep)).toBe(true)
    expect(inert(deep)).toBe(true) // remembered
    expect(inert(obj({ a: [obj({ b: [subst] })], c: [scalar('2')] }))).toBe(false)
    expect(inert(obj({ a: [obj({ b: [scalar('1')] }), obj({ c: [subst] })] }))).toBe(false)
  })
  it('unresolved keys are found once and replayed; a failed source keeps failing', () => {
    let pulls = 0
    const keys = new UnresolvedKeys(
      (function* () {
        for (const k of ['a', 'b']) {
          pulls++
          yield k
        }
      })(),
    )
    expect(keys.keys().next().value).toBe('a')
    expect([...keys.keys()]).toEqual(['a', 'b'])
    expect([...keys.keys()]).toEqual(['a', 'b'])
    expect(pulls).toBe(2)
    const boom = new Error('boom')
    const failing = new UnresolvedKeys(
      (function* (): Generator<string> {
        yield 'a'
        throw boom
      })(),
    )
    expect(() => [...failing.keys()]).toThrow(boom)
    expect(() => [...failing.keys()]).toThrow(boom)
  })
  it('an unflagged object over a scalar is flagged once resolved (F6)', () => {
    const merged = fallback([obj({ x: [scalar('1')] })], [scalar('5')], UNMETERED)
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

  it('a value read inside a region that alone passes the budget is weighed only up to it', () => {
    // a18 is resolved before the break, so inside the region one lookup
    // returns all of it. V = 60, B = 600,000. Weighing stops once the value
    // passes B (§10.3, not normative): the count is B + 1.
    const lines = ['a0 = {v = 1}']
    for (let i = 1; i <= 18; i++) lines.push(`a${i} = { x = ${D}{a${i - 1}}, y = ${D}{a${i - 1}} }`)
    lines.push(`p = ${D}{?q}`, `q = ${D}{?p}${D}{a18}`)
    const r = counts(lines.join('\n'))
    expect(r.error).toBeInstanceOf(ResolutionLimitError)
    expect(r).toMatchObject({ lookups: 1, weight: 600001 })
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

describe('lookups (§3.3, §3.4)', () => {
  it('a path through a field that resolves to nothing is not found', () => {
    expect(load(`x = ${D}{?a.b}\na = ${D}{?nope}`)).toEqual({})
  })
  it('a restricted lookup whose middle key resolves to nothing removes it', () => {
    expect(load(`x = ${D}{?a.b.c}\na = {b = ${D}{?nope}, k = 1}`)).toEqual({ a: { k: 1 } })
  })
  it('a found leaf that resolves to nothing stays unresolved under allowUnresolved (§7.2, #123)', () => {
    const cfg = deferred(`a.x.y = ${D}{?unset}\nb = ${D}{a.x.y}`).resolve({ allowUnresolved: true, useSystemEnvironment: false })
    expect(cfg.isResolved()).toBe(false)
    expect(cfg.getConfig('a').toObject()).toEqual({ x: {} })
  })
  it('a merged leaf read by several references is rebuilt as the same stack (§3.5)', () => {
    expect(load(`d { x = [0] }\nc = ${D}{d}\nc { x += 1, x += 2 }\nr = ${D}{c.x}\ns = ${D}{c.x}`)).toEqual({
      d: { x: [0] },
      c: { x: [0, 1, 2] },
      r: [0, 1, 2],
      s: [0, 1, 2],
    })
  })
  it('under allowUnresolved, an unresolved object hidden by the next piece joins a list after all', () => {
    const cfg = deferred(`o = {u = ${D}{missing}}\nl = [z]\nb = ${D}{o} {"0" = a, u = 1} ${D}{l}`).resolve({
      allowUnresolved: true,
      useSystemEnvironment: false,
    })
    expect(cfg.getList('b')).toEqual(['a', 'z'])
  })
})

// Generated documents (rv-r2 fuzz set fzA) that reach paths no fixture does;
// values are the reference model's (010010) and py.hocon's with J7 (010063).
describe('fuzz regressions', () => {
  it('fzA/010010: a merged leaf rebuilt with the same entries is the same stack (§3.5)', () => {
    const src =
      `c : ${D}{?b}\na.x += 1\nc.k.y : ${D}{?b.k}\nc = [${D}{?d}]\n` +
      `c.y.k {k : null, k : {x += 1, y += 1, k : {y : 1, y {k += ${D}{?c.k}}}}}\na = ${D}{?a.k}\n`
    expect(load(src)).toEqual({ c: { y: { k: { k: { x: [1], y: [1], k: { y: { k: [] } } } } } }, a: { x: [1] } })
  })
  it('fzA/010063: a memoized object holding an unresolved leaf is read again (allowUnresolved)', () => {
    const src =
      `d.x.x = ${D}{?c.y.k}\nd.x.k : [0]\n` +
      `a.k.y = {k {y = {k : ${D}{?a.x}} ${D}{?c.k}, k = {k += ${D}{d.y}, k += 1}}} ${D}{d.y}\n`
    const cfg = deferred(src).resolve({ allowUnresolved: true, useSystemEnvironment: false })
    expect(cfg.isResolved()).toBe(false)
    expect(cfg.toObject()).toEqual({ d: { x: { k: [0] } }, a: { k: {} } })
    expect(() => cfg.getValue('a')).toThrow(NotResolvedError)
  })
})

describe('§4.4 a lookup that reaches EMPTY below a bottom concatenation', () => {
  // The EMPTY records the references written inside the bottom entry,
  // through its object and list pieces. Values are the reference model's.
  it('from a reference outside the field: a re-entry, caught by the optional', () => {
    expect(load(`a = {k = ${D}{?z}} ${D}{?b}\na = {m = 1}\nb = ${D}{?a.m}`)).toEqual({ a: { m: 1 }, b: 1 })
    expect(load(`a = [${D}{?z}] ${D}{?b}\na = {m = 1}\nb = ${D}{?a.m}`)).toEqual({ a: { m: 1 }, b: 1 })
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
  it('a resolved value nested past MAX_VALUE_DEPTH is a ResolveError naming the origin', () => {
    // x is 2,990 objects deep; y wraps a copy of it in 20 lists: past 3,000
    // levels, though far below the size bound (a value both too deep and too
    // large is reported as too large, tests/value-size-limit.test.ts).
    const src = `x${'.k'.repeat(2988)} = {}\ny = ${'['.repeat(20)}${D}{x}${']'.repeat(20)}\n`
    const cfg = parseStringWithOptions(src, { resolveSubstitutions: false, originDescription: 'deep.conf' })
    let err: unknown
    try {
      cfg.resolve()
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ResolveError)
    expect((err as Error).message).toMatch(/^deep\.conf: resolved value nested too deeply: more than 3000 levels/)
    expect(() => parseStringWithOptions(src, { resolveSubstitutions: false }).resolve()).toThrow(/^resolved value nested too deeply/)
  }, 60_000)
})
