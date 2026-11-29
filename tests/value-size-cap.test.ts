// The resolved value holds at most MAX_VALUE_CONTAINERS (5,000,000) objects
// and lists, counted once per place while the result is converted to public
// values; past it the resolve is a ResolveError ("resolved value too large"),
// not an out-of-memory crash. The same cap and message as the 1.14.x patch
// (ts#250). The values near the cap take about a gigabyte, so they run in a
// child process with its own heap, on a bundle of the sources.

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { build } from 'tsup'
import { type Config, parse, parseStringWithOptions } from '../src/index.js'
import { MAX_VALUE_CONTAINERS } from '../src/internal/depth.js'
import { tokenize } from '../src/internal/lexer/lexer.js'
import { parseTokens } from '../src/internal/parser/parser.js'
import { toHocon } from '../src/internal/resolver/convert.js'
import { buildTree } from '../src/internal/resolver/resolver.js'
import { ResolveError } from '../src/errors.js'
import { SubstitutionResolver } from '../src/internal/resolver/substitution-resolver.js'
import { ValueSizeError } from '../src/internal/resolver/values.js'

const OUT = join(process.cwd(), 'node_modules/.cache/ts-hocon-size-cap')
const BUNDLE = join(OUT, 'core.mjs')

beforeAll(async () => {
  await build({
    config: false,
    entry: { core: 'src/index.ts' },
    outDir: OUT,
    format: ['esm'],
    outExtension: () => ({ js: '.mjs' }),
    dts: false,
    silent: true,
    splitting: false,
    sourcemap: false,
    clean: false,
    platform: 'node',
    target: 'node22',
  })
}, 120_000)

// The child parses the document `make(arg)` builds, counts the objects and
// lists of the result (an explicit stack) and prints one JSON line.
const CHILD = `
const h = await import(process.env.BUNDLE)
const make = new Function('arg', process.env.MAKE)
let out = 'loads', containers = 0
try {
  const c = h.parse(make(process.env.ARG), { env: {}, originDescription: 'big.conf' })
  const todo = [c.getValue('')]
  while (todo.length > 0) {
    const v = todo.pop()
    if (v.kind === 'object') { containers++; for (const x of v.fields.values()) todo.push(x) }
    else if (v.kind === 'array') { containers++; for (const x of v.items) todo.push(x) }
  }
} catch (e) { out = (e instanceof h.ResolveError ? 'ResolveError' : e.name) + ': ' + e.message }
console.log(JSON.stringify({ out, containers }))
`
const child = (make: string, arg: number, execArgv: string[] = []) => {
  const r = spawnSync(process.execPath, ['--max-old-space-size=3072', ...execArgv, '--input-type=module', '-e', CHILD], {
    env: { ...process.env, BUNDLE, MAKE: make, ARG: String(arg) },
    encoding: 'utf8',
    maxBuffer: 1 << 20,
  })
  expect(r.status, r.stderr.slice(0, 500)).toBe(0) // exited normally: no out-of-memory crash
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as { out: string; containers: number }
}

// A resolveWith source that is a resolved Config is expanded once per place
// (fromHocon): at 5 M places that takes about 2.6 GB, so these run in a
// child with a raised heap too. `code` is the body of a function of the
// bundle's exports, returning text.
const script = (code: string): string => {
  const prelude = `const refs = (ref, n) => Array(n).fill(ref).join(', ')
const shared = n => ['e = {}', 'l1 = [' + refs('\${e}', 1000) + ']', 'l2 = [' + refs('\${l1}', 1000) + ']', 'out = [' + refs('\${l2}', 3) + ']', 'pad = [' + refs('\${l1}', 993) + ']', 'pad2 = [' + refs('\${e}', n) + ']'].join('\\n')
const unres = (s) => h.parseStringWithOptions(s, { env: {}, resolveSubstitutions: false, originDescription: 'big.conf' })
const outcome = (fn) => { try { const c = fn(); return 'loads, isResolved ' + c.isResolved() } catch (e) { return (e instanceof h.ResolveError ? 'ResolveError' : e.name) + ': ' + e.message } }
const src3 = () => h.parse(['e = {}', 'l1 = [' + refs('\${e}', 1000) + ']', 'l2 = [' + refs('\${l1}', 1000) + ']'].join('\\n'), { env: {} })
const recv = (extra) => [...['a', 'b', 'c', 'd'].map((k) => k + ' = \${l2}'), ...Array.from({ length: 995 }, (_, i) => 'f' + i + ' = \${l1}'), extra].join('\\n')
`
  const r = spawnSync(process.execPath, ['--max-old-space-size=4096', '--input-type=module', '-e',
    `const h = await import(process.env.BUNDLE)\n${prelude}\nconsole.log(JSON.stringify((() => { ${code} })()))`], {
    env: { ...process.env, BUNDLE },
    encoding: 'utf8',
    maxBuffer: 1 << 20,
  })
  expect(r.status, r.stderr.slice(0, 500)).toBe(0)
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as string
}

// 4,005,008 objects and lists, then a list of 993 copies of a 1,001-container
// list (993,994) and one of `arg` empty objects (1 + arg): 5,000,000 at 997.
const EXACT = `
  const rep = (s, n) => Array(n).fill(s).join(', ')
  return 'e = {}\\nl1 = [' + rep('\${e}', 1000) + ']\\nl2 = [' + rep('\${l1}', 1000) + ']\\n' +
    'out = [\${l2}, \${l2}, \${l2}]\\npad2 = [' + rep('\${l1}', 993) + ']\\npad = [' + rep('\${e}', Number(arg)) + ']\\n'
`
// w_i = \${s_i} \${s_i} / s_i = {x = \${w_(i-1)}}, bottom-up: each w_i and s_i
// holds its own i+1-level copy, (N+1)(N+2) containers in all.
const W_I = `
  let s = 'w0 = {q = 1}\\n'
  for (let i = 1; i <= Number(arg); i++) s += 's' + i + ' = {x = \${w' + (i - 1) + '}}\\nw' + i + ' = \${s' + i + '} \${s' + i + '}\\n'
  return s
`
const TOO_LARGE = `ResolveError: big.conf: resolved value too large: more than ${MAX_VALUE_CONTAINERS} objects and lists`

describe('value size: at most MAX_VALUE_CONTAINERS objects and lists', () => {
  it('the cap is 5,000,000, and its error names the origin', () => {
    expect(MAX_VALUE_CONTAINERS).toBe(5_000_000)
    const e = new ValueSizeError().withOrigin('app.conf')
    expect(e).toBeInstanceOf(ResolveError) // the contract with the 1.14.x line: instanceof ResolveError and the message
    expect(e.name).toBe('ValueSizeError')
    expect(String(e)).toBe('ValueSizeError: app.conf: resolved value too large: more than 5000000 objects and lists')
    expect(e.message).toBe('app.conf: resolved value too large: more than 5000000 objects and lists')
    const bare = new ValueSizeError()
    expect(bare.withOrigin(undefined)).toBe(bare)
  })

  it('the conversion counts every object and list, each place once', () => {
    const opts = { env: {}, baseDir: undefined, readFileSync: (): string => { throw new Error('no files') } }
    // root, a, a.b, l, l[0], c (a copy of a), c.b: 7.
    const value = () => new SubstitutionResolver(buildTree(parseTokens(tokenize('a = {b = {}}\nl = [[1]]\nc = ${a}\n')), opts), opts).resolve()
    expect(toHocon(value(), 0, { maxReturned: 7 }).kind).toBe('object')
    expect(() => toHocon(value(), 0, { maxReturned: 6 })).toThrow(ValueSizeError)
  })

  it('exactly 5,000,000 loads; one more is the typed error', { timeout: 180_000 }, () => {
    expect(child(EXACT, 997)).toEqual({ out: 'loads', containers: 5_000_000 })
    expect(child(EXACT, 998).out).toBe(TOO_LARGE)
  })

  it('w_i: N = 2,234 loads with 4,997,460 containers; N = 2,235 (5,001,932) is the typed error', { timeout: 180_000 }, () => {
    expect(child(W_I, 2234)).toEqual({ out: 'loads', containers: 2235 * 2236 })
    expect(child(W_I, 2235).out).toBe(TOO_LARGE)
  })

  it('w_i at N = 4,500 with a raised stack ends in the typed error, not an out-of-memory crash', { timeout: 180_000 }, () => {
    expect(child(W_I, 4500, ['--stack-size=60000']).out).toBe(TOO_LARGE)
  })
})

// The cap counts the value each entry point returns (as the 1.14.x patch
// does): after resolveWith's receiver filter, and under allowUnresolved after
// stripping. A value the resolver shares is built once and counted per place,
// so these run in process.
describe('value size: what is counted is the returned value', { timeout: 180_000 }, () => {
  const refs = (ref: string, n: number) => Array(n).fill(ref).join(', ')
  const E = '${e}', L1 = '${l1}', L2 = '${l2}'
  /** 4,999,003 + n objects and lists (the 1.14.x patch's probe). */
  const shared = (n: number) =>
    ['e = {}', `l1 = [${refs(E, 1000)}]`, `l2 = [${refs(L1, 1000)}]`, `out = [${refs(L2, 3)}]`, `pad = [${refs(L1, 993)}]`, `pad2 = [${refs(E, n)}]`].join('\n')
  const unresolved = (src: string) => parseStringWithOptions(src, { env: {}, resolveSubstitutions: false, originDescription: 'big.conf' })
  const TOO_LARGE_RE = /^big\.conf: resolved value too large: more than 5000000 objects and lists$/
  const outcome = (fn: () => Config): string => {
    try {
      const c = fn()
      return `loads, isResolved ${c.isResolved()}`
    } catch (e) {
      return `${(e as Error).name}: ${(e as Error).message}`
    }
  }

  it('parse and resolve(): 5,000,000 returned load, 5,000,001 is the typed error', () => {
    expect(outcome(() => parse(shared(997), { env: {}, originDescription: 'big.conf' }))).toBe('loads, isResolved true')
    expect(outcome(() => parse(shared(998), { env: {}, originDescription: 'big.conf' }))).toMatch(/^ValueSizeError: big\.conf: resolved value too large/)
    expect(outcome(() => unresolved(shared(997)).resolve())).toBe('loads, isResolved true')
    expect(() => unresolved(shared(998)).resolve()).toThrow(TOO_LARGE_RE)
  })

  it('resolveWith: source-only keys are not counted (probe 1: a 5,000,000-container source, a 2-key receiver)', () => {
    // 4,999,003 + 996 + 1 = 5,000,000 in the source
    expect(script(`const src = h.parse(shared(996) + '\\na = {}\\nb = 1', { env: {} })
      return JSON.stringify(unres('x = \${a}\\ny = \${b}').resolveWith(src).toObject())`)).toBe('{"x":{},"y":1}')
  })

  it('resolveWith: 5,000,000 returned load, 5,000,001 is the typed error', () => {
    // the source holds 1,002,004; the receiver reads it 999 times: 1 + 4 × 1,001,001 + 995 × 1,001 = 5,000,000
    expect(script(`const s = src3(); return outcome(() => unres(recv('')).resolveWith(s))`)).toBe('loads, isResolved true')
    expect(script(`const s = src3(); return outcome(() => unres(recv('z = {}')).resolveWith(s))`)).toBe(TOO_LARGE)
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

  it('allowUnresolved: what stripping drops is not counted (probe 2)', () => {
    const doc = `${shared(990)}\nz = [${refs(L1, 9)}, \${nope}]` // returned 4,999,993; z (dropped) 9,010
    const c = unresolved(doc).resolve({ allowUnresolved: true })
    expect(c.isResolved()).toBe(false)
    expect(c.has('z')).toBe(true) // still in the pending view
    expect(c.has('out')).toBe(true)
  })

  it('allowUnresolved: 5,000,000 returned load, 5,000,001 is the typed error', () => {
    const dropped = `\nu = \${missing}\nzz = [${refs(L2, 3)}, \${missing}]` // 3,003,004 dropped, not counted
    expect(outcome(() => unresolved(shared(997) + dropped).resolve({ allowUnresolved: true }))).toBe('loads, isResolved false')
    expect(() => unresolved(shared(998) + dropped).resolve({ allowUnresolved: true })).toThrow(TOO_LARGE_RE)
    // and resolveWith under allowUnresolved: filtered first, then stripped
    const au = (extra: string) => `const s = src3(); return outcome(() => unres(recv('u = \${missing}\\nzz = [\${l2}, \${missing}]\\n${extra}')).resolveWith(s, { allowUnresolved: true }))`
    expect(script(au(''))).toBe('loads, isResolved false')
    expect(script(au('z = {}'))).toBe(TOO_LARGE)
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
    let s = 'w0 = {q = 1}\n'
    for (let i = 1; i <= 3500; i++) s += `s${i} = {x = \${w${i - 1}}}\nw${i} = \${s${i}} \${s${i}}\n`
    expect(() => parse(s, { env: {}, originDescription: 'big.conf' })).toThrow(TOO_LARGE_RE)
  })
})
