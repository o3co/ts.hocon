// The resolved value holds at most MAX_VALUE_CONTAINERS (5,000,000) objects
// and lists, counted once per place on the value each entry point returns;
// past it the resolve is a ResolveError ("resolved value too large"), not an
// out-of-memory crash. The same cap and message as the 1.14.x patch (ts#250).
//
// The cap is a definition (internal/depth.ts), not a measurement. Its
// counting and its error are tested here at a small limit, CAP, through
// withLimitsForTesting, an internal hook the package does not export (as on
// the 1.14.x line since ts#259). The tests also pin the limit in effect
// without the hook, and run one cheap document past the real cap. Every parse
// passes env: {}, so the runner's environment cannot resolve a substitution
// these documents leave to the config.

import { describe, expect, it } from 'vitest'
import { type Config, type HoconValue, parse, parseAsync, parseStringWithOptions, ResolveError } from '../src/index.js'
import { MAX_VALUE_CONTAINERS, valueContainerLimit, withLimitsForTesting } from '../src/internal/depth.js'
import { tokenize } from '../src/internal/lexer/lexer.js'
import { parseTokens } from '../src/internal/parser/parser.js'
import { toHocon } from '../src/internal/resolver/convert.js'
import { buildTree } from '../src/internal/resolver/resolver.js'
import { SubstitutionResolver } from '../src/internal/resolver/substitution-resolver.js'
import { ValueSizeError } from '../src/internal/resolver/values.js'

/** The limit the tests run under. */
const CAP = 1000
const under = <T>(fn: () => T, limit = CAP): T => withLimitsForTesting({ valueContainers: limit }, fn)
const message = (limit: number, origin = 'big.conf') => `${origin}: resolved value too large: more than ${limit} objects and lists`
/** What `outcome` reports for the typed error at CAP. */
const TOO_LARGE = `ResolveError ValueSizeError: ${message(CAP)}`

/** "loads, isResolved …", or the error: whether it is a ResolveError, its name and message. */
const outcome = (fn: () => Config): string => {
  try {
    const c = fn()
    return `loads, isResolved ${c.isResolved()}`
  } catch (e) {
    return `${e instanceof ResolveError ? 'ResolveError' : 'not a ResolveError'} ${(e as Error).name}: ${(e as Error).message}`
  }
}
const outcomeAsync = async (fn: () => Promise<Config>): Promise<string> => {
  try {
    const c = await fn()
    return `loads, isResolved ${c.isResolved()}`
  } catch (e) {
    return `${e instanceof ResolveError ? 'ResolveError' : 'not a ResolveError'} ${(e as Error).name}: ${(e as Error).message}`
  }
}

/** The objects and lists of a public value, once per place (an explicit stack). */
const containers = (root: HoconValue | undefined): number => {
  let n = 0
  const todo = root === undefined ? [] : [root]
  while (todo.length > 0) {
    const v = todo.pop()!
    if (v.kind === 'object') {
      n++
      for (const x of v.fields.values()) todo.push(x)
    } else if (v.kind === 'array') {
      n++
      for (const x of v.items) todo.push(x)
    }
  }
  return n
}

const refs = (ref: string, n: number) => Array(n).fill(ref).join(', ')
const E = '${e}', L1 = '${l1}', L2 = '${l2}'
/**
 * 900 + n objects and lists, most of them shared: root 1, e 1, l1 1 + 10,
 * l2 1 + 10 × 11, out 1 + 3 × 111, pad 1 + 40 × 11, pad2 1 + n. CAP at n = 100.
 */
const shared = (n: number) =>
  ['e = {}', `l1 = [${refs(E, 10)}]`, `l2 = [${refs(L1, 10)}]`, `out = [${refs(L2, 3)}]`, `pad = [${refs(L1, 40)}]`, `pad2 = [${refs(E, n)}]`].join('\n')
// w_i = ${s_i} ${s_i} / s_i = {x = ${w_(i-1)}}, bottom-up: each w_i and s_i
// holds its own i+1-level copy, (N+1)(N+2) containers in all.
const w = (n: number) => {
  let s = 'w0 = {q = 1}\n'
  for (let i = 1; i <= n; i++) s += `s${i} = {x = \${w${i - 1}}}\nw${i} = \${s${i}} \${s${i}}\n`
  return s
}
const big = { env: {}, originDescription: 'big.conf' }
const unresolved = (src: string) => parseStringWithOptions(src, { ...big, resolveSubstitutions: false })

// Sequential: the hook lowers the limit for the whole module while it runs.
describe.sequential('value size: at most MAX_VALUE_CONTAINERS objects and lists', () => {
  it('the cap is 5,000,000, it is the limit in effect, and its error names the origin', () => {
    expect(MAX_VALUE_CONTAINERS).toBe(5_000_000)
    expect(valueContainerLimit()).toBe(MAX_VALUE_CONTAINERS)
    const e = new ValueSizeError(MAX_VALUE_CONTAINERS).withOrigin('app.conf')
    expect(e).toBeInstanceOf(ResolveError) // the contract with the 1.14.x line: instanceof ResolveError and the message
    expect(e.name).toBe('ValueSizeError')
    expect(String(e)).toBe('ValueSizeError: app.conf: resolved value too large: more than 5000000 objects and lists')
    expect(e.message).toBe('app.conf: resolved value too large: more than 5000000 objects and lists')
    const bare = new ValueSizeError(MAX_VALUE_CONTAINERS)
    expect(bare.withOrigin(undefined)).toBe(bare)
    expect(new ValueSizeError(CAP).withOrigin('big.conf').message).toBe(message(CAP)) // the origin keeps the limit
  })

  it('the real cap is in effect without the hook: a document past 5,000,000 fails in milliseconds', () => {
    // z_k = [z_(k-1), z_(k-1)] holds 2^(k+1) - 1 lists per place: z_22 alone
    // holds 8,388,607, built once and shared (23 distinct lists).
    const lines = ['z0 = []']
    for (let k = 1; k <= 22; k++) lines.push(`z${k} = [\${z${k - 1}}, \${z${k - 1}}]`)
    const t = Date.now()
    expect(outcome(() => parse(lines.join('\n'), big))).toBe(`ResolveError ValueSizeError: ${message(5_000_000)}`)
    expect(Date.now() - t).toBeLessThan(10_000)
  })

  it('the conversion counts every object and list, each place once', () => {
    const opts = { env: {}, baseDir: undefined, readFileSync: (): string => { throw new Error('no files') } }
    // root, a, a.b, l, l[0], c (a copy of a), c.b: 7.
    const value = () => new SubstitutionResolver(buildTree(parseTokens(tokenize('a = {b = {}}\nl = [[1]]\nc = ${a}\n')), opts), opts).resolve()
    expect(toHocon(value(), 0, { maxReturned: 7 }).kind).toBe('object')
    expect(() => toHocon(value(), 0, { maxReturned: 6 })).toThrow(new ValueSizeError(6))
  })

  it('exactly CAP loads; one more is the typed error', () => {
    under(() => {
      expect(containers(parse(shared(100), big).getValue(''))).toBe(CAP)
      expect(outcome(() => parse(shared(101), big))).toBe(TOO_LARGE)
    })
  })

  it('w_i: N = 30 loads with 992 containers; N = 31 (1,056) is the typed error', () => {
    under(() => {
      expect(containers(parse(w(30), big).getValue(''))).toBe(31 * 32)
      expect(outcome(() => parse(w(31), big))).toBe(TOO_LARGE)
    })
  })

  it('w_i far past the cap (N = 300: 90,902 containers, 90 times CAP) ends in the typed error', () => {
    // A sanity check, not a bound: the old full-size case (N = 4,500 in a child
    // with a raised stack) was about memory, which this suite does not measure.
    under(() => expect(outcome(() => parse(w(300), big))).toBe(TOO_LARGE))
  })
})

// The cap counts the value each entry point returns (as the 1.14.x patch
// does): after resolveWith's receiver filter, and under allowUnresolved after
// stripping. A value the resolver shares is built once and counted per place.
describe.sequential('value size: what is counted is the returned value', () => {
  // e, l1 and l2 of `shared`: 124 with the root.
  const src3 = () => parse(['e = {}', `l1 = [${refs(E, 10)}]`, `l2 = [${refs(L1, 10)}]`].join('\n'), { env: {}, originDescription: 'source.conf' })
  // Read from src3: 1 + 4 × 111 + 50 × 11 + 5 × 1 = CAP, plus `extra`.
  const recv = (extra: string) =>
    [...['a', 'b', 'c', 'd'].map((k) => `${k} = ${L2}`), ...Array.from({ length: 50 }, (_, i) => `f${i} = ${L1}`), ...Array.from({ length: 5 }, (_, i) => `g${i} = ${E}`), extra].join('\n')

  it('parse, parseAsync and resolve(): CAP returned load, CAP + 1 is the typed error', async () => {
    under(() => {
      expect(outcome(() => parse(shared(100), big))).toBe('loads, isResolved true')
      expect(outcome(() => parse(shared(101), big))).toBe(TOO_LARGE)
      expect(outcome(() => unresolved(shared(100)).resolve())).toBe('loads, isResolved true')
      expect(outcome(() => unresolved(shared(101)).resolve())).toBe(TOO_LARGE)
    })
    expect(await under(() => outcomeAsync(() => parseAsync(shared(100), big)))).toBe('loads, isResolved true')
    expect(await under(() => outcomeAsync(() => parseAsync(shared(101), big)))).toBe(TOO_LARGE)
  })

  it('resolveWith: source-only keys are not counted (a CAP-container source, a 2-key receiver)', () => {
    under(() => {
      // 900 + 99 + 1 (a) = CAP in the source; counting the merged lookup tree would add x: CAP + 1.
      const src = parse(`${shared(99)}\na = {}\nb = 1`, { env: {} })
      expect(containers(src.getValue(''))).toBe(CAP)
      expect(JSON.stringify(unresolved('x = ${a}\ny = ${b}').resolveWith(src).toObject())).toBe('{"x":{},"y":1}')
    })
  })

  it('resolveWith: CAP returned load, CAP + 1 is the typed error, naming the receiver', () => {
    under(() => {
      const s = src3()
      expect(containers(unresolved(recv('')).resolveWith(s).getValue(''))).toBe(CAP)
      expect(outcome(() => unresolved(recv('z = {}')).resolveWith(s))).toBe(TOO_LARGE) // big.conf, not source.conf
    })
  })

  it('allowUnresolved: a dropped value shared at many places is searched once, not per place', () => {
    // z: 2^21 containers, counted once; x holds it next to a placeholder (dropped);
    // p_K holds x at 2^K places. Searching it per place took hours at K = 19.
    const lines = ['z = [1]', ...Array(21).fill('z = ${z} [${z}]'), 'x = [${m}, ${z}]', 'p0 = { a = ${x} }']
    for (let k = 1; k <= 19; k++) lines.push(`p${k} = { l = \${p${k - 1}}, r = \${p${k - 1}} }`)
    const t = Date.now()
    const c = unresolved(lines.join('\n')).resolve({ allowUnresolved: true })
    expect(c.isResolved()).toBe(false)
    expect(c.has(`p19${'.l'.repeat(19)}.a`)).toBe(true) // dropped from the returned value, kept in the pending view
    expect(Date.now() - t).toBeLessThan(60_000)
  })

  it('allowUnresolved: what stripping drops is not counted', () => {
    under(() => {
      const doc = `${shared(93)}\nz = [${refs(L1, 9)}, \${nope}]` // returned 993; z (dropped) 100
      const c = unresolved(doc).resolve({ allowUnresolved: true })
      expect(c.isResolved()).toBe(false)
      expect(c.has('z')).toBe(true) // still in the pending view
      expect(c.has('out')).toBe(true)
    })
  })

  it('allowUnresolved: CAP returned load, CAP + 1 is the typed error', () => {
    under(() => {
      const dropped = `\nu = \${missing}\nzz = [${refs(L2, 3)}, \${missing}]` // 334 dropped, not counted
      expect(outcome(() => unresolved(shared(100) + dropped).resolve({ allowUnresolved: true }))).toBe('loads, isResolved false')
      expect(outcome(() => unresolved(shared(101) + dropped).resolve({ allowUnresolved: true }))).toBe(TOO_LARGE)
      // and resolveWith under allowUnresolved: filtered first, then stripped
      const au = (extra: string) => outcome(() => unresolved(recv(`u = \${missing}\nzz = [${L2}, \${missing}]\n${extra}`)).resolveWith(src3(), { allowUnresolved: true }))
      expect(au('')).toBe('loads, isResolved false')
      expect(au('z = {}')).toBe(TOO_LARGE)
    })
  })

  it('allowUnresolved: an object shared between places is stripped once, and stays shared', () => {
    // p0 holds a placeholder; p20 holds it at 2^20 places
    const lines = ['p0 = { a = ${m}, b = 1 }']
    for (let k = 1; k <= 20; k++) lines.push(`p${k} = { l = \${p${k - 1}}, r = \${p${k - 1}} }`)
    // stripping p0 once per place built millions of objects; now it is stripped once
    const t = Date.now()
    const c = unresolved(lines.join('\n')).resolve({ allowUnresolved: true })
    expect(Date.now() - t).toBeLessThan(10_000)
    expect(c.isResolved()).toBe(false)
    expect(c.getValue(`p20${'.l'.repeat(20)}.b`)?.kind).toBe('scalar')
    expect(c.getValue(`p20${'.r'.repeat(20)}.b`)?.kind).toBe('scalar')
    expect(c.has(`p20${'.r'.repeat(20)}.a`)).toBe(true) // the placeholder, in the pending view
  })

  it('a placeholder found deep in a shared value marks every value on the way', () => {
    // a_i = [a_(i-1)], a_0 = [${m}]: each field holds the chain at its own depth
    const lines = ['a0 = [${m}]']
    for (let i = 1; i <= 2000; i++) lines.push(`a${i} = [\${a${i - 1}}]`)
    const c = unresolved(lines.join('\n')).resolve({ allowUnresolved: true })
    expect(c.isResolved()).toBe(false)
    expect(c.keys()).toEqual([]) // every a_i holds the placeholder, so each is dropped
  })

  it('a value both too deep and too large is reported as too large (as 1.14.x, which has no depth bound)', () => {
    under(() => expect(outcome(() => parse(w(3500), big))).toBe(TOO_LARGE))
    // x is 2,989 objects deep and y wraps a copy of it in 20 lists: 3,010
    // levels and 5,999 containers. Past CAP it is too large; under the real
    // cap, only too deep.
    const deep = `x${'.k'.repeat(2988)} = {}\ny = ${'['.repeat(20)}\${x}${']'.repeat(20)}\n`
    under(() => expect(outcome(() => parse(deep, big))).toBe(TOO_LARGE))
    expect(outcome(() => parse(deep, big))).toMatch(/^ResolveError \w+: big\.conf: resolved value nested too deeply/)
  })
})

describe.sequential('value size: the test hook', () => {
  it('restores the limit after a return, a throw, a fulfilled or rejected promise, and nested use', async () => {
    expect(withLimitsForTesting({ valueContainers: 3 }, valueContainerLimit)).toBe(3)
    expect(valueContainerLimit()).toBe(MAX_VALUE_CONTAINERS)
    expect(withLimitsForTesting({}, valueContainerLimit)).toBe(MAX_VALUE_CONTAINERS)
    expect(() =>
      withLimitsForTesting({ valueContainers: 3 }, () => {
        throw new Error('x')
      }),
    ).toThrow('x')
    expect(valueContainerLimit()).toBe(MAX_VALUE_CONTAINERS)
    await expect(withLimitsForTesting({ valueContainers: 3 }, async () => {
      await Promise.resolve()
      return valueContainerLimit()
    })).resolves.toBe(3)
    expect(valueContainerLimit()).toBe(MAX_VALUE_CONTAINERS)
    await expect(withLimitsForTesting({ valueContainers: 3 }, () => Promise.reject(new Error('y')))).rejects.toThrow('y')
    expect(valueContainerLimit()).toBe(MAX_VALUE_CONTAINERS)
    const nested = withLimitsForTesting({ valueContainers: 3 }, () => {
      const inner = withLimitsForTesting({ valueContainers: 4 }, valueContainerLimit)
      return [inner, valueContainerLimit()]
    })
    expect(nested).toEqual([4, 3])
    expect(valueContainerLimit()).toBe(MAX_VALUE_CONTAINERS)
  })

  it('is not reachable through the package exports', async () => {
    // Every subpath in package.json "exports", as its source module. The built
    // dist/ is not checked here (it is built after the tests in CI); tsup bundles
    // these same entries, so what they do not export, dist does not either.
    const pkg = (await import('../package.json', { with: { type: 'json' } })).default as { exports: Record<string, { import: { default: string } }> }
    const entries = Object.values(pkg.exports).map((e) => e.import.default.replace(/^\.\/dist\//, '../src/').replace(/\.js$/, '.ts'))
    expect(entries).toHaveLength(8)
    for (const entry of entries) {
      const mod = (await import(entry)) as Record<string, unknown>
      for (const name of ['withLimitsForTesting', 'valueContainerLimit', 'MAX_VALUE_CONTAINERS', 'ValueSizeError']) {
        expect(Object.keys(mod)).not.toContain(name)
      }
    }
  })
})
