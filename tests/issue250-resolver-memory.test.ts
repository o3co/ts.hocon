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
 * and lists counted once per place, and converts with recursion for the
 * first 64 levels and an explicit stack below them. The caps at
 * their limits, and the former out-of-memory input, need a raised heap; they
 * are in issue250-heavy.test.ts (HOCON_HEAVY_TESTS=1, run in their own CI job).
 */
import { describe, expect, it, vi } from 'vitest'
import { Config, ConfigError, fromMap, parse, ResolveError } from '../src/index.js'
import type { HoconValue } from '../src/value.js'
import { PathCache } from '../src/internal/resolver/path-cache.js'

const refs = (ref: string, n: number) => Array(n).fill(ref).join(', ')

describe('ts.hocon#250: the resolved value is capped at 5,000,000 objects and lists', () => {
  // Lists that share lists: few values to resolve, millions of places. Per
  // place: root 1, e 1, l1 1 + 1,000, l2 1 + 1,000 × 1,001, out
  // 1 + 3 × 1,001,001, pad 1 + 993 × 1,001, pad2 1 + n — 4,999,003 + n.
  const shared = (n: number) =>
    [
      'e = {}',
      `l1 = [${refs('${e}', 1000)}]`,
      `l2 = [${refs('${l1}', 1000)}]`,
      `out = [${refs('${l2}', 3)}]`,
      `pad = [${refs('${l1}', 993)}]`,
      `pad2 = [${refs('${e}', n)}]`,
    ].join('\n')

  it('loads exactly 5,000,000', () => {
    expect(() => parse(shared(997))).not.toThrow()
  })

  it('fails one more with a ResolveError', () => {
    let err: unknown
    try {
      parse(shared(998))
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ResolveError)
    expect((err as Error).message).toBe('resolved value too large: more than 5000000 objects and lists')
  })

  it('prefixes the origin description', () => {
    expect(() => parse(shared(998), { originDescription: 'app.conf' })).toThrow(
      'app.conf: resolved value too large: more than 5000000 objects and lists',
    )
  })

  it('counts what resolveWith returns, after dropping the source-only keys', () => {
    const source = parse(shared(997))
    const receiver = parse('x = ${e}\ny = []\n', { resolveSubstitutions: false })
    expect(receiver.resolveWith(source).toObject()).toEqual({ x: {}, y: [] })
  })

  it('counts each shared value once, however often it is shared', () => {
    // A list of 2,000 scalars, doubled 16 times: 65,536 lists and 131 million
    // scalars per place, from 18 lines. Walking every place took 1.5 s; each
    // value is now walked once.
    let s = `x0 = [${refs('1', 2000)}]\n`
    for (let i = 1; i <= 16; i++) s += `x${i} = [\${x${i - 1}}, \${x${i - 1}}]\n`
    const t0 = performance.now()
    parse(s)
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
    const cfg = parse(s, { resolveSubstitutions: false })
    const t0 = performance.now()
    expect(() => cfg.resolve({ allowUnresolved: true })).toThrow(ResolveError)
    expect(() => cfg.resolveWith(parse('q = 1'), { allowUnresolved: true })).toThrow(ResolveError)
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  it('is raised by resolve() too', () => {
    const cfg = parse(shared(998), { resolveSubstitutions: false })
    expect(() => cfg.resolve()).toThrow('resolved value too large: more than 5000000 objects and lists')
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
  const valueOf = (src: string): HoconValue => (parse(src) as unknown as { root: HoconValue }).root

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
    const cfg = parse('"a.b" { c = 1 }\na { b { c = 2 } }\nx = ${"a.b".c}\ny = ${a.b.c}\n')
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
