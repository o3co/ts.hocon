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
import { Lst, Obj, type Path, Scalar, Slot, type Val, isResolved, stackIgnoresFallbacks } from './values.js'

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
  if (v.kind === 'object') return treeFromHocon(v, path)
  if (v.kind === 'array') return new Lst(v.items.map((i) => fromHocon(i, path)))
  return new Scalar(v.raw, v.valueType, !UNQUOTED.has(v))
}

/** A resolved public object as a model tree (complete before it is frozen). */
export function treeFromHocon(o: HoconObject, path: Path = []): Obj {
  const fields = new Map<string, Slot>()
  for (const [k, v] of o.fields) {
    const p = [...path, k]
    fields.set(k, new Slot(k, [fromHocon(v, p)], p))
  }
  return new Obj(fields, IGNORES_FALLBACKS.has(o))
}

/**
 * A resolve result as public values. Under `allowUnresolved` the result may
 * still hold unresolved parts; each becomes a {@link Placeholder} (cast to
 * `HoconValue`: callers strip or detect them with
 * {@link valContainsPlaceholders}).
 */
export function toHocon(v: Val): HoconValue {
  if (v instanceof Scalar) {
    const scalar: HoconValue = { kind: 'scalar', raw: v.raw, valueType: v.valueType }
    if (v.isUnquotedString()) UNQUOTED.add(scalar)
    return scalar
  }
  if (v instanceof Lst) return { kind: 'array', items: v.items.map(toHocon) }
  if (v instanceof Obj) {
    const fields = new Map<string, HoconValue>()
    for (const [k, s] of v.fields) {
      fields.set(k, s.stack.length === 1 ? toHocon(s.stack[0]!) : (new Placeholder(s.stack) as unknown as HoconValue))
    }
    const obj: HoconObject = { kind: 'object', fields }
    if (v.flag) IGNORES_FALLBACKS.add(obj)
    return obj
  }
  return new Placeholder(v) as unknown as HoconValue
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
export function pendingView(o: Obj): HoconObject {
  const fields = new Map<string, HoconValue>()
  for (const [k, s] of o.fields) {
    const top = s.stack[0]!
    if (s.stack.length === 1 && top instanceof Obj) fields.set(k, pendingView(top))
    else if (s.stack.length === 1 && isResolved(top)) fields.set(k, toHocon(top))
    else fields.set(k, new Placeholder(s.stack) as unknown as HoconValue)
  }
  const out: HoconObject = { kind: 'object', fields }
  if (o.flag) IGNORES_FALLBACKS.add(out)
  return out
}

/** Whether a public value tree holds a {@link Placeholder} anywhere. */
export function valContainsPlaceholders(v: unknown): boolean {
  if (v instanceof Placeholder) return true
  const hv = v as HoconValue
  if (hv.kind === 'object') {
    for (const x of hv.fields.values()) if (valContainsPlaceholders(x)) return true
    return false
  }
  if (hv.kind === 'array') return hv.items.some(valContainsPlaceholders)
  return false
}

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
