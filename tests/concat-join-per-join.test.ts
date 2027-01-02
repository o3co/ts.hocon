// tests/concat-join-per-join.test.ts
// #273: a concatenation's object joins are folded join by join (xx.hocon#178,
// resolution-model §10.2 item 1), item 9's duplicate skip judged against the
// joining object's own entries only. Judged against everything folded from the
// layers above (one flat fold), the same object joined twice lost its later
// join and keys came out in another order.
//
// The expected values are the reference model's (xx.hocon#178, 3f7edcc), key
// order included; the model gives the same value in both modes on each one
// (xx main 46d013d). The documents are #178's ring and the smallest documents of
// its concat-join gate families that develop got wrong (duplicate, armed, and
// flagged, the last over a scalar, a boolean and a list). Key order is read by
// walking the values' `fields` Maps (`_renderJSONForTest` sorts keys).
import { describe, expect, it } from 'vitest'
import { parse } from '../src/index.js'
import type { ReadonlyHoconValue } from '../src/value.js'
import { Overlay, consolidate, foldInto } from '../src/internal/resolver/merge.js'
import { Lst, Obj, Scalar, Slot, Subst, Unresolved, type Val, inert, stackIgnoresFallbacks } from '../src/internal/resolver/values.js'
import { UNMETERED, overlayOf } from './_helpers/unmetered.js'

const RING =
  'a0 = {k1 = 1} ${?a1} {y = ${?a1}} ${?a1}\n' +
  'a1 = {k2 = 1} ${?a2} {y = ${?a2}} ${?a2}\n' +
  'a2 = {k0 = 1} ${?a0} {y = ${?a0}} ${?a0}\n'
const RING_WANT =
  '{"a0": {"k1": 1, "k2": 1, "k0": 1, "y": {"k0": 1, "k2": 1, "y": {"k0": 1}}}, ' +
  '"a1": {"k2": 1, "k0": 1, "y": {"k0": 1}}, "a2": {"k0": 1}}'
const RING_B =
  '"b": {"k1": 1, "k2": 1, "k0": 1, "y": {"k0": 1, "k2": 1, "y": {"k0": 1}}}'

const CASES: Record<string, readonly [string, string]> = {
  ring: [RING, RING_WANT],
  // the same object joined three times before and once after another piece
  duplicate_0573: [
    ('a0 = {k1 = 1} ${?a1} ${?a1} ${?a1} {y = ${?a1}} ${?a1}\n' +
      'a1 = {k0 = 1} ${?a0} ${?a0} ${?a0} {y = ${?a0}} ${?a0}\n').repeat(2) +
      'pad = [1, 1]\n',
    '{"a0": {"k1": 1, "k0": 1, "y": {"k0": 1, "k1": 1, "y": {"k0": 1, "k1": 1, "y": {"k0": 1}}}}, ' +
      '"a1": {"k0": 1, "k1": 1, "y": {"k0": 1, "k1": 1, "y": {"k0": 1}}}, "pad": [1, 1]}',
  ],
  // the same object joined on both sides of literal objects that repeat a key
  duplicate_0998: [
    ('a0 = {k1 = 1} ${?a1} {y = ${?a1}} {k1 = 1} {k1 = 1} ${?a1}\n' +
      'a1 = {k0 = 1} ${?a0} {y = ${?a0}} {k0 = 1} {k0 = 1} ${?a0}\n').repeat(2),
    '{"a0": {"k1": 1, "k0": 1, "y": {"k0": 1, "k1": 1, "y": {"k0": 1, "k1": 1, "y": {"k0": 1}}}}, ' +
      '"a1": {"k0": 1, "k1": 1, "y": {"k0": 1, "k1": 1, "y": {"k0": 1}}}}',
  ],
  // a ring of joins written twice, with an object every link shares (§10.3)
  armed_0166: [
    ('a0 = {x = 1} {k1 = 1} ${?a1} {y = ${?a1}} ${?a1}\n' +
      'a1 = {x = 1} {k0 = 1} ${?a0} {y = ${?a0}} ${?a0}\n').repeat(2),
    '{"a0": {"x": 1, "k1": 1, "k0": 1, "y": {"x": 1, "k0": 1, "k1": 1, "y": {"x": 1, "k0": 1, "k1": 1, ' +
      '"y": {"x": 1, "k0": 1}}}}, "a1": {"x": 1, "k0": 1, "k1": 1, "y": {"x": 1, "k0": 1, "k1": 1, ' +
      '"y": {"x": 1, "k0": 1}}}}',
  ],
  // the joined result over a scalar: F6 copies it flagged, with the same fields
  flagged_0050: [
    RING + 'b = 5\nb = {k1 = 1} ${?a1} {y = ${?a1}} ${?a1}\n',
    `${RING_WANT.slice(0, -1)}, ${RING_B}}`,
  ],
  // over a boolean, read through the flagged copy as well
  flagged_0543: [
    'r1 = ${?b.y.k0}\nr2 = ${?b.k1}\n' +
      'a0 = {k1 = 1} ${?a1} {y = ${?a1}} ${?a1} ${?a1}\n' +
      'a1 = {k0 = 1} ${?a0} {y = ${?a0}} ${?a0} ${?a0}\n' +
      'b = true\nb = {k1 = 1} ${?a1} {y = ${?a1}} ${?a1} ${?a1}\n',
    '{"r1": 1, "r2": 1, "a0": {"k1": 1}, "a1": {"k0": 1, "k1": 1, "y": {"k1": 1}}, ' +
      '"b": {"k1": 1, "k0": 1, "y": {"k1": 1, "k0": 1, "y": {"k1": 1}}}}',
  ],
  // over a list
  flagged_0930: [
    RING + 'b = [1]\nb = {k1 = 1} ${?a1} {y = ${?a1}} ${?a1}\n',
    `${RING_WANT.slice(0, -1)}, ${RING_B}}`,
  ],
}

/** The value as plain JSON data, keys in the order of the `fields` Maps. */
function plain(v: ReadonlyHoconValue): unknown {
  if (v.kind === 'object') return Object.fromEntries([...v.fields].map(([k, x]) => [k, plain(x)]))
  if (v.kind === 'array') return v.items.map(plain)
  if (v.valueType === 'number') return Number(v.raw)
  if (v.valueType === 'boolean') return v.raw === 'true'
  if (v.valueType === 'null') return null
  return v.raw
}

describe('a concatenation folds its object joins join by join (#273)', () => {
  for (const allowUnresolved of [false, true]) {
    const mode = allowUnresolved ? 'allowUnresolved' : 'strict'
    for (const [name, [text, want]] of Object.entries(CASES)) {
      it(`${name} (${mode}): key order is the model's`, () => {
        const c = parse(text, { resolveSubstitutions: false }).resolve({ allowUnresolved, useSystemEnvironment: false })
        const root = c.getValue('')
        expect(root).toBeDefined()
        expect(JSON.stringify(plain(root!))).toBe(JSON.stringify(JSON.parse(want)))
      })
    }
  }

  it("the ring's a0.y is {k0, k2, y}", () => {
    const c = parse(RING, { resolveSubstitutions: false }).resolve({ useSystemEnvironment: false })
    const y = c.getValue('a0.y')
    expect(y?.kind).toBe('object')
    if (y?.kind === 'object') expect([...y.fields.keys()]).toEqual(['k0', 'k2', 'y'])
  })
})

// §10.2 item 9's skip itself, on a two-join chain built by consolidate.

const one = (): Scalar => new Scalar('1', 'number', false)
const child = (): Obj => new Obj(new Map([['x', new Slot('x', [one()], ['k', 'x'])]]))

/** Two joined objects of one concatenation, each with its own slot for `k`, the upper on top. */
function twoJoins(top: Val[], bottom: Val[]): readonly [Overlay, Slot] {
  const upper = new Slot('k', top, ['u', 'k'])
  const lower = new Slot('k', bottom, ['l', 'k'])
  const [made] = consolidate([new Obj(new Map([['k', lower]])), new Obj(new Map([['k', upper]]))], UNMETERED)
  expect(made).toBeInstanceOf(Overlay)
  return [made as Overlay, upper]
}

describe("item 9's skip is judged against the joining object's entries (#273)", () => {
  for (const via of ['getField', 'fields'] as const) {
    const read = (o: Overlay): Slot | undefined => (via === 'fields' ? o.fields.get('k') : o.getField('k'))

    it(`a join of entries already below keeps the joining slot (${via})`, () => {
      // The joining slot holds every (inert) entry of the result below, so the
      // join adds nothing and is the joining slot itself, not a merge.
      const c = child()
      const [ov, upper] = twoJoins([c], [c])
      expect(read(ov)).toBe(upper)
    })

    for (const kase of ['kept', 'not-inert', 'not-below'] as const) {
      it(`a join that adds something is folded (${kase}, ${via})`, () => {
        // The skip applies only when the joining slot keeps nothing unresolved
        // and holds the same inert entries as the result below; otherwise the
        // join is folded into a synthesized slot at the joining object's path.
        const c = child()
        let top: Val[]
        let bottom: Val[]
        if (kase === 'kept') {
          top = [c, new Unresolved(new Subst(['m'], false))]
          bottom = [c]
        } else if (kase === 'not-inert') {
          const held = new Obj(new Map([['x', new Slot('x', [new Subst(['m'], false)], ['k', 'x'])]]))
          top = [held]
          bottom = [held]
        } else {
          top = [c]
          bottom = [child()] // an equal object, another instance
        }
        const [ov, upper] = twoJoins(top, bottom)
        const got = read(ov)
        expect(got).toBeDefined()
        expect(got).not.toBe(upper)
        expect(got!.synth).toBe(true)
        expect(got!.pathSource).toEqual(upper.pathSource)
      })
    }
  }

})

// The fold against the reference model's chain_field written out plainly
// (each join copies the result so far), on small hand-made chains that reach
// each step: an append (F3/F4), a merge (F5), a skip after an F7 fold, a fold
// after a skip, a skip over a duplicate entry, a kept entry, and the F2 stop.

function modelChainField(k: string, layers: Obj[]): Slot | undefined {
  const found: Slot[] = []
  for (const layer of layers) {
    const f = layer.getField(k)
    if (f === undefined) continue
    found.push(f)
    if (stackIgnoresFallbacks(f.stack)) break
  }
  let r: Slot | undefined
  for (const f of found.reverse()) {
    if (r === undefined) {
      r = f
      continue
    }
    const mine = new Set<Val>(f.stack)
    if (!f.stack.some((x) => x instanceof Unresolved) && r.stack.every((x) => mine.has(x) && inert(x))) {
      r = f
      continue
    }
    r = new Slot(k, foldInto([...f.stack], r.stack, true, UNMETERED), f.pathSource, true)
  }
  return r
}

/** A slot's form: its entries by identity (a merge overlay by its layers), and whether it is synthesized. */
function form(s: Slot | undefined): unknown {
  if (s === undefined) return undefined
  const ids = s.stack.map((x) => (x instanceof Overlay ? ['overlay', x.layers.map((l) => l.id)] : x.id))
  return { ids, synth: s.synth, path: s.pathSource }
}

describe("a concatenation's fold is the model's chain_field (#273)", () => {
  const holding = (...entries: Val[]): Obj => new Obj(new Map([['k', new Slot('k', entries, ['p', 'k'])]]))
  const s1 = new Subst(['s1'], false)
  const s2 = new Subst(['s2'], false)
  const s3 = new Subst(['s3'], false)
  const o1 = child()
  const o2 = child()
  const raw = new Lst([new Subst(['r'], false)]) // a document list: inert, and it does not ignore fallbacks
  const raw2 = new Lst([new Subst(['r2'], false)])
  const shared = holding(raw)
  // layers top first, and the entries the fold gives (0: the top layer's own slot)
  const chains: Record<string, readonly [() => Obj[], number]> = {
    append: [() => [holding(s1), holding(s2), holding(s3)], 3],
    merge: [() => [holding(o1), holding(o2)], 1],
    'skip after a fold': [() => [holding(o1, raw), holding(raw), holding(o1)], 0],
    'fold after a skip': [() => [holding(s2), holding(o1, raw), holding(raw), holding(o1)], 3],
    'one object joined three times': [() => [shared, shared, holding(s1), shared], 4],
    // R = [raw2, raw] holds raw twice after the next join, [raw, raw2, raw]:
    // two distinct entries, both the top's own, so the top join is skipped
    'skip over a duplicate': [() => [holding(raw, raw2), holding(raw), holding(raw2), holding(raw)], 0],
    kept: [() => [holding(o1, new Unresolved(s1)), holding(o1)], 3],
    'F2 stop': [() => [holding(s1), holding(new Scalar('1', 'number', false)), holding(s2)], 2],
  }
  for (const [name, [make, entries]] of Object.entries(chains)) {
    it(name, () => {
      const layers = make()
      const ov = overlayOf([...layers])
      ov.chain = true
      const want = modelChainField('k', layers)
      const got = ov.getField('k')
      expect(form(got)).toEqual(form(want))
      if (entries === 0) expect(got).toBe(layers[0]!.getField('k'))
      else expect(got!.stack).toHaveLength(entries)
    })
  }
})
