// tests/overlay-key-index.test.ts
// #264, #277: an overlay of more than eight layers, once enough reads have
// missed, asks only the layers that hold a key (xx.hocon resolution-model §10.2
// item 1). The result must be the one a scan of every layer gives: `indexed`
// makes the index first, `overlay` reads without one.
import { describe, expect, it } from 'vitest'
import { parse } from '../src/index.js'
import { Overlay } from '../src/internal/resolver/merge.js'
import { Substituted } from '../src/internal/resolver/substituted.js'
import { Lst, Obj, Scalar, Slot, Subst, type Val } from '../src/internal/resolver/values.js'
import { overlayOf } from './_helpers/unmetered.js'

const num = (n: number): Scalar => new Scalar(String(n), 'number', false)
const obj = (fields: Record<string, Val[]>): Obj =>
  new Obj(new Map(Object.entries(fields).map(([k, st]) => [k, new Slot(k, st, ['p', k])])))

/** A plain object that counts the keys asked of it. */
function counted(o: Obj, asked: string[]): Obj {
  const get = o.getField.bind(o)
  o.getField = (k) => {
    asked.push(k)
    return get(k)
  }
  return o
}

const ref = new Subst(['s'], false)
const list = new Lst([new Subst(['r'], false)])
const twice = obj({ own2: [num(2)], obj: [obj({ b: [num(2)] })], twice: [list] })

// Ten layers, top first: a key of each layer's own, keys several layers hold,
// one object joined twice, and a substituted layer.
const layers = (): Obj[] => [
  obj({ own0: [num(0)], obj: [obj({ a: [num(0)] })] }),
  obj({ own1: [num(1)], late: [ref] }),
  twice,
  obj({ own3: [num(3)], late: [ref, list] }),
  new Substituted(obj({ own4: [obj({ d: [num(4)] })], obj: [obj({ c: [num(4)] })], late: [num(4)] }), ref, ['p']),
  obj({ own5: [num(5)], late: [num(5)] }),
  twice,
  obj({ own7: [num(7)], obj: [num(7)] }),
  obj({ own8: [num(8)], obj: [obj({ hidden: [num(8)] })] }),
  obj({ own9: [num(9)], own0: [num(9)] }),
]
const KEYS = ['own0', 'own1', 'own2', 'own3', 'own4', 'own5', 'own7', 'own8', 'own9', 'obj', 'late', 'twice']

/** A value as comparable data, its class and field order included; only shared leaves by identity. */
function data(v: Val): unknown {
  if (v instanceof Obj) return [v.constructor.name, v.flag, [...v.fields].map(([k, s]) => [k, s.stack.map(data)])]
  return v instanceof Scalar ? v.raw : v.id
}
const slot = (s: Slot | undefined): unknown => s && { stack: s.stack.map(data), path: s.pathSource, synth: s.synth }

function overlay(ls: Obj[], chain: boolean): Overlay {
  const o = overlayOf(ls)
  o.chain = chain
  return o
}
/** The same overlay after reads that missed often enough to pay for the index. */
function indexed(ls: Obj[], chain: boolean): Overlay {
  const o = overlay(ls, chain)
  for (let i = 0; i < 9; i++) expect(o.getField(`absent${i}`)).toBeUndefined()
  return o
}

describe('an overlay of more than eight layers (#264, #277)', () => {
  for (const chain of [false, true]) {
    const kind = chain ? 'concatenation' : 'walk'

    it(`${kind}: a restricted read gives what a scan gives`, () => {
      for (const k of [...KEYS, 'absent']) {
        const got = indexed(layers(), chain).getField(k)
        expect(slot(got), k).toEqual(slot(overlay(layers(), chain).getField(k)))
        expect(got === undefined, k).toBe(k === 'absent')
      }
    })

    it(`${kind}: the field map gives what a scan gives, in the same order`, () => {
      const got = indexed(layers(), chain).fields
      const want = new Map(KEYS.map((k) => [k, overlay(layers(), chain).getField(k)]))
      expect([...got.keys()]).toEqual([...overlay(layers(), chain).fields.keys()])
      expect([...got.keys()].sort()).toEqual([...KEYS].sort())
      for (const k of KEYS) expect(slot(got.get(k)), k).toEqual(slot(want.get(k)))
    })

    it(`${kind}: only the layers that hold a key are asked for it`, () => {
      const asked: string[] = []
      const o = indexed(Array.from({ length: 9 }, (_, i) => counted(obj({ [`k${i}`]: [num(i)] }), asked)), chain)
      asked.length = 0
      o.getField('k8')
      o.getField('absent')
      expect(asked).toEqual(['k8'])
    })

    it(`${kind}: a key only a nested overlay holds is found, without merging its other keys`, () => {
      const asked: string[] = []
      const top = counted(obj({ deep: [num(1)], other: [num(1)] }), asked)
      const nested = overlayOf([top, obj({ deep: [num(2)], own0: [num(3)] })])
      const o = indexed([...layers(), nested], chain)
      asked.length = 0
      expect(slot(o.getField('deep'))).toMatchObject({ stack: ['1'] })
      expect(asked).toEqual(['deep'])
      expect(slot(o.getField('own0'))).toMatchObject({ stack: ['0'] })
    })

    it(`${kind}: a small object joined over and over does not prevent the index`, () => {
      const asked: string[] = []
      const small = counted(obj({ s: [num(1)] }), asked)
      const rest = Array.from({ length: 9 }, (_, i) => counted(obj({ [`k${i}`]: [num(i)] }), asked))
      const o = indexed([...Array<Obj>(45).fill(small), ...rest], chain)
      asked.length = 0
      expect(slot(o.getField('k8'))).toMatchObject({ stack: ['8'] })
      expect(asked).toEqual(['k8'])
    })

    it(`${kind}: a wide object joined over and over is asked in turn, not indexed`, () => {
      const asked: string[] = []
      const wide = counted(obj(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`w${i}`, [num(i)]]))), asked)
      const o = overlay([counted(obj({ b: [num(2)] }), asked), ...Array<Obj>(9).fill(wide)], chain)
      for (let i = 0; i < 50; i++) o.getField(`absent${i}`)
      asked.length = 0
      expect(slot(o.getField('w1'))).toMatchObject({ stack: ['1'] })
      expect(asked).toEqual(['w1', 'w1']) // b's, then the first wide one's, which hides the rest
    })

    it(`${kind}: no layer's keys are listed for a few reads`, () => {
      let listed = 0
      const ls = layers()
      const map = ls[0]!.fields
      const keys = map.keys.bind(map)
      map.keys = () => {
        listed++
        return keys()
      }
      const o = overlay(ls, chain)
      o.getField('own9')
      for (let i = 0; i < 100; i++) o.getField('own0') // cached, or answered by the top layer
      expect(listed).toBe(0)
      for (let i = 0; i < 9; i++) o.getField(`absent${i}`)
      expect(listed).toBe(1)
      o.append(obj({ new: [num(1)] })) // the misses before it do not pay for another index
      o.getField('own0')
      expect(listed).toBe(1)
    })

    it(`${kind}: a layer added after a read is found`, () => {
      const o = indexed(layers(), chain)
      expect(o.getField('new')).toBeUndefined()
      o.append(obj({ new: [num(1)] }))
      expect(slot(o.getField('new'))).toMatchObject({ stack: ['1'] })
      for (let i = 0; i < 9; i++) o.getField(`later${i}`)
      o.pushTop(obj({ new: [num(2)] }))
      expect(slot(o.getField('new'))).toMatchObject({ stack: ['2'] })
    })
  }

  it('a document that joins ten objects loads the same in both modes', () => {
    const n = 10
    const text =
      Array.from({ length: n }, (_, i) => `o${i} = {k${i} = ${i}, last = ${i}, sub = {s${i} = ${i}}}\n`).join('') +
      `x = ${Array.from({ length: n }, (_, i) => `\${o${i}}`).join(' ')}\n`
    for (const allowUnresolved of [false, true]) {
      const c = parse(text, { resolveSubstitutions: false }).resolve({ allowUnresolved, useSystemEnvironment: false })
      const x = c.getValue('x')
      expect(x?.kind).toBe('object')
      if (x?.kind !== 'object') return
      expect([...x.fields.keys()]).toEqual(['k0', 'last', 'sub', ...Array.from({ length: n - 1 }, (_, i) => `k${i + 1}`)])
      expect(c.getNumber('x.last')).toBe(9)
      expect(c.getNumber('x.k4')).toBe(4)
      expect(c.getNumber('x.sub.s0')).toBe(0)
      expect(c.getNumber('x.sub.s9')).toBe(9)
    }
  })
})
