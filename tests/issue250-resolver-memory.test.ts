/**
 * ts.hocon#250 — on 1.14.x a small, flat document could make the resolver
 * build memory far past its input:
 *
 * - its cache keyed every cached value by its full dotted path as a string,
 *   so `c_i = { v = ${c_(i-1)} {} }` (N lines) held about N³/3 characters
 *   and ended in a fatal heap out-of-memory at N = 3,000;
 * - per place, a resolved value can hold O(N²) objects and lists, which
 *   toObject() builds;
 * - toObject() recursed, and threw an untyped RangeError from about 2,000
 *   levels.
 *
 * 1.14.5 keys the cache by path segments (same entries, same lookups), caps
 * it at 8,000,000 cached paths, caps the resolved value at 5,000,000 objects
 * and lists counted once per place, and converts with recursion for the first
 * 64 levels and an explicit stack below them.
 *
 * The two caps are definitions (internal/resolver/limits.ts). Their counting
 * and their errors are tested at small limits, through withLimitsForTesting,
 * which the package does not export; the tests also pin the limits in effect
 * without the hook, and the value cap has one cheap test at its own size.
 */
import { describe, expect, it, vi } from 'vitest'
import { Config, ConfigError, fromMap, parse, parseAsync, ResolveError } from '../src/index.js'
import type { HoconValue } from '../src/value.js'
import { cacheNodeLimit, MAX_CACHE_NODES, MAX_VALUE_CONTAINERS, valueContainerLimit, withLimitsForTesting } from '../src/internal/resolver/limits.js'
import { PathCache } from '../src/internal/resolver/path-cache.js'

const refs = (ref: string, n: number) => Array(n).fill(ref).join(', ')

// Sequential: the hook lowers the limit for the whole module while it runs.
describe.sequential('ts.hocon#250: the resolved value is capped at 5,000,000 objects and lists', () => {
  // The limit is a definition; its counting and its error are tested at small
  // limits, through an internal hook the package does not export. Every parse
  // here passes env: {}, so a variable in the runner's environment cannot
  // resolve a substitution these documents leave to the config.
  const message = (limit: number) => `resolved value too large: more than ${limit} objects and lists`
  const under = <T>(limit: number, fn: () => T): T => withLimitsForTesting({ valueContainers: limit }, fn)
  const outcome = (limit: number, fn: () => unknown): string =>
    under(limit, () => {
      try {
        fn()
        return 'loads'
      } catch (e) {
        return `${(e as Error).constructor.name}: ${(e as Error).message}`
      }
    })
  // The smallest limit fn succeeds under: the objects and lists it returns.
  const containers = (fn: () => unknown): number => {
    let lo = 0
    let hi = 1 << 16
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (outcome(mid, fn) === 'loads') hi = mid
      else lo = mid
    }
    return hi
  }
  const p = (src: string) => () => parse(src, { env: {} })
  // w_i = ${s_i} ${s_i}, s_i = { x = ${w_(i-1)} }: (N + 1)(N + 2) per place.
  const w = (n: number) => {
    let src = 'w0 = {}\n'
    for (let i = 1; i <= n; i++) src += `s${i} = { x = \${w${i - 1}} }\nw${i} = \${s${i}} \${s${i}}\n`
    return src
  }
  // Lists that share lists: root 1, e 1, l 1 + 10, out 1 + 10 × 11 = 124.
  const sharedLists = `e = {}\nl = [${refs('${e}', 10)}]\nout = [${refs('${l}', 10)}]`

  it.each([
    ['w_i at 20', w(20), 462],
    ['w_i at 40', w(40), 1722],
    ['lists that share lists', sharedLists, 124],
    // Root 1, a 1 + 1, b 1 + 3 × 2.
    ['a value in three places', 'a = [{}]\nb = [${a}, ${a}, ${a}]', 10],
  ])('%s: loads at exactly its count, fails one below with the typed error', (_name, src, count) => {
    expect(containers(p(src))).toBe(count)
    expect(outcome(count, p(src))).toBe('loads')
    expect(outcome(count - 1, p(src))).toBe(`ResolveError: ${message(count - 1)}`)
  })

  it('prefixes the origin description, from parse, parseAsync and resolveWith', async () => {
    const origin = { env: {}, originDescription: 'app.conf' }
    expect(outcome(123, () => parse(sharedLists, origin))).toBe(`ResolveError: app.conf: ${message(123)}`)
    const asyncMessage = await under(123, () => parseAsync(sharedLists, origin).then(() => 'loads', (e: Error) => e.message))
    expect(asyncMessage).toBe(`app.conf: ${message(123)}`)
    // resolveWith names the config it resolves, not the source.
    const target = parse('x = ${out}\n', { ...origin, resolveSubstitutions: false })
    const source = parse(sharedLists, { env: {}, originDescription: 'source.conf' })
    expect(outcome(111, () => target.resolveWith(source))).toBe(`ResolveError: app.conf: ${message(111)}`)
  })

  it('applies to parseAsync and to a deferred resolve() too', async () => {
    const asyncOutcome = await under(123, async () => {
      try {
        await parseAsync(sharedLists, { env: {} })
        return 'loads'
      } catch (e) {
        return (e as Error).message
      }
    })
    expect(asyncOutcome).toBe(message(123))
    const deferred = parse(sharedLists, { env: {}, resolveSubstitutions: false })
    expect(outcome(123, () => deferred.resolve())).toBe(`ResolveError: ${message(123)}`)
    expect(outcome(124, () => deferred.resolve())).toBe('loads')
  })

  it('counts what resolveWith returns, after dropping the source-only keys', () => {
    const source = parse(sharedLists, { env: {} })
    const small = parse('x = ${e}\ny = []\n', { env: {}, resolveSubstitutions: false })
    // Root, x and y: the source's 124 are not returned.
    expect(containers(() => small.resolveWith(source))).toBe(3)
    const big = parse('x = ${out}\n', { env: {}, resolveSubstitutions: false })
    // Root, and x holding out's 111.
    expect(containers(() => big.resolveWith(source))).toBe(112)
  })

  it('counts allowUnresolved results after stripping the unresolved fields', () => {
    const src = `k = [{}]\nw = [${refs('{}', 50)}, \${nope}]\n`
    const cfg = parse(src, { env: {}, resolveSubstitutions: false })
    // Root and k: w, with its 51 lists and objects, is stripped.
    expect(containers(() => cfg.resolve({ allowUnresolved: true }))).toBe(3)
    expect(containers(() => cfg.resolveWith(parse('q = 1', { env: {} }), { allowUnresolved: true }))).toBe(3)
  })

  it('restores the default limit after the hook, even when it throws', () => {
    expect(() => under(1, p(sharedLists))).toThrow(ResolveError)
    expect(p(sharedLists)).not.toThrow()
  })

  it('is 5,000,000 by default: a 6-line document past it fails fast with the typed error', () => {
    // Per place: root 1, e 1, l1 1 + 1,000, l2 1 + 1,000 × 1,001, out
    // 1 + 3 × 1,001,001, pad 1 + 993 × 1,001, pad2 1 + 998: 5,000,001. The
    // lists are shared, so this takes milliseconds, not the memory it names.
    expect(MAX_VALUE_CONTAINERS).toBe(5_000_000)
    expect(valueContainerLimit()).toBe(5_000_000)
    const src = [
      'e = {}',
      `l1 = [${refs('${e}', 1000)}]`,
      `l2 = [${refs('${l1}', 1000)}]`,
      `out = [${refs('${l2}', 3)}]`,
      `pad = [${refs('${l1}', 993)}]`,
      `pad2 = [${refs('${e}', 998)}]`,
    ].join('\n')
    expect(() => parse(src, { env: {} })).toThrow(ResolveError)
    expect(() => parse(src, { env: {} })).toThrow(message(5_000_000))
  })

  it('counts each shared value once, however often it is shared', () => {
    // A list of 2,000 scalars, doubled 16 times: 65,536 lists and 131 million
    // scalars per place, from 18 lines. Walking every place took 1.5 s; each
    // value is now walked once.
    let s = `x0 = [${refs('1', 2000)}]\n`
    for (let i = 1; i <= 16; i++) s += `x${i} = [\${x${i - 1}}, \${x${i - 1}}]\n`
    const t0 = performance.now()
    parse(s, { env: {} })
    expect(performance.now() - t0).toBeLessThan(500)
  })

  it('checks shared lists for placeholders once under allowUnresolved', () => {
    // x_i holds x_(i-1) twice: 2^26 places. Stripping the unresolved field
    // checked each place for placeholders before the limit could reject it
    // (seconds here, and 2^n: small enough that a regression fails the bound
    // instead of hanging the run).
    let s = 'x0 = [1]\n'
    for (let i = 1; i <= 26; i++) s += `x${i} = [\${x${i - 1}}, \${x${i - 1}}]\n`
    s += 'w = ${nope}\n'
    const cfg = parse(s, { env: {}, resolveSubstitutions: false })
    const t0 = performance.now()
    expect(() => cfg.resolve({ allowUnresolved: true })).toThrow(ResolveError)
    expect(() => cfg.resolveWith(parse('q = 1', { env: {} }), { allowUnresolved: true })).toThrow(ResolveError)
    expect(performance.now() - t0).toBeLessThan(1000)
  })

})

describe('ts.hocon#250: toObject converts values of any depth', () => {
  it('converts a value 20,000 levels deep (a RangeError before)', () => {
    // Built directly: every way to build one through the API stops at the
    // engine's stack first.
    let v: HoconValue = { kind: 'object', fields: new Map([['leaf', { kind: 'scalar', raw: '1', valueType: 'number' }]]) }
    for (let i = 0; i < 20000; i++) {
      v = i % 2 === 0 ? { kind: 'object', fields: new Map([['v', v]]) } : { kind: 'array', items: [v] }
    }
    let x = new Config({ kind: 'object', fields: new Map([['a', v]]) }, { resolved: true }).toObject().a
    let depth = 0
    for (;;) {
      if (Array.isArray(x)) x = x[0]
      else if (x !== null && typeof x === 'object' && 'v' in x) x = (x as { v: unknown }).v
      else break
      depth++
    }
    expect(depth).toBe(20000)
    expect(x).toEqual({ leaf: 1 })
  })

  // The first 64 levels recurse as before and deeper ones use an explicit
  // stack: each case below runs at the top and under 600 single-item lists.
  const wrap = (v: HoconValue, n: number): Config => {
    for (let i = 0; i < n; i++) v = { kind: 'array', items: [v] }
    return new Config({ kind: 'object', fields: new Map([['w', v]]) }, { resolved: true })
  }
  const unwrap = (out: unknown, n: number): unknown => {
    let x = (out as { w: unknown }).w
    for (let i = 0; i < n; i++) x = (x as unknown[])[0]
    return x
  }
  const valueOf = (src: string): HoconValue => (parse(src, { env: {} }) as unknown as { root: HoconValue }).root

  for (const n of [0, 600]) {
    describe(`under ${n} lists`, () => {
      it('throws ConfigError on a value that holds itself, and converts a shared one', () => {
        const one: HoconValue = { kind: 'scalar', raw: '1', valueType: 'number' }
        const shared: HoconValue = { kind: 'array', items: [one] }
        const ok: HoconValue = { kind: 'object', fields: new Map([['a', shared], ['b', { kind: 'array', items: [shared, shared] }]]) }
        expect(unwrap(wrap(ok, n).toObject(), n)).toEqual({ a: [1], b: [[1], [1]] })
        const loop = { kind: 'object', fields: new Map<string, HoconValue>() } as HoconValue & { kind: 'object' }
        loop.fields.set('self', loop)
        expect(() => wrap(loop, n).toObject()).toThrow(ConfigError)
      })

      it('makes own data properties, whatever Array.prototype defines', () => {
        let intercepted = 0 // a counter: pushing onto an array would reach the accessor itself
        const cfg = wrap(valueOf('a = [1, [2]]\nb { c = 3 }'), n)
        let out: unknown
        // Only the conversion runs while Array.prototype has the accessors;
        // the assertions run after they are removed.
        const indices = ['0', '1', '2']
        for (const i of indices) {
          Object.defineProperty(Array.prototype, i, {
            configurable: true,
            get() { return 'inherited' },
            set() { intercepted++ },
          })
        }
        try {
          out = cfg.toObject()
        } finally {
          for (const i of indices) delete (Array.prototype as unknown as Record<string, unknown>)[i]
        }
        let x = (out as { w: unknown }).w
        for (let i = 0; i < n; i++) {
          expect(Object.hasOwn(x as unknown[], '0')).toBe(true)
          x = (x as unknown[])[0]
        }
        const v = x as { a: unknown[]; b: { c: number } }
        expect(Object.getOwnPropertyDescriptor(v.a, '0')?.value).toBe(1)
        expect(Object.getOwnPropertyDescriptor(v.a[1] as unknown[], '0')?.value).toBe(2)
        expect(v.b.c).toBe(3)
        expect(intercepted).toBe(0)
      })

      it('keeps the holes of a sparse array', () => {
        // eslint-disable-next-line no-sparse-arrays
        const src = (fromMap({ a: [, 1, , { b: [, 2] }] }) as unknown as { root: HoconValue }).root
        const out = unwrap(wrap(src, n).toObject(), n) as { a: unknown[] }
        expect(out.a.length).toBe(4)
        expect(0 in out.a).toBe(false)
        expect(out.a[1]).toBe(1)
        expect(2 in out.a).toBe(false)
        const nested = (out.a[3] as { b: unknown[] }).b
        expect(nested.length).toBe(2)
        expect(0 in nested).toBe(false)
        expect(nested[1]).toBe(2)
      })

      it('leaves the holes of a large sparse array unallocated', () => {
        const sparse: unknown[] = []
        sparse[1_000_000] = 1
        const src = (fromMap({ a: sparse }) as unknown as { root: HoconValue }).root
        const out = unwrap(wrap(src, n).toObject(), n) as { a: unknown[] }
        expect(out.a.length).toBe(1_000_001)
        expect(Object.keys(out.a)).toEqual(['1000000'])
      })

      it('keeps a __proto__ key as data, with or without a prototype', () => {
        const cfg = wrap(valueOf('a { "__proto__" { x = 1 }, b = [1, { c = 2 }] }'), n)
        const plain = unwrap(cfg.toObject(), n) as { a: Record<string, unknown> }
        expect(Object.getPrototypeOf(plain.a)).toBe(Object.prototype)
        expect(Object.hasOwn(plain.a, '__proto__')).toBe(true)
        expect(plain.a.b).toEqual([1, { c: 2 }])
        const bare = unwrap(cfg.toObject({ nullPrototype: true }), n) as { a: Record<string, unknown> }
        expect(Object.getPrototypeOf(bare.a)).toBe(null)
        expect(Object.hasOwn(bare.a, '__proto__')).toBe(true)
        expect(Object.getPrototypeOf((bare.a.b as unknown[])[1])).toBe(null)
      })
    })
  }
})

describe('ts.hocon#250: the resolver cache is keyed by path segments', () => {
  it('keeps a quoted dotted key apart from the path it spells', () => {
    const cfg = parse('"a.b" { c = 1 }\na { b { c = 2 } }\nx = ${"a.b".c}\ny = ${a.b.c}\n', { env: {} })
    expect(cfg.getNumber('x')).toBe(1)
    expect(cfg.getNumber('y')).toBe(2)
  })

  it('keeps a path and its env-list form apart', () => {
    // Both are cached under the path L, in separate entries.
    const cfg = parse('a = ${?L}\nb = ${?L[]}\nc = ${?L}\nd = ${?L[]}\n', { env: { L: 's', L_0: 'p', L_1: 'q' } })
    expect(cfg.toObject()).toEqual({ a: 's', b: ['p', 'q'], c: 's', d: ['p', 'q'] })
  })

  it('PathCache: a bare value becomes a node when something is cached below it', () => {
    const cache = new PathCache(() => {
      throw new Error('limit')
    })
    const one = { kind: 'scalar', raw: '1', valueType: 'number' } as const
    const two = { kind: 'scalar', raw: '2', valueType: 'number' } as const
    const root = cache.node([])
    cache.reserve(root, 'a')
    cache.putLeaf(root, 'a', one)
    expect(cache.get(['a'], false)).toBe(one)
    expect(cache.get(['a'], true)).toBeUndefined()
    expect(cache.get(['a', 'b'], false)).toBeUndefined()
    cache.set(['a', 'b'], false, two)
    expect(cache.get(['a'], false)).toBe(one)
    expect(cache.get(['a', 'b'], false)).toBe(two)
    cache.delete(['a', 'b'])
    expect(cache.has(['a', 'b'], false)).toBe(false)
    cache.reserve(root, 'c')
    cache.putLeaf(root, 'c', two)
    cache.delete(['c'])
    expect(cache.has(['c'], false)).toBe(false)
  })

  it('PathCache: a path cleared and cached again is counted once', () => {
    const cache = new PathCache(() => {
      throw new Error('limit')
    })
    const one = { kind: 'scalar', raw: '1', valueType: 'number' } as const
    const nodes = () => (cache as unknown as { nodes: number }).nodes
    const root = cache.node([])
    cache.reserve(root, 'c')
    cache.putLeaf(root, 'c', one)
    cache.delete(['c'])
    cache.reserve(root, 'c')
    cache.putLeaf(root, 'c', one)
    expect(nodes()).toBe(1)
    cache.child(root, 'c')
    expect(nodes()).toBe(1)
  })

  it('PathCache: a bare value made a node is not counted again', () => {
    const cache = new PathCache(() => {
      throw new Error('limit')
    })
    const one = { kind: 'scalar', raw: '1', valueType: 'number' } as const
    const nodes = () => (cache as unknown as { nodes: number }).nodes
    const root = cache.node([])
    cache.reserve(root, 'a')
    cache.putLeaf(root, 'a', one)
    expect(nodes()).toBe(1)
    const a = cache.child(root, 'a')
    expect(nodes()).toBe(1)
    expect(a.value).toBe(one)
    cache.set(['a'], true, one)
    expect(nodes()).toBe(1)
    cache.set(['a', 'b'], false, one)
    expect(nodes()).toBe(2)
  })

  // The counts the recursive cache walk made (1.14.5 before review round 3),
  // so the explicit-stack walk visits, charges and counts the same paths.
  it.each([
    ['a cleared path cached again', 'b { c = 1 }\nq = ${p1} ${p2}\np1 { a = ${b} }\np2 { a { c = 5 } }', 11],
    ['copies of a template', 't = { k0 = 0, k1 = 1, k2 = { x = [1, 2], y = "s" } }\nc0 = ${t}\nc1 = ${t} { k1 = 9 }\nc2 = { in = ${t} }', 25],
    ['copies of nested objects', 'a { b { c { d = 1, e = [1] } } }\nx = ${a}\ny { z = ${a.b} }', 15],
  ])('counts the cached paths of %s as before', (_name, src, expected) => {
    const made: PathCache[] = []
    const original = PathCache.prototype.reserve
    const reserve = vi.spyOn(PathCache.prototype, 'reserve').mockImplementation(function (this: PathCache, n, seg) {
      made.push(this)
      return original.call(this, n, seg)
    })
    try {
      parse(src, { env: {} })
    } finally {
      reserve.mockRestore()
    }
    expect(new Set(made).size).toBe(1)
    expect((made[0] as unknown as { nodes: number }).nodes).toBe(expected)
  })

  // The key the value budget names depends on the order the cache walk
  // visits fields and on what it charges; these are 1.14.4's messages.
  it.each([
    ['r3c', 'o.x = 2\no.x = ${?o}\no.y = { z = ${?o.y.z} }\no.y.z = ${?o}\no.x = ${?o.x}\no.y = { x = ${?o.y} }\no.y = { q = ${?o.y.z} }\n', 'o.x.x.x.y.z.y.z.x'],
    ['r3d', 'o.x = 2\no.x = ${?o}\no.y = { z = ${?o.y.z} }\no.y.z = ${?o}\no.x = ${?o.x}\no.y = { x = ${?o.y} }\no.y = ${?o.y.z}\no.y.q = ${?o.x}\no.y.q = ${?o.x}\n', 'o.x.x.x.x.x.x.x.x.x.x.x.y.z.x.y.z.x.x.x.x.x.x.y.z.y.z.x.x.x'],
    // An object before the cycle: the path goes back to each field's parent.
    ['r3c after a nested object', 'o.a = { m = { n = 1 } }\no.x = 2\no.x = ${?o}\no.y = { z = ${?o.y.z} }\no.y.z = ${?o}\no.x = ${?o.x}\no.y = { x = ${?o.y} }\no.y = { q = ${?o.y.z} }\n', 'o.x.x.x.x.y.z.y.z.x.y.z.x.y.x'],
  ])('%s: the value budget names the same key as 1.14.4', (_name, src, key) => {
    expect(() => parse(src, { env: {} })).toThrow(`resolved value too large: ${key} keeps growing (a cycle through nested objects?)`)
  })

  it('PathCache: an entry, its list form and the entries below it are separate', () => {
    const cache = new PathCache(() => {
      throw new Error('limit')
    })
    const one = { kind: 'scalar', raw: '1', valueType: 'number' } as const
    const two = { kind: 'scalar', raw: '2', valueType: 'number' } as const
    cache.set(['a'], false, one)
    cache.set(['a'], true, two)
    cache.set(['a', 'b'], false, two)
    expect(cache.get(['a'], false)).toBe(one)
    expect(cache.get(['a'], true)).toBe(two)
    cache.delete(['a'])
    expect(cache.has(['a'], false)).toBe(false)
    expect(cache.has(['a'], true)).toBe(true)
    expect(cache.get(['a', 'b'], false)).toBe(two)
    expect(cache.has(['x'], false)).toBe(false)
  })
})

// Sequential: the hook lowers the limit for the whole module while it runs.
describe.sequential('ts.hocon#250: the resolver working set is capped at 8,000,000 cached paths', () => {
  // The limit is a definition, not run at its size: the counting and the
  // error are tested at small limits, through an internal hook the package
  // does not export.
  const message = (limit: number) => `resolver working set too large: more than ${limit} cached paths`
  const outcomeOf = (limit: number, fn: () => unknown): string =>
    withLimitsForTesting({ cacheNodes: limit }, () => {
      try {
        fn()
        return 'loads'
      } catch (e) {
        return `${(e as Error).constructor.name}: ${(e as Error).message}`
      }
    })
  const outcome = (limit: number, src: string, opts: { originDescription?: string } = {}): string =>
    outcomeOf(limit, () => parse(src, { env: {}, ...opts }))
  // The smallest limit the document loads under: the paths it caches.
  const cachedPaths = (src: string, env: Record<string, string> = {}): number => {
    let lo = 0
    let hi = 1 << 16
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      const loads = withLimitsForTesting({ cacheNodes: mid }, () => {
        try {
          parse(src, { env })
          return true
        } catch (e) {
          if (!(e instanceof ResolveError) || !e.message.startsWith('resolver working set too large')) throw e
          return false
        }
      })
      if (loads) hi = mid
      else lo = mid
    }
    return hi
  }
  const keys = (k: number) => Array.from({ length: k }, (_, i) => `k${i} = ${i}`).join(', ')
  // N copies of a K-key object: (K + 1)(N + 1) paths.
  const copies = (k: number, n: number) => `t = { ${keys(k)} }\n` + Array.from({ length: n }, (_, i) => `c${i} = \${t}`).join('\n')
  // N services from a K-key template: (K + 6)(N + 1) - 2 paths.
  const services = (k: number, n: number) =>
    `defaults { ${keys(k)}, nested { a = 1, b = [1, 2] } }\n` +
    Array.from({ length: n }, (_, i) => `svc${i} = \${defaults} { name = s${i}, port = ${8000 + i} }`).join('\n')

  it('is 8,000,000 by default, and in effect without the hook', () => {
    expect(MAX_CACHE_NODES).toBe(8_000_000)
    expect(cacheNodeLimit()).toBe(8_000_000)
    // A cache made outside the hook carries it.
    const cache = new PathCache(() => {
      throw new Error('limit')
    })
    expect((cache as unknown as { limit: number }).limit).toBe(8_000_000)
  })

  it.each([
    ['10 copies of a 9-key object', copies(9, 10), 110],
    ['20 copies of a 9-key object', copies(9, 20), 210],
    ['1 service from a 5-key template', services(5, 1), 20],
    ['10 services from a 5-key template', services(5, 10), 119],
    ['a cleared path cached again', 'b { c = 1 }\nq = ${p1} ${p2}\np1 { a = ${b} }\np2 { a { c = 5 } }', 11],
  ])('%s: loads at exactly its paths, fails one below with the typed error', (_name, src, paths) => {
    expect(cachedPaths(src)).toBe(paths)
    expect(outcome(paths, src)).toBe('loads')
    expect(outcome(paths - 1, src)).toBe(`ResolveError: ${message(paths - 1)}`)
  })

  it('counts the paths above a cached one', () => {
    // Caching a.b.c makes a, a.b and a.b.c.
    expect(cachedPaths('a.b.c = 1\nx = ${a.b.c}')).toBe(cachedPaths('a.b.c = 1\nx = ${a.b.c}\ny = ${a.b.c}') - 1)
    expect(cachedPaths('a.b.c = 1\nx = ${a.b.c}')).toBe(4)
  })

  it('keeps a path and its [] form in one node', () => {
    const env = { L: 's', L_0: 'p', L_1: 'q' }
    expect(cachedPaths('a = ${?L}\nb = ${?L[]}', env)).toBe(cachedPaths('a = ${?L}\nb = ${?L}', env))
  })

  it('prefixes the origin description, from parse, parseAsync and resolveWith', async () => {
    expect(outcome(10, copies(9, 10), { originDescription: 'app.conf' })).toBe(`ResolveError: app.conf: ${message(10)}`)
    const asyncMessage = await withLimitsForTesting({ cacheNodes: 10 }, () =>
      parseAsync(copies(9, 10), { env: {}, originDescription: 'app.conf' }).then(() => 'loads', (e: Error) => e.message),
    )
    expect(asyncMessage).toBe(`app.conf: ${message(10)}`)
    const target = parse(copies(9, 10), { env: {}, originDescription: 'app.conf', resolveSubstitutions: false })
    const source = parse('q = 1', { env: {}, originDescription: 'source.conf' })
    expect(outcomeOf(10, () => target.resolveWith(source))).toBe(`ResolveError: app.conf: ${message(10)}`)
  })

  it('applies to parseAsync and to a deferred resolve() too', async () => {
    const src = copies(9, 10)
    const asyncOutcome = await withLimitsForTesting({ cacheNodes: 109 }, async () => {
      try {
        await parseAsync(src, { env: {} })
        return 'loads'
      } catch (e) {
        return (e as Error).message
      }
    })
    expect(asyncOutcome).toBe(message(109))
    const deferred = parse(src, { env: {}, resolveSubstitutions: false })
    expect(outcomeOf(109, () => deferred.resolve())).toBe(`ResolveError: ${message(109)}`)
    expect(outcomeOf(110, () => deferred.resolve())).toBe('loads')
  })

  it('restores the default limit after the hook, even when it throws', () => {
    expect(() => withLimitsForTesting({ cacheNodes: 1 }, () => parse(copies(9, 10), { env: {} }))).toThrow(ResolveError)
    expect(() => parse(copies(9, 10), { env: {} })).not.toThrow()
  })

  it('the hook restores both limits after a return, a throw, a fulfilled or rejected promise, and nested use', async () => {
    const limits = () => [valueContainerLimit(), cacheNodeLimit()]
    const defaults = [MAX_VALUE_CONTAINERS, MAX_CACHE_NODES]
    expect(withLimitsForTesting({ valueContainers: 3, cacheNodes: 4 }, limits)).toEqual([3, 4])
    expect(limits()).toEqual(defaults)
    expect(() =>
      withLimitsForTesting({ cacheNodes: 4 }, () => {
        throw new Error('x')
      }),
    ).toThrow('x')
    expect(limits()).toEqual(defaults)
    await expect(withLimitsForTesting({ cacheNodes: 4 }, async () => {
      await Promise.resolve()
      return limits()
    })).resolves.toEqual([MAX_VALUE_CONTAINERS, 4])
    expect(limits()).toEqual(defaults)
    await expect(withLimitsForTesting({ valueContainers: 3 }, () => Promise.reject(new Error('y')))).rejects.toThrow('y')
    expect(limits()).toEqual(defaults)
    const nested = withLimitsForTesting({ valueContainers: 3 }, () => {
      const inner = withLimitsForTesting({ cacheNodes: 4 }, limits)
      return [inner, limits()]
    })
    expect(nested).toEqual([[3, 4], [3, MAX_CACHE_NODES]])
    expect(limits()).toEqual(defaults)
  })

  it('is not reachable through the package exports', async () => {
    // Every subpath in package.json "exports", as its source module.
    const pkg = (await import('../package.json', { with: { type: 'json' } })).default as { exports: Record<string, { import: { default: string } }> }
    const entries = Object.values(pkg.exports).map(e => e.import.default.replace(/^\.\/dist\//, '../src/'))
    expect(entries).toHaveLength(8)
    for (const entry of entries) {
      const mod = (await import(entry)) as Record<string, unknown>
      for (const name of ['withLimitsForTesting', 'MAX_CACHE_NODES', 'MAX_VALUE_CONTAINERS', 'valueContainerLimit', 'cacheNodeLimit']) {
        expect(Object.keys(mod)).not.toContain(name)
      }
    }
  })
})
