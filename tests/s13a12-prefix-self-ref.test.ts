// S13a.12 (HOCON.md L791) — a substitution whose target lies INSIDE the field
// being defined (`foo : ${foo.a}`) resolves against the field's "below" value
// (the merge of the stack beneath the substitution), never the final tree.
//
// Found 2026-08-18 by probing all four sibling implementations: every one
// resolved the spec example against the final tree ("above"), yielding {a:2}
// instead of {a:2, c:1}. The recorded ts ✅ was a misclassification (stale
// test pointer); rs's cited lightbend_test06 cannot discriminate (its later
// object overrides every key the substitution contributes). Root cause was a
// missing prefix-direction case in self-reference detection: isOwner required
// the resolving-field path to be at least as LONG as the target path, which
// excludes `foo` ⊏ `foo.a`.
//
// Since the resolution layer (xx.hocon docs/resolution-model.md), the field
// keeps its whole stack, and `${foo.a}` written in an entry of `foo` reads
// the stack below that entry (look-back, §3.2 W3 / §4), so no prior is saved
// or folded any more.

import { NotResolvedError } from '../src/errors.js'
import { describe, expect, it } from 'vitest'

import { parse, parseStringWithOptions, ResolveError } from '../src/index'

// '$' via charcode to avoid IDE template-string lint on ${...} literals.
const D = String.fromCharCode(36)

function foo(src: string): unknown {
  return (parse(src).toObject() as Record<string, unknown>)['foo']
}

describe('S13a.12 — prefix self-reference resolves to "below"', () => {
  it('spec L791 example: foo:{a:{c:1}}; foo:${foo.a}; foo:{a:2} → {a:2, c:1}', () => {
    expect(
      foo('foo : { a : { c : 1 } }\nfoo : ' + D + '{foo.a}\nfoo : { a : 2 }'),
    ).toEqual({ a: 2, c: 1 })
  })

  it('two layers, substitution last: merges the navigated object over the below', () => {
    expect(foo('foo : { a : { c : 1 } }\nfoo : ' + D + '{foo.a}')).toEqual({
      a: { c: 1 },
      c: 1,
    })
  })

  it('below layer keys not touched by the sandwich survive', () => {
    expect(
      foo(
        'foo : { a : { c : 1 }, keep : 9 }\nfoo : ' + D + '{foo.a}\nfoo : { a : 2 }',
      ),
    ).toEqual({ a: 2, keep: 9, c: 1 })
  })

  it('navigating to a scalar resets the stack (later object wins alone)', () => {
    expect(foo('foo : { a : 5 }\nfoo : ' + D + '{foo.a}\nfoo : { b : 2 }')).toEqual({
      b: 2,
    })
  })

  it('optional prefix self-ref with nothing below vanishes transparently', () => {
    expect(
      foo('foo : { a : 1 }\nfoo : ' + D + '{?foo.nope}\nfoo : { b : 2 }'),
    ).toEqual({ a: 1, b: 2 })
  })

  it('required prefix self-ref with nothing below is an undefined-substitution error', () => {
    expect(() =>
      foo('foo : { a : 1 }\nfoo : ' + D + '{foo.nope}\nfoo : { b : 2 }'),
    ).toThrow(ResolveError)
    expect(() =>
      foo('foo : { a : 1 }\nfoo : ' + D + '{foo.nope}\nfoo : { b : 2 }'),
    ).toThrow(/could not resolve substitution/)
  })

  it('works on nested paths (prior lives on the parent scope)', () => {
    const v = parse(
      'srv : { foo : { a : { c : 1 } } }\nsrv : { foo : ' +
        D +
        '{srv.foo.a} }\nsrv : { foo : { a : 2 } }',
    ).toObject() as Record<string, Record<string, unknown>>
    expect(v['srv']!['foo']).toEqual({ a: 2, c: 1 })
  })

  it('unnavigable below (live subst mid-walk): optional variant stays resolvable', () => {
    // navigate([a, b]) hits the unresolved ${x} inside the below layer — the
    // fold leaves the subst live and the resolve-time guard catches the
    // re-entry; the optional form vanishes instead of erroring.
    expect(
      foo(
        'foo : { a : ' + D + '{x} }\nfoo : ' + D + '{?foo.a.b}\nfoo : { z : 1 }\nx : { b : 7 }',
      ),
    ).toEqual({ z: 1 })
  })

  it('layer merge recurses into shared object keys', () => {
    expect(
      foo(
        'foo : { shared : { p : 1 }, a : { shared : { q : 2 } } }\nfoo : ' +
          D +
          '{foo.a}\nfoo : { z : 0 }',
      ),
    ).toEqual({ shared: { p: 1, q: 2 }, a: { shared: { q: 2 } }, z: 0 })
  })

  it('two layers, required miss: undefined-substitution error', () => {
    expect(() => foo('foo : { a : 1 }\nfoo : ' + D + '{foo.nope}')).toThrow(
      /could not resolve substitution/,
    )
  })

  it('two layers, optional miss: prior survives', () => {
    expect(foo('foo : { a : 1 }\nfoo : ' + D + '{?foo.nope}')).toEqual({ a: 1 })
  })

  it('interior sibling reference stays a lazy final-tree lookup', () => {
    // ${a.p.v} sits INSIDE a's object literal — an object-interior sibling
    // reference, not a value-stack layer. It must keep S13a.14 lazy final-tree
    // semantics (the allowPrefix narrowing), not fold to a below value.
    const v = parse('a = { p : { v : 1 }, x : ' + D + '{a.p.v} }\na = { y : 2 }').toObject() as Record<
      string,
      unknown
    >
    expect(v['a']).toEqual({ p: { v: 1 }, x: 1, y: 2 })
  })

  it('regression: non-self-ref delayed merge sandwich is unchanged', () => {
    expect(
      foo(
        'd = { x : { c : 1 } }\nfoo : { a : { c : 9 } }\nfoo : ' +
          D +
          '{d.x}\nfoo : { a : 2 }',
      ),
    ).toEqual({ c: 1, a: 2 })
  })

  it("regression: a sibling reference in a deeper field's prior still sees the final tree", () => {
    // `a`'s prior holds ${bar.nested.x} — NOT a self-ref of a — and must
    // resolve via the final tree even though [bar, nested] prefixes the
    // target. Guarded by the rfp push/pop span covering prior resolution.
    const v = parse(
      'bar { nested { x = { q: 10 }\na = ' + D + '{bar.nested.x}\na = { c: 3 } } }',
    ).toObject() as Record<string, Record<string, Record<string, unknown>>>
    expect(v['bar']!['nested']!['a']).toEqual({ q: 10, c: 3 })
  })
})

describe('S13a.12 — bookkeeping, dead-ends, and lenient contract', () => {
  it('layer merge carries BOTH layers priorValues (delayed-merge chains survive the splice)', () => {
    // Two object layers below the sandwich: the navigated `a` carries its own
    // delayed-merge chain (c:1 under c:2) and the below layer carries chains
    // for a/k. Expected values verified against py.hocon (post-#37/#38).
    expect(
      foo(
        'foo : { a : { c : 1 }, k : 1 }\nfoo : { a : { c : 2 }, k : 2 }\nfoo : ' +
          D +
          '{foo.a}\nfoo : { z : 9 }',
      ),
    ).toEqual({ a: { c: 2 }, k: 2, c: 2, z: 9 })
  })

  it("the navigated layer's own delayed-merge chains survive the splice", () => {
    // The navigated `a` carries a merge of its own (c: {d:1} under ${x}): the
    // delayed merge fires inside `a`, and the spliced top-level `c` is that
    // same merged value. Re-pinned to Lightbend 1.4.10 (o3co/xx.hocon#127,
    // resolution-model §3.3 / §3.4): `c` was `{ e: 5 }`, which lost the
    // below layer's `d`.
    expect(
      foo(
        'foo : { a : { c : { d : 1 } } }\nfoo : { a : { c : ' +
          D +
          '{x} } }\nfoo : ' +
          D +
          '{foo.a}\nfoo : { z : 9 }\nx : { e : 5 }',
      ),
    ).toEqual({ a: { c: { d: 1, e: 5 } }, c: { d: 1, e: 5 }, z: 9 })
  })

  it('fold-side walk that dead-ends in a scalar mid-path takes the undefined classification', () => {
    expect(() => foo('foo : { a : 5 }\nfoo : ' + D + '{foo.a.b}\nfoo : { c : 1 }')).toThrow(
      /could not resolve substitution/,
    )
  })

  it('resolve-side walk that dead-ends in a scalar mid-path takes the undefined classification', () => {
    expect(() => foo('foo : { a : 1 }\nfoo : ' + D + '{foo.a.b}')).toThrow(
      /could not resolve substitution/,
    )
  })

  it("resolve-side prior that itself fails to resolve propagates the prior's error", () => {
    expect(() => foo('foo : { a : ' + D + '{zz} }\nfoo : ' + D + '{foo.a}')).toThrow(
      /could not resolve substitution.*zz/,
    )
  })

  it("optional final layer that vanishes falls back to the prior, and the prior's undefined classification still errors", () => {
    expect(() =>
      foo('foo : { a : 1 }\nfoo : ' + D + '{foo.b}\nfoo : ' + D + '{?zz}'),
    ).toThrow(/could not resolve substitution/)
  })

  // Re-pinned to Lightbend 1.4.10 (o3co/xx.hocon#127, resolution-model §3.2
  // W3): a self-reference inside an object field or a list element is not a
  // stack entry of its field, so it gets no look-back and reads the field's
  // final value: a cycle. These pinned the old prior-fold values.
  it('a self-reference inside an object field of the field is a cycle', () => {
    expect(() =>
      foo(
        'foo : { x : 1 }\nfoo : { h : ' + D + '{foo}, o : ' + D + '{bar} }\nfoo : { z : 2 }\nbar : 9',
      ),
    ).toThrow(/is part of a cycle/)
  })

  it('a self-reference inside an object literal inside an array is a cycle', () => {
    expect(() =>
      foo('foo : { x : 1 }\nfoo : [ { h : ' + D + '{foo} } ]\nfoo : ' + D + '{?foo.q}'),
    ).toThrow(/is part of a cycle/)
  })

  it('allowUnresolved keeps a required prefix self-ref placeholder on the resolve side', () => {
    const cfg = parseStringWithOptions('foo : { a : 1 }\nfoo : ' + D + '{foo.b}', {
      resolveSubstitutions: false,
    })
    const out = cfg.resolve({ allowUnresolved: true })
    expect(out.isResolved()).toBe(false)
  })

  it('allowUnresolved keeps the whole field unresolved when its walk reaches an undefined substitution', () => {
    // `${foo.a.b}` is undefined (a scalar mid-path), so under allowUnresolved
    // it stays in place, and the field keeps every entry of its stack: the
    // object on top does not hide it (resolution-model §8.2; Lightbend keeps
    // the whole delayed merge unresolved). Re-pinned from the old prior-fold
    // value `{ c: 1 }`, which dropped the unresolved entry. The strict-mode
    // counterpart is the fold-side dead-end case above.
    const cfg = parseStringWithOptions(
      'foo : { a : 5 }\nfoo : ' + D + '{foo.a.b}\nfoo : { c : ' + D + '{x} }\nx : 1',
      { resolveSubstitutions: false },
    )
    const out = cfg.resolve({ allowUnresolved: true })
    expect(out.isResolved()).toBe(false)
    expect(() => out.getConfig('foo')).toThrow(NotResolvedError)
    expect(out.getNumber('x')).toBe(1)
  })
})
