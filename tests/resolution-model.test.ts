/**
 * Per-implementation pins of xx.hocon `docs/resolution-model.md` (the #67
 * window). The fixture groups cover the hermetic cases
 * (resolution-window-fixtures.test.ts); this file holds what a fixture cannot:
 *
 * - **§6.3 values (E23 rule 1).** A re-entry passes from the closing frame
 *   out through the cycle's frames, and the first optional one that is not a
 *   self-reference answered by rule 0 gives MISSING. The spec pins the value
 *   of each #128 row; every implementation must give exactly these.
 * - **Environment cases.** The fixture groups are hermetic, so the own-path
 *   environment fallback (§4.4), J5 and J2 with the environment set are
 *   checked here. Values are the reference model's (window corpus), the same
 *   as py.hocon's tests/test_resolution_model.py.
 * - **Deferred API and allowUnresolved** on top of the stacks (§8).
 */
import { describe, expect, it } from 'vitest'
import { nearlyFull } from './helpers/deep-caller.js'
import { ConfigError, NotResolvedError, ResolveError } from '../src/errors.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fromMap, parse, parseFile, parseStringWithOptions } from '../src/index.js'
import { tokenize } from '../src/internal/lexer/lexer.js'
import { parseTokens } from '../src/internal/parser/parser.js'
import { buildTree } from '../src/internal/resolver/resolver.js'
import { SubstitutionResolver } from '../src/internal/resolver/substitution-resolver.js'
import { MAX_LAZY_NESTING, MAX_VALUE_DEPTH, NestingError, Obj, Patch, Scalar, Slot } from '../src/internal/resolver/values.js'

const ERR = 'ERR'

function outcome(src: string, env: Record<string, string> = {}): unknown {
  try {
    return parse(src, { env }).toObject()
  } catch (e) {
    if (e instanceof ResolveError) return ERR
    throw e
  }
}

const deferred = (src: string) => parseStringWithOptions(src, { resolveSubstitutions: false })
const PARTIAL = { allowUnresolved: true, useSystemEnvironment: false } as const

// (zig-hocon row, source, value) — the §6.3 table of the #128 rows. The rows'
// text is the zig-hocon conformance suite's.
const RULE1_ROWS: ReadonlyArray<readonly [string, string, unknown]> = [
  ['024', 'e += ${?c}\ne += ${?c}\nc = ${e}', { e: [[]], c: [] }],
  ['025', 'c = ${e}\ne += ${?c}\ne += ${?c}', { e: [[]], c: [] }],
  ['026', 'a += ${?b}\nb += ${?a}', { a: [[]], b: [] }],
  ['027', 'b += ${?a}\na += ${?b}', { b: [[]], a: [] }],
  ['039', 'v { x = ${?r} }\nr = ${v}', { v: {}, r: {} }],
  ['045', 'd = yes${?c}\nc = ${d}', { d: 'yes', c: 'yes' }],
  ['046', 'e += ${?c}\nc = ${e}', { e: [], c: [] }],
  ['057', 'b = [${?a}]\na = [${?b}]', { b: [[]], a: [] }],
  ['063', 'd = [${?c}]\nc = ${?d}', { d: [] }],
  ['064', 'c = ${?d}\nd = [${?c}]', { c: [], d: [] }],
  ['065', 'e = x${?c}\ne = ${e}y${?c}\nc = ${e}', { e: 'xyx', c: 'x' }],
  ['066', 'c = ${e}\ne = x${?c}\ne = ${e}y${?c}', { e: 'xyx', c: 'x' }],
  // #127 rows 022 / 023 need no cycle break in this model.
  ['022', 'b.c += ${y}\nb.c += 2\ny = [1, ${?b}]', { b: { c: [[1], 2] }, y: [1] }],
  ['023', 'y = [1, ${?b}]\nb.c += ${y}\nb.c += 2', { b: { c: [[1], 2] }, y: [1] }],
  // rv121 (resolution-model/rv121-e23-x5): E23's own example.
  ['rv121', 'a = ${?b} {y = 1}\nb = ${a.y}', { a: { y: 1 }, b: 1 }],
]

describe('§6.3 values (E23 rule 1)', () => {
  for (const [row, src, want] of RULE1_ROWS) {
    it(`${row}: ${JSON.stringify(want)}`, () => {
      expect(outcome(src)).toEqual(want)
    })
  }
})

// Which frame catches a re-entry (§6.3). Values are the reference model's
// (xx.hocon f9442e3).
describe('§6.3 which frame catches a re-entry (E23 rule 1)', () => {
  it('a self re-entry is caught by its own optional frame', () => {
    // `${?a}` meets its own marker with no other frame between: a one-member
    // cycle, MISSING. Required, nothing catches it.
    expect(outcome('a = { b = ${?a} }')).toEqual({ a: {} })
    expect(outcome('a = { b = ${a} }')).toBe(ERR)
  })
  it('case (a): a required closing frame passes the re-entry to the re-entered optional', () => {
    // rv121: `${a.y}` needs `${?b}` again; it is required, so the re-entry
    // passes out to `${?b}`, which gives MISSING. Lightbend errors here.
    expect(outcome('a = ${?b} {y = 1}\nb = ${a.y}')).toEqual({ a: { y: 1 }, b: 1 })
  })
  it('case (b): a required closing frame passes the re-entry to the optional written in the EMPTY\'s entry', () => {
    // `${a}` reaches a's EMPTY below `${?b}` (nothing in the environment): it
    // is required, so `${?b}`, written in that bottom entry, gives MISSING.
    expect(outcome('a : ${?b}\na : {k : 1}\nb = ${a}')).toEqual({ a: { k: 1 }, b: { k: 1 } })
    // With `${b}` required too, the cycle ends there: an error.
    expect(outcome('a : ${b}\na : {k : 1}\nb = ${a}')).toBe(ERR)
  })
  it('no member catches: the cycle is an error, and no optional outside it absorbs it', () => {
    expect(outcome('a = ${b}\nb = ${c}\nc = ${a}')).toBe(ERR)
    expect(outcome('o = ${?a}\na = ${b}\nb = ${a}')).toBe(ERR)
  })
})

// (case, source, env, value) — the window corpus' environment cases.
const ENV_CASES: ReadonlyArray<readonly [string, string, Record<string, string>, unknown]> = [
  [
    'db-url-env',
    'db { host = localhost, port = 5432 }\ndb.host = ${?X}\ndb.port = ${?Y}\nurl = "jdbc://"${db.host}":"${db.port}',
    { X: 'dbhost' },
    { db: { host: 'dbhost', port: 5432 }, url: 'jdbc://dbhost:5432' },
  ],
  // §4.4 own-path exception: the bottom entry's own reference reads the env.
  ['own-path-env', 'X = ${X}\nX = {x: 1}', { X: 'seed' }, { X: { x: 1 } }],
  ['own-path-bottom', 'a = ${a}\na = {k : 1}', { a: 'seed' }, { a: { k: 1 } }],
  ['own-path-bottom-concat', 'a = ${a}"-suffix"\na = ${?nope}', { a: 'seed' }, { a: 'seed-suffix' }],
  // E23-am3: a single `a = ${a}` is a cycle even with `a` set.
  ['single-self-ref', 'a = ${a}', { a: 'seed' }, ERR],
  // J5: an alias reaching an EMPTY field is first looked up as absent, so the
  // environment answers.
  ['alias-reaches-empty', 'a : ${b}\na : {k : 1}\nb = ${a}', { a: 'bar' }, { a: { k: 1 }, b: 'bar' }],
  ['alias-reaches-empty-2', 'foo : ${p}\nfoo : {a : 1}\np = ${foo}', { foo: 'bar' }, { foo: { a: 1 }, p: 'bar' }],
  // §5.3 / J2 (rv127 / rv128 with the environment set): a.x.y is raw-present,
  // so it is found, resolves to nothing, and §7.2 never reaches the
  // environment, in both line orders.
  ['j2-reader-last', 'a.x.y = ${?unset}\nb = ${?a.x.y}', { 'a.x.y': 'ENV' }, { a: { x: {} } }],
  ['j2-reader-first', 'b = ${?a.x.y}\na.x.y = ${?unset}', { 'a.x.y': 'ENV' }, { a: { x: {} } }],
]

describe('environment cases (§4.4, §7.2, J2, J5)', () => {
  for (const [name, src, env, want] of ENV_CASES) {
    it(name, () => {
      expect(outcome(src, env)).toEqual(want)
    })
  }
})

describe('deferred API on top of the stacks (§8)', () => {
  it('resolveWith keeps only the receiver\'s keys for a stacked field', () => {
    // The receiver's `a` has two assignments; its key shape is the union of
    // its object entries, so the source's own `a.q` is not copied (E12
    // decision 9).
    const receiver = deferred('a = ${x}\na = {p = 1}')
    const source = fromMap({ a: { q: 2, p: 0 }, x: { y: 1 } })
    expect(receiver.resolveWith(source).toObject()).toEqual({ a: { p: 1 } })
  })

  it('resolveWith keeps what a receiver substitution brings in', () => {
    const receiver = deferred('a = {b = 1}\na = ${template}')
    const source = fromMap({ template: { c: 2 } })
    expect(receiver.resolveWith(source).toObject()).toEqual({ a: { b: 1, c: 2 } })
  })

  it('a resolved Config keeps ignoring fallbacks (dr33)', () => {
    const fb = fromMap({ a: { helper: 0 } })
    expect(deferred('a = null\na = {x = 1}').withFallback(fb).resolve().toObject()).toEqual({ a: { x: 1 } })
    expect(parse('a = null\na = {x = 1}').withFallback(fb).resolve().toObject()).toEqual({ a: { x: 1 } })
  })

  it('a resolveWith result keeps ignoring fallbacks', () => {
    const cfg = deferred('a = null\na = {x = 1}\nb = ${c}')
    const got = cfg.resolveWith(fromMap({ c: 1 })).withFallback(fromMap({ a: { helper: 0 } })).resolve()
    expect(got.toObject()).toEqual({ a: { x: 1 }, b: 1 })
  })

  it('getConfig of a deferred parse keeps ignoring fallbacks', () => {
    const got = deferred('p { a = null\na = {x = 1} }').getConfig('p').withFallback(fromMap({ a: { helper: 0 } })).resolve()
    expect(got.toObject()).toEqual({ a: { x: 1 } })
  })

  it('a resolved value of unquoted whitespace is still dropped after a list (dr34)', () => {
    const oneGo = parse('a = [1]${x}\nx = ${?p} ${?q}', { env: {} }).toObject()
    const fb = parse('x = ${?p} ${?q}', { env: {} })
    const viaFallback = deferred('a = [1]${x}').withFallback(fb).resolve({ useSystemEnvironment: false }).toObject()
    expect(oneGo).toEqual({ a: [1], x: ' ' })
    expect(viaFallback).toEqual(oneGo)
  })
})

describe('allowUnresolved (§8.2)', () => {
  it('still aborts on a cycle after an unresolved piece', () => {
    expect(() => deferred('a = ${missing}${a}').resolve(PARTIAL)).toThrow(/cycle/)
  })

  // §8.2 round 3 (xx.hocon#150): a concatenation is kept only when a piece is
  // an unresolved substitution, a kept stack or a kept concatenation. An
  // object or a list that merely holds an unresolved value is joined as §1.3
  // joins it, so an object next to a list is a type error (dr49, Lightbend
  // 1.4.10 WrongType).
  for (const [name, src] of [
    ['object, then list (dr49)', 'x = {k = ${missing}}\ny = ${x} [1, 2, 3]'],
    ['list, then object', 'x = {k = ${missing}}\ny = [1] ${x}'],
    ['a kept concatenation is flattened: its list meets the object', 'a = ${missing} [1]\nb = ${a} {x = 2}'],
    ['a kept concatenation is flattened: its object meets the list', 'a = ${missing} {x = 1}\nb = ${a} [2]'],
  ] as const) {
    it(`an unresolved object next to a list is a type error: ${name}`, () => {
      expect(() => deferred(src).resolve(PARTIAL)).toThrow(/cannot concatenate/)
    })
  }

  // E12 decision 12 / fixture-conventions "Getter assertions" (xx.hocon
  // b627690): the string getter checks the type first; a path passes through
  // a kept stack's top object only where the key's stack ignores fallbacks.
  const probeOf = (cfg: ReturnType<typeof deferred>, path: string): unknown => {
    try {
      return cfg.getString(path)
    } catch (e) {
      if (e instanceof NotResolvedError) return 'NotResolved'
      if (e instanceof ConfigError) return /path not found/.test(e.message) ? 'missing' : 'TypeError'
      throw e
    }
  }
  for (const [src, want] of [
    ['b = ${m}\nb = {x = 1}', { b: 'TypeError', 'b.x': '1', 'b.y': 'NotResolved' }],
    ['b = ${m}\nb = {x = {k = 1}}', { b: 'TypeError', 'b.x': 'NotResolved', 'b.x.k': 'NotResolved' }],
    ['a.x.y = 1\na.z = ${m}', { 'a.x.y': '1', 'a.x': 'TypeError', 'a.z': 'NotResolved', 'a.w': 'missing' }],
    ['a = 1\nl = [1]\nu = ${m}', { 'a.b': 'TypeError', 'l.b': 'TypeError', l: 'TypeError', 'u.b': 'NotResolved' }],
    ['c = ${m} [1]\nd = [${m}]', { c: 'NotResolved', d: 'TypeError' }],
  ] as const) {
    it(`getters on a partly resolved result: ${src.replace(/\n/g, ' / ')}`, () => {
      const cfg = deferred(src).resolve(PARTIAL)
      for (const [p, w] of Object.entries(want)) expect([p, probeOf(cfg, p)]).toEqual([p, w])
    })
  }

  it('the type-first rule holds on a result with nothing left unresolved too', () => {
    const cfg = deferred('a = ${n}\nn = 1\nl = [1]').resolve(PARTIAL)
    expect(cfg.isResolved()).toBe(true)
    expect(probeOf(cfg, 'a.b')).toBe('TypeError')
    expect(probeOf(cfg, 'l.b')).toBe('TypeError')
    expect(probeOf(cfg, 'a')).toBe('1')
    expect(probeOf(cfg, 'w')).toBe('missing')
  })
  it('has / get / getValue read what the getters read through a kept stack', () => {
    const cfg = deferred('b = ${m}\nb = {x = 1}').resolve(PARTIAL)
    expect(cfg.has('b.x')).toBe(true)
    expect(cfg.get('b.x')).toBe(1)
    expect(cfg.getValue('b.x')).toEqual({ kind: 'scalar', raw: '1', valueType: 'number' })
    expect(cfg.has('b.y')).toBe(false)
    expect(() => cfg.getValue('b.y')).toThrow(NotResolvedError)
  })
  it('resolveWith: a path read through a kept stack keeps to the receiver\'s keys', () => {
    const src = parse('src = {extra = 2}\n', { env: {} })
    const cfg = deferred('b = ${missing}\nb = ${src}\nb = {x = 1}').resolveWith(src, PARTIAL)
    expect(probeOf(cfg, 'b.x')).toBe('1')
    expect(probeOf(cfg, 'b.extra')).toBe('missing')
    expect(cfg.has('b.extra')).toBe(false)
    expect(cfg.getValue('b.extra')).toBeUndefined()
    expect(() => cfg.getValue('b')).toThrow(NotResolvedError)
    // The shape is E12 decision 9's (the receiver's top assignments), the one
    // the rest of the result is filtered by: a key only an earlier assignment
    // writes is outside it.
    const earlier = deferred('b = {y = ${missingY}}\nb = ${missingObj}\nb = {x = 1}').resolveWith(parse('', { env: {} }), PARTIAL)
    expect(probeOf(earlier, 'b.x')).toBe('1')
    expect(probeOf(earlier, 'b.y')).toBe('missing')
    const nested = deferred('b = {a = 2}\nb = ${missing}\nb = {a = {x = 1}}').resolveWith(parse('', { env: {} }), PARTIAL)
    expect(nested.getValue('b.a.y')).toBeUndefined()
    // A substitution on top: anything below it is the receiver's own value.
    const subst = deferred('b = {y = 2}\nb = ${obj}').resolveWith(parse('obj = {x = 1}\n', { env: {} }), PARTIAL)
    expect(subst.getNumber('b.x')).toBe(1)
  })
  it('an idempotent resolve keeps how the getters read', () => {
    const cfg = deferred('a = ${n}\nn = 1').resolve(PARTIAL)
    expect(probeOf(cfg, 'a.b')).toBe('TypeError')
    expect(probeOf(cfg.resolve(PARTIAL), 'a.b')).toBe('TypeError')
    expect(probeOf(cfg.resolveWith(parse('', { env: {} }), PARTIAL), 'a.b')).toBe('TypeError')
  })

  it('a kept concatenation keeps its joined runs: objects merged in it merge before a list converts them', () => {
    // Lightbend 1.4.10 keeps b unresolved; converting `o` alone would be a type error.
    for (const src of [
      'n = {"0" = 1}\no = {k = 2}\na = ${n}${o}${missing}\nb = [3]${a}',
      'x = {0=1}\ny = {foo=2}\na = ${x} ${y}${missing}\nb = [0] ${a}',
    ]) {
      const cfg = deferred(src).resolve(PARTIAL)
      expect(cfg.isResolved()).toBe(false)
      expect(() => cfg.getList('b')).toThrow(NotResolvedError)
    }
  })
  it('an unresolved object with numeric keys converts to a list first (§1.3 rule 0)', () => {
    const cfg = deferred('x = {"0" = ${missing}, "1" = 5}\ny = ${x} [1]').resolve(PARTIAL)
    expect(cfg.isResolved()).toBe(false)
    expect(cfg.has('y')).toBe(true)
    expect(() => cfg.getList('y')).toThrow(NotResolvedError)
  })

  it('a concatenation with an unresolved substitution stays unresolved; flattened, its pieces join their neighbours', () => {
    const cfg = deferred('a = ${missing} [1]\nb = ${a} [2]\nc = x${missing}\nd = ${c}y').resolve(PARTIAL)
    expect(cfg.isResolved()).toBe(false)
    for (const k of ['a', 'b', 'c', 'd']) expect(() => cfg.getValue(k)).toThrow(NotResolvedError)
  })

  it('a field whose walk reaches an undefined substitution is unresolved as a whole', () => {
    const cfg = deferred('a = ${nope}\na = {x = 1}').resolve(PARTIAL)
    expect(cfg.isResolved()).toBe(false)
    expect(() => cfg.getConfig('a')).toThrow(NotResolvedError)
  })

  for (const [order, src] of [
    ['reader last', 'a { x = ${missing} }\nb = ${a.x}'],
    ['reader first', 'b = ${a.x}\na { x = ${missing} }'],
  ] as const) {
    it(`reads a memoized unresolved leaf again (${order})`, () => {
      const cfg = deferred(src).resolve(PARTIAL)
      expect(cfg.isResolved()).toBe(false)
      expect(() => cfg.getString('b')).toThrow(NotResolvedError)
    })
  }

  it('still rejects a concatenation type error among known pieces', () => {
    expect(() => deferred('a = ${missing}${obj}${text}\nobj = {p = 1}\ntext = "x"').resolve(PARTIAL)).toThrow(
      /cannot concatenate/,
    )
  })

  // §8.2 / J7 (o3co/xx.hocon#146): a lookup through a kept stack walks its raw
  // entries from the top, in every line order.
  const J7: ReadonlyArray<readonly [string, string, unknown]> = [
    ['x optional and unset', 'a = {x = ${?unset}}', NotResolvedError],
    ['x absent', 'a = {y = 1}', NotResolvedError],
    ['x an object', 'a = {x = {m = 1}}', NotResolvedError],
    ['x a substitution, judged raw', 'a = {x = ${r}}\nr = 5', NotResolvedError],
    ['x a scalar: found', 'a = {x = 1}', 1],
  ]
  for (const [name, top, want] of J7) {
    for (const readerFirst of [false, true]) {
      const body = `a = \${U}\n${top}\nc = \${a}`
      const src = readerFirst ? `b = \${?c.x}\n${body}` : `${body}\nb = \${?c.x}`
      it(`J7 ${name} (${readerFirst ? 'reader first' : 'reader last'})`, () => {
        const run = () => deferred(src).resolve(PARTIAL)
        if (want === NotResolvedError) expect(run).toThrow(NotResolvedError)
        else expect(run().getValue('b')).toEqual({ kind: 'scalar', raw: '1', valueType: 'number' })
      })
    }
  }

  // J7 rule 3' (xx.hocon#147 rounds 2–3): a path through a kept stack is
  // looked up again from the root, and no full result answers a restricted
  // request during that descent (dr43, dr44, dr47 and their twins).
  const J7_DESCENT: ReadonlyArray<readonly [string, string, string, unknown]> = [
    ['through an alias `a = ${t}`', 'a = ${U}\na = ${t}\nt = {x = ${r}}\nr = 5\nc = ${a}', 'b = ${?c.x}', NotResolvedError],
    ['through a nested copy `d = {c = ${a}}`', 'a = ${U}\na = {x = ${r}}\nr = 5\nd = {c = ${a}}', 'b = ${?d.c.x}', NotResolvedError],
    ['a raw list does not ignore fallbacks', 'a = ${U}\na = {x = ${s}}\ns = [${r}]\nr = 5\nc = ${a}', 'b = ${?c.x}', NotResolvedError],
    ['an earlier segment is resolved toward the rest: not found', 'a = ${U}\na = {x = ${r}}\nr = 5\nc = ${a}', 'b = ${?c.x.m}', 'absent'],
    ['the look-back of += reads through the kept stack', 'a = ${U}\na.l += 1\nc = ${a}', 'b = ${?c.l}', NotResolvedError],
  ]
  for (const [name, body, reader, want] of J7_DESCENT) {
    for (const readerFirst of [false, true]) {
      const src = readerFirst ? `${reader}\n${body}` : `${body}\n${reader}`
      it(`J7 ${name} (${readerFirst ? 'reader first' : 'reader last'})`, () => {
        const run = () => deferred(src).resolve(PARTIAL)
        if (want === NotResolvedError) expect(run).toThrow(NotResolvedError)
        else expect(run().has('b')).toBe(false)
      })
    }
  }

  it('J7: the error is NotResolvedError, a ConfigError and not a ResolveError (as py.hocon; E12 decision 12)', async () => {
    const index = await import('../src/index.js')
    expect(index.NotResolvedError).toBe(NotResolvedError)
    let err: unknown
    try {
      deferred('a = ${U}\na = {x = ${?unset}}\nc = ${a}\nb = ${?c.x}').resolve(PARTIAL)
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(NotResolvedError)
    expect(err).toBeInstanceOf(index.ConfigError)
    expect(err).not.toBeInstanceOf(ResolveError)
    expect((err as Error).name).toBe('NotResolvedError')
  })

  // The error names the whole requested path, also when the kept value
  // blocks an earlier segment (Lightbend, dr48: "c.x.y has not been resolved").
  for (const [name, top, reader, path] of [
    ['an intermediate segment', 'a = {x = {m = 1}}', 'b = ${?c.x.m}', 'c.x.m'],
    ['the last segment', 'a = {x = ${?unset}}', 'b = ${?c.x}', 'c.x'],
    ['a deeper path', 'a = {x = {m = {n = 1}}}', 'b = ${?c.x.m.n}', 'c.x.m.n'],
  ] as const) {
    for (const readerFirst of [false, true]) {
      it(`J7 error path: blocked at ${name} reports ${path} (${readerFirst ? 'reader first' : 'reader last'})`, () => {
        const body = `a = \${U}\n${top}\nc = \${a}`
        const src = readerFirst ? `${reader}\n${body}` : `${body}\n${reader}`
        let err: unknown
        try {
          deferred(src).resolve(PARTIAL)
        } catch (e) {
          err = e
        }
        expect(err).toBeInstanceOf(NotResolvedError)
        expect((err as NotResolvedError).path).toBe(path)
        expect((err as Error).message).toBe(
          `value at path "${path}" is not resolved (allowUnresolved: a kept unresolved value on its path may hold or hide it)`,
        )
      })
    }
  }

  it('J7: a kept stack whose top is not an object is not an object; the environment answers', () => {
    const cfg = parseStringWithOptions('a = {x = 1}\na = ${U}\nc = ${a}\nb = ${?c.x}', {
      resolveSubstitutions: false,
      env: { 'c.x': 'ENV' },
    }).resolve({ allowUnresolved: true })
    expect(cfg.getString('b')).toBe('ENV')
  })
})

// §10.2 item 9: a chain of aliases each written twice kept both copies at
// every level: 2^n entries, in strict mode too (a raw list that holds a
// substitution does not ignore fallbacks, so nothing cut it).
/** `n` levels of aliases each written twice, read first through `${?o.x.y}` (§10.2 item 9 probes). */
const chain = (n: number, base: string, top: string) => {
  let src = `z = \${?o.x.y}\n${base}\nr = 5\n`
  for (let i = 1; i <= n; i++) src += `t${i} = \${t${i - 1}}\nt${i} = \${t${i - 1}}\n`
  return src + top.replace('N', String(n)) + '\n'
}

describe('§10.2 item 9: no value is folded under itself', () => {
  it('the check stays linear on a long walk (a reader before N raw lists)', () => {
    const N = 4000
    const src = `z = \${?a.x}\n${'a = [${?unset}]\n'.repeat(N)}`
    const includes = Array.prototype.includes
    let scanned = 0
    Array.prototype.includes = function (this: unknown[], ...a: [unknown, number?]) {
      scanned += this.length
      return includes.apply(this, a)
    }
    let out: unknown
    try {
      out = parse(src, { env: {} }).toObject()
    } finally {
      Array.prototype.includes = includes
    }
    expect(out).toEqual({ a: [] })
    expect(scanned).toBeLessThan(40 * N) // scanning the walk so far each time: ~N² / 2
  })
  it('list_alias_chain: twice-written aliases of a raw list (n = 100)', () => {
    expect(parse(chain(100, 't0 = [${r}]', 'o = {x = ${tN}}'), { env: {} }).toObject()).toMatchObject({ o: { x: [5] } })
  })
  it('obj_alias_chain: twice-written aliases of an object holding a raw list (n = 100)', () => {
    const out = parse(chain(100, 't0 = {x = [${r}]}', 'o = ${tN}'), { env: {} }).toObject() as Record<string, unknown>
    expect(out.o).toEqual({ x: [5] })
    expect('z' in out).toBe(false)
  })

})

describe('stack depth: deep chains do not overflow the engine stack', () => {
  // The resolver's recursion runs on an explicit stack of tasks, so chains
  // thousands of levels deep resolve on the engine's default stack instead
  // of overflowing it. Reads nested through lazy objects (a field read
  // through a chain of overlays and §5.5 wrappers) are bounded by
  // MAX_LAZY_NESTING with a ResolveError.
  const DEEP = 3000
  it(`list_alias_chain at n = ${DEEP} does not overflow the stack`, { timeout: 120_000 }, () => {
    expect(parse(chain(DEEP, 't0 = [${r}]', 'o = {x = ${tN}}'), { env: {} }).toObject()).toEqual({
      r: 5,
      t0: [5],
      ...Object.fromEntries(Array.from({ length: DEEP }, (_, i) => [`t${i + 1}`, [5]])),
      o: { x: [5] },
    })
  })
  it(`obj_alias_chain at n = ${DEEP} does not overflow the stack`, { timeout: 120_000 }, () => {
    const out = parse(chain(DEEP, 't0 = {x = [${r}]}', 'o = ${tN}'), { env: {} }).toObject() as Record<string, unknown>
    expect(out.o).toEqual({ x: [5] })
    expect(out[`t${DEEP}`]).toEqual({ x: [5] })
    expect('z' in out).toBe(false)
  })
  it(`chain_override_rev (a chain of overrides written top-down) at n = ${DEEP} does not overflow the stack`, { timeout: 120_000 }, () => {
    let src = ''
    for (let i = DEEP - 1; i > 0; i--) src += `b${i} = \${b${i - 1}} { x = ${i} }\n`
    const out = parse(`${src}b0 = {x = 0}\n`, { env: {} }).toObject() as Record<string, unknown>
    expect(out[`b${DEEP - 1}`]).toEqual({ x: DEEP - 1 })
  })
  // `b_i = ${b_(i-1)} {}` written top-down: reading b_N.x descends through
  // every level's overlay and wrapper. Field reads and "resolved" through lazy
  // objects run as tasks too.
  const emptyChain = (n: number, reader = '') => {
    let src = reader
    for (let i = n - 1; i > 0; i--) src += `b${i} = \${b${i - 1}} {}\n`
    return `${src}b0 = {x = 0}\n`
  }
  // Sizes past where 36717f9 overflowed (about 600 levels here), kept small
  // enough for CI memory: the views of a top-down chain grow O(N²).
  it('"resolved" asked through lazy objects nested in plain ones, 1,500 levels (and the 1,500-deep value converted)', { timeout: 120_000 }, () => {
    const N = 1500
    let src = `w = \${c${N}}\n`
    for (let i = N; i > 0; i--) src += `c${i} = { v = \${c${i - 1}} {} }\n`
    let x = (parse(`${src}c0 = {x = 1}\n`, { env: {} }).toObject() as Record<string, unknown>).w as Record<string, unknown>
    for (let i = 0; i < N; i++) x = x.v as Record<string, unknown>
    expect(x).toEqual({ x: 1 })
  })
  it('inertness asked through lazy objects (§10.2 item 9) is a task too: 1,500 levels of w_i = ${s_i} ${s_i}', { timeout: 120_000 }, () => {
    const N = 1500
    let src = ''
    for (let i = N; i > 0; i--) src += `w${i} = \${s${i}} \${s${i}}\ns${i} = {x = \${w${i - 1}}}\n`
    const out = parse(`${src}w0 = {q = 1}\n`, { env: {} }).toObject() as Record<string, unknown>
    expect(out.w1).toEqual({ x: { q: 1 } })
  })
  it('a field read through a chain of 10,000 lazy objects does not overflow the stack', { timeout: 120_000 }, () => {
    const out = parse(emptyChain(10_000, 'z = ${q.x}\nq = ${b9999}\n'), { env: {} }).toObject() as Record<string, unknown>
    expect(out.b9999).toEqual({ x: 0 })
    expect(out.z).toBe(0)
  })
})

// The outcome of a deep chain does not depend on how much stack the caller
// has left: the resolver, the lazy reads and the conversion of the result run
// on explicit stacks, and a value nested past MAX_VALUE_DEPTH is a typed
// error, counted, not a stack overflow.
describe('stack depth: the outcome does not depend on the caller\'s stack', () => {
  // `fn` with 80% of the stack used (tests/helpers/deep-caller.ts).
  const outcome = (src: string): unknown => {
    try {
      return parse(src, { env: {} }).toObject()
    } catch (e) {
      return `${(e as Error).name}: ${(e as Error).message}`
    }
  }
  const nestedChain = (n: number) => {
    let src = `w = \${c${n}}\n`
    for (let i = n; i > 0; i--) src += `c${i} = { v = \${c${i - 1}} {} }\n`
    return `${src}c0 = {x = 1}\n`
  }
  it('a 1,500-level nested chain resolves the same with almost no stack left', { timeout: 120_000 }, () => {
    const shallow = outcome(nestedChain(1500))
    expect(typeof shallow).toBe('object')
    expect(nearlyFull(() => outcome(nestedChain(1500)))).toEqual(shallow)
  })
  // nestedChain(n): the root, w, then c_n … c_0 down `v`: n + 2 objects.
  it(`exactly ${MAX_VALUE_DEPTH} levels of objects resolve; one more is the typed error`, { timeout: 120_000 }, () => {
    expect(typeof outcome(nestedChain(MAX_VALUE_DEPTH - 2))).toBe('object')
    expect(outcome(nestedChain(MAX_VALUE_DEPTH - 1))).toMatch(/^NestingError: resolved value nested too deeply: more than 3000 levels/)
  })
  it(`past MAX_VALUE_DEPTH (${MAX_VALUE_DEPTH}) it is the same typed error with almost no stack left`, { timeout: 120_000 }, () => {
    const src = nestedChain(MAX_VALUE_DEPTH + 50)
    const shallow = outcome(src)
    expect(shallow).toMatch(/^NestingError: resolved value nested too deeply: more than 3000 levels/)
    expect(nearlyFull(() => outcome(src))).toEqual(shallow)
  })
})

// The reads through lazy objects that still nest are bounded by
// MAX_LAZY_NESTING with a ResolveError, never a stack overflow.
describe('stack depth: nested reads through lazy objects are bounded', () => {
  it('counting the keys of a chain of patches past the bound is a ResolveError', () => {
    let o: Obj = new Obj(new Map([['x', new Slot('x', [new Scalar('1', 'number', false)], ['x'])]]))
    for (let i = 0; i < 3_000; i++) o = new Patch(o, `k${i}`, undefined)
    let err: unknown
    try {
      o.nkeys()
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(ResolveError)
    expect((err as Error).message).toMatch(/resolution nested too deeply: more than 1000 nested reads/)
    // Within the bound it answers.
    let p: Obj = new Obj(new Map([['x', new Slot('x', [new Scalar('1', 'number', false)], ['x'])]]))
    for (let i = 0; i < MAX_LAZY_NESTING - 10; i++) p = new Patch(p, `k${i}`, undefined)
    expect(p.nkeys()).toBe(1)
    expect(p.getField('x')).toBeDefined() // a field read runs as a task: no bound
  })
  it('the bound error names the origin description, as every resolve error does', () => {
    const e = new NestingError().withOrigin('app.conf')
    expect(e).toBeInstanceOf(ResolveError)
    expect(e.name).toBe('NestingError')
    expect(e.message).toMatch(/^app\.conf: resolution nested too deeply/)
    const bare = new NestingError()
    expect(bare.withOrigin(undefined)).toBe(bare)
  })
})

describe('§10.2 item 10: a deep path is looked up once per level', () => {
  it('one reader of an n-level path walks O(n) objects', () => {
    const n = 200
    const src = `z = \${a${'.k'.repeat(n)}}\na = ${'{k = '.repeat(n)}1${'}'.repeat(n)}\n`
    const proto = SubstitutionResolver.prototype as unknown as { resolveObj: (...a: unknown[]) => unknown }
    const original = proto.resolveObj
    let calls = 0
    proto.resolveObj = function (this: unknown, ...a: unknown[]) {
      calls++
      return original.apply(this, a)
    }
    try {
      expect((parse(src, { env: {} }).toObject() as Record<string, unknown>).z).toBe(1)
    } finally {
      proto.resolveObj = original
    }
    expect(calls).toBeLessThan(4 * n)
  })
})

// §10.2 item 8: parse-time writes copy nothing. F3 / F4 put the new entries on
// top of the existing stack, F5 merges the new object into the existing one,
// for a key, a dotted path, a nested key reached through F5 and an include.
// Copying is O(N²) for N writes to one key or N keys added to one object, so
// the work of building N writes is counted (Map writes and array copies).
describe('§10.2 item 8: parse-time writes copy nothing', () => {
  const build = (src: string) => {
    const opts = { env: {}, baseDir: undefined, readFileSync: (): string => { throw new Error('no files') } }
    return buildTree(parseTokens(tokenize(src)), opts)
  }
  const work = (src: string) => {
    const set = Map.prototype.set
    const iter = Array.prototype[Symbol.iterator]
    let n = 0
    Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
      n++
      return set.call(this, k, v)
    }
    Array.prototype[Symbol.iterator] = function (this: unknown[]) {
      const it = iter.call(this)
      return Object.assign(Object.create(Object.getPrototypeOf(it)), {
        next: () => {
          n++
          return it.next()
        },
      })
    }
    try {
      build(src)
    } finally {
      Map.prototype.set = set
      Array.prototype[Symbol.iterator] = iter
    }
    return n
  }
  const N = 2000
  it('path_widen: N keys added to one object through dotted paths', () => {
    const src = Array.from({ length: N }, (_, i) => `a.k${i} = ${i}\n`).join('')
    expect(work(src)).toBeLessThan(50 * N) // copying: ~1,000 × N
  })
  it('nested_writes: a nested key written N times through F5', () => {
    const tree = build('a.k = [${?u}]\n'.repeat(N))
    expect(tree.getField('a')!.stack.length).toBe(1)
    expect(tree.getField('a')!.stack[0]).toBeInstanceOf(Obj)
    expect((tree.getField('a')!.stack[0] as Obj).getField('k')!.stack.length).toBe(N)
    expect(work('a.k = [${?u}]\n'.repeat(N))).toBeLessThan(50 * N) // copying: ~1,000 × N
  })
  // An included document is built (and frozen) on its own, so objects it
  // brings answer "resolved" from a cache. A later write in the including
  // file must not merge into them in place (review of xx.hocon#150 round 3).
  const withInclude = (inc: string, main: string, run: (file: string) => unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-hocon-f5-'))
    try {
      writeFileSync(join(dir, 'inc.conf'), inc)
      writeFileSync(join(dir, 'main.conf'), main)
      return run(join(dir, 'main.conf'))
    } finally {
      rmSync(dir, { recursive: true })
    }
  }
  it('a write into an object an include brought keeps the write (the included object is not changed in place)', () => {
    const main = 'r = ${q.n.p}\nq = ${a}\na = 5\ninclude "inc.conf"\na.n.z = ${c}\nc = 7\n'
    expect(withInclude('a { n { p = 1 } }\n', main, (f) => parseFile(f, { env: {} }).toObject())).toEqual({
      r: 1,
      q: { n: { p: 1, z: 7 } },
      a: { n: { p: 1, z: 7 } },
      c: 7,
    })
  })
  it('the same through a deferred resolve', () => {
    const main = 'a = 0\ninclude "inc.conf"\na.b.y = ${r}\nr = 2\n'
    const got = withInclude('a.b.x = 1\n', main, (f) =>
      parseFile(f, { env: {}, resolveSubstitutions: false }).resolve().toObject(),
    )
    expect(got).toEqual({ a: { b: { x: 1, y: 2 } }, r: 2 })
  })
  it('F5 merges into the existing object at every level', () => {
    const tree = build('a { b { x = 1 } }\na.b.y = 2\na { b { z = 3 }, c = 4 }\n')
    const a = tree.getField('a')!.stack
    expect(a.length).toBe(1)
    const b = (a[0] as Obj).getField('b')!.stack
    expect(b.length).toBe(1)
    expect([...(b[0] as Obj).fields.keys()]).toEqual(['x', 'y', 'z'])
    expect([...(a[0] as Obj).fields.keys()]).toEqual(['b', 'c'])
  })
})

describe('§10.2 shapes that must not nest the call stack', () => {
  it('a long object concatenation is one overlay', () => {
    const src = `base = {x: 1}\na = ${Array(1200).fill('${base}').join(' ')}\n`
    expect((parse(src, { env: {} }).toObject() as Record<string, unknown>).a).toEqual({ x: 1 })
  })

  it('a merged-leaf alias terminates (rv132)', () => {
    const src =
      'app = ${?overrides}\napp { opts { flags = [], flags += a } }\napp { opts { flags += b, flags += c } }\n'
    expect(parse(src, { env: {} }).toObject()).toEqual({ app: { opts: { flags: ['a', 'b', 'c'] } } })
  })
})

// §10.3 arming and region, counted on the resolver itself (the lookups and the
// weight counted while armed). Values are the reference model's.
describe('§10.3 arming and region (counts)', () => {
  const counts = (src: string) => {
    const opts = { env: {}, baseDir: undefined, readFileSync: (): string => { throw new Error('no files') } }
    const r = new SubstitutionResolver(buildTree(parseTokens(tokenize(src)), opts), opts)
    r.resolve()
    return [r.limits.lookupCount, r.limits.weightCount]
  }
  it('a break by reaching EMPTY (case b) arms: the rest of the frame is counted', () => {
    // `${?a}` in b reaches a's EMPTY below `${?b}`: a re-entry caught by an
    // optional, so the region runs until the outer `${?b}` finishes, and the
    // `${?c}` lookup and the join inside it are counted.
    expect(counts('a : ${?b}\na : {k : 1}\nb = ${?a} ${?c}\nc = 1\n')).toEqual([1, 4])
  })
  it('a self re-entry arms nothing', () => {
    expect(counts('x = ${?x}\nb = ${?c}\nc = 1\n')).toEqual([0, 0])
    // Inside an outer frame too: `${?d}` meets only its own marker.
    expect(counts('o = ${d}\nd = yes${?d}\n')).toEqual([0, 0])
  })
  it('a break that rule 1 makes further out arms', () => {
    // The re-entry passes the required `${d}` in c and is caught by `${?c}`:
    // the region runs until `${d}` in o finishes, so d's join (1) and the
    // value of the unrestricted `${d}` lookup (1) are charged there.
    expect(counts('o = ${d}\nd = yes${?c}\nc = ${d}\n')).toEqual([0, 2])
    // Also when the catching frame is the re-entered one (rv121 inside `${b}`).
    expect(counts('o = ${b}\na = ${?b} {y = 1}\nb = ${a.y}\n')).toEqual([0, 3])
  })
  const auCounts = (src: string) => {
    const opts = {
      env: {},
      baseDir: undefined,
      readFileSync: (): string => { throw new Error('no files') },
      allowUnresolved: true,
      useSystemEnvironment: false,
    }
    const r = new SubstitutionResolver(buildTree(parseTokens(tokenize(src)), opts), opts)
    r.resolve()
    return [r.limits.lookupCount, r.limits.weightCount]
  }
  it('a concatenation kept under allowUnresolved is not charged as a join', () => {
    // `${missing} [1, 2, 3]` is kept, and weighed by its pieces when a lookup
    // returns it. In the region opened by the p/q break: ${missing} 1, ${y}
    // 1 + 1 + (1 + 3), ${?q} the same 6 = 13. Charging the join too would add
    // 1 + 3.
    expect(auCounts('p = ${?q}\nq = ${?p}${y}\ny = ${missing} [1, 2, 3]\n')).toEqual([2, 13])
  })
  it('a kept concatenation used as a piece is flattened, and weighed by its pieces (§8.2, §10.3)', () => {
    // ${missing} 1, ${a} 1 + 1 + (1 + 3) = 6, ${y} = [${missing}, [1, 2, 3],
    // [4]] 1 + 1 + 4 + 2 = 8, ${?q} the same 8: 23. Not flattened, ${y} and
    // ${?q} would weigh 1 + 6 + 2 each.
    expect(auCounts('p = ${?q}\nq = ${?p}${y}\na = ${missing} [1, 2, 3]\ny = ${a} [4]\n')).toEqual([3, 23])
  })
  // §10.2 item 9: only an inert value is skipped when folded under itself, and
  // nothing once a value kept unresolved is met: `a` keeps `${m}, ${m}` as
  // Lightbend writes it, and a built list holding `${m}` is not inert, so both
  // copies stay. Counts are the reference model's (xx.hocon b627690).
  for (const [b, want] of [
    ['${m}', [4, 10]],
    ['[${m}]', [4, 16]],
    ['{x = ${m}}', [4, 12]],
  ] as const) {
    it(`an alias written twice of b = ${b}: the kept form keeps every unresolved entry (item 9)`, () => {
      expect(auCounts(`p = \${?q}\nq = \${?p}\${a}\nb = ${b}\na = \${b}\na = \${b}\n`)).toEqual(want)
    })
  }
  // The guard "a value kept unresolved met earlier", in a merge walk and in
  // an overlay field's fold: once one is folded, entries met again are kept
  // again (limit_probes rows kept_guard_after_kept_value and
  // kept_guard_overlay_field, xx.hocon ad10f52; 24 and 31 if skipped).
  it('item 9: after a kept value in a merge walk, entries folded before are kept again', () => {
    expect(auCounts('p = ${?q}\nq = ${?p}${d}\nd = 1${b.y.k}\nd : ${?b} {}\nd = ${d}\n')).toEqual([4, 26])
  })
  it('item 9: after a kept value in an overlay field fold, the layer folded before is kept again', () => {
    expect(
      auCounts('p = ${?q}\nq = ${?p}${b}\nc {x {x = {} {}, y : 1}}\nb = ${?c}\nb : {y {}, k {}, x = ${c.k.x}}\nb : {}${?b}\n'),
    ).toEqual([4, 37])
  })
  it('the region ends with the outermost frame', () => {
    expect(counts('p = ${?q}\nq = ${?p}\nz = ${?c}\nc = 1\n')).toEqual([0, 0])
  })
})
