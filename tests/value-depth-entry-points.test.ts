// Every public entry point that walks a value tree gives the same outcome
// whatever the caller's stack: each walk is iterative, and a value nested past
// MAX_VALUE_DEPTH (3,000 levels of objects and lists, the root included) is a
// typed error, counted, not a stack overflow. Each entry point is run at 2,999,
// 3,000 and 3,001 levels from a shallow caller and from one that has used most
// of the stack, and the two outcomes must be equal.

import v8 from 'node:v8'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { fromYamlValue } from '../src/adapters/yaml.js'
import { Config, fromMap, parse, parseStringWithOptions } from '../src/index.js'
import type { AstNode } from '../src/internal/parser/ast.js'
import { buildTree, resolve } from '../src/internal/resolver/resolver.js'
import { relativize } from '../src/internal/resolver/structure-builder.js'
import { MAX_VALUE_DEPTH } from '../src/internal/depth.js'
import { validate } from '../src/zod.js'

const D = '$'

// A call that uses most of the stack before running `fn`: `go` recurses `n`
// times, its capacity measured with `go` itself (frame sizes differ by engine
// and platform), and 80% of it is used.
const go = <T,>(n: number, fn: () => T): T => (n === 0 ? fn() : go(n - 1, fn))
const capacity = (() => {
  let lo = 0
  let hi = 1 << 20
  while (hi - lo > 64) {
    const mid = (lo + hi) >> 1
    try {
      go(mid, () => 0)
      lo = mid
    } catch {
      hi = mid // the engine's stack ran out
    }
  }
  return lo
})()
const nearlyFull = <T,>(fn: () => T): T => go(Math.floor(capacity * 0.8), fn)

// The outcome as text, taken on the shallow side: a deep value is compared by
// its JSON (the engine's own serializer), never by a recursive deep-equal.
const settle = (fn: () => unknown): string => {
  try {
    const v = fn()
    return typeof v === 'string' ? v : JSON.stringify(v)
  } catch (e) {
    return `${(e as Error).name}: ${(e as Error).message}`
  }
}

/** `levels` objects, the root included: `{a: {a: … {x: 1}}}`. */
const nest = (levels: number): Record<string, unknown> => {
  let o: Record<string, unknown> = { x: 1 }
  for (let i = 1; i < levels; i++) o = { a: o }
  return o
}
/** `levels` containers, the root included: `{a: [[… [1]]]}`. */
const nestList = (levels: number): Record<string, unknown> => {
  let l: unknown = [1]
  for (let i = 2; i < levels; i++) l = [l]
  return { a: l }
}
/** `levels` YAML-shaped containers (a Map root, then lists and Maps in turn). */
const nestYaml = (levels: number): Map<string, unknown> => {
  let v: unknown = new Map([['x', 1]])
  for (let i = 2; i < levels; i++) v = i % 2 === 0 ? [v] : new Map([['a', v]])
  return new Map([['a', v]])
}
/** A document whose resolved value nests `levels` containers: `k` at levels - 1 below the root, and `s` its copy. */
const deepDoc = (levels: number) => `${'k.'.repeat(levels - 2)}k = {}\ns = ${D}{k}\n`

const LEVELS = [MAX_VALUE_DEPTH - 1, MAX_VALUE_DEPTH, MAX_VALUE_DEPTH + 1]

/**
 * For each of 2,999 / 3,000 / 3,001 levels: the outcome of `fn(levels)` is the
 * same from a shallow caller and from one with almost no stack left; it holds
 * a value up to MAX_VALUE_DEPTH and is `tooDeep` past it.
 */
const sameOutcome = (fn: (levels: number) => unknown, tooDeep: RegExp) => {
  for (const levels of LEVELS) {
    const shallow = settle(() => fn(levels))
    const deep = settle(() => nearlyFull(() => fn(levels)))
    expect(deep, `${levels} levels`).toBe(shallow)
    if (levels <= MAX_VALUE_DEPTH) expect(shallow, `${levels} levels`).not.toMatch(/^[A-Za-z]*Error: /)
    else expect(shallow, `${levels} levels`).toMatch(tooDeep)
  }
}

const unresolved = (src: string): Config => parseStringWithOptions(src, { env: {}, resolveSubstitutions: false })
/** A receiver whose `w.v` takes `d` from its source: the result nests 2 + d's levels. */
const receiver = () => unresolved(`w { v = ${D}{d} }\n`)
/** A source holding `d` such that `w.v = ${d}` nests `levels` containers. */
const source = (levels: number) => fromMap({ d: nest(levels - 2) })

describe('value depth: every entry point that walks a value tree, at 2,999 / 3,000 / 3,001 levels', { timeout: 120_000 }, () => {
  it('parse (the resolver and the conversion of its result) and toObject', () => {
    sameOutcome((n) => parse(deepDoc(n), { env: {} }).toObject(), /^ResolveError: resolved value nested too deeply/)
  })

  it('parse without resolving (the pending view), then resolve()', () => {
    sameOutcome((n) => unresolved(deepDoc(n)).resolve().toObject(), /^ResolveError: resolved value nested too deeply/)
    sameOutcome((n) => unresolved(`${deepDoc(n)}t = ${D}{k}\n`).isResolved(), /^ResolveError: resolved value nested too deeply/)
  })

  it('resolve({ allowUnresolved }) keeps a placeholder next to a deep value (pending view, strip, getters)', () => {
    sameOutcome((n) => {
      const c = unresolved(`${deepDoc(n)}u = ${D}{missing}\n`).resolve({ allowUnresolved: true })
      return [c.isResolved(), c.has('u'), c.toObject()]
    }, /^ResolveError: resolved value nested too deeply/)
  })

  it('withFallback: a deep source under an unresolved receiver, then resolve()', () => {
    sameOutcome((n) => receiver().withFallback(source(n)).resolve().toObject(), /^ResolveError: resolved value nested too deeply/)
  })

  it('withFallback: two deep resolved trees merged level by level', () => {
    // At 3,001 levels fromMap refuses the input: no Config that deep exists.
    sameOutcome((n) => {
      const merged = fromMap(nest(n)).withFallback(fromMap({ ...nest(n), y: 2 }))
      const lists = fromMap(nestList(n)).withFallback(fromMap(nestList(n)))
      return [merged.isResolved(), merged.toObject(), lists.toObject()]
    }, /^ConfigError: fromMap: value nested too deeply/)
  })

  it('resolveWith: a deep source (merge, key shape, shape filter)', () => {
    sameOutcome((n) => receiver().resolveWith(source(n)).toObject(), /^ResolveError: resolved value nested too deeply/)
  })

  // `k.k.….k = ${d}` with d = {x: 1}: the receiver's own keys go `levels` - 2
  // objects deep, so its key shape and the shape filter walk every level.
  const deepReceiver = (levels: number, more = '') => unresolved(`${'k.'.repeat(levels - 2)}k = ${D}{d}\n${more}`)
  const deepPath = (levels: number) => `${Array(levels - 1).fill('k').join('.')}.x`
  it('resolveWith: a deep receiver (key shape, shape filter)', () => {
    sameOutcome((n) => {
      const c = deepReceiver(n).resolveWith(fromMap({ d: { x: 1 }, e: 2 }))
      return [c.has('e'), c.getNumber(deepPath(n)), c.toObject()]
    }, /^ResolveError: resolved value nested too deeply/)
    sameOutcome((n) => {
      const c = deepReceiver(n, `u = ${D}{missing}\n`).resolveWith(fromMap({ d: { x: 1 } }), { allowUnresolved: true })
      return [c.isResolved(), c.has('u'), c.has(deepPath(n)), c.toObject()]
    }, /^ResolveError: resolved value nested too deeply/)
  })

  it('resolveWith({ allowUnresolved }): a deep source next to a placeholder', () => {
    sameOutcome((n) => {
      const c = unresolved(`w { v = ${D}{d} }\nu = ${D}{missing}\n`).resolveWith(source(n), { allowUnresolved: true })
      return [c.isResolved(), c.has('w.v'), c.toObject()]
    }, /^ResolveError: resolved value nested too deeply/)
  })

  it('fromMap, objects and lists (a cyclic input meets the same bound)', () => {
    sameOutcome((n) => fromMap(nest(n)).toObject(), /^ConfigError: fromMap: value nested too deeply: more than 3000 levels/)
    sameOutcome((n) => fromMap(nestList(n)).toObject(), /^ConfigError: fromMap: value nested too deeply: more than 3000 levels/)
  })

  it('fromYamlValue, Maps and lists', () => {
    sameOutcome((n) => fromYamlValue(nestYaml(n)).toObject(), /^ConfigError: yaml: value nested too deeply: more than 3000 levels/)
  })

  it('renderHocon', () => {
    sameOutcome((n) => fromMap(nest(n)).renderHocon(), /^ConfigError: fromMap: value nested too deeply/)
    sameOutcome((n) => fromMap(nestList(n)).renderHocon(), /^ConfigError: fromMap: value nested too deeply/)
  })

  it('the getters', () => {
    const deepest = (n: number) => Array(n - 1).fill('a').join('.') // the innermost object
    sameOutcome((n) => {
      const c = fromMap(nest(n))
      return [c.get('a'), c.getConfig('a').toObject(), c.getValue(deepest(n))?.kind, c.has(`${deepest(n)}.x`), c.getNumber(`${deepest(n)}.x`)]
    }, /^ConfigError: fromMap: value nested too deeply/)
    sameOutcome((n) => fromMap(nestList(n)).getList('a'), /^ConfigError: fromMap: value nested too deeply/)
  })

  it('zod validate (the prototype-key filter walks the whole value)', () => {
    sameOutcome((n) => validate(fromMap(nest(n)), z.any()), /^ConfigError: fromMap: value nested too deeply/)
  })
})

// Phase 1 (the structure builder) keeps its open builds on an explicit stack,
// and an include's relativization walks iteratively: their stack cost does not
// grow with the document's depth. The AST is built directly, so the parser's
// own depth (a separate bound) is not what is measured.
describe('value depth: the structure builder, at 2,999 / 3,000 / 3,001 levels', { timeout: 120_000 }, () => {
  const pos = { line: 1, col: 1 }
  const scalar: AstNode = { kind: 'scalar', raw: '1', valueType: 'number', pos }
  /** `levels` objects, the root included: `a { a { … x = 1 } }`. */
  const objects = (levels: number): AstNode => {
    let node: AstNode = { kind: 'object', fields: [{ key: ['x'], value: scalar, append: false, pos }], pos }
    for (let i = 1; i < levels; i++) node = { kind: 'object', fields: [{ key: ['a'], value: node, append: false, pos }], pos }
    return node
  }
  /** The root and `levels` - 1 lists: `a = [[… [1]]]`. */
  const lists = (levels: number): AstNode => {
    let node: AstNode = { kind: 'array', items: [scalar], pos }
    for (let i = 2; i < levels; i++) node = { kind: 'array', items: [node], pos }
    return { kind: 'object', fields: [{ key: ['a'], value: node, append: false, pos }], pos }
  }
  const opts = { env: {}, baseDir: undefined, readFileSync: (): string => { throw new Error('no files') } }
  const load = (ast: AstNode) => Config._fromResolvedValue(resolve(ast, opts)).toObject()

  it('objects and lists built from the AST, then resolved', () => {
    sameOutcome((n) => load(objects(n)), /^ResolveError: resolved value nested too deeply/)
    sameOutcome((n) => load(lists(n)), /^ResolveError: resolved value nested too deeply/)
  })

  it('an included tree relativized under a prefix (no value bound here: every size builds)', () => {
    const depthOf = (n: number) => {
      const tree = relativize(buildTree(objects(n), opts), ['p'])
      let depth = 0
      for (let o: unknown = tree; o !== undefined; depth++) o = (o as { fields: Map<string, { stack: unknown[] }> }).fields.get('a')?.stack[0]
      return depth
    }
    for (const n of LEVELS) {
      expect(settle(() => nearlyFull(() => depthOf(n))), `${n} levels`).toBe(settle(() => depthOf(n)))
      expect(settle(() => depthOf(n))).toBe(String(n))
    }
  })
})

// fromHocon (withFallback / resolveWith on a resolved Config) gives each slot
// its path only when something reads it: a copied path per slot made a deep
// chain's tree cost O(n²) memory (O(n³) for a nested chain's n²/2 slots).
// Heap growth is compared across sizes, not against an absolute figure.
describe('value depth: withFallback of a resolved deep chain stays within linear memory', () => {
  it('the retained heap grows about linearly with depth (2,900 levels)', { timeout: 120_000 }, () => {
    v8.setFlagsFromString('--expose_gc')
    const gc = vm.runInNewContext('gc') as () => void
    const retained = (levels: number): number => {
      const a = fromMap(nest(levels))
      const b = fromMap(nest(levels))
      gc()
      const before = process.memoryUsage().heapUsed
      const keep: Config[] = []
      for (let i = 0; i < 4; i++) keep.push(a.withFallback(b))
      gc()
      const grown = process.memoryUsage().heapUsed - before
      expect(keep[3]!.has('a')).toBe(true)
      return grown
    }
    retained(725) // warm up
    const half = retained(1450)
    const full = retained(2900)
    // Linear: doubling the depth about doubles the heap (quadratic would be 4×).
    expect(full / half).toBeLessThan(3)
  })
})
