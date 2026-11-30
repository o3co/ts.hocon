/**
 * Conversions between the resolution model's values and the public value types.
 *
 * - {@link treeFromHocon}: a resolved public object (a `.properties` include,
 *   a resolved Config handed to `withFallback` / `resolveWith`) as a model tree.
 * - {@link toHocon}: a resolve result as public values.
 * - {@link pendingView}: an unresolved model tree as public values, each value
 *   that is not resolved yet replaced by a {@link Placeholder}.
 *
 * {@link Placeholder} is the only thing of this package that reaches `Config`:
 * it marks "a value exists here but is not resolved".
 *
 * Two facts of a resolved value have no place in the public types but still
 * matter when a resolved Config is merged again (`withFallback`,
 * `resolveWith`): whether a string was unquoted (§1.3 rule 3 drops unquoted
 * whitespace after a list or an object) and whether an object ignores
 * fallbacks (§2.1 F2, §8.3 / E12). {@link toHocon} records both by identity,
 * and {@link fromHocon} reads them back, so a deferred merge of a resolved
 * Config gives what one resolve of the same text gives, as in Lightbend.
 */

import type { HoconValue } from '../../value.js'
import { Lst, MAX_VALUE_DEPTH, NestingError, Obj, ValueSizeError, type Path, type PathSource, Scalar, Slot, type Val, isResolved, pathOf, stackIgnoresFallbacks } from './values.js'

type HoconObject = HoconValue & { kind: 'object' }

// Public values made from an unquoted string, and objects that ignore
// fallbacks (see the module comment). Every code path that copies a public
// object with fields dropped goes through {@link sameMarks}.
const UNQUOTED = new WeakSet<object>()
const IGNORES_FALLBACKS = new WeakSet<object>()

/**
 * An unresolved value inside a public value tree. `value` is the model value
 * (or stack) it stands for; the getter probe ({@link probe}) reads it.
 */
export class Placeholder {
  constructor(readonly value: unknown) {}
}

/**
 * A public value as a model value. A string counts as quoted, as in
 * Lightbend's `fromAnyRef` and `.properties` parsing, unless a resolve made it
 * from an unquoted one.
 */
export function fromHocon(v: HoconValue, path: Path): Val {
  // Each field's path is a function of its parent's (PathSource), made only
  // if something reads it, so a deep tree costs O(1) per slot, not a copied
  // path per slot (a nested chain's n²/2 slots would otherwise cost O(n³)).
  type Node = { readonly v: HoconValue; readonly path: PathSource }
  type Built = { readonly v: Val; readonly path: PathSource }
  return postOrder<Node, Built>(
    { v, path },
    ({ v: x, path: p }) =>
      x.kind === 'object'
        ? [...x.fields].map(([k, c]) => ({ v: c, path: childPath(p, k) }))
        : x.kind === 'array'
          ? x.items.map((c) => ({ v: c, path: p }))
          : undefined,
    ({ v: x, path: p }, kids) => {
      if (x.kind === 'array') return { v: new Lst(kids.map((c) => c.v)), path: p }
      if (x.kind !== 'object') return { v: new Scalar(x.raw, x.valueType, !UNQUOTED.has(x)), path: p }
      const fields = new Map<string, Slot>()
      let i = 0
      for (const k of x.fields.keys()) {
        const kid = kids[i++]!
        fields.set(k, new Slot(k, [kid.v], kid.path))
      }
      return { v: new Obj(fields, IGNORES_FALLBACKS.has(x)), path: p }
    },
  ).v
}

/** `parent ++ [key]`, made (once) only when asked. */
function childPath(parent: PathSource, key: string): PathSource {
  let made: Path | undefined
  return () => (made ??= [...pathOf(parent), key])
}

/** A resolved public object as a model tree (complete before it is frozen). */
export function treeFromHocon(o: HoconObject, path: Path = []): Obj {
  return fromHocon(o, path) as Obj
}

/**
 * A post-order fold of a tree without recursion: `children(x)` lists x's
 * children (undefined for a leaf), and `build(x, results)` makes x's result
 * from theirs, in order. A value built by substitutions can nest deeper than
 * the engine's stack, and how deep it may go must not depend on how much
 * stack the caller has left.
 */
export function postOrder<T, R>(
  root: T,
  children: (x: T) => readonly T[] | undefined,
  build: (x: T, kids: R[]) => R,
  maxDepth = Infinity,
): R {
  const out: R[] = []
  const todo: Array<{ readonly x: T; readonly depth: number; kids?: readonly T[] }> = [{ x: root, depth: 1 }]
  while (todo.length > 0) {
    const top = todo[todo.length - 1]!
    if (top.kids === undefined) {
      const listed = children(top.x) // undefined for a leaf
      if (listed !== undefined && top.depth > maxDepth) throw new NestingError(undefined, 'value') // a container past the bound
      const kids = listed ?? []
      top.kids = kids
      for (let i = kids.length - 1; i >= 0; i--) todo.push({ x: kids[i]!, depth: top.depth + 1 })
      continue
    }
    todo.pop()
    const n = top.kids.length
    out.push(build(top.x, n === 0 ? [] : out.splice(out.length - n, n)))
  }
  return out[0]!
}

/**
 * How a resolve result is converted for an entry point (ts#250): the
 * receiver's key shape to keep (resolveWith, E12 decision 9), and the most
 * objects and lists the returned value may hold.
 */
export type Conversion = {
  /** Keep only these keys (a field whose shape is not an object keeps its whole value). */
  readonly shape?: HoconObject
  /**
   * The most objects and lists in the value the entry point returns, counted
   * once per place, the root included: under allowUnresolved after stripping
   * (an object keeps its resolved fields; any other value holding a
   * placeholder is dropped whole and is not counted). Past it a
   * {@link ValueSizeError}.
   */
  readonly maxReturned: number
}

/**
 * A resolve result as public values. Under `allowUnresolved` the result may
 * still hold unresolved parts; each becomes a {@link Placeholder} (cast to
 * `HoconValue`: callers strip or detect them with
 * {@link valContainsPlaceholders}).
 *
 * A value the resolver shares between places (one instance, read through
 * several substitutions) is converted once and shared in the public tree too,
 * so building costs the distinct values only; sizes and depths are still
 * counted per place. `above` is how deep `root` sits (its levels count against
 * MAX_VALUE_DEPTH). With `conv`, only the receiver's shape is converted, and
 * the returned value is held to its size bound.
 */
export function toHocon(root: Val, above = 0, conv?: Conversion): HoconValue {
  // A converted value with its size per place: `full` objects and lists,
  // `kept` of them by stripping (an object), whether it holds a placeholder,
  // and its height (objects and lists on its deepest path).
  type Built = { readonly v: HoconValue; readonly full: number; readonly kept: number; readonly ph: boolean; readonly height: number }
  type Node = { readonly v: Val; readonly shape: HoconObject | undefined; readonly depth: number; hit?: Built }
  const limit = MAX_VALUE_DEPTH - above
  const memo = new Map<Val, Built>() // values converted without a shape
  // Past MAX_VALUE_DEPTH is reported after the size: a value both too deep
  // and too large is "too large", as in 1.14.x, which has no depth bound.
  let tooDeep = false
  const keys = (o: Obj, shape: HoconObject | undefined): Array<readonly [string, Slot]> =>
    shape === undefined ? [...o.fields] : [...o.fields].filter(([k]) => shape.fields.has(k))
  const result = postOrder<Node, Built>(
    { v: root, shape: conv?.shape, depth: 1 },
    (node) => {
      const { v, shape, depth } = node
      if (!(v instanceof Lst || v instanceof Obj)) return undefined
      const hit = shape === undefined ? memo.get(v) : undefined
      if (hit !== undefined) {
        // shared: built once; here it sits `depth` deep
        if (depth + hit.height - 1 > limit) tooDeep = true
        node.hit = hit
        return undefined
      }
      if (depth > limit) tooDeep = true
      if (v instanceof Lst) return v.items.map((i) => ({ v: i, shape: undefined, depth: depth + 1 }))
      const kids: Node[] = []
      for (const [k, s] of keys(v, shape)) {
        if (s.stack.length !== 1) continue
        const sub = shape?.fields.get(k)
        kids.push({ v: s.stack[0]!, shape: sub !== undefined && sub.kind === 'object' ? sub : undefined, depth: depth + 1 })
      }
      return kids
    },
    (node, kids) => {
      const { v, shape } = node
      if (node.hit !== undefined) return node.hit
      let b: Built
      if (v instanceof Scalar) {
        const scalar: HoconValue = { kind: 'scalar', raw: v.raw, valueType: v.valueType }
        if (v.isUnquotedString()) UNQUOTED.add(scalar)
        b = { v: scalar, full: 0, kept: 0, ph: false, height: 0 }
      } else if (v instanceof Lst) {
        const full = 1 + kids.reduce((n, k) => n + k.full, 0)
        const height = 1 + kids.reduce((h, k) => Math.max(h, k.height), 0)
        b = { v: { kind: 'array', items: kids.map((k) => k.v) }, full, kept: full, ph: kids.some((k) => k.ph), height }
      } else if (v instanceof Obj) {
        const fields = new Map<string, HoconValue>()
        let full = 1
        let kept = 1
        let ph = false
        let height = 1
        let i = 0
        for (const [k, s] of keys(v, shape)) {
          if (s.stack.length !== 1) {
            fields.set(k, new Placeholder(s.stack) as unknown as HoconValue)
            ph = true
            continue
          }
          const kid = kids[i++]!
          fields.set(k, kid.v)
          full += kid.full
          ph ||= kid.ph
          height = Math.max(height, 1 + kid.height)
          // stripping keeps an object field through its own result, any other value only without a placeholder
          kept += !(kid.v instanceof Placeholder) && kid.v.kind === 'object' ? kid.kept : kid.ph ? 0 : kid.full
        }
        const obj: HoconObject = { kind: 'object', fields }
        if (v.flag) IGNORES_FALLBACKS.add(obj)
        b = { v: obj, full, kept, ph, height }
      } else {
        b = { v: new Placeholder(v) as unknown as HoconValue, full: 0, kept: 0, ph: true, height: 0 }
      }
      if (shape === undefined && (v instanceof Lst || v instanceof Obj)) memo.set(v, b)
      return b
    },
  )
  if (conv !== undefined && result.kept > conv.maxReturned) throw new ValueSizeError(conv.maxReturned)
  if (tooDeep) throw new NestingError(undefined, 'value')
  return result.v
}

/** `next`, a copy of `old` with fields dropped, keeps whether `old` ignores fallbacks. */
export function sameMarks(old: HoconObject, next: HoconObject): HoconObject {
  if (IGNORES_FALLBACKS.has(old)) IGNORES_FALLBACKS.add(next)
  return next
}

/**
 * An unresolved tree as public values: an object with a single assignment is
 * walked into, a resolved value is converted, and anything else (a
 * substitution, a concatenation, a field with several assignments left, a
 * list holding a substitution) is a {@link Placeholder}.
 */
export function pendingView(root: Obj): HoconObject {
  // Iterative (postOrder); a resolved value below an object is converted by
  // toHocon, so the whole view keeps to MAX_VALUE_DEPTH.
  type Node = { readonly o: Obj; readonly depth: number }
  return postOrder<Node, HoconObject>(
    { o: root, depth: 1 },
    ({ o, depth }) => {
      const kids: Node[] = []
      for (const s of o.fields.values()) {
        const top = s.stack[0]!
        if (s.stack.length === 1 && top instanceof Obj) kids.push({ o: top, depth: depth + 1 })
      }
      return kids
    },
    ({ o, depth }, kids) => {
      const fields = new Map<string, HoconValue>()
      let i = 0
      for (const [k, s] of o.fields) {
        const top = s.stack[0]!
        if (s.stack.length === 1 && top instanceof Obj) fields.set(k, kids[i++]!)
        else if (s.stack.length === 1 && isResolved(top)) fields.set(k, toHocon(top, depth))
        else fields.set(k, new Placeholder(s.stack) as unknown as HoconValue)
      }
      const out: HoconObject = { kind: 'object', fields }
      if (o.flag) IGNORES_FALLBACKS.add(out)
      return out
    },
    MAX_VALUE_DEPTH,
  )
}

/** Whether a public value tree holds a {@link Placeholder} anywhere. */
export function valContainsPlaceholders(v: unknown): boolean {
  // Children first, each container's answer kept: a value shared between
  // places (toHocon shares what the resolver shares) is searched once, not
  // once per place. Public values never change, so the answer holds.
  const todo: Array<{ readonly x: unknown; done?: true }> = [{ x: v }]
  // A placeholder below: every container still open on the path to it holds one.
  const found = (): true => {
    for (const t of todo) if (t.done) HOLDS_PLACEHOLDER.set(t.x as HoconValue, true)
    return true
  }
  while (todo.length > 0) {
    const top = todo[todo.length - 1]!
    const x = top.x
    if (x instanceof Placeholder) return found()
    const hv = x as HoconValue
    if ((hv.kind !== 'object' && hv.kind !== 'array') || HOLDS_PLACEHOLDER.has(hv)) {
      todo.pop()
      if (HOLDS_PLACEHOLDER.get(hv) === true) return found()
      continue
    }
    if (top.done) {
      todo.pop()
      HOLDS_PLACEHOLDER.set(hv, false) // a child holding one has returned true already
      continue
    }
    top.done = true
    for (const c of hv.kind === 'object' ? hv.fields.values() : hv.items) {
      if (c instanceof Placeholder || HOLDS_PLACEHOLDER.get(c as HoconValue) === true) return found()
      todo.push({ x: c })
    }
  }
  return false
}

/** Whether a public container holds a placeholder, once asked (see valContainsPlaceholders). */
const HOLDS_PLACEHOLDER = new WeakMap<HoconValue, boolean>()

/** What a getter probe sees at a path (see {@link probe}). */
export type Probe =
  | { readonly value: HoconValue & { kind: 'scalar' } }
  | { readonly missing: true }
  | { readonly error: 'TypeError' | 'NotResolved' }

/** An entry of a field as the probe sees it: a public value, or a model value a placeholder holds. */
type Entry = HoconValue | Val

/** The entries of `key` in `e` (an object), or undefined when it has no such key. */
function fieldEntries(e: Entry, key: string): readonly Entry[] | undefined {
  if (e instanceof Obj) return e.getField(key)?.stack
  const v = (e as HoconValue).kind === 'object' ? (e as HoconObject).fields.get(key) : undefined
  if (v === undefined) return undefined
  if (v instanceof Placeholder) return Array.isArray(v.value) ? (v.value as Val[]) : [v.value as Val]
  return [v]
}

function isObject(e: Entry | undefined): boolean {
  return e instanceof Obj || (e !== undefined && !(e instanceof Lst) && (e as HoconValue).kind === 'object')
}

function isList(e: Entry): boolean {
  return e instanceof Lst || (!(e instanceof Obj) && (e as HoconValue).kind === 'array')
}

function isScalar(e: Entry): boolean {
  return e instanceof Scalar || (!(e instanceof Obj) && !(e instanceof Lst) && (e as HoconValue).kind === 'scalar')
}

/**
 * What a typed getter sees at `segs` in a result resolved under
 * allowUnresolved (`root` holds a {@link Placeholder} for each value kept
 * unresolved): docs/fixture-conventions.md "Getter assertions", E12 decision
 * 12, as Lightbend's string getter reads it.
 *
 * - The value there: an object, a list, or a kept stack whose top entry is an
 *   object is a type error, resolved or not; any other value kept unresolved
 *   is NotResolved; a scalar is its value.
 * - On the way: a path passes through an object, and through the top object
 *   of a kept stack only where the key's stack there ignores fallbacks
 *   (Lightbend's peek, resolution-model §11 J7), NotResolved otherwise; a path
 *   below a scalar or a list is a type error. An unresolved sibling does not
 *   matter.
 */
export function probe(root: HoconObject, segs: readonly string[]): Probe {
  let cont: readonly Entry[] = [root] // the entries the next key is looked up in
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!
    let st: readonly Entry[] | undefined
    if (cont.length > 1) {
      // a kept stack with an object on top: only a key whose stack ignores fallbacks shows through
      st = fieldEntries(cont[0]!, seg)
      if (st === undefined || !stackIgnoresFallbacks(st as Val[])) return { error: 'NotResolved' }
    } else {
      st = isObject(cont[0]) ? fieldEntries(cont[0]!, seg) : undefined
      if (st === undefined) return { missing: true }
    }
    const top = st[0]!
    if (i === segs.length - 1) {
      if (st.length > 1) return { error: isObject(top) ? 'TypeError' : 'NotResolved' }
      if (isObject(top) || isList(top)) return { error: 'TypeError' }
      if (isScalar(top)) return { value: (top instanceof Scalar ? toHocon(top) : top) as HoconValue & { kind: 'scalar' } }
      return { error: 'NotResolved' }
    }
    if (isObject(top)) {
      cont = st.length > 1 ? st : [top]
      continue
    }
    if (st.length > 1 || !(isScalar(top) || isList(top))) return { error: 'NotResolved' }
    return { error: 'TypeError' } // below a scalar or a list
  }
  return { error: 'TypeError' } // the root itself: an object
}
